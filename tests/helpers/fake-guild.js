'use strict';

// 디스코드 권한 계산을 흉내 내는 가짜 길드 + 실제 운영 시나리오 (이름은 가명)
const assert = require('node:assert/strict');
const { Collection, ChannelType, OverwriteType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { createRoom, adoptChannel, inviteToRoom } = require('../../src/services/privateRoomService');
const { LEADER_ROLE_NAME } = require('../../src/constants/serverLayout');

const VIEW = PermissionFlagsBits.ViewChannel;
const bits = (v) => new PermissionsBitField(v ?? 0n).bitfield;

function makeOverwriteManager(initial = []) {
  const cache = new Collection();
  const put = (o) =>
    cache.set(o.id, { id: o.id, type: o.type ?? OverwriteType.Role, allow: bits(o.allow), deny: bits(o.deny) });
  initial.forEach(put);
  return {
    cache,
    async set(list) { cache.clear(); list.forEach(put); },
    async edit(id, flags, opts = {}) {
      const prev = cache.get(id) ?? { id, type: opts.type ?? OverwriteType.Role, allow: 0n, deny: 0n };
      let { allow, deny } = prev;
      for (const [name, value] of Object.entries(flags)) {
        const f = PermissionFlagsBits[name];
        allow &= ~f; deny &= ~f;
        if (value === true) allow |= f;
        if (value === false) deny |= f;
      }
      cache.set(id, { ...prev, allow, deny });
    },
    async delete(id) { cache.delete(id); },
  };
}

function makeGuild() {
  let seq = 1000;
  const guild = { id: 'guild', ownerId: 'me' };
  const everyone = { id: 'guild', name: '@everyone', members: new Collection(), managed: false };
  const roles = new Collection([[everyone.id, everyone]]);
  const members = new Collection();
  const channels = new Collection();

  guild.roles = {
    cache: roles,
    everyone,
    async create(opts) {
      const role = {
        id: opts.id ?? `r${seq++}`, name: opts.name, members: new Collection(), managed: false,
        async delete() { roles.delete(this.id); for (const m of members.values()) m.roleIds = m.roleIds.filter((r) => r !== this.id); },
      };
      roles.set(role.id, role);
      return role;
    },
  };
  guild.members = {
    cache: members,
    me: null,
    async fetch(id) { return id ? members.get(id) ?? null : members; },
  };
  guild.channels = {
    cache: channels,
    async create(opts) {
      const ch = {
        id: `c${seq++}`,
        name: opts.name,
        type: opts.type,
        parentId: opts.parent ?? null,
        position: seq,
        permissionOverwrites: makeOverwriteManager(opts.permissionOverwrites ?? []),
        members: new Collection(),
        guild,
        get parent() { return channels.get(this.parentId) ?? null; },
        async setParent(id) { this.parentId = id; },
        async setName(n) { this.name = n; },
      };
      channels.set(ch.id, ch);
      return ch;
    },
  };

  guild.addMember = (id, { admin = false, bot = false, roleIds = [] } = {}) => {
    const m = {
      id,
      displayName: id,
      user: { bot, tag: `${id}#0001` },
      permissions: { has: (p) => admin && p === PermissionFlagsBits.Administrator },
      voice: {
        channel: null,
        get channelId() { return this.channel?.id ?? null; },
        async setChannel(ch) { m.voice.channel?.members.delete(id); m.voice.channel = ch; ch?.members.set(id, m); },
        async disconnect() { m.voice.channel?.members.delete(id); m.voice.channel = null; },
      },
      roleIds,
    };
    members.set(id, m);
    for (const rid of roleIds) roles.get(rid).members.set(id, m);
    return m;
  };
  return guild;
}

/** 디스코드 채널 권한 계산 (한 권한 비트): 서버장/관리자 → 항상, 그 외 everyone → 역할 → 개인 순 */
function canDo(guild, memberId, channel, flag) {
  const m = guild.members.cache.get(memberId);
  if (memberId === guild.ownerId || m.permissions.has(PermissionFlagsBits.Administrator)) return true;
  let ok = true; // 서버 기본 권한은 허용
  const ows = channel.permissionOverwrites.cache;
  const ev = ows.get(guild.roles.everyone.id);
  if (ev) {
    if (ev.deny & flag) ok = false;
    if (ev.allow & flag) ok = true;
  }
  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const rid of m.roleIds) {
    const o = ows.get(rid);
    if (o) { roleAllow |= o.allow; roleDeny |= o.deny; }
  }
  if (roleDeny & flag) ok = false;
  if (roleAllow & flag) ok = true;
  const own = ows.get(memberId);
  if (own) {
    if (own.deny & flag) ok = false;
    if (own.allow & flag) ok = true;
  }
  return ok;
}

