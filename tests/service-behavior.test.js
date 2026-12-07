'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { PermissionFlagsBits, MessageFlags } = require('discord.js');

const { loadWithMocks } = require('./helpers/load-with-mocks');

const ROOT = path.resolve(__dirname, '..');
const servicePath = (name) => path.join(ROOT, 'src', 'services', name);

test('XP 지급은 메시지 수와 XP를 갱신하고 레벨업을 판정한다', async (t) => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (/SELECT \* FROM levels/.test(sql)) {
        return { rows: [{ xp: 90, level: 0, last_xp_time: 0, message_count: 3 }] };
      }
      return { rows: [] };
    },
  };
  t.mock.method(Date, 'now', () => 120000);
  t.mock.method(Math, 'random', () => 0);
  const { addXp } = loadWithMocks(servicePath('levelService.js'), { '../db': { pool } });

  const result = await addXp('g1', 'u1');

  assert.equal(result.xpGain, 15);
  assert.equal(result.newLevel, 1);
  assert.equal(result.leveledUp, true);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3].values, ['g1', 'u1', 105, 1, 120000]);
});

test('XP cooldown 중에는 메시지 수만 증가한다', async (t) => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (/SELECT \* FROM levels/.test(sql)) {
        return { rows: [{ xp: 500, level: 2, last_xp_time: 90000, message_count: 3 }] };
      }
      return { rows: [] };
    },
  };
  t.mock.method(Date, 'now', () => 120000);
  const { addXp } = loadWithMocks(servicePath('levelService.js'), { '../db': { pool } });

  const result = await addXp('g1', 'u1');

  assert.equal(result.leveledUp, false);
  assert.equal(calls.length, 3);
  assert.match(calls[2].sql, /message_count = message_count \+ 1/);
});

test('칭호 적용은 기존 칭호를 교체하고 Discord 32자 제한을 지킨다', async () => {
  let nickname;
  const member = {
    nickname: '[기존] 매우긴사용자이름입니다매우긴사용자이름입니다',
    user: { displayName: 'fallback' },
    async setNickname(value) { nickname = value; return value; },
  };
  const { applyTitle } = loadWithMocks(servicePath('titleService.js'), {
    '../db': { pool: { query: async () => ({ rows: [] }) } },
  });

  await applyTitle(member, '새칭호');
  assert.ok(nickname.startsWith('[새칭호] '));
  assert.ok(nickname.length <= 32);
  assert.equal(nickname.includes('[기존]'), false);
});

test('환영 카드는 사용자·서버 template 변수를 치환하고 멘션 알림을 보내지 않는다', () => {
  const { welcomeMessage } = loadWithMocks(servicePath('welcomeService.js'), {
    '../db': { pool: { query: async () => ({ rows: [] }) } },
  });
  const member = {
    toString: () => '<@u1>',
    displayName: '동제',
    user: {
      username: 'dongj',
      displayAvatarURL: () => 'https://example.test/avatar.png',
    },
    guild: { name: '테스트 서버', memberCount: 42 },
  };
  const payload = welcomeMessage(member, {
    message: '{{user}} / {{username}} / {{server}} / {{memberCount}}',
  });
  const json = JSON.stringify(payload.components.map((c) => c.toJSON()));

  assert.equal(payload.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.match(json, /<@u1> \/ 동제 \/ 테스트 서버 \/ 42/);
  assert.match(json, /42번째 멤버/);
  assert.match(json, /avatar\.png/);
});

test('예전 환영 메시지의 게임 선택 메뉴는 역할을 건드리지 않고 폐지 안내만 한다', async () => {
  const { handleRetiredGameSelect } = loadWithMocks(servicePath('welcomeService.js'), {
    '../db': { pool: { query: async () => ({ rows: [] }) } },
  });
  let reply;
  const interaction = {
    values: ['1462734611527499838'],
    member: { roles: { async add() { throw new Error('역할 변경 금지'); }, async remove() { throw new Error('역할 변경 금지'); } } },
    async reply(value) { reply = value; },
  };

  await handleRetiredGameSelect(interaction);
  assert.equal(reply.ephemeral, true);
  assert.match(reply.content, /더 이상 쓰지 않아요/);
});

test('투표는 등록, 변경, 같은 항목 재클릭 취소를 처리한다', async () => {
  const { registerVote, handleVoteButton, getVoteResults, activeVotes } = require('../src/services/voteService');
  const messageId = `vote-${Date.now()}`;
  registerVote(messageId, ['A', 'B'], null);

  const replies = [];
  const interaction = {
    message: { id: messageId },
    customId: 'vote_0',
    user: { id: 'u1' },
    async reply(value) { replies.push(value); },
  };

  await handleVoteButton(interaction);
  assert.deepEqual(getVoteResults(messageId), { A: 1, B: 0 });
  interaction.customId = 'vote_1';
  await handleVoteButton(interaction);
  assert.deepEqual(getVoteResults(messageId), { A: 0, B: 1 });
  await handleVoteButton(interaction);
  assert.deepEqual(getVoteResults(messageId), { A: 0, B: 0 });
  assert.match(replies[2].content, /취소/);
  activeVotes.delete(messageId);
});

test('임시 음성방 staff 판정은 owner와 관리 권한만 허용한다', () => {
  const { isStaff } = require('../src/services/tempVoiceService');
  const makeMember = (id, ownerId, permissions) => ({
    id,
    guild: { ownerId },
    permissions: { has: (permission) => permissions.includes(permission) },
  });

  assert.equal(isStaff(makeMember('owner', 'owner', [])), true);
  assert.equal(isStaff(makeMember('admin', 'owner', [PermissionFlagsBits.ManageGuild])), true);
  assert.equal(isStaff(makeMember('member', 'owner', [PermissionFlagsBits.MoveMembers])), false);
});

test('custom emoji 메시지는 원본을 지우고 CDN image embed로 대체한다', async () => {
  const { handleEmojiEnlarge } = require('../src/events/emojiEnlarger');
  let deleted = false;
  let sent;
  const message = {
    content: '<a:dance:123456789012345678>',
    author: {
      bot: false,
      username: 'tester',
      displayAvatarURL: () => 'https://example.test/avatar.png',
    },
    member: { displayName: '테스터', displayColor: 0x123456 },
    stickers: { size: 0 },
    async delete() { deleted = true; },
    channel: { async send(value) { sent = value; } },
  };

  await handleEmojiEnlarge(message);
  assert.equal(deleted, true);
  assert.equal(
    sent.embeds[0].toJSON().image.url,
    'https://cdn.discordapp.com/emojis/123456789012345678.gif?size=256'
  );
});

