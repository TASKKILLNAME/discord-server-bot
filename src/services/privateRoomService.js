const { ChannelType, PermissionFlagsBits, PermissionsBitField, OverwriteType } = require('discord.js');
const { TRIGGER_NAME, mergeOverwrites } = require('./tempVoiceService');

// ============================================
// 💬 단톡방 (카톡 단톡방처럼 초대한 사람만 보이는 방)
// ============================================
// 방 = @everyone 에게 숨긴 카테고리. 초대는 사람 단위 overwrite 로 한다.
// 역할을 쓰지 않으므로 다른 사람 프로필에 어떤 방에 속했는지 드러나지 않는다.
// 카테고리 안 채널(임시 음성방 포함)은 매번 같은 overwrite 를 직접 맞춘다 —
// 디스코드는 동기화 상태가 한 번 깨진 채널에 카테고리 변경을 전파하지 않는다.

const MEMBER_ALLOW = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
  PermissionFlagsBits.Stream,
  PermissionFlagsBits.UseVAD,
];

// 봇이 숨김 카테고리 안에서 임시 방을 만들고 사람을 옮기려면 필요한 권한
const BOT_ALLOW = [
  ...MEMBER_ALLOW,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.MoveMembers,
  PermissionFlagsBits.MuteMembers,
  PermissionFlagsBits.DeafenMembers,
];

const VIEW = PermissionFlagsBits.ViewChannel;

function has(bitfield, flag) {
  return (new PermissionsBitField(bitfield).bitfield & flag) === flag;
}

function childrenOf(guild, category) {
  return [...guild.channels.cache.filter((c) => c.parentId === category.id).values()];
}

/**
 * 단톡방 = @everyone 에게 숨겨져 있고, 역할로 보게 해주는 overwrite 가 하나도 없는 카테고리.
 * 역할 허용이 남아 있으면(예전 게임 카테고리) 아직 단톡방이 아니다 — /단톡방 가져오기 로 전환해야
 * 역할 삭제 후에도 멤버가 접근을 잃지 않는다.
 */
function isPrivateRoom(guild, channel) {
  if (!channel || channel.type !== ChannelType.GuildCategory) return false;
  const everyoneId = guild.roles.everyone.id;
  const everyone = channel.permissionOverwrites.cache.get(everyoneId);
  if (!everyone || !has(everyone.deny, VIEW)) return false;
  return ![...channel.permissionOverwrites.cache.values()].some(
    (ow) => ow.type === OverwriteType.Role && ow.id !== everyoneId && has(ow.allow, VIEW)
  );
}

function listPrivateRooms(guild) {
  return [...guild.channels.cache.filter((c) => isPrivateRoom(guild, c)).values()];
}

/** 방에 직접 초대된 멤버 ID (봇 제외) */
function invitedMemberIds(category, botId) {
  return [...category.permissionOverwrites.cache.values()]
    .filter((ow) => ow.type === OverwriteType.Member && ow.id !== botId && has(ow.allow, VIEW))
    .map((ow) => ow.id);
}

/** 관리자 권한(또는 서버장)이라 초대와 상관없이 모든 방이 보이는 사람 */
function alwaysVisibleMembers(guild) {
  return [...guild.members.cache.values()].filter(
    (m) => !m.user?.bot && (m.id === guild.ownerId || m.permissions?.has(PermissionFlagsBits.Administrator))
  );
}

function baseOverwrites(guild, botMember, memberIds) {
  return [
    { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [VIEW] },
    { id: botMember.id, type: OverwriteType.Member, allow: BOT_ALLOW },
    ...memberIds.map((id) => ({ id, type: OverwriteType.Member, allow: MEMBER_ALLOW })),
  ];
}

/**
 * 새 단톡방을 만든다. 채팅 채널 + (선택) 음성 채널 + (선택) ➕ 방 만들기.
 */
async function createRoom(guild, { name, withVoice = true, withTrigger = false, botMember, reason }) {
  const category = await guild.channels.create({
    name,
    type: ChannelType.GuildCategory,
    permissionOverwrites: baseOverwrites(guild, botMember, []),
    reason,
  });

  const wanted = [{ name, type: ChannelType.GuildText }];
  if (withVoice) wanted.push({ name, type: ChannelType.GuildVoice }); // 음성 채널은 아이콘이 따로 붙으니 같은 이름
  if (withTrigger) wanted.push({ name: TRIGGER_NAME, type: ChannelType.GuildVoice });

  for (const ch of wanted) {
    await guild.channels.create({
      name: ch.name,
      type: ch.type,
      parent: category.id,
      permissionOverwrites: mergeOverwrites(category, []),
      reason,
    });
  }
  return category;
}

/**
 * 채널 하나를 지금 누가 볼 수 있는지 계산한다 (관리자/서버장 제외).
 * 디스코드 순서대로: @everyone → 역할 허용 → 개인 허용/거부.
 */
function accessOf(guild, channel, botId) {
  const everyoneId = guild.roles.everyone.id;
  const ows = [...channel.permissionOverwrites.cache.values()];
  const everyone = ows.find((ow) => ow.id === everyoneId);
  if (!everyone || !has(everyone.deny, VIEW)) return { public: true, ids: new Set(), roleNames: new Set() };

  const ids = new Set();
  const roleNames = new Set();
  for (const ow of ows) {
    if (ow.type !== OverwriteType.Role || ow.id === everyoneId || !has(ow.allow, VIEW)) continue;
    const role = guild.roles.cache.get(ow.id);
    if (!role || role.managed) continue;
    roleNames.add(role.name);
    for (const m of role.members.values()) if (!m.user?.bot) ids.add(m.id);
  }
  for (const ow of ows) {
    if (ow.type !== OverwriteType.Member || ow.id === botId) continue;
    if (has(ow.deny, VIEW)) ids.delete(ow.id);
    else if (has(ow.allow, VIEW)) ids.add(ow.id);
  }
  return { public: false, ids, roleNames };
}

