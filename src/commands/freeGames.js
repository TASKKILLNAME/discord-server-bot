const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  InteractionContextType,
  MessageFlags,
} = require('discord.js');
const {
  fetchAllFreeGames,
  freeGameCard,
  setFreeGameChannel,
  removeFreeGameChannel,
  getFreeGameChannel,
} = require('../services/freeGamesService');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('무료게임')
    .setDescription('에픽게임즈·스팀 100% 무료 배포 게임 확인 및 자동 알림 설정')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) =>
      sub.setName('지금').setDescription('현재 무료 배포 중인 에픽·스팀 게임을 바로 확인합니다')
    )
    .addSubcommand((sub) =>
      sub
        .setName('설정')
        .setDescription('무료 게임 자동 알림 채널을 설정합니다 (서버 관리 권한 필요)')
        .addChannelOption((opt) =>
          opt
            .setName('채널')
            .setDescription('무료 게임 알림을 받을 채널')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('해제').setDescription('무료 게임 자동 알림을 끕니다 (서버 관리 권한 필요)')
    )
    .addSubcommand((sub) =>
      sub.setName('상태').setDescription('무료 게임 자동 알림 설정 상태를 확인합니다')
    ),

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({ content: '서버 안에서만 쓸 수 있어요.', ephemeral: true });
    }
    const sub = interaction.options.getSubcommand();

    if (sub === '지금') {
      await interaction.deferReply({ ephemeral: true });
      const games = await fetchAllFreeGames();
      if (!games.length) {
        return interaction.editReply({ content: '현재 에픽·스팀에서 100% 무료 배포 중인 유료 게임이 없어요.' });
      }
      const first = freeGameCard(games[0]);
      await interaction.editReply({ ...first });
      for (const extra of games.slice(1, 5)) {
        const card = freeGameCard(extra);
        await interaction.followUp({ ...card, flags: card.flags | MessageFlags.Ephemeral });
      }
      return;
    }

    if (sub === '상태') {
      const channelId = await getFreeGameChannel(interaction.guild.id);
      return interaction.reply({
        content: channelId
          ? `무료 게임 자동 알림 채널: <#${channelId}> (3시간마다 에픽·스팀 확인)`
          : '무료 게임 자동 알림이 설정되지 않았어요. `/무료게임 설정`으로 켜주세요.',
        ephemeral: true,
      });
    }

    if (!interaction.member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: '서버 관리 권한이 있는 운영진·관리자만 설정할 수 있어요.', ephemeral: true });
    }

    if (sub === '설정') {
      const channel = interaction.options.getChannel('채널');
      await setFreeGameChannel(interaction.guild.id, channel.id);
      return interaction.reply({
        content: `${channel} 채널에서 에픽·스팀 100% 무료 배포 게임 알림을 받습니다! (3시간마다 자동 확인)`,
        ephemeral: true,
      });
    }

    if (sub === '해제') {
      const current = await getFreeGameChannel(interaction.guild.id);
      if (!current) {
        return interaction.reply({ content: '설정된 무료 게임 알림이 없어요.', ephemeral: true });
      }
      await removeFreeGameChannel(interaction.guild.id);
      return interaction.reply({ content: '무료 게임 자동 알림을 해제했어요.', ephemeral: true });
    }
  },
};
