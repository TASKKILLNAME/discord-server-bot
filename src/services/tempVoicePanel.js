const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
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

  // 게스트 초대는 공개 임시 방 안에 있는 멤버(또는 방장·운영진) 누구나 가능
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
    const botPerms = channel.permissionsFor?.(interaction.guild.members.me);
    if (!botPerms?.has(PermissionFlagsBits.CreateInstantInvite)) {
      return interaction.reply({ content: '봇에 초대 코드 만들기 권한이 없어요.', ephemeral: true });
    }
    const invite = await channel.createInvite({
      temporary: true,
      maxAge: GUEST_INVITE_MAX_AGE,
      maxUses: 0,
      unique: true,
      reason: `임시 음성방 게스트 초대 (${interaction.user.tag})`,
    });
    const expiresUnix = Math.floor(Date.now() / 1000) + GUEST_INVITE_MAX_AGE;
    return interaction.reply({
      content: `**${channel.name}** 게스트 초대 링크 (24시간 · <t:${expiresUnix}:R> 만료 · 퇴장 시 서버 자동 퇴장)\n${invite.url}`,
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
    const nextLocked = !Boolean(state?.locked);
    if (nextLocked) {
      await lockTempChannel(channel, interaction.guild.members.me?.id);
    } else {
      await unlockTempChannel(channel);
    }
    if (state) state.locked = nextLocked;
    return interaction.update(buildVoicePanel(channel, state?.ownerName || '방장', { locked: nextLocked }));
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
  handleVoicePanelButton,
  handleVoicePanelModal,
  handleVoicePanelSelect,
};
