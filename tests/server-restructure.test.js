'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  Collection,
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
} = require('discord.js');

const {
  mergeOverwrites,
  handleVoiceStateUpdate,
  activeTempChannels,
  TRIGGER_NAME,
} = require('../src/services/tempVoiceService');
const {
  createRoom,
  adoptChannel,
  inviteToRoom,
  removeFromRoom,
  isPrivateRoom,
  listPrivateRooms,
  invitedMemberIds,
} = require('../src/services/privateRoomService');
const { LEADER_ROLE_NAME } = require('../src/constants/serverLayout');

const VIEW = PermissionFlagsBits.ViewChannel;
const bits = (v) => new PermissionsBitField(v ?? 0n).bitfield;

const {
  makeGuild, makeOverwriteManager, canView, roomChannels, seesRoom, buildServer,
} = require('./helpers/fake-guild');

test('사용자 시나리오: 각자 초대된 방만 보이고 나머지는 존재도 안 보인다', async () => {
  const { guild, rooms, general, disney } = await buildServer();
  const { game, school, aram, kasRoom } = rooms;
  const secret = disney;

  const expected = {
    me:      { game: 1, school: 1, aram: 1, kasRoom: 1, secret: 1 },
    aramOnly:     { game: 0, school: 0, aram: 1, kasRoom: 0, secret: 0 },
    aram2:    { game: 0, school: 0, aram: 1, kasRoom: 0, secret: 0 },
    inner1:    { game: 0, school: 1, aram: 0, kasRoom: 1, secret: 0 },
    inner2:     { game: 0, school: 1, aram: 0, kasRoom: 1, secret: 0 },
    inner3:    { game: 0, school: 1, aram: 0, kasRoom: 1, secret: 0 },
    gameSchool:    { game: 1, school: 1, aram: 0, kasRoom: 0, secret: 0 },
    gamer1:  { game: 1, school: 0, aram: 0, kasRoom: 0, secret: 0 },
    // 관리자 권한이라 디스코드 규칙상 전부 보인다 (사용자가 알고 수락한 부분)
    secretFriend: { game: 1, school: 1, aram: 1, kasRoom: 1, secret: 1 },
  };
  const all = { game, school, aram, kasRoom, secret };
  for (const [who, row] of Object.entries(expected)) {
    for (const [key, want] of Object.entries(row)) {
      assert.equal(seesRoom(guild, who, all[key]), Boolean(want), `${who} → ${key}`);
    }
    assert.equal(canView(guild, who, general), true, `${who}: 공용 채팅은 전원`);
  }
  assert.equal(listPrivateRooms(guild).length, 4, '비밀채널는 방이 아니라 채널');
});

test('기존 비공개방 채널은 대화 기록(같은 채널)을 유지한 채 단톡방이 되고 멤버가 그대로 옮겨진다', async () => {
  const { guild, rooms, kas, disney } = await buildServer();
  assert.equal(kas.parentId, rooms.kasRoom.id, '비공개방 채널 자체가 새 카테고리로 이동');
  assert.equal(kas.name, '비공개방');
  assert.deepEqual(invitedMemberIds(rooms.kasRoom, 'bot').sort(), ['inner1', 'inner2', 'inner3']);
  assert.ok(isPrivateRoom(guild, rooms.kasRoom));
});

test('역할로 보던 방을 가져오면 역할 멤버가 개별 초대로 바뀐다', async () => {
  const guild = makeGuild();
  const bot = guild.addMember('bot', { bot: true });
  guild.members.me = bot;
  const role = await guild.roles.create({ name: '림버스' });
  guild.addMember('a', { roleIds: [role.id] });
  guild.addMember('b');
  const cat = await guild.channels.create({
    name: '림버스', type: ChannelType.GuildCategory,
    permissionOverwrites: [{ id: 'guild', deny: [VIEW] }, { id: role.id, allow: [VIEW] }],
  });
  await guild.channels.create({ name: '채팅', type: ChannelType.GuildText, parent: cat.id, permissionOverwrites: [{ id: 'guild', deny: [VIEW] }, { id: role.id, allow: [VIEW] }] });

  const r = await adoptChannel(guild, cat, { botMember: bot, reason: 't' });
  assert.deepEqual(r.invitedIds, ['a']);
  assert.deepEqual(r.fromRoles, ['림버스']);
  assert.equal(r.category.permissionOverwrites.cache.has(role.id), false, '역할 overwrite 제거');
  assert.equal(seesRoom(guild, 'a', cat), true);
  assert.equal(seesRoom(guild, 'b', cat), false);
});

test('전원 공개 채널을 가져오면 아무도 자동 초대하지 않는다', async () => {
  const guild = makeGuild();
  const bot = guild.addMember('bot', { bot: true });
  guild.members.me = bot;
  guild.addMember('x');
  const ch = await guild.channels.create({ name: '잡담', type: ChannelType.GuildText });
  const r = await adoptChannel(guild, ch, { botMember: bot, reason: 't' });
  assert.equal(r.wasPublic, true);
  assert.deepEqual(r.invitedIds, []);
  assert.equal(canView(guild, 'x', ch), false);
});

