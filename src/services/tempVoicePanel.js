const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} = require('discord.js');
const {
  TRIGGER_NAME,
  activeTempChannels,
  isRoomOwner,
  isTempChannel,
  isStaff,
  lockTempChannel,
  unlockTempChannel,
  forgetLocked,
} = require('./tempVoiceService');
const { isPrivateRoom } = require('./privateRoomService');

const GUEST_INVITE_MAX_AGE = 24 * 60 * 60;
const GUEST_INVITE_MAX_USES = 5;
const GUEST_INVITE_COOLDOWN_MS = 30_000;
const PREFERRED_PUBLIC_VOICE_NAMES = ['게임 음성', '자유 음성'];
const guestInviteCooldowns = new Map(); // `${guildId}:${userId}` -> timestamp

function isPermanentPublicVoiceChannel(guild, ch) {
  if (!ch || ch.type !== ChannelType.GuildVoice) return false;
  if (ch.name === TRIGGER_NAME) return false;
  if (isTempChannel(ch.id)) return false;
  if (ch.parent && isPrivateRoom(guild, ch.parent)) return false;
  const everyonePerms = ch.permissionsFor?.(guild.roles?.everyone);
  if (!everyonePerms) return false;
  return everyonePerms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]);
}

function pickPermanentPublicVoiceChannel(guild) {
  const channels = [...(guild?.channels?.cache?.values?.() ?? [])];
  for (const preferred of PREFERRED_PUBLIC_VOICE_NAMES) {
    const match = channels.find((c) => c.name === preferred && isPermanentPublicVoiceChannel(guild, c));
    if (match) return match;
  }
  return channels.find((c) => isPermanentPublicVoiceChannel(guild, c)) || null;
}

function resetPanelCooldownsForTests() {
  guestInviteCooldowns.clear();
}

function buildVoicePanel(channel, ownerName, { locked = false } = {}) {
  const limitText = channel.userLimit > 0 ? `${channel.userLimit}명` : '무제한';
  const container = new ContainerBuilder()
    .setAccentColor(locked ? 0xe74c3c : 0x5865f2)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# TEMP VOICE  ·  ${locked ? '잠김' : '공개'}\n## ${channel.name}`),
      new TextDisplayBuilder().setContent(`방장 **${ownerName}**  ·  인원 제한 **${limitText}**`)
    )
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`tv_rename:${channel.id}`).setLabel('이름 변경').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`tv_limit:${channel.id}`).setLabel('인원 제한').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`tv_lock:${channel.id}`)
          .setLabel(locked ? '잠금 해제' : '방 잠금')
          .setStyle(locked ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`tv_kick:${channel.id}`).setLabel('멤버 추방').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`tv_guest:${channel.id}`).setLabel('게스트 초대').setStyle(ButtonStyle.Primary)
      )
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

async function sendVoicePanel(channel, ownerMember) {
  if (typeof channel?.send !== 'function') return null;
  const ownerName = ownerMember?.displayName || ownerMember?.user?.username || '방장';
  const state = activeTempChannels.get(channel.id);
  const msg = await channel.send(buildVoicePanel(channel, ownerName, { locked: Boolean(state?.locked) }));
  if (state) {
    state.panelMessageId = msg.id;
    state.ownerName = ownerName;
  }
  return msg;
}

async function refreshPanelMessage(channel) {
  const state = activeTempChannels.get(channel.id);
  if (!state?.panelMessageId || typeof channel?.messages?.fetch !== 'function') return;
  try {
    const msg = await channel.messages.fetch(state.panelMessageId);
    await msg.edit(buildVoicePanel(channel, state.ownerName || '방장', { locked: Boolean(state.locked) }));
  } catch {}
}

function getManagedTempChannel(interaction) {
  const channelId = interaction.customId.split(':')[1];
  if (!isTempChannel(channelId)) {
    return { error: '이미 닫혔거나 관리 대상이 아닌 임시 음성방이에요.' };
  }
  const channel = interaction.guild?.channels?.cache?.get(channelId);
  if (!channel) {
    return { error: '음성방을 찾을 수 없어요.' };
  }
  return { channel, channelId, state: activeTempChannels.get(channelId) };
}

function canManageRoom(channelId, member) {
  return isRoomOwner(channelId, member.id) || isStaff(member);
}

