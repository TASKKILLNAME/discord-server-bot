const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWithMocks } = require('./helpers/load-with-mocks');

function fixture({ build: customBuild } = {}) {
  const receipts = new Map();
  const locks = new Set();
  const messages = [];
  let attempts = 0;
  let failAt = 0;
  let failSave = false;
  let failRead = false;
  const service = loadWithMocks('../../src/services/patchDelivery', {
    '../db': { pool: { async connect() { return {
      release() {},
      async query(sql, p) {
        if (sql.includes('pg_try_advisory_lock')) {
          const locked = !locks.has(p[0]);
          if (locked) locks.add(p[0]);
          return { rows: [{ locked }] };
        }
        if (sql.includes('pg_advisory_unlock')) { locks.delete(p[0]); return { rows: [] }; }
        const key = p.slice(0, 3).join('|');
        if (sql.startsWith('SELECT *')) {
          if (failRead) throw new Error('DB unavailable');
          return { rows: receipts.has(key) ? [structuredClone(receipts.get(key))] : [] };
        }
        if (sql.includes('INSERT INTO patch_deliveries')) {
          const row = { payloads: JSON.parse(p[3]), next_index: 0, created_at: new Date(), sent_at: p[4] ? new Date() : null };
          receipts.set(key, row);
          return { rows: [structuredClone(row)] };
        }
        if (sql.includes('SET next_index')) {
          if (failSave) { failSave = false; throw new Error('DB write failed after send'); }
          receipts.get(key).next_index = p[3];
        } else if (sql.includes('SET sent_at')) receipts.get(key).sent_at = new Date();
        else throw new Error(sql);
        return { rows: [] };
      },
    }; } } },
  });
  const channel = {
    id: 'channel', client: { user: { id: 'bot' } },
    messages: { async fetch() {
      const map = new Map(messages.map((message, i) => [String(i), message]));
      map.last = () => messages.at(-1);
      return map;
    } },
    async send(payload) {
      if (++attempts === failAt) throw new Error('Discord send failed');
      messages.push({ id: String(messages.length + 1), author: { id: 'bot' }, content: payload.content || '',
        createdTimestamp: Date.now(), embeds: (payload.embeds || []).map(data => ({ toJSON: () => data })),
        components: (payload.components || []).map(data => ({ toJSON: () => structuredClone({ ...data, id: 99 }) })) });
    },
  };
  const build = customBuild || (async () => [{ content: 'alert' }, { embeds: [{ title: 'summary', fields: [{ name: 'buff', value: 'short' }] }] }, { content: '**원문 보기** https://example.com/patch' }]);
  return { service, channel, messages, receipts, build,
    setFailAt: value => failAt = value,
    setFailSave: () => failSave = true,
    setFailRead: () => failRead = true,
    run: (url = 'https://example.com/patch') => service.deliverPatch('lol', channel, url, build),
  };
}

test('전송 완료 후에만 기록하고 반복/URL trailing slash 차이는 재전송하지 않는다', async () => {
  const f = fixture();
  await f.run(); await f.run('https://example.com/patch/');
  assert.equal(f.messages.length, 3);
  assert.ok([...f.receipts.values()][0].sent_at);
});
test('중간 Discord 실패 후 성공한 메시지는 건너뛰고 나머지 전송을 재개한다', async () => {
  const f = fixture(); f.setFailAt(2);
  await assert.rejects(f.run(), /Discord/);
  assert.equal([...f.receipts.values()][0].sent_at, null);
  await f.run();
  assert.equal(f.messages.length, 3);
  assert.equal(f.messages.filter(m => m.content === 'alert').length, 1);
});
test('Discord 성공 후 DB 저장 실패 시 게시 이력으로 복구하여 중복 전송하지 않는다', async () => {
  const f = fixture(); f.setFailSave();
  await assert.rejects(f.run(), /DB write/);
  await f.run();
  assert.equal(f.messages.length, 3);
});
test('DB 조회 오류에서는 아무것도 전송하지 않는다', async () => {
  const f = fixture(); f.setFailRead();
  await assert.rejects(f.run(), /DB unavailable/);
  assert.equal(f.messages.length, 0);
});
test('동시 요청은 DB advisory lock으로 한 번만 전송한다', async () => {
  const f = fixture(); await Promise.all([f.run(), f.run()]);
  assert.equal(f.messages.length, 3);
});
test('기존 bot 원문 링크가 있으면 legacy 상태와 무관하게 재게시하지 않는다', async () => {
  // 예전 접두어(📎 **원문 보기:**)와 지금 접두어(**원문 보기**) 모두 알아본다
  for (const content of ['📎 **원문 보기:** https://example.com/patch/', '**원문 보기** https://example.com/patch/']) {
    const f = fixture();
    await f.channel.send({ content });
    await f.run();
    assert.equal(f.messages.length, 1, content);
  }
});
test('다른 사용자가 올린 같은 URL은 bot 전송 기록으로 취급하지 않는다', async () => {
  const f = fixture();
  await f.channel.send({ content: '📎 **원문 보기:** https://example.com/patch' });
  f.messages[0].author.id = 'human';
  await f.run();
  assert.equal(f.messages.length, 4);
});
test('한 채널 실패 시 완료된 다른 채널은 재전송하지 않는다', async () => {
  const f = fixture();
  await f.run();
  const other = { ...f.channel, id: 'other', messages: { async fetch() { return new Map(); } },
    async send() { throw new Error('other channel failed'); } };
  await assert.rejects(f.service.deliverPatch('lol', other, 'https://example.com/patch', f.build));
  await f.run();
  assert.equal(f.messages.length, 3);
});
test('Discord 게시 이력을 읽을 수 없으면 추측해서 전송하지 않는다', async () => {
  const f = fixture();
  f.channel.messages.fetch = async () => { throw new Error('Missing Access'); };
  await assert.rejects(f.run(), /Missing Access/);
  assert.equal(f.messages.length, 0);
});
test('Discord가 원문 링크에 자동 미리보기를 붙여도 마지막 메시지를 중복 전송하지 않는다', async () => {
  const f = fixture(); await f.run();
  const receipt = [...f.receipts.values()][0];
  receipt.sent_at = null;
  receipt.next_index = 2;
  f.messages[2].embeds = [{ toJSON: () => ({ title: 'automatic link preview' }) }];
  await f.run();
  assert.equal(f.messages.length, 3);
});

