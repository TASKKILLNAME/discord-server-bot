#!/usr/bin/env node
// ============================================
// 메시지 레이아웃 쇼케이스 — 봇이 유저에게 보내는 메시지를 예시 데이터로 테스트 서버에 올린다
// ============================================
// 사용법: node scripts/layout-showcase.js <테스트서버ID> [--label 현재] [--env .env]
// - 멤버 5명 이하 서버에서만 실행 (실서버 보호)
// - AI 요약·크롤링은 하지 않는다. 고정 예시 데이터를 실제 메시지 빌더에 넣어 그대로 보낸다.

const path = require('node:path');

// 실제 26.23 패치를 확정 레이아웃(B-1 정리판) 분량으로 사람이 요약한 예시. AI 호출 없음.
const SAMPLE_LOL_SUMMARY = `## 패치 요약
겨울 맵이 돌아오고, 프로 경기에 묶여 있던 챔피언들을 상향했습니다. 아수라장에 헤드라이너 4종과 포탑 방패가 추가됩니다.
## 챔피언 상향
• **애니** — 티버 체력·피해 증가
• **아지르** — 사거리 525 → 550
• **바드** — Q 피해 증가
• **이즈리얼** — W·R 피해 증가
• **갈리오** — W 보호막 증가
• **나르** — Q 피해 증가
• **멜** — Q 피해·W 보호막 증가
• **바이** — E 피해 증가
• **벨코즈** — R 피해 925 → 950
## 챔피언 하향
• **르블랑** — Q 계수 40% → 35%
• **마스터 이** — Q 피해 감소
• **신드라** — E 마나·재사용 대기시간 증가
## 챔피언 조정
• **크산테** — W 마나 45 고정, 피해 증가
## 아이템 변경
• **벼락폭풍검** — 추가 피해 감소
## 신규 스킨
귀염둥이 카페 니코 · 귀염둥이 카페 조이 · DJ 소나 얼티밋 리믹스`;

const SAMPLE_PATCH = {
  title: '리그 오브 레전드 26.23 패치 노트',
  url: 'https://www.leagueoflegends.com/ko-kr/news/game-updates/league-of-legends-patch-26-23-notes',
  image: 'https://cmsassets.rgpub.io/sanity/images/dsfx7636/news_live/606e9cb110e8ebce8d310a3d2d7159ff56cf14ef-1920x1092.jpg?w=1200&h=630&fit=crop&crop=center',
};

function parseArgs(argv) {
  const args = { guildId: null, envPath: null, label: '현재' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env') args.envPath = argv[++i];
    else if (argv[i] === '--label') args.label = argv[++i];
    else if (!args.guildId) args.guildId = argv[i];
  }
  return args;
}

/** 각 예시를 [이름, 메시지 목록]으로 만든다. 새 빌더가 있으면 그걸 쓴다. */
async function buildSamples(guild, owner) {
  const patch = require('../src/services/unifiedPatchScheduler');
  const { formatForDiscord } = require('../src/services/aiSummarizer');
  const lck = require('../src/services/chzzkService');
  const welcome = require('../src/services/welcomeService');
  const notice = (() => {
    try { return require('../src/services/noticeLayout'); } catch { return null; }
  })();

  const samples = [
    ['롤 패치노트', patch.buildPatchMessages(
      'lol', formatForDiscord(SAMPLE_LOL_SUMMARY, SAMPLE_PATCH), SAMPLE_PATCH, false
    )],
    ['LCK 경기 시작', [lck.lckMessage({
      liveTitle: '2027 LCK 컵 1주차 T1 vs Gen.G (예시)',
      channelName: 'LCK',
      concurrentUserCount: 154210,
      liveImageUrl: null, // 실제 알림에는 치지직 방송 썸네일이 들어간다
    }, ['T1', 'Gen.G'], 'lck-example')]],
    ['환영 메시지', [welcome.welcomeMessage
      ? welcome.welcomeMessage(owner, {})
      : { embeds: [welcome.createWelcomeEmbed(owner, {})] }]],
  ];

  if (notice) {
    samples.push(['/공지', [notice.noticeMessage({
      title: '12월 10일 서버 개편 안내',
      body: [
        '게임별로 나뉘어 있던 방을 **같이 노는 사람끼리** 쓰는 방으로 바꿉니다.',
        '',
        '**바뀌는 점**',
        '• 게임별 카테고리와 역할이 없어지고, 각자 초대받은 방만 보여요',
        '• 입장할 때 게임 고르는 메뉴가 없어져요',
        '• 패치노트·방송알림 채널은 **공용**에 모아둬요 (알림은 그대로 와요)',
        '',
        '방이 안 보이거나 들어가야 할 방이 있으면 서버장한테 말해주세요!',
      ].join('\n'),
      authorName: owner.displayName,
      createdAt: new Date(),
    })]]);
  }
  return samples;
}

async function main() {
  const { guildId, envPath, label } = parseArgs(process.argv.slice(2));
  require('dotenv').config(envPath ? { path: path.resolve(envPath) } : undefined);
  if (!guildId) {
    console.error('사용법: node scripts/layout-showcase.js <테스트서버ID> [--label 현재] [--env .env]');
    process.exit(1);
  }

  const { Client, GatewayIntentBits, ChannelType } = require('discord.js');
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
  const ready = new Promise((resolve) => client.once('clientReady', resolve));
  await client.login(process.env.DISCORD_TOKEN);
  await ready;

  try {
    const guild = await client.guilds.fetch(guildId);
    if (guild.memberCount > 5) {
      console.error(`❌ 멤버 ${guild.memberCount}명 — 실서버 보호를 위해 5명 이하 서버에서만 실행해요.`);
      process.exitCode = 1;
      return;
    }
    await guild.channels.fetch();
    let channel = guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === '레이아웃-미리보기');
    if (!channel) {
      const parent = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === '공용');
      channel = await guild.channels.create({ name: '레이아웃-미리보기', type: ChannelType.GuildText, parent: parent?.id });
    }
    const owner = await guild.members.fetch(guild.ownerId);

    await channel.send({ content: `# ${label} 레이아웃\n-# 예시 데이터로 만든 메시지예요. 실제 알림과 같은 코드로 그렸어요.` });
    for (const [name, messages] of await buildSamples(guild, owner)) {
      await channel.send({ content: `### ${name}`, allowedMentions: { parse: [] } });
      for (const message of messages) {
        await channel.send({ allowedMentions: { parse: [] }, ...message });
      }
    }
    console.log(`✅ #${channel.name} 에 "${label}" 예시를 올렸어요: https://discord.com/channels/${guild.id}/${channel.id}`);
  } finally {
    client.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ 쇼케이스 실패:', err);
    process.exit(1);
  });
}

module.exports = { buildSamples, SAMPLE_LOL_SUMMARY, SAMPLE_PATCH };