async function handleVoicePanelButton(interaction) {
  const [action] = interaction.customId.split(':');
  const { channel, channelId, state, error } = getManagedTempChannel(interaction);
  if (error) return interaction.reply({ content: error, ephemeral: true });

  // 게스트 초대는 공개 임시 방 안에 있는 정식 초대 권한 멤버(또는 방장·운영진)만 가능
  if (action === 'tv_guest') {
    const inRoom = interaction.member?.voice?.channelId === channelId;
    if (!inRoom && !canManageRoom(channelId, interaction.member)) {
      return interaction.reply({ content: '방에 접속 중이거나 방장·운영진만 게스트 초대 링크를 만들 수 있어요.', ephemeral: true });
    }
    if (channel.parent && isPrivateRoom(interaction.guild, channel.parent)) {
      return interaction.reply({ content: '숨김 단톡방 안의 임시 방에서는 게스트 초대 링크를 만들 수 없어요.', ephemeral: true });
    }
    if (state?.locked) {
      return interaction.reply({ content: '방이 잠겨 있어서 게스트가 들어올 수 없어요. 먼저 잠금을 해제해 주세요.', ephemeral: true });
    }

    // 임시 음성방은 비면 15초 뒤 삭제되므로 상설 공개 음성 채널(예: 게임 음성)을 대상으로 발급한다
    const inviteTarget = pickPermanentPublicVoiceChannel(interaction.guild);
    if (!inviteTarget) {
      return interaction.reply({
        content: '게스트를 초대할 상설 공개 음성 채널(`게임 음성` 등)을 찾지 못했어요. `/게스트초대`를 이용해 주세요.',
        ephemeral: true,
      });
    }

    // 호출자의 초대 코드 생성 권한 확인 (임시 게스트나 권한 없는 멤버의 무제한 발급 차단)
    const callerPerms = inviteTarget.permissionsFor?.(interaction.member);
    if (!callerPerms?.has(PermissionFlagsBits.CreateInstantInvite) && !isStaff(interaction.member)) {
      return interaction.reply({
        content: '초대 코드 만들기 권한이 있는 서버 멤버만 게스트 초대 링크를 발급할 수 있어요.',
        ephemeral: true,
      });
    }

    const botPerms = inviteTarget.permissionsFor?.(interaction.guild.members.me);
    if (!botPerms?.has(PermissionFlagsBits.CreateInstantInvite)) {
      return interaction.reply({ content: '봇에 초대 코드 만들기 권한이 없어요.', ephemeral: true });
    }

    const cooldownKey = `${interaction.guild.id}:${interaction.member.id}`;
    const now = Date.now();
    const lastUsed = guestInviteCooldowns.get(cooldownKey) || 0;
    if (now - lastUsed < GUEST_INVITE_COOLDOWN_MS) {
      const waitSec = Math.ceil((GUEST_INVITE_COOLDOWN_MS - (now - lastUsed)) / 1000);
      return interaction.reply({
        content: `게스트 초대 링크는 ${waitSec}초 뒤에 다시 발급할 수 있어요.`,
        ephemeral: true,
      });
    }

    const invite = await inviteTarget.createInvite({
      temporary: true,
      maxAge: GUEST_INVITE_MAX_AGE,
      maxUses: GUEST_INVITE_MAX_USES,
      unique: true,
      reason: `임시 음성방 게스트 초대 (${interaction.user.tag})`,
    });
    guestInviteCooldowns.set(cooldownKey, now);

    const expiresUnix = Math.floor(now / 1000) + GUEST_INVITE_MAX_AGE;
    return interaction.reply({
      content: `**${inviteTarget.name}** 게스트 초대 링크 (최대 ${GUEST_INVITE_MAX_USES}명 · 24시간 · <t:${expiresUnix}:R> 만료 · 퇴장 시 서버 자동 퇴장)\n${invite.url}`,
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  }

  if (!canManageRoom(channelId, interaction.member)) {
    return interaction.reply({ content: '방장이나 운영진만 이 방 설정을 바꿀 수 있어요.', ephemeral: true });
  }

  if (action === 'tv_rename') {
    const current = channel.name.replace(/^🔊\s*/, '');
    const modal = new ModalBuilder()
      .setCustomId(`tv_modal_rename:${channelId}`)
      .setTitle('방 이름 변경')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('name')
            .setLabel('새 방 이름')
            .setStyle(TextInputStyle.Short)
            .setValue(current.slice(0, 90))
            .setMaxLength(90)
            .setRequired(true)
        )
      );
    return interaction.showModal(modal);
  }

  if (action === 'tv_limit') {
    const modal = new ModalBuilder()
      .setCustomId(`tv_modal_limit:${channelId}`)
      .setTitle('인원 제한 설정')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('limit')
            .setLabel('최대 인원 (0 입력 시 무제한, 최대 99)')
            .setStyle(TextInputStyle.Short)
            .setValue(String(channel.userLimit || 0))
            .setMaxLength(2)
            .setRequired(true)
        )
      );
    return interaction.showModal(modal);
  }

  if (action === 'tv_lock') {
    // 멤버 overwrite가 많은 방에서도 3초 버튼 응답 타임아웃에 걸리지 않도록 먼저 deferUpdate
    await interaction.deferUpdate();
    const nextLocked = !Boolean(state?.locked);
    if (nextLocked) {
      await lockTempChannel(channel, interaction.guild.members.me?.id);
    } else {
      await unlockTempChannel(channel);
    }
    return interaction.editReply(buildVoicePanel(channel, state?.ownerName || '방장', { locked: nextLocked }));
  }

  if (action === 'tv_kick') {
    const select = new UserSelectMenuBuilder()
      .setCustomId(`tv_kick_select:${channelId}`)
      .setPlaceholder('방에서 내보낼 멤버를 선택하세요')
      .setMinValues(1)
      .setMaxValues(1);
    return interaction.reply({
      content: '방에서 내보낼 멤버를 골라주세요.',
      components: [new ActionRowBuilder().addComponents(select)],
      ephemeral: true,
    });
  }
}