test('V2 카드: Discord 성공 후 DB 저장 실패해도 글자·버튼 지문으로 찾아 중복 전송하지 않는다', async () => {
  const { patchPayloads } = require('../src/services/patchLayout');
  const patch = { title: '26.23', url: 'https://example.com/patch' };
  const fields = [
    { name: '챔피언 상향', value: '• **아리** — 증가' },
    ...Array.from({ length: 20 }, (_, i) => ({ name: '챔피언 상향 (계속)', value: `• **항목${i}** — 증가` })),
  ];
  const cards = patchPayloads({ title: patch.title, url: patch.url, color: 1, fields, footer: { text: 'f' } }, patch, {});
  assert.ok(cards.length >= 2);
  const f = fixture({ build: async () => JSON.parse(JSON.stringify(cards)) });
  f.setFailSave();
  await assert.rejects(f.run(), /DB write/);
  await f.run();
  assert.equal(f.messages.length, cards.length);

  // 버튼이 달린 카드가 이미 있으면(예: 기록 없이 게시된 경우) 처음부터 다시 올리지 않는다
  const g = fixture({ build: async () => JSON.parse(JSON.stringify(cards)) });
  await g.channel.send(cards.at(-1));
  await g.run();
  assert.equal(g.messages.length, 1);
});

function forumFixture({ build: customBuild, archivedThreads = [] } = {}) {
  const { ChannelType } = require('discord.js');
  const f = fixture({ build: customBuild });
  const activeThreads = [];
  let failThreadCreateOnce = false;

  const makeThread = (id, name, appliedTags, starterPayload, ownerId = 'bot') => {
    const starter = {
      id: `${id}-starter`,
      author: { id: ownerId },
      content: starterPayload.content || '',
      createdTimestamp: Date.now(),
      embeds: (starterPayload.embeds || []).map((data) => ({ toJSON: () => data })),
      components: (starterPayload.components || []).map((data) => ({ toJSON: () => structuredClone({ ...data, id: 99 }) })),
    };
    const replies = [starter];
    return {
      id,
      name,
      appliedTags,
      ownerId,
      url: `https://discord.com/channels/g/${id}`,
      client: { user: { id: 'bot' } },
      replies,
      async fetchStarterMessage() { return starter; },
      messages: {
        async fetch() {
          const map = new Map(replies.map((m, i) => [String(i), m]));
          map.last = () => replies.at(-1);
          return map;
        },
      },
      async send(payload) {
        replies.push({
          id: `${id}-${replies.length}`,
          author: { id: 'bot' },
          content: payload.content || '',
          createdTimestamp: Date.now(),
          embeds: (payload.embeds || []).map((data) => ({ toJSON: () => data })),
          components: (payload.components || []).map((data) => ({ toJSON: () => structuredClone({ ...data, id: 99 }) })),
        });
      },
    };
  };

  const forumChannel = {
    id: 'forum-1',
    type: ChannelType.GuildForum,
    client: { user: { id: 'bot' } },
    availableTags: [{ id: 'tag-lol', name: 'LoL' }],
    threads: {
      async fetchActive() {
        return { threads: new Map(activeThreads.map((t) => [t.id, t])) };
      },
      async fetchArchived() {
        return { threads: new Map(archivedThreads.map((t) => [t.id, t])), hasMore: false };
      },
      async create({ name, appliedTags, message }) {
        if (failThreadCreateOnce) {
          failThreadCreateOnce = false;
          const err = new Error('Invalid Form Body');
          err.status = 400;
          err.code = 50035;
          throw err;
        }
        const thread = makeThread(`thread-${activeThreads.length + 1}`, name, appliedTags, message);
        activeThreads.push(thread);
        return thread;
      },
    },
  };

  return {
    ...f,
    forumChannel,
    activeThreads,
    archivedThreads,
    makeThread,
    failBannerOnce: () => { failThreadCreateOnce = true; },
    runForum: (url = 'https://example.com/patch', opts = { postTitle: '26.23 패치', tagNames: ['LoL'] }) =>
      f.service.deliverPatch('lol', forumChannel, url, f.build, opts),
  };
}

