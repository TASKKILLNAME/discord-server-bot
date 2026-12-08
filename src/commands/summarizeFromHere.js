const {
  ContextMenuCommandBuilder,
  ApplicationCommandType,
  InteractionContextType,
} = require('discord.js');
const { summarizeChatLines } = require('../services/geminiService');
const { formatTranscript, buildSummaryCard } = require('./summarize');

module.exports = {
  data: new ContextMenuCommandBuilder()
    .setName('여기서부터 요약')
    .setType(ApplicationCommandType.Message)
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!interaction.guild || !interaction.channel?.messages?.fetch) {
      return interaction.reply({ content: '서버 텍스트 채널에서만 사용할 수 있어요.', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      const target = interaction.targetMessage;
      const after = await interaction.channel.messages.fetch({ after: target.id, limit: 80 });
      const combined = new Map([[target.id, target], ...after.entries()]);
      const lines = formatTranscript(combined);
      if (lines.length < 2) {
        return interaction.editReply({ content: '이 메시지 이후로 요약할 새 대화가 거의 없어요.' });
      }

      const result = await summarizeChatLines({
        guildId: interaction.guild.id,
        userId: interaction.user.id,
        channelName: interaction.channel.name || '채널',
        lines,
      });
      if (result.error) {
        return interaction.editReply({ content: result.error });
      }

      return interaction.editReply(
        buildSummaryCard({
          channelName: interaction.channel.name || '채널',
          count: lines.length,
          summary: result.text,
          scopeLabel: '선택한 메시지 이후',
        })
      );
    } catch (err) {
      console.error('메시지 이후 요약 오류:', err.message);
      return interaction.editReply({ content: '대화 요약 중 오류가 발생했어요. 잠시 뒤 다시 시도해 주세요.' });
    }
  },
};