function sameAccess(a, b) {
  if (a.public !== b.public) return false;
  if (a.ids.size !== b.ids.size) return false;
  for (const id of a.ids) if (!b.ids.has(id)) return false;
  return true;
}

/**
 * 기존 채널/카테고리를 단톡방으로 바꾼다. 대화 기록은 그대로 남는다.
 * 지금 그 방을 볼 수 있던 사람(직접 허용 + 허용된 역할의 멤버)을 그대로 초대 멤버로 옮긴다.
 * 원래 전원 공개 방이었다면 아무도 초대하지 않고 wasPublic 으로 알린다.
 *
 * 카테고리를 가져올 때 안의 채널마다 보는 사람이 다르면(공개·비공개 섞임, 채널별 멤버 다름)
 * 합치면 서로 못 보던 채널이 열리므로 바꾸지 않고 MIXED_ACCESS 에러를 낸다 — 채널 단위로 가져와야 한다.
 */
async function adoptChannel(guild, channel, { name, botMember, reason }) {
  const isCategory = channel.type === ChannelType.GuildCategory;
  const sources = isCategory ? [channel, ...childrenOf(guild, channel)] : [channel];
  const accesses = sources.map((src) => ({ src, access: accessOf(guild, src, botMember.id) }));

  const base = accesses[0].access;
  const differing = accesses.filter(({ access }) => !sameAccess(access, base));
  if (differing.length) {
    const err = new Error('카테고리 안 채널마다 볼 수 있는 사람이 달라요');
    err.code = 'MIXED_ACCESS';
    err.channels = differing.map(({ src }) => src.name);
    throw err;
  }

  const wasPublic = base.public;
  const memberIds = [...base.ids];
  const fromRoles = [...base.roleNames];
  const overwrites = baseOverwrites(guild, botMember, memberIds);

  let category = channel;
  if (!isCategory) {
    category = await guild.channels.create({
      name: name || channel.name,
      type: ChannelType.GuildCategory,
      permissionOverwrites: overwrites,
      reason,
    });
    await channel.setParent(category.id, { lockPermissions: false, reason });
  } else {
    if (name && name !== category.name) await category.setName(name, reason);
    await category.permissionOverwrites.set(overwrites, reason);
  }

  for (const child of childrenOf(guild, category)) {
    await child.permissionOverwrites.set(overwrites, reason);
  }

  return { category, invitedIds: memberIds, fromRoles, wasPublic };
}

/**
 * 아직 역할로 채널을 보게 해주고 있는 예전 역할 — 이 상태로 역할을 지우면 멤버가 접근을 잃는다.
 * @returns {{ role, channels: string[] }[]}
 */
function legacyRoleAccess(guild, roles) {
  const result = [];
  for (const role of roles) {
    const channels = [...guild.channels.cache.values()]
      .filter((c) => {
        const ow = c.permissionOverwrites?.cache.get(role.id);
        return ow && has(ow.allow, VIEW);
      })
      .map((c) => c.name);
    if (channels.length) result.push({ role, channels });
  }
  return result;
}

/** 방(카테고리 + 안의 모든 채널)에 멤버를 초대한다. 이미 있는 사람은 건너뛴다. */
async function inviteToRoom(guild, category, members, reason) {
  const already = new Set(invitedMemberIds(category, guild.members.me?.id));
  const targets = [category, ...childrenOf(guild, category)];
  const added = [];
  const skipped = [];
  const allow = Object.fromEntries(
    new PermissionsBitField(MEMBER_ALLOW).toArray().map((flag) => [flag, true])
  );

  for (const member of members) {
    if (member.user?.bot) continue;
    if (already.has(member.id)) {
      skipped.push(member);
      continue;
    }
    for (const t of targets) {
      await t.permissionOverwrites.edit(member.id, allow, { type: OverwriteType.Member, reason });
    }
    added.push(member);
  }
  return { added, skipped };
}

/**
 * 방에서 내보낸다. 음성방에 들어가 있으면 연결도 끊는다.
 * member 가 없어도(이미 서버를 나간 사람) userId 로 남은 권한을 지운다 — 재입장 시 바로 보이지 않게.
 */
async function removeFromRoom(guild, category, userId, member, reason) {
  const targets = [category, ...childrenOf(guild, category)];
  let removed = false;
  for (const t of targets) {
    if (t.permissionOverwrites.cache.has(userId)) {
      await t.permissionOverwrites.delete(userId, reason);
      removed = true;
    }
  }
  const voiceParent = member?.voice?.channel?.parentId;
  let disconnected = false;
  if (voiceParent && voiceParent === category.id) {
    await member.voice.disconnect(reason).catch(() => {});
    disconnected = true;
  }
  return { removed, disconnected };
}

module.exports = {
  MEMBER_ALLOW,
  BOT_ALLOW,
  isPrivateRoom,
  listPrivateRooms,
  invitedMemberIds,
  alwaysVisibleMembers,
  createRoom,
  adoptChannel,
  accessOf,
  legacyRoleAccess,
  inviteToRoom,
  removeFromRoom,
};