test('포럼 채널: 첫 카드로 게시물을 생성하고 이어지는 카드는 같은 스레드에 전송하며 재실행 시 중복 생성하지 않는다', async () => {
  const { patchPayloads } = require('../src/services/patchLayout');
  const patch = { title: '리그 오브 레전드 26.23 패치 노트', url: 'https://example.com/patch' };
  const fields = [
    { name: '챔피언 상향', value: '• **아리** — 증가' },
    ...Array.from({ length: 20 }, (_, i) => ({ name: '챔피언 상향 (계속)', value: `• **항목${i}** — 증가` })),
  ];
  const cards = patchPayloads({ title: patch.title, url: patch.url, color: 1, fields, footer: { text: 'f' } }, patch, {});
  assert.ok(cards.length >= 2);

  const f = forumFixture({ build: async () => JSON.parse(JSON.stringify(cards)) });
  await f.runForum();
  await f.runForum('https://example.com/patch/');

  assert.equal(f.activeThreads.length, 1, '게시물은 1개만 생성');
  assert.equal(f.activeThreads[0].name, '26.23 패치');
  assert.deepEqual(f.activeThreads[0].appliedTags, ['tag-lol']);
  assert.equal(f.activeThreads[0].replies.length, cards.length, '시작 메시지 + 후속 카드 전부 전송');
});

test('포럼 채널: 게시물 생성 직후 DB 저장 실패해도 재시도 시 새 게시물을 중복 생성하지 않고 나머지 카드를 이어 보낸다', async () => {
  const { patchPayloads } = require('../src/services/patchLayout');
  const patch = { title: '26.23 패치', url: 'https://example.com/patch' };
  const fields = [
    { name: '챔피언 상향', value: '• **아리** — 증가' },
    ...Array.from({ length: 20 }, (_, i) => ({ name: '챔피언 상향 (계속)', value: `• **항목${i}** — 증가` })),
  ];
  const cards = patchPayloads({ title: patch.title, url: patch.url, color: 1, fields, footer: { text: 'f' } }, patch, {});

  const f = forumFixture({ build: async () => JSON.parse(JSON.stringify(cards)) });
  f.setFailSave();
  await assert.rejects(f.runForum(), /DB write/);
  assert.equal(f.activeThreads.length, 1);

  await f.runForum();
  assert.equal(f.activeThreads.length, 1, '재시도 시 중복 포럼 게시물을 만들지 않음');
  assert.equal(f.activeThreads[0].replies.length, cards.length);
});

test('포럼 채널: 보관(archived) 게시물에 이미 같은 패치 URL이 있으면 새로 올리지 않는다', async () => {
  const { patchPayloads } = require('../src/services/patchLayout');
  const patch = { title: '26.23 패치', url: 'https://example.com/patch' };
  const [card] = patchPayloads({ title: patch.title, url: patch.url, color: 1, fields: [{ name: '패치 요약', value: '요약' }], footer: { text: 'f' } }, patch, {});

  const f = forumFixture({ build: async () => JSON.parse(JSON.stringify([card])) });
  f.archivedThreads.push(f.makeThread('old-thread', '26.23 패치', ['tag-lol'], card));
  await f.runForum();
  assert.equal(f.activeThreads.length, 0);
});

test('포럼 채널: 배너 400/50035 실패 시 배너만 빼고 포럼 게시물을 재시도한다', async () => {
  const { patchPayloads } = require('../src/services/patchLayout');
  const { nodes } = require('./helpers/v2');
  const patch = { title: '26.23 패치', url: 'https://example.com/patch', image: 'https://cmsassets.rgpub.io/bad.jpg' };
  const [card] = patchPayloads({ title: patch.title, url: patch.url, color: 1, fields: [{ name: '패치 요약', value: '요약' }], footer: { text: 'f' } }, patch, {});
  assert.ok(nodes(card).some((n) => n.type === 12));

  const f = forumFixture({ build: async () => JSON.parse(JSON.stringify([card])) });
  f.failBannerOnce();
  await f.runForum();
  assert.equal(f.activeThreads.length, 1);
  const starter = await f.activeThreads[0].fetchStarterMessage();
  assert.ok(!nodes({ components: starter.components }).some((n) => n.type === 12), '폴백 게시물에는 MediaGallery가 없다');
});
