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

/** @everyone 에게 숨겨진 카테고리면 단톡방으로 본다. */
function isPrivateRoom(guild, channel) {
  if (!channel || channel.type !== ChannelType.GuildCategory) return false;
  const everyone = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
  return Boolean(everyone && has(everyone.deny, VIEW));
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
 * 기존 채널/카테고리를 단톡방으로 바꾼다. 대화 기록은 그대로 남는다.
 * 지금 그 방을 볼 수 있던 사람(직접 허용 + 허용된 역할의 멤버)을 그대로 초대 멤버로 옮긴다.
 * 원래 전원 공개 방이었다면 아무도 초대하지 않고 wasPublic 으로 알린다.
 */
async function adoptChannel(guild, channel, { name, botMember, reason }) {
  const sources = channel.type === ChannelType.GuildCategory
    ? [channel, ...childrenOf(guild, channel)]
    : [channel];

  const everyoneId = guild.roles.everyone.id;
  const memberIds = new Set();
  const fromRoles = new Set();
  let wasPublic = true;

  for (const src of sources) {
    for (const ow of src.permissionOverwrites.cache.values()) {
      if (ow.id === everyoneId) {
        if (has(ow.deny, VIEW)) wasPublic = false;
        continue;
      }
      if (!has(ow.allow, VIEW)) continue;
      if (ow.type === OverwriteType.Member) {
        if (ow.id !== botMember.id) memberIds.add(ow.id);
      } else {
        const role = guild.roles.cache.get(ow.id);
        if (!role || role.managed) continue;
        fromRoles.add(role.name);
        for (const m of role.members.values()) {
          if (!m.user?.bot) memberIds.add(m.id);
        }
      }
    }
  }
  if (wasPublic) memberIds.clear();

  let category = channel;
  if (channel.type !== ChannelType.GuildCategory) {
    category = await guild.channels.create({
      name: name || channel.name,
      type: ChannelType.GuildCategory,
      permissionOverwrites: baseOverwrites(guild, botMember, [...memberIds]),
      reason,
    });
    await channel.setParent(category.id, { lockPermissions: false, reason });
  } else {
    if (name && name !== category.name) await category.setName(name, reason);
    await category.permissionOverwrites.set(baseOverwrites(guild, botMember, [...memberIds]), reason);
  }

  const overwrites = baseOverwrites(guild, botMember, [...memberIds]);
  for (const child of childrenOf(guild, category)) {
    await child.permissionOverwrites.set(overwrites, reason);
  }

  return { category, invitedIds: [...memberIds], fromRoles: [...fromRoles], wasPublic };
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

/** 방에서 내보낸다. 음성방에 들어가 있으면 연결도 끊는다. */
async function removeFromRoom(guild, category, member, reason) {
  const targets = [category, ...childrenOf(guild, category)];
  for (const t of targets) {
    if (t.permissionOverwrites.cache.has(member.id)) {
      await t.permissionOverwrites.delete(member.id, reason);
    }
  }
  const voiceParent = member.voice?.channel?.parentId;
  let disconnected = false;
  if (voiceParent && voiceParent === category.id) {
    await member.voice.disconnect(reason).catch(() => {});
    disconnected = true;
  }
  return { disconnected };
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
  inviteToRoom,
  removeFromRoom,
};
