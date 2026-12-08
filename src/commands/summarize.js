const {
  SlashCommandBuilder,
  InteractionContextType,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MessageFlags,
} = require('discord.js');
const { summarizeChatLines } = require('../services/geminiService');

function formatTranscript(messages) {
  return [...messages.values()]
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .filter((m) => !m.author?.bot && !m.system)
    .map((m) => {
      const name = (m.member?.displayName || m.author?.username || '유저').replace(/[\r\n]/g, ' ').slice(0, 24);
      const text = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!text && (m.attachments?.size ?? 0) > 0) return `[${name}]: (이미지/파일 첨부)`;
      return text ? `[${name}]: ${text}` : null;
    })
    .filter(Boolean);
}

function buildSummaryCard({ channelName, count, summary, scopeLabel }) {
  const safeSummary = String(summary || '').trim().slice(0, 3_500) || '요약할 내용을 정리하지 못했어요.';
  const container = new ContainerBuilder()
    .setAccentColor(0x4285f4)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# CHAT SUMMARY  ·  #${channelName}\n## 밀린 대화 요약`)
    )
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(safeSummary))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${scopeLabel} · 메시지 ${count}개 기준 · 나에게만 표시`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('요약')
    .setDescription('현재 채널의 최근 대화를 3~5줄로 요약해 나에게만 보여줍니다')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((opt) =>
      opt
        .setName('개수')
        .setDescription('요약할 최근 메시지 개수 (기본 40개, 10~100)')
        .setMinValue(10)
        .setMaxValue(100)
    ),

  formatTranscript,
  buildSummaryCard,

  async execute(interaction) {
    if (!interaction.guild || !interaction.channel?.messages?.fetch) {
      return interaction.reply({ content: '텍스트 채널 안에서만 사용할 수 있어요.', ephemeral: true });
    }

    const limit = interaction.options.getInteger('개수') ?? 40;
    await interaction.deferReply({ ephemeral: true });

    try {
      const fetched = await interaction.channel.messages.fetch({ limit });
      const lines = formatTranscript(fetched);
      if (lines.length < 3) {
        return interaction.editReply({ content: '요약할 일반 대화가 충분하지 않아요 (최소 3개 이상).' });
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
          scopeLabel: `최근 ${limit}개 조회`,
        })
      );
    } catch (err) {
      console.error('채팅 요약 오류:', err.message);
      return interaction.editReply({ content: '대화 요약 중 오류가 발생했어요. 잠시 뒤 다시 시도해 주세요.' });
    }
  },
};
