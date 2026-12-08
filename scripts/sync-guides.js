require('dotenv').config();
const { Client, Events, GatewayIntentBits } = require('discord.js');
const { syncChannelGuides } = require('../src/services/channelGuides');

const createIfMissing = process.argv.includes('--create');
const guildId = process.env.GUILD_ID || null;

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

client.once(Events.ClientReady, async () => {
  let exitCode = 0;
  try {
    const summary = await syncChannelGuides(client, { createIfMissing, guildId });
    console.log(
      `✅ 채널 안내 동기화 완료 — 수정: ${summary.updated}, 신규 생성: ${summary.created}, 변경 없음: ${summary.unchanged}`
    );
  } catch (err) {
    console.error('❌ 채널 안내 동기화 실패:', err);
    exitCode = 1;
  } finally {
    await client.destroy().catch(() => {});
    process.exit(exitCode);
  }
});

client.login(process.env.DISCORD_TOKEN).catch((err) => {
  console.error('❌ 디스코드 로그인 실패:', err);
  process.exit(1);
});
