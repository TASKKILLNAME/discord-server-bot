const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  InteractionContextType,
  EmbedBuilder,
} = require('discord.js');
const {
  setGeminiChannel,
  removeGeminiChannel,
  getGeminiChannel,
  clearChannelHistory,
  getGuildDailyUsage,
  getHistoryCount,
  getModelList,
  DAILY_GUILD_LIMIT,
  USER_COOLDOWN_MS,
} = require('../services/geminiService');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('제미나이')
    .setDescription('제미나이 전용 대화 채널을 관리합니다 (순수 대화·이미지 전용)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) =>
      sub
        .setName('설정')
        .setDescription('제미나이가 자동 응답할 전용 채널을 지정합니다')
        .addChannelOption((opt) =>
          opt
            .setName('채널')
            .setDescription('제미나이 전용 대화 채널')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('해제')
        .setDescription('제미나이 전용 채널 응답을 끕니다')
    )
    .addSubcommand((sub) =>
      sub
        .setName('상태')
        .setDescription('제미나이 전용 채널 설정과 오늘 사용량을 확인합니다')
    )
    .addSubcommand((sub) =>
      sub
        .setName('초기화')
        .setDescription('제미나이 전용 채널의 최근 대화 기억을 비웁니다')
    ),

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({ content: '서버 안에서만 쓸 수 있어요.', ephemeral: true });
    }

    const sub = interaction.options.getSubcommand();

    if (sub === '설정') {
      const channel = interaction.options.getChannel('채널');
      await setGeminiChannel(interaction.guild.id, channel.id);
      const hasKey = Boolean(process.env.GEMINI_API_KEY?.trim());
      return interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle('제미나이 전용 채널 설정 완료')
            .setDescription(
              `${channel} 채널에서 메시지에 제미나이가 자동 응답합니다.\n\n` +
                `• 순수 대화·이미지 전용 (서버 구조·역할·권한 조작 불가)\n` +
                `• \`//\` 또는 \`.\` 로 시작하는 메시지는 무시\n` +
                `• 유저 쿨다운 ${USER_COOLDOWN_MS / 1000}초 · 일일 한도 ${DAILY_GUILD_LIMIT}회` +
                (hasKey ? '' : '\n\n⚠️ `.env`에 `GEMINI_API_KEY`가 아직 설정되지 않았습니다.')
            )
            .setColor(0x4285f4),
        ],
        ephemeral: true,
      });
    }

    if (sub === '해제') {
      const current = getGeminiChannel(interaction.guild.id);
      if (!current) {
        return interaction.reply({ content: '설정된 제미나이 전용 채널이 없어요.', ephemeral: true });
      }
      await removeGeminiChannel(interaction.guild.id);
      return interaction.reply({ content: '제미나이 전용 채널 응답을 껐어요.', ephemeral: true });
    }

    if (sub === '초기화') {
      const current = getGeminiChannel(interaction.guild.id);
      if (!current) {
        return interaction.reply({ content: '설정된 제미나이 전용 채널이 없어요.', ephemeral: true });
      }
      clearChannelHistory(current);
      return interaction.reply({ content: `<#${current}> 채널의 최근 대화 기억을 초기화했어요.`, ephemeral: true });
    }

    // 상태
    const channelId = getGeminiChannel(interaction.guild.id);
    const used = getGuildDailyUsage(interaction.guild.id);
    const historyLen = channelId ? getHistoryCount(channelId) : 0;
    const hasKey = Boolean(process.env.GEMINI_API_KEY?.trim());

    return interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setTitle('제미나이 전용 채널 상태')
          .addFields(
            { name: '전용 채널', value: channelId ? `<#${channelId}>` : '미설정', inline: true },
            { name: 'API 키', value: hasKey ? '설정됨' : '미설정', inline: true },
            { name: '오늘 사용량', value: `${used} / ${DAILY_GUILD_LIMIT}회`, inline: true },
            { name: '모델 (폴백 순)', value: getModelList().join(' → '), inline: false },
            { name: '기억 중인 대화', value: `${historyLen}개 메시지 (최대 16개 · 30분 유지)`, inline: false }
          )
          .setColor(0x4285f4),
      ],
      ephemeral: true,
    });
  },
};
