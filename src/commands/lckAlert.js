const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ChannelType,
  InteractionContextType,
} = require('discord.js');
const {
  addChzzkSubscription,
  removeChzzkSubscription,
  getGuildSubscriptions,
  searchChzzkChannel,
  getChannelInfo,
  getLiveDetail,
} = require('../services/chzzkService');

function extractChzzkId(raw) {
  const trimmed = String(raw || '').trim();
  const urlMatch = trimmed.match(/chzzk\.naver\.com\/(?:live\/)?([a-f0-9]+)/i);
  return urlMatch ? urlMatch[1] : trimmed;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('lck알림')
    .setDescription('치지직(Chzzk) LCK 및 스트리머 방송 시작 알림 (다중 등록 지원)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) =>
      sub
        .setName('설정')
        .setDescription('치지직 방송 알림을 추가/수정합니다 (여러 스트리머 등록 가능)')
        .addChannelOption((opt) =>
          opt
            .setName('알림채널')
            .setDescription('방송 시작 알림을 받을 Discord 채널')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
        .addStringOption((opt) =>
          opt
            .setName('치지직채널id')
            .setDescription('치지직 채널 ID 또는 URL (예: 9381e7d6816e6d915a44a13c0195b202)')
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('추가')
        .setDescription('치지직 스트리머 방송 알림을 추가로 등록합니다')
        .addChannelOption((opt) =>
          opt
            .setName('알림채널')
            .setDescription('방송 시작 알림을 받을 Discord 채널')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
        .addStringOption((opt) =>
          opt
            .setName('치지직채널id')
            .setDescription('치지직 채널 ID 또는 URL')
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('해제')
        .setDescription('치지직 방송 알림을 해제합니다 (ID 생략 시 전체 해제)')
        .addStringOption((opt) =>
          opt
            .setName('치지직채널id')
            .setDescription('해제할 치지직 채널 ID (비워두면 이 서버의 모든 치지직 알림 해제)')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('목록')
        .setDescription('등록된 모든 치지직 방송 알림 목록과 라이브 상태를 확인합니다')
    )
    .addSubcommand((sub) =>
      sub
        .setName('상태')
        .setDescription('치지직 방송 알림 설정 상태 및 현재 방송 여부를 확인합니다')
    )
    .addSubcommand((sub) =>
      sub
        .setName('검색')
        .setDescription('치지직에서 채널을 검색합니다 (채널 ID 확인용)')
        .addStringOption((opt) =>
          opt
            .setName('검색어')
            .setDescription('검색할 채널 이름 (예: LCK, 페이커, 침착맨)')
            .setRequired(true)
        )
    ),

  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand();

    switch (subcommand) {
      case '설정':
      case '추가':
        return this.setup(interaction);
      case '해제':
        return this.remove(interaction);
      case '목록':
      case '상태':
        return this.status(interaction);
      case '검색':
        return this.search(interaction);
    }
  },

  async setup(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const discordChannel = interaction.options.getChannel('알림채널');
    const chzzkChannelId = extractChzzkId(interaction.options.getString('치지직채널id'));

    const liveData = await getLiveDetail(chzzkChannelId);
    let channelName = null;

    if (liveData) {
      channelName = liveData.channelName || chzzkChannelId;
    } else {
      const info = await getChannelInfo(chzzkChannelId);
      if (info) {
        channelName = info.channelName;
      } else {
        const searchResults = await searchChzzkChannel(chzzkChannelId.substring(0, 8));
        const found = searchResults.find((ch) => ch.channelId === chzzkChannelId);
        if (found) channelName = found.channelName;
      }
    }

    if (!channelName) {
      return interaction.editReply({
        content: `❌ \`${chzzkChannelId}\` 치지직 채널을 찾을 수 없어요. \`/lck알림 검색\`으로 정확한 채널 ID를 확인해 주세요.`,
      });
    }

    const list = addChzzkSubscription(interaction.guild.id, discordChannel.id, chzzkChannelId, channelName);
    const isLive = liveData?.status === 'OPEN';

    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle('✅ 치지직 방송 알림 등록 완료')
          .setDescription(
            `${discordChannel} 채널에서 **${channelName}** 방송 시작 알림을 받습니다.\n\n` +
              `채널 ID: \`${chzzkChannelId}\`\n` +
              `현재 방송 상태: ${isLive ? '🔴 라이브 중' : '⚫ 방송 없음'}\n` +
              `이 서버 총 등록 수: **${list.length}개** (\`/lck알림 목록\`으로 전체 확인)`
          )
          .setColor(0x00ffa3)
          .setTimestamp(),
      ],
    });
  },

  async remove(interaction) {
    const list = getGuildSubscriptions(interaction.guild.id);
    if (!list.length) {
      return interaction.reply({
        content: '❌ 이 서버에 등록된 치지직 방송 알림이 없습니다.',
        ephemeral: true,
      });
    }

    const rawId = interaction.options.getString('치지직채널id');
    if (!rawId) {
      removeChzzkSubscription(interaction.guild.id);
      return interaction.reply({
        content: `✅ 등록된 치지직 방송 알림 ${list.length}건을 모두 해제했습니다.`,
        ephemeral: true,
      });
    }

    const targetId = extractChzzkId(rawId);
    const removed = removeChzzkSubscription(interaction.guild.id, targetId);
    if (!removed) {
      return interaction.reply({
        content: `❌ \`${targetId}\` 채널은 등록되어 있지 않습니다. \`/lck알림 목록\`에서 ID를 확인하세요.`,
        ephemeral: true,
      });
    }

    return interaction.reply({
      content: `✅ \`${targetId}\` 치지직 방송 알림을 해제했습니다.`,
      ephemeral: true,
    });
  },

  async status(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const subs = getGuildSubscriptions(interaction.guild.id);
    if (!subs.length) {
      return interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle('치지직 방송 알림 목록')
            .setDescription('등록된 방송 알림이 없습니다.\n`/lck알림 추가`로 LCK나 스트리머를 등록해 보세요.')
            .setColor(0x5865f2),
        ],
      });
    }

    const fields = [];
    for (const sub of subs) {
      let liveStatus = '⚫ 방송 없음';
      try {
        const liveData = await getLiveDetail(sub.chzzkChannelId);
        if (liveData?.status === 'OPEN') {
          liveStatus = `🔴 라이브 중 (${(liveData.concurrentUserCount || 0).toLocaleString('ko-KR')}명) — ${liveData.liveTitle || ''}`;
        }
      } catch {
        liveStatus = '⚠️ 확인 실패';
      }
      fields.push({
        name: `${sub.chzzkChannelName || sub.chzzkChannelId}`,
        value: `알림 채널: <#${sub.discordChannelId}> · ID: \`${sub.chzzkChannelId}\`\n상태: ${liveStatus}`,
      });
    }

    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`치지직 방송 알림 목록 (${subs.length}개 · 5분마다 확인)`)
          .addFields(fields.slice(0, 25))
          .setColor(0x00ffa3)
          .setTimestamp(),
      ],
    });
  },

  async search(interaction) {
    await interaction.deferReply({ ephemeral: true });

    const keyword = interaction.options.getString('검색어');
    const results = await searchChzzkChannel(keyword);

    if (!results || results.length === 0) {
      return interaction.editReply({
        content: `❌ "${keyword}"에 대한 치지직 채널 검색 결과가 없습니다.`,
      });
    }

    const embed = new EmbedBuilder()
      .setTitle(`🔍 치지직 채널 검색 결과: "${keyword}"`)
      .setDescription('채널 ID를 복사해서 `/lck알림 추가` 명령어에 사용하세요.')
      .setColor(0x03c75a);

    for (const ch of results.slice(0, 5)) {
      embed.addFields({
        name: `${ch.isLive ? '🔴' : '⚫'} ${ch.channelName}`,
        value: `채널 ID: \`${ch.channelId}\`\n팔로워: ${ch.followerCount.toLocaleString('ko-KR')}명`,
      });
    }

    await interaction.editReply({ embeds: [embed] });
  },
};
