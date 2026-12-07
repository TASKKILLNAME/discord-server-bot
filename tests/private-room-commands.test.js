'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType, OverwriteType, InteractionContextType, PermissionFlagsBits } = require('discord.js');

const { makeGuild, canView, canConnect, seesRoom, buildServer, VIEW } = require('./helpers/fake-guild');
const privateRoom = require('../src/commands/privateRoom');
const voice = require('../src/commands/voice');
const { isPrivateRoom, invitedMemberIds, inviteToRoom } = require('../src/services/privateRoomService');
const { handleVoiceStateUpdate, activeTempChannels, TRIGGER_NAME } = require('../src/services/tempVoiceService');
const { LEGACY_GAME_ROLE_IDS, LEADER_ROLE_NAME } = require('../src/constants/serverLayout');

/** 슬래시 명령 interaction 흉내. 마지막 응답 내용을 reply 에 모은다. */
function makeInteraction(guild, { userId = guild?.ownerId ?? 'me', sub, channels = {}, strings = {}, booleans = {}, users = {}, roles = {}, member } = {}) {
  const replies = [];
  const record = (v) => { replies.push(typeof v === 'string' ? { content: v } : v); };
  return {
    replies,
    guild,
    user: { id: userId },
    member: member ?? guild?.members.cache.get(userId),
    deferred: false,
    options: {
      getSubcommand: () => sub,
      getChannel: (n) => channels[n] ?? null,
      getString: (n) => strings[n] ?? null,
      getBoolean: (n) => booleans[n] ?? null,
      getInteger: () => null,
      getUser: (n) => users[n] ?? null,
      getRole: (n) => roles[n] ?? null,
    },
    async deferReply() { this.deferred = true; },
    async reply(v) { record(v); },
    async editReply(v) { record(v); },
    get last() {
      const r = replies.at(-1);
      return r?.content ?? r?.embeds?.map((e) => JSON.stringify(e.toJSON())).join('\n') ?? '';
    },
  };
}

async function run(guild, opts) {
  const i = makeInteraction(guild, opts);
  await privateRoom.execute(i);
  return i;
}

/** 예전 실서버처럼 '@everyone 숨김 + LOL 역할 허용' 게임 카테고리 */
async function makeLegacyGameCategory() {
  const guild = makeGuild();
  const bot = guild.addMember('bot', { bot: true });
  guild.members.me = bot;
  guild.addMember('me');
  const lol = await guild.roles.create({ id: LEGACY_GAME_ROLE_IDS[0], name: 'LOL' });
  guild.addMember('p1', { roleIds: [lol.id] });
  guild.addMember('p2', { roleIds: [lol.id] });
  guild.addMember('outsider');
  const gated = [{ id: 'guild', deny: [VIEW] }, { id: lol.id, allow: [VIEW] }];
  const cat = await guild.channels.create({ name: 'LOL', type: ChannelType.GuildCategory, permissionOverwrites: gated });
  await guild.channels.create({ name: '롤-채팅', type: ChannelType.GuildText, parent: cat.id, permissionOverwrites: gated });
  await guild.channels.create({ name: '롤 음성', type: ChannelType.GuildVoice, parent: cat.id, permissionOverwrites: gated });
  return { guild, lol, cat };
}

test('/단톡방 은 서버 안에서만 등록되고, DM 호출도 예외 없이 거절한다', async () => {
  assert.deepEqual(privateRoom.data.toJSON().contexts, [InteractionContextType.Guild]);
  const i = makeInteraction(null, { sub: '현황' });
  await privateRoom.execute(i);
  assert.match(i.last, /서버 안에서만/);
});

test('/단톡방 은 서버장이 아니면 거절한다', async () => {
  const { guild } = await buildServer();
  const i = await run(guild, { userId: 'secretFriend', sub: '현황' });
  assert.match(i.last, /서버장만/);
});