test('게임방 임시 음성방은 초대된 사람만 보이고, 나중 초대·내보내기도 임시 방까지 반영된다', async () => {
  const { guild, rooms } = await buildServer();
  const { game } = rooms;
  const trigger = guild.channels.cache.find((c) => c.parentId === game.id && c.name === TRIGGER_NAME);
  const gamer = guild.members.cache.get('gamer1');

  await handleVoiceStateUpdate(
    { member: gamer, channel: null, channelId: null, serverMute: false, serverDeaf: false },
    { member: gamer, channel: trigger, channelId: trigger.id, guild, serverMute: false, serverDeaf: false }
  );
  const temp = gamer.voice.channel;
  assert.ok(temp && temp.parentId === game.id, '임시 방 생성 후 이동');
  assert.equal(canView(guild, 'gamer1', temp), true);
  assert.equal(canView(guild, 'aramOnly', temp), false, '초대 안 된 사람에겐 임시 방도 안 보임');
  const leader = guild.roles.cache.find((r) => r.name === LEADER_ROLE_NAME);
  const leaderOw = temp.permissionOverwrites.cache.get(leader.id);
  assert.ok(leaderOw.allow & PermissionFlagsBits.MuteMembers);
  assert.equal(leaderOw.allow & VIEW, 0n, '방장 역할만으로는 방이 보이면 안 됨');

  await inviteToRoom(guild, game, [guild.members.cache.get('aramOnly')], 't');
  assert.equal(canView(guild, 'aramOnly', temp), true, '초대하면 기존 임시 방도 보임');

  const { disconnected } = await removeFromRoom(guild, game, gamer.id, gamer, 't');
  assert.equal(disconnected, true, '음성 연결 끊김');
  assert.equal(seesRoom(guild, 'gamer1', game), false);
  activeTempChannels.delete(temp.id);
});

test('이미 초대된 사람은 다시 초대해도 건너뛴다', async () => {
  const { guild, rooms } = await buildServer();
  const { added, skipped } = await inviteToRoom(
    guild, rooms.aram, ['aramOnly', 'gameSchool'].map((id) => guild.members.cache.get(id)), 't'
  );
  assert.deepEqual(added.map((m) => m.id), ['gameSchool']);
  assert.deepEqual(skipped.map((m) => m.id), ['aramOnly']);
});

test('카테고리 권한 위에 추가 권한을 얹을 때 숨김은 유지되고 같은 대상은 합쳐진다', () => {
  const parent = { permissionOverwrites: makeOverwriteManager([
    { id: 'everyone', deny: [VIEW] },
    { id: 'roleA', allow: [VIEW], deny: [PermissionFlagsBits.Speak] },
  ]) };
  const merged = new Map(mergeOverwrites(parent, [
    { id: 'roleA', allow: [PermissionFlagsBits.Speak] },
    { id: 'user1', type: OverwriteType.Member, allow: [PermissionFlagsBits.Connect] },
  ]).map((o) => [o.id, o]));
  assert.equal(merged.get('everyone').deny & VIEW, VIEW);
  assert.equal(merged.get('roleA').allow & PermissionFlagsBits.Speak, PermissionFlagsBits.Speak);
  assert.equal(merged.get('roleA').deny & PermissionFlagsBits.Speak, 0n);
  assert.equal(merged.get('user1').type, OverwriteType.Member);
});

test('미리보기 스크립트는 공용·게임방을 전원 공개하고, 친구 대역 역할마다 초대된 단톡방만 열어준다', async () => {
  const { buildPreview, loadLayout, EXAMPLE_LAYOUT, PUBLIC, PUBLIC_GAME } = require('../scripts/preview-server');
  const layout = loadLayout(EXAMPLE_LAYOUT);
  const { rooms: ROOMS, privateChannels: PRIVATE_CHANNELS, personas: PERSONAS } = layout;
  const guild = makeGuild();
  const bot = guild.addMember('bot', { bot: true });
  guild.members.me = bot;

  const log = await buildPreview(guild, bot, layout);
  assert.ok(log.length > 0);

  const byName = (n) => guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === n);
  for (const p of PERSONAS) {
    const role = guild.roles.cache.find((r) => r.name === p.name);
    guild.addMember(`as:${p.name}`, { roleIds: [role.id], admin: Boolean(p.admin) });
    for (const r of ROOMS) {
      const want = Boolean(p.admin) || p.rooms.includes(r.key);
      assert.equal(seesRoom(guild, `as:${p.name}`, byName(r.name)), want, `${p.name} → ${r.name}`);
    }
    for (const pc of PRIVATE_CHANNELS) {
      const ch = guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === pc.name);
      assert.equal(ch.parentId, byName(PUBLIC.name).id, '비밀채널는 공용 카테고리 안 채널');
      const want = Boolean(p.admin) || (p.channels ?? []).includes(pc.key);
      assert.equal(canView(guild, `as:${p.name}`, ch), want, `${p.name} → ${pc.name}`);
    }
    assert.equal(canView(guild, `as:${p.name}`, byName(PUBLIC.name)), true);
    assert.equal(seesRoom(guild, `as:${p.name}`, byName(PUBLIC_GAME.name)), true, `${p.name} → 공개 게임방`);
  }
  const emoji = /\p{Extended_Pictographic}/u;
  for (const c of guild.channels.cache.values()) {
    if (c.name === TRIGGER_NAME) continue;
    assert.doesNotMatch(c.name, emoji, `이모지 없는 이름: ${c.name}`);
  }

  const pub = byName(PUBLIC.name);
  const broadcastCh = guild.channels.cache.find((c) => c.parentId === pub.id && c.name === '방송알림');
  assert.ok(broadcastCh, '공용 카테고리에 방송알림 채널이 생성된다');
  assert.equal(
    (broadcastCh.permissionOverwrites.cache.get(guild.roles.everyone.id)?.deny ?? 0n) & PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.SendMessages,
    '방송알림 채널은 읽기 전용'
  );

  assert.deepEqual(await buildPreview(guild, bot, layout), [], '재실행은 아무것도 안 만든다');
});
