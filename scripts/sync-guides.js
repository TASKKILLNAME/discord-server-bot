require('dotenv').config();
const { Client, Events, GatewayIntentBits } = require('discord.js');
const { syncChannelGuides } = require('../src/services/channelGuides');

const createIfMissing = process.argv.includes('--create');
const guildId = process.env.GUILD_ID || null;

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

client.once(Events.ClientReady, async () => {
  try {
    const summary = await syncChannelGuides(client, { createIfMissing, guildId });
    console.log(
      `✅ 채널 안내 동기화 완료 — 수정: ${summary.updated}, 신규 생성: ${summary.created}, 변경 없음: ${summary.unchanged}`
    );
  } finally {
    await client.destroy();
    process.exit(0);
  }
});

client.login(process.env.DISCORD_TOKEN);