test('역할로 보던 예전 게임 카테고리는 단톡방이 아니며, 가져오기로 전환된 뒤 예전 역할을 지워도 멤버가 그대로 본다', async () => {
  const { guild, lol, cat } = await makeLegacyGameCategory();
  assert.equal(isPrivateRoom(guild, cat), false, '역할 허용이 남은 카테고리는 단톡방 아님');

  // 전환 전에는 역할 정리가 거절된다 (지우면 p1, p2 가 접근을 잃음)
  let i = await run(guild, { sub: '예전역할정리', booleans: { 확인: true } });
  assert.match(i.last, /아직 예전 역할로 보는 채널/);
  assert.ok(guild.roles.cache.has(lol.id), '역할 유지');

  // 단톡방 명령은 아직 이 카테고리를 단톡방으로 취급하지 않는다
  i = await run(guild, { sub: '초대', channels: { 방: cat }, users: { 유저: { id: 'outsider' } } });
  assert.match(i.last, /아직 단톡방이 아니에요/);

  i = await run(guild, { sub: '가져오기', channels: { 채널: cat } });
  assert.match(i.last, /단톡방으로 바꿨어요/);
  assert.ok(isPrivateRoom(guild, cat));
  assert.deepEqual(invitedMemberIds(cat, 'bot').sort(), ['p1', 'p2']);

  i = await run(guild, { sub: '예전역할정리', booleans: { 확인: true } });
  assert.match(i.last, /삭제: LOL/);
  assert.equal(guild.roles.cache.has(lol.id), false);
  assert.equal(seesRoom(guild, 'p1', cat), true, '역할 삭제 후에도 보임');
  assert.equal(seesRoom(guild, 'p2', cat), true);
  assert.equal(seesRoom(guild, 'outsider', cat), false);
});

test('채널마다 보는 사람이 다른 카테고리는 가져오기를 거절하고 아무것도 바꾸지 않는다', async () => {
  const guild = makeGuild();
  const bot = guild.addMember('bot', { bot: true });
  guild.members.me = bot;
  guild.addMember('me');
  guild.addMember('a');
  guild.addMember('b');
  const pub = await guild.channels.create({ name: '공용', type: ChannelType.GuildCategory });
  const open = await guild.channels.create({ name: '자유채팅', type: ChannelType.GuildText, parent: pub.id });
  const secret = await guild.channels.create({
    name: '비밀채널', type: ChannelType.GuildText, parent: pub.id,
    permissionOverwrites: [{ id: 'guild', deny: [VIEW] }, { id: 'a', type: OverwriteType.Member, allow: [VIEW] }],
  });

  const i = await run(guild, { sub: '가져오기', channels: { 채널: pub } });
  assert.match(i.last, /채널마다 볼 수 있는 사람이 달라/);
  assert.match(i.last, /비밀채널/);
  assert.equal(canView(guild, 'b', open), true, '공개 채널 그대로');
  assert.equal(canView(guild, 'a', secret), true);
  assert.equal(canView(guild, 'b', secret), false, '비밀 채널 그대로');
  assert.equal(isPrivateRoom(guild, pub), false);
});

test('초대에서 @everyone 역할은 거절하고 아무 권한도 바꾸지 않는다', async () => {
  const { guild, rooms } = await buildServer();
  const before = rooms.aram.permissionOverwrites.cache.size;
  const i = await run(guild, { sub: '초대', channels: { 방: rooms.aram }, roles: { 역할: guild.roles.everyone } });
  assert.match(i.last, /@everyone/);
  assert.equal(rooms.aram.permissionOverwrites.cache.size, before);
  assert.equal(seesRoom(guild, 'gamer1', rooms.aram), false);
});

test('역할로 많은 사람을 초대해도 응답이 디스코드 2000자 제한을 넘지 않는다', async () => {
  const { guild, rooms } = await buildServer();
  const crowd = await guild.roles.create({ name: '대규모' });
  for (let n = 0; n < 150; n++) guild.addMember(`${'9'.repeat(18)}${String(n).padStart(3, '0')}`, { roleIds: [crowd.id] });

  const i = await run(guild, { sub: '초대', channels: { 방: rooms.school }, roles: { 역할: crowd } });
  assert.ok(i.last.length < 2000, `응답 길이 ${i.last.length}`);
  assert.match(i.last, /외 \d+명/);
  assert.equal(invitedMemberIds(rooms.school, 'bot').length, 4 + 150);
});

test('이미 서버를 나간 사람도 내보내기로 남은 권한을 지운다', async () => {
  const { guild, rooms } = await buildServer();
  guild.members.cache.delete('aram2'); // 서버를 나감 (overwrite 는 남아 있음)
  assert.ok(rooms.aram.permissionOverwrites.cache.has('aram2'));

  const i = await run(guild, { sub: '내보내기', channels: { 방: rooms.aram }, users: { 유저: { id: 'aram2' } } });
  assert.match(i.last, /내보냈어요/);
  for (const ch of [rooms.aram, ...guild.channels.cache.filter((c) => c.parentId === rooms.aram.id).values()]) {
    assert.equal(ch.permissionOverwrites.cache.has('aram2'), false, `${ch.name} 에 잔여 권한 없음`);
  }
});

