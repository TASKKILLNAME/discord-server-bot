const {
  SlashCommandBuilder,
  ChannelType,
  InteractionContextType,
  PermissionFlagsBits,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MessageFlags,
} = require('discord.js');
const { TRIGGER_NAME } = require('../services/tempVoiceService');

const DEFAULT_MAX_AGE = 24 * 60 * 60; // 24시간
const PREFERRED_VOICE_NAMES = ['게임 음성', '자유 음성'];

function isPublicVoiceChannel(guild, channel) {
  if (!channel || channel.type !== ChannelType.GuildVoice) return false;
  if (channel.name === TRIGGER_NAME) return false;
  const everyonePerms = channel.permissionsFor?.(guild.roles.everyone);
  if (!everyonePerms) return false;
  return everyonePerms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]);
}

function pickDefaultVoiceChannel(guild, member) {
  const current = member?.voice?.channel;
  if (isPublicVoiceChannel(guild, current)) return current;

  const channels = [...(guild.channels?.cache?.values?.() ?? [])];
  for (const preferred of PREFERRED_VOICE_NAMES) {
    const match = channels.find((c) => c.name === preferred && isPublicVoiceChannel(guild, c));
    if (match) return match;
  }
  return channels.find((c) => isPublicVoiceChannel(guild, c)) || null;
}

function formatDuration(seconds) {
  const hours = Math.round(seconds / 3600);
  return `${hours}시간`;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('게스트초대')
    .setDescription('잠깐 같이 놀 지인을 위한 임시 게스트 초대 링크를 만듭니다')
    .setContexts(InteractionContextType.Guild)
    .addChannelOption((opt) =>
      opt
        .setName('채널')
        .setDescription('초대할 공개 음성 채널 (비워두면 현재 방 또는 게임 음성)')
        .addChannelTypes(ChannelType.GuildVoice)
    )
    .addIntegerOption((opt) =>
      opt
        .setName('유효시간')
        .setDescription('초대 링크 유지 시간 (기본: 24시간)')
        .addChoices(
          { name: '1시간', value: 3600 },
          { name: '6시간', value: 21600 },
          { name: '24시간 (기본)', value: 86400 }
        )
    )
    .addIntegerOption((opt) =>
      opt
        .setName('최대인원')
        .setDescription('링크 사용 가능 인원 (기본: 무제한)')
        .addChoices(
          { name: '1명', value: 1 },
          { name: '5명', value: 5 },
          { name: '무제한 (기본)', value: 0 }
        )
    ),

  isPublicVoiceChannel,
  pickDefaultVoiceChannel,

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({ content: '서버 안에서만 쓸 수 있어요.', ephemeral: true });
    }

    const chosen = interaction.options.getChannel('채널');
    const target = chosen || pickDefaultVoiceChannel(interaction.guild, interaction.member);

    if (!target) {
      return interaction.reply({
        content: '게스트를 초대할 수 있는 공개 음성 채널을 찾지 못했어요. `채널` 옵션으로 공개 음성 채널을 지정해주세요.',
        ephemeral: true,
      });
    }

    if (target.name === TRIGGER_NAME) {
      return interaction.reply({
        content: `\`${TRIGGER_NAME}\` 트리거 채널 대신 일반 공개 음성 채널(\`게임 음성\` 등)을 선택해주세요.`,
        ephemeral: true,
      });
    }

    if (!isPublicVoiceChannel(interaction.guild, target)) {
      return interaction.reply({
        content: '숨김 단톡방이나 비공개 음성 채널에는 게스트 초대 링크를 만들 수 없어요. 공개 음성 채널(예: `게임 음성`)을 선택해주세요.',
        ephemeral: true,
      });
    }

    const callerPerms = target.permissionsFor?.(interaction.member);
    if (!callerPerms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
      return interaction.reply({
        content: `${target} 채널에 입장할 권한이 없어서 초대 링크를 만들 수 없어요.`,
        ephemeral: true,
      });
    }

    const botPerms = target.permissionsFor?.(interaction.guild.members.me);
    if (!botPerms?.has(PermissionFlagsBits.CreateInstantInvite)) {
      return interaction.reply({
        content: `봇에 ${target} 채널의 **초대 코드 만들기** 권한이 없어요.`,
        ephemeral: true,
      });
    }

    const maxAge = interaction.options.getInteger('유효시간') ?? DEFAULT_MAX_AGE;
    const maxUses = interaction.options.getInteger('최대인원') ?? 0;

    const invite = await target.createInvite({
      temporary: true,
      maxAge,
      maxUses,
      unique: true,
      reason: `게스트 초대 (${interaction.user.tag})`,
    });

    const expiresUnix = Math.floor(Date.now() / 1000) + maxAge;
    const usesLabel = maxUses > 0 ? `최대 ${maxUses}명` : '인원 제한 없음';

    const card = new ContainerBuilder()
      .setAccentColor(0x00ffa3)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`-# GUEST INVITE  ·  임시 게스트\n## ${target.name} 게스트 초대 링크`),
        new TextDisplayBuilder().setContent(invite.url)
      )
      .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          [
            `• **만료**: ${formatDuration(maxAge)} (<t:${expiresUnix}:R>) · ${usesLabel}`,
            '• **권한**: 공용·게임방만 이용 가능 (숨김 단톡방은 보이지 않음)',
            '• **자동 퇴장**: 디스코드 접속을 끊으면 서버에서 자동으로 나가집니다',
          ].join('\n')
        )
      );

    await interaction.reply({
      components: [card],
      flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  },
};