async function handleVoicePanelModal(interaction) {
  const [action] = interaction.customId.split(':');
  const { channel, channelId, error } = getManagedTempChannel(interaction);
  if (error) return interaction.reply({ content: error, ephemeral: true });
  if (!canManageRoom(channelId, interaction.member)) {
    return interaction.reply({ content: '방장이나 운영진만 이 방 설정을 바꿀 수 있어요.', ephemeral: true });
  }

  if (action === 'tv_modal_rename') {
    const raw = interaction.fields.getTextInputValue('name').trim();
    if (!raw) return interaction.reply({ content: '방 이름을 비워둘 수 없어요.', ephemeral: true });
    await channel.setName(`🔊 ${raw}`);
    await refreshPanelMessage(channel);
    return interaction.reply({ content: `방 이름을 **${raw}**으로 바꿨어요.`, ephemeral: true });
  }

  if (action === 'tv_modal_limit') {
    const raw = interaction.fields.getTextInputValue('limit').trim();
    const limit = Number(raw);
    if (!Number.isInteger(limit) || limit < 0 || limit > 99) {
      return interaction.reply({ content: '0에서 99 사이의 숫자만 입력해 주세요 (0 = 무제한).', ephemeral: true });
    }
    await channel.setUserLimit(limit);
    await refreshPanelMessage(channel);
    return interaction.reply({
      content: limit === 0 ? '인원 제한을 해제했어요.' : `인원 제한을 **${limit}명**으로 설정했어요.`,
      ephemeral: true,
    });
  }
}

async function handleVoicePanelSelect(interaction) {
  const { channel, channelId, error } = getManagedTempChannel(interaction);
  if (error) return interaction.update({ content: error, components: [] });
  if (!canManageRoom(channelId, interaction.member)) {
    return interaction.update({ content: '방장이나 운영진만 멤버를 추방할 수 있어요.', components: [] });
  }

  const targetId = interaction.values?.[0];
  const targetMember = await interaction.guild.members.fetch(targetId).catch(() => null);
  if (!targetMember) {
    return interaction.update({ content: '멤버를 찾을 수 없어요.', components: [] });
  }
  if (targetMember.id === interaction.member.id) {
    return interaction.update({ content: '자기 자신은 추방할 수 없어요.', components: [] });
  }
  if (
    isStaff(targetMember) &&
    targetMember.roles.highest.position >= interaction.member.roles.highest.position
  ) {
    return interaction.update({ content: '운영진은 방에서 내보낼 수 없어요.', components: [] });
  }

  if (targetMember.voice?.channelId === channel.id) {
    await targetMember.voice.disconnect('방장에 의해 추방');
  }
  await channel.permissionOverwrites.edit(targetMember.id, { Connect: false }, { type: OverwriteType.Member });
  forgetLocked(channel.id, targetMember.id);
  return interaction.update({
    content: `**${targetMember.displayName}**님을 방에서 내보냈어요.`,
    components: [],
  });
}

module.exports = {
  buildVoicePanel,
  sendVoicePanel,
  refreshPanelMessage,
  pickPermanentPublicVoiceChannel,
  handleVoicePanelButton,
  handleVoicePanelModal,
  handleVoicePanelSelect,
  resetPanelCooldownsForTests,
};