// ── /방설정 (임시 음성방) × 단톡방 ─────────────────────────────────

async function tempRoomIn(guild, room, ownerId) {
  const trigger = guild.channels.cache.find((c) => c.parentId === room.id && c.name === TRIGGER_NAME);
  const owner = guild.members.cache.get(ownerId);
  await handleVoiceStateUpdate(
    { member: owner, channel: null, channelId: null, serverMute: false, serverDeaf: false },
    { member: owner, channel: trigger, channelId: trigger.id, guild, serverMute: false, serverDeaf: false }
  );
  return owner.voice.channel;
}

async function roomSetting(guild, ownerId, sub, users = {}) {
  const i = makeInteraction(guild, { userId: ownerId, sub, users });
  await voice.execute(i);
  return i;
}

test('단톡방 임시 방에서 /방설정 초대는 그 단톡방 멤버가 아닌 사람을 거절한다', async () => {
  const { guild, rooms } = await buildServer();
  const temp = await tempRoomIn(guild, rooms.game, 'gamer1');
  try {
    let i = await roomSetting(guild, 'gamer1', '초대', { 유저: { id: 'aramOnly', username: 'aramOnly' } });
    assert.match(i.last, /멤버가 아니라서/);
    assert.equal(canView(guild, 'aramOnly', temp), false, '외부인에게 임시 방 안 보임');
    assert.equal(seesRoom(guild, 'aramOnly', rooms.game), false, '외부인에게 단톡방 안 보임');

    i = await roomSetting(guild, 'gamer1', '초대', { 유저: { id: 'gameSchool', username: 'gameSchool' } });
    assert.match(i.last, /초대했어요/);
  } finally {
    activeTempChannels.delete(temp.id);
  }
});

test('단톡방 임시 방 /방설정 잠금은 단톡방 멤버·방장 역할도 막고, 공개하면 되돌리되 추방한 사람은 그대로 둔다', async () => {
  const { guild, rooms } = await buildServer();
  const leader = guild.roles.cache.find((r) => r.name === LEADER_ROLE_NAME);
  guild.addMember('leaderMember', { roleIds: [leader.id] });
  await inviteToRoom(guild, rooms.game, ['inner1', 'leaderMember'].map((id) => guild.members.cache.get(id)), 't');
  const temp = await tempRoomIn(guild, rooms.game, 'gamer1');
  try {
    assert.equal(canConnect(guild, 'inner1', temp), true, '잠금 전엔 입장 가능');
    assert.equal(canConnect(guild, 'gameSchool', temp), true);

    let i = await roomSetting(guild, 'gamer1', '잠금');
    assert.match(i.last, /잠겼어요/);
    assert.equal(canConnect(guild, 'inner1', temp), false, '단톡방 멤버도 잠금');
    assert.equal(canConnect(guild, 'leaderMember', temp), false, '방장 역할도 잠금');
    assert.equal(canConnect(guild, 'gamer1', temp), true, '방 주인은 가능');
    assert.equal(canView(guild, 'inner1', temp), true, '목록에선 계속 보임');

    // 잠긴 상태에서 초대한 사람은 들어올 수 있다
    await roomSetting(guild, 'gamer1', '초대', { 유저: { id: 'gameSchool', username: 'gameSchool' } });
    assert.equal(canConnect(guild, 'gameSchool', temp), true);

    // 추방한 사람은 공개 후에도 못 들어온다
    await roomSetting(guild, 'gamer1', '추방', { 유저: { id: 'inner1', username: 'inner1' } });

    i = await roomSetting(guild, 'gamer1', '공개');
    assert.match(i.last, /공개됐어요/);
    assert.equal(canConnect(guild, 'leaderMember', temp), true, '공개 후 복구');
    assert.equal(canConnect(guild, 'inner1', temp), false, '추방은 유지');
    assert.equal(canConnect(guild, 'aramOnly', temp), false, '외부인은 여전히 불가');
  } finally {
    activeTempChannels.delete(temp.id);
  }
});
