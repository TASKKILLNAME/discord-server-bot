const { ChannelType } = require('discord.js');
const { pool } = require('../db');
const {
  patchLinkOf,
  componentFingerprint,
  sendPatchPayload,
  createPatchThread,
  titleFromPayload,
  resolveForumTagIds,
} = require('./patchLayout');

function canonicalUrl(value) {
  const url = new URL(value);
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/+$/, '');
}

// Compare only supplied fields: Discord adds its own embed metadata.
function contains(actual, expected) {
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (!actual) return false;
  return Object.keys(expected).every(key => key === 'timestamp' || contains(actual[key], expected[key]));
}

function matchesPayload(message, payload, sinceMs) {
  if (!message) return false;
  return (
    message.createdTimestamp >= sinceMs &&
    (message.content || '') === (payload.content || '') &&
    (!payload.embeds || message.embeds.length === payload.embeds.length) &&
    (payload.embeds || []).every((embed, index) => contains(message.embeds[index].toJSON(), embed)) &&
    // V2 카드는 content 가 비어 있으므로 글자·버튼 지문으로 같은 카드인지 본다
    (!payload.components || componentFingerprint(message.components) === componentFingerprint(payload.components))
  );
}

async function history(channel, predicate) {
  let before;
  for (let page = 0; page < 20; page++) {
    const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    for (const message of messages.values()) {
      if (message.author.id === channel.client.user.id && predicate(message)) return true;
    }
    if (messages.size < 100) return false;
    before = messages.last().id;
  }
  throw new Error('패치 게시 이력 확인 한도 초과: 중복 방지를 위해 전송 보류');
}

async function fetchStarterSafe(thread) {
  try {
    return await thread.fetchStarterMessage();
  } catch (err) {
    if (err?.code === 10008) return null; // 시작 메시지가 삭제된 스레드
    throw err;
  }
}

/** 포럼 채널의 활성·보관 게시물 중 봇이 올린 스레드를 찾아 반환한다. */
async function findForumThread(forumChannel, predicate) {
  const botId = forumChannel.client.user.id;
  const seen = new Set();

  const checkCollection = async (threads) => {
    for (const thread of threads.values()) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      if (thread.ownerId && thread.ownerId !== botId) continue;
      const starter = await fetchStarterSafe(thread);
      if (!starter || starter.author?.id !== botId) continue;
      if (predicate(thread, starter)) return thread;
    }
    return null;
  };

  const active = await forumChannel.threads.fetchActive();
  const inActive = await checkCollection(active.threads);
  if (inActive) return inActive;

  let before;
  for (let page = 0; page < 10; page++) {
    const archived = await forumChannel.threads.fetchArchived({ limit: 100, ...(before ? { before } : {}) });
    const inArchived = await checkCollection(archived.threads);
    if (inArchived) return inArchived;
    if (!archived.hasMore || archived.threads.size === 0) return null;
    const last = [...archived.threads.values()].at(-1);
    before = last?.archiveTimestamp || last?.id;
  }
  throw new Error('포럼 패치 게시 이력 확인 한도 초과: 중복 방지를 위해 전송 보류');
}

async function deliverPatch(game, channel, patchUrl, buildPayloads, options = {}) {
  const url = canonicalUrl(patchUrl);
  const isForum = channel.type === ChannelType.GuildForum;
  const db = await pool.connect();
  const key = `patch:${game}:${channel.id}`;
  try {
    const lock = await db.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [key]);
    if (!lock.rows[0].locked) return false;
    try {
      let { rows } = await db.query(
        'SELECT * FROM patch_deliveries WHERE game=$1 AND channel_id=$2 AND patch_url=$3',
        [game, channel.id, url]
      );
      let receipt = rows[0];
      if (receipt?.sent_at) return true;
      if (!receipt) {
        // Legacy patch_state includes silent startup syncs, so it is NOT evidence of delivery.
        const hasLink = (message) => {
          const link = patchLinkOf(message);
          if (!link) return false;
          try { return canonicalUrl(link) === url; }
          catch { return false; }
        };
        const alreadySent = isForum
          ? Boolean(await findForumThread(channel, (_thread, starter) => hasLink(starter)))
          : await history(channel, hasLink);
        const payloads = alreadySent ? [] : await buildPayloads();
        const inserted = await db.query(
          `INSERT INTO patch_deliveries (game,channel_id,patch_url,payloads,sent_at)
           VALUES ($1,$2,$3,$4::jsonb,CASE WHEN $5 THEN NOW() ELSE NULL END) RETURNING *`,
          [game, channel.id, url, JSON.stringify(payloads), alreadySent]
        );
        receipt = inserted.rows[0];
        if (alreadySent) return true;
      }

      const sinceMs = new Date(receipt.created_at).getTime() - 1000;
      let forumThread = null;

      for (let i = receipt.next_index; i < receipt.payloads.length; i++) {
        const payload = receipt.payloads[i];
        if (isForum) {
          if (i === 0) {
            forumThread = await findForumThread(channel, (_t, starter) => matchesPayload(starter, payload, sinceMs));
            if (!forumThread) {
              const name = options.postTitle || titleFromPayload(payload) || '패치노트';
              const appliedTags = resolveForumTagIds(channel, options.tagNames);
              forumThread = await createPatchThread(channel, { name, appliedTags, payload });
            }
          } else {
            if (!forumThread) {
              const firstPayload = receipt.payloads[0];
              forumThread = await findForumThread(channel, (_t, starter) => {
                if (firstPayload && matchesPayload(starter, firstPayload, sinceMs)) return true;
                const link = patchLinkOf(starter);
                if (!link) return false;
                try { return starter.createdTimestamp >= sinceMs && canonicalUrl(link) === url; }
                catch { return false; }
              });
              if (!forumThread) {
                throw new Error('포럼 패치 게시물 재개 실패: 기존 스레드를 찾을 수 없습니다');
              }
            }
            const found = await history(forumThread, (message) => matchesPayload(message, payload, sinceMs));
            if (!found) await sendPatchPayload(forumThread, payload);
          }
        } else {
          // Reconcile a Discord success followed by a failed DB write/process exit.
          const found = await history(channel, (message) => matchesPayload(message, payload, sinceMs));
          if (!found) await sendPatchPayload(channel, payload);
        }
        await db.query(
          'UPDATE patch_deliveries SET next_index=$4 WHERE game=$1 AND channel_id=$2 AND patch_url=$3',
          [game, channel.id, url, i + 1]
        );
      }
      await db.query(
        'UPDATE patch_deliveries SET sent_at=NOW() WHERE game=$1 AND channel_id=$2 AND patch_url=$3',
        [game, channel.id, url]
      );
      return true;
    } finally {
      await db.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    }
  } finally {
    db.release();
  }
}

module.exports = { canonicalUrl, deliverPatch };