const canView = (guild, memberId, channel) => canDo(guild, memberId, channel, VIEW);
// 실제 입장은 채널이 보이고 Connect 도 허용돼야 한다
const canConnect = (guild, memberId, channel) =>
  canView(guild, memberId, channel) && canDo(guild, memberId, channel, PermissionFlagsBits.Connect);

function roomChannels(guild, category) {
  return [category, ...guild.channels.cache.filter((c) => c.parentId === category.id).values()];
}

function seesRoom(guild, memberId, category) {
  const results = roomChannels(guild, category).map((c) => canView(guild, memberId, c));
  assert.ok(results.every((v) => v === results[0]), `${memberId}: ${category.name} 안 채널마다 보이는 게 다름`);
  return results[0];
}

// ── 시나리오: 실제 서버 구성 ─────────────────────────────────────────
async function buildServer() {
  const guild = makeGuild();
  const lolRole = await guild.roles.create({ name: 'LOL' });
  const bot = guild.addMember('bot', { bot: true });
  guild.members.me = bot;
  guild.addMember('me');
  guild.addMember('secretFriend', { admin: true });
  guild.addMember('aramOnly');
  guild.addMember('aram2');
  for (const id of ['inner1', 'inner2', 'inner3']) guild.addMember(id);
  guild.addMember('gameSchool', { roleIds: [lolRole.id] });
  guild.addMember('gamer1', { roleIds: [lolRole.id] });

  // 기존 방: 공개 카테고리 아래 비공개 '비공개방' 채널, 둘만 쓰던 '비밀채널' 채널
  const oldCat = await guild.channels.create({ name: '일반', type: ChannelType.GuildCategory });
  const kas = await guild.channels.create({
    name: '비공개방', type: ChannelType.GuildText, parent: oldCat.id,
    permissionOverwrites: [
      { id: 'guild', deny: [VIEW] },
      ...['inner1', 'inner2', 'inner3'].map((id) => ({ id, type: OverwriteType.Member, allow: [VIEW] })),
    ],
  });
  const disney = await guild.channels.create({
    name: '비밀채널', type: ChannelType.GuildText, parent: oldCat.id,
    permissionOverwrites: [
      { id: 'guild', deny: [VIEW] },
      { id: 'secretFriend', type: OverwriteType.Member, allow: [VIEW] },
    ],
  });
  const general = await guild.channels.create({ name: '자유채팅', type: ChannelType.GuildText, parent: oldCat.id });
  await guild.roles.create({ name: LEADER_ROLE_NAME });

  const opts = { botMember: bot, reason: 'test' };
  const game = await createRoom(guild, { name: '게임방', withTrigger: true, ...opts });
  await inviteToRoom(guild, game, [...lolRole.members.values()], 'test');
  const school = await createRoom(guild, { name: '방A', ...opts });
  await inviteToRoom(guild, school, ['inner1', 'inner2', 'inner3', 'gameSchool'].map((id) => guild.members.cache.get(id)), 'test');
  const aram = await createRoom(guild, { name: '방B', ...opts });
  await inviteToRoom(guild, aram, ['aramOnly', 'aram2'].map((id) => guild.members.cache.get(id)), 'test');
  const kasRoom = (await adoptChannel(guild, kas, { ...opts })).category;
  // 비밀채널는 방 없이 채널 그대로 둔다

  return { guild, rooms: { game, school, aram, kasRoom }, kas, disney, general };
}

module.exports = { makeGuild, makeOverwriteManager, canDo, canView, canConnect, roomChannels, seesRoom, buildServer, VIEW };
