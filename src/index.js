const {
  Client,
  GatewayIntentBits,
  Collection,
  Events,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const util = require('util');

function enableLocalTaskLogging() {
  if (!process.argv.includes('--local-task')) return;

  const logDirectory = path.join(__dirname, '../logs');
  const now = new Date();
  const getLogPath = () => {
    const current = new Date();
    const date = [
      current.getFullYear(),
      String(current.getMonth() + 1).padStart(2, '0'),
      String(current.getDate()).padStart(2, '0'),
    ].join('-');
    return path.join(logDirectory, `bot-${date}.log`);
  };
  const pidPath = path.join(logDirectory, 'local-bot.pid.json');
  const stopRequestPath = path.join(logDirectory, 'local-bot.stop');

  fs.mkdirSync(logDirectory, { recursive: true });
  try {
    const stopRequestAge = Date.now() - fs.statSync(stopRequestPath).mtimeMs;
    if (stopRequestAge > 30_000) fs.unlinkSync(stopRequestPath);
  } catch {}
  fs.writeFileSync(pidPath, JSON.stringify({
    pid: process.pid,
    startedAt: now.toISOString(),
    executable: process.execPath,
    entryPoint: path.resolve(process.argv[1] || __filename),
  }));

  for (const level of ['log', 'info', 'warn', 'error']) {
    const fallback = console[level].bind(console);
    console[level] = (...args) => {
      try {
        const message = util.format(...args);
        fs.appendFileSync(getLogPath(), `[${new Date().toISOString()}] [${level}] ${message}\n`);
      } catch (error) {
        fallback('로컬 로그 기록 실패:', error);
        fallback(...args);
      }
    };
  }

  process.once('exit', () => {
    try {
      const saved = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
      if (saved.pid === process.pid) fs.unlinkSync(pidPath);
    } catch {}
  });

  console.log(`로컬 예약 작업 시작 (PID ${process.pid})`);
  return { pidPath, stopRequestPath };
}

const localTaskControl = enableLocalTaskLogging();
require('dotenv').config();

const requiredEnvironment = [
  'DISCORD_TOKEN',
  'CLIENT_ID',
  'CLIENT_SECRET',
  'DATABASE_URL',
  'SESSION_SECRET',
];
const missingEnvironment = requiredEnvironment.filter((name) => !process.env[name]?.trim());

if (missingEnvironment.length > 0) {
  console.error(`❌ 필수 환경변수가 없습니다: ${missingEnvironment.join(', ')}`);
  console.error('   npm run local:check 로 로컬 설정을 확인하세요.');
  process.exit(1);
}

const {
  startUnifiedPatchScheduler,
  stopUnifiedPatchScheduler,
} = require('./services/unifiedPatchScheduler');
const { startLckScheduler, stopLckScheduler } = require('./services/chzzkService');
const { startEventScheduler, stopEventScheduler } = require('./services/eventService');
const { startDashboard } = require('../dashboard/server');
const { handleMemberJoin, handleRetiredGameSelect } = require('./services/welcomeService');
const { addXp, createLevelUpEmbed } = require('./services/levelService');
const { startLolTracker, stopLolTracker } = require('./services/lolTrackerService');
const { initDb, pool } = require('./db');
const { handleVoiceStateUpdate, cleanupTempChannels } = require('./services/tempVoiceService');
const { handleVoteButton } = require('./services/voteService');
const { startTracker, stopTracker } = require('./services/activityTrackerService');
const { closeBrowser } = require('./services/imageService');
const { init: initLolPsCache } = require('./services/lolPsService');
const { initGeminiChannels, handleGeminiMessage } = require('./services/geminiService');
const {
  handleVoicePanelButton,
  handleVoicePanelModal,
  handleVoicePanelSelect,
} = require('./services/tempVoicePanel');
const { handleLinkFix } = require('./services/linkFixerService');
const { startFreeGameScheduler, stopFreeGameScheduler } = require('./services/freeGamesService');
const { syncChannelGuides } = require('./services/channelGuides');

// ============================================
// 클라이언트 설정
// ============================================
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildPresences,
  ],
});
let dashboardServer = null;
let shuttingDown = false;
let stopRequestTimer = null;

// ============================================
// 명령어 로드
// ============================================
client.commands = new Collection();
const commandsPath = path.join(__dirname, 'commands');
const commandFiles = fs
  .readdirSync(commandsPath)
  .filter((file) => file.endsWith('.js'));

for (const file of commandFiles) {
  const command = require(path.join(commandsPath, file));
  if ('data' in command && 'execute' in command && !command.disabled) {
    client.commands.set(command.data.name, command);
    console.log(`📝 명령어 로드: ${command.data.name}`);
  }
}

// ============================================
// 봇 준비 완료
// ============================================
client.once(Events.ClientReady, async (c) => {
  try {
    console.log('\n========================================');
    console.log(`🤖 ${c.user.tag} 봇이 온라인입니다!`);
    console.log(`📊 ${c.guilds.cache.size}개의 서버에서 활동 중`);
    console.log('========================================\n');

    // DB 초기화
    await initDb();

    // Gemini 전용 채널 캐시 로드
    await initGeminiChannels();

    // 상태 메시지 설정
    client.user.setActivity('/도움말 로 명령어 확인', { type: 3 }); // WATCHING

    // 패치노트 자동 체크 스케줄러 시작 (현재 롤만)
    await startUnifiedPatchScheduler(client);

    // 치지직 LCK 경기 시작 알림 스케줄러 시작
    await startLckScheduler(client);

    // 에픽 · 스팀 100% 무료 게임 배포 알림 스케줄러 시작
    await startFreeGameScheduler(client);

    // #공지 명령어 모음 및 채널별 고정 사용법 카드 자동 동기화 (기존 고정 메시지만 최신화)
    await syncChannelGuides(client);

    // 이벤트 알림 스케줄러 시작
    startEventScheduler(client);

    // 웹 대시보드 시작
    dashboardServer = await startDashboard(client);

    // 롤 게임 자동 감지 트래커 시작
    startLolTracker(client);

    // 실시간 활동 감시
    await startTracker(client);

    // 임시 음성채널 정리 (봇 재시작 시)
    await cleanupTempChannels(client);

    // lol.ps 챔피언 라인별 캐시 로드 (랜덤챔피언 명령어용)
    await initLolPsCache();
  } catch (error) {
    console.error('❌ 봇 초기화 실패:', error);
    await shutdown('초기화 실패', 1);
  }
});

// ============================================
// 슬래시 명령어 처리
// ============================================
client.on(Events.InteractionCreate, async (interaction) => {
  // ── Context Menu (우클릭: 유저 · 메시지) 처리 ──
  if (interaction.isContextMenuCommand()) {
    const command = client.commands.get(interaction.commandName);
    if (!command) return;

    try {
      await command.execute(interaction);
    } catch (error) {
      console.error(`컨텍스트 메뉴 오류 (${interaction.commandName}):`, error);
      const msg = { content: '❌ 명령어 실행 중 오류가 발생했습니다.', ephemeral: true };
      if (interaction.replied || interaction.deferred) await interaction.followUp(msg);
      else await interaction.reply(msg);
    }
    return;
  }

  // ── Modal Submit 처리 ──
  if (interaction.isModalSubmit()) {
    try {
      // 📢 공지 작성 모달 → 미리보기
      if (interaction.customId.startsWith('notice_modal:')) {
        await client.commands.get('공지').handleModal(interaction);
        return;
      }

      // 🎙️ 임시 음성방 관리 모달 (이름 변경 / 인원 제한)
      if (interaction.customId.startsWith('tv_modal_')) {
        await handleVoicePanelModal(interaction);
        return;
      }

      // 전적 검색 모달 (우클릭 → 미등록 유저)
      if (interaction.customId.startsWith('lol_search_modal_')) {
        const targetUserId = interaction.customId.replace('lol_search_modal_', '');
        const gameName = interaction.fields.getTextInputValue('summoner_name');
        const tagLine = interaction.fields.getTextInputValue('summoner_tag');

        const targetUser = await interaction.client.users.fetch(targetUserId);
        const contextMenuCmd = client.commands.get('전적 검색');
        if (contextMenuCmd?.searchDirect) {
          await contextMenuCmd.searchDirect(interaction, gameName, tagLine, targetUser);
        }
      }

      // 빠른 이벤트 모달
      if (interaction.customId === 'quick_event_modal') {
        const title = interaction.fields.getTextInputValue('event_title');
        const dateStr = interaction.fields.getTextInputValue('event_date');
        const timeStr = interaction.fields.getTextInputValue('event_time');
        const description = interaction.fields.getTextInputValue('event_desc') || '';

        const datetime = new Date(`${dateStr}T${timeStr}:00+09:00`);
        if (isNaN(datetime.getTime())) {
          return interaction.reply({
            content: '❌ 날짜/시간 형식이 올바르지 않습니다.\n예: 날짜 `2026-04-10` 시간 `20:00`',
            ephemeral: true,
          });
        }
        if (datetime < new Date()) {
          return interaction.reply({
            content: '❌ 과거 시간으로는 이벤트를 생성할 수 없습니다.',
            ephemeral: true,
          });
        }

        await interaction.deferReply();

        const { createEvent, createEventEmbed } = require('./services/eventService');
        const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

        const event = createEvent({
          guildId: interaction.guild.id,
          channelId: interaction.channel.id,
          messageId: null,
          creatorId: interaction.user.id,
          creatorName: interaction.member.displayName,
          title,
          description,
          datetime: datetime.toISOString(),
          repeat: 'none',
        });

        const embed = createEventEmbed(event);
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`event_join_${event.id}`)
            .setLabel('✅ 참가 / 취소')
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`event_list_${event.id}`)
            .setLabel('📋 참가자 목록')
            .setStyle(ButtonStyle.Secondary),
        );

        const reply = await interaction.editReply({ embeds: [embed], components: [row] });

        // messageId 업데이트
        const events = require('./services/eventService').loadEvents();
        if (events[event.id]) {
          events[event.id].messageId = reply.id;
          require('fs').writeFileSync(
            require('path').join(__dirname, '../data/events.json'),
            JSON.stringify(events, null, 2)
          );
        }
      }
    } catch (error) {
      console.error('모달 처리 오류:', error);
      const msg = { content: '❌ 처리 중 오류가 발생했습니다.', ephemeral: true };
      if (interaction.replied || interaction.deferred) await interaction.followUp(msg);
      else await interaction.reply(msg);
    }
    return;
  }

  // 슬래시 명령어 처리
  if (interaction.isChatInputCommand()) {
    const command = client.commands.get(interaction.commandName);

    if (!command) {
      console.error(`명령어를 찾을 수 없음: ${interaction.commandName}`);
      return;
    }

    try {
      await command.execute(interaction);
    } catch (error) {
      console.error(`명령어 실행 오류 (${interaction.commandName}):`, error);

      const errorMsg = {
        content: '❌ 명령어 실행 중 오류가 발생했습니다.',
        ephemeral: true,
      };

      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(errorMsg);
      } else {
        await interaction.reply(errorMsg);
      }
    }
  }

  // 셀렉트 메뉴 처리 (서버 구성 템플릿 선택 + 폐지된 게임 선택 안내)
  if (interaction.isStringSelectMenu()) {
    if (interaction.customId === 'template_select') {
      const setupCommand = client.commands.get('서버구성');
      if (setupCommand?.handleSelect) {
        try {
          await setupCommand.handleSelect(interaction);
        } catch (error) {
          console.error('템플릿 선택 오류:', error);
        }
      }
    }

    // 🎮 예전 환영 메시지의 게임 선택 메뉴 (폐지됨 — 안내만)
    if (interaction.customId === 'game_select') {
      try {
        await handleRetiredGameSelect(interaction);
      } catch (error) {
        console.error('게임 선택 오류:', error);
      }
    }
  }

  // 유저 셀렉트 메뉴 처리 (임시 음성방 멤버 추방)
  if (interaction.isUserSelectMenu()) {
    if (interaction.customId.startsWith('tv_kick_select:')) {
      try {
        await handleVoicePanelSelect(interaction);
      } catch (error) {
        console.error('임시 음성방 추방 선택 오류:', error);
        const msg = { content: '❌ 멤버 추방 처리 중 오류가 발생했습니다.', components: [] };
        const sendErr = interaction.replied || interaction.deferred
          ? interaction.followUp({ ...msg, ephemeral: true })
          : interaction.update(msg);
        await sendErr.catch(() => {});
      }
      return;
    }
  }

  // 버튼 처리 (서버 구성 확인/취소 + 이벤트)
  if (interaction.isButton()) {

    // 🎙️ 임시 음성방 1클릭 버튼 패널
    if (interaction.customId.startsWith('tv_')) {
      try {
        await handleVoicePanelButton(interaction);
      } catch (error) {
        console.error('임시 음성방 버튼 오류:', error);
        const msg = { content: '❌ 음성방 설정 처리 중 오류가 발생했습니다.', ephemeral: true };
        const sendErr = interaction.replied || interaction.deferred
          ? interaction.followUp(msg)
          : interaction.reply(msg);
        await sendErr.catch(() => {});
      }
      return;
    }

    // 📢 공지 미리보기 게시/취소 버튼
    if (interaction.customId.startsWith('notice_post:') || interaction.customId.startsWith('notice_cancel:')) {
      try {
        await client.commands.get('공지').handleButton(interaction);
      } catch (error) {
        console.error('공지 버튼 오류:', error);
        const msg = { content: '❌ 공지 게시 중 오류가 발생했습니다.', ephemeral: true };
        const sendErr = interaction.replied || interaction.deferred
          ? interaction.followUp(msg)
          : interaction.reply(msg);
        await sendErr.catch((replyErr) => console.error('공지 버튼 오류 응답 실패:', replyErr.message));
      }
      return;
    }

    // 이벤트 참가/목록 버튼
    if (interaction.customId.startsWith('event_')) {
      const eventCommand = client.commands.get('이벤트');
      if (eventCommand?.handleButton) {
        try {
          await eventCommand.handleButton(interaction);
        } catch (error) {
          console.error('이벤트 버튼 오류:', error);
          if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: '❌ 오류가 발생했습니다.', ephemeral: true });
          }
        }
      }
      return;
    }

    // 🗳️ 투표 버튼
    if (interaction.customId.startsWith('vote_')) {
      try {
        await handleVoteButton(interaction);
      } catch (error) {
        console.error('투표 버튼 오류:', error);
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: '❌ 오류가 발생했습니다.', ephemeral: true });
        }
      }
      return;
    }

    if (interaction.customId.startsWith('confirm_setup')) {
      const setupCommand = client.commands.get('서버구성');
      if (setupCommand?.handleConfirm) {
        try {
          await setupCommand.handleConfirm(interaction);
        } catch (error) {
          console.error('서버 구성 오류:', error);
        }
      }
    }

    if (interaction.customId === 'cancel_setup') {
      await interaction.update({
        content: '❌ 서버 구성이 취소되었습니다.',
        embeds: [],
        components: [],
      });
    }
  }
});

// ============================================
// 멤버 입장 이벤트 (환영 메시지 + 게임 선택)
// ============================================
client.on(Events.GuildMemberAdd, async (member) => {
  try {
    await handleMemberJoin(member);
  } catch (error) {
    console.error('환영 메시지 오류:', error);
  }
});

// ============================================
// 메시지 이벤트 (XP 시스템)
// ============================================
client.on(Events.MessageCreate, async (message) => {
  // 봇 메시지 무시
  if (message.author.bot) return;

  // DM 무시
  if (!message.guild) return;

  try {
    const result = await addXp(message.guild.id, message.author.id);

    // 🎉 레벨업 알림
    if (result.leveledUp) {
      const embed = createLevelUpEmbed(message.member, result.newLevel);
      await message.channel.send({ embeds: [embed] });
    }
  } catch (error) {
    console.error('XP 처리 오류:', error);
  }

  // ✨ Gemini 전용 채널 자동 응답 (순수 대화·이미지 전용)
  try {
    await handleGeminiMessage(message);
  } catch (error) {
    console.error('Gemini 처리 오류:', error);
  }

  // 🔗 X · 인스타 릴스 · 틱톡 영상 미리보기 자동 복구
  try {
    await handleLinkFix(message);
  } catch (error) {
    console.error('링크 미리보기 복구 오류:', error);
  }
});

// ============================================
// 음성 채널 이벤트 (임시 방 생성/삭제)
// ============================================
client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  try {
    await handleVoiceStateUpdate(oldState, newState);
  } catch (error) {
    console.error('음성 상태 업데이트 오류:', error);
  }
});

// ============================================
// 에러 핸들링
// ============================================
client.on('error', (error) => {
  console.error('클라이언트 에러:', error);
});

process.on('unhandledRejection', (error) => {
  console.error('처리되지 않은 프로미스 거부:', error);
  void shutdown('처리되지 않은 Promise 오류', 1);
});

process.on('uncaughtException', (error) => {
  console.error('처리되지 않은 예외:', error);
  void shutdown('처리되지 않은 예외', 1);
});

async function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`\n⏹️ 봇 종료 중: ${reason}`);
  const forceExit = setTimeout(() => process.exit(exitCode), 5000);
  forceExit.unref();

  try {
    if (stopRequestTimer) clearInterval(stopRequestTimer);
    stopUnifiedPatchScheduler();
    stopLckScheduler();
    stopFreeGameScheduler();
    stopEventScheduler();
    stopLolTracker();
    stopTracker();

    if (dashboardServer) {
      await new Promise((resolve, reject) => {
        dashboardServer.close((error) => (error ? reject(error) : resolve()));
      });
    }

    await closeBrowser();
    await client.destroy();
    await pool.end();
  } catch (error) {
    console.error('종료 처리 오류:', error);
  } finally {
    clearTimeout(forceExit);
    process.exit(exitCode);
  }
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGHUP', () => void shutdown('SIGHUP'));
process.once('beforeExit', (code) => {
  if (!shuttingDown && code === 0) process.exitCode = 1;
});

if (localTaskControl) {
  stopRequestTimer = setInterval(() => {
    if (!fs.existsSync(localTaskControl.stopRequestPath)) return;

    try {
      fs.unlinkSync(localTaskControl.stopRequestPath);
    } catch (error) {
      console.error('로컬 중지 요청 파일 삭제 실패:', error);
    }
    void shutdown('로컬 중지 요청');
  }, 1000);
}

// ============================================
// 로그인
// ============================================
client.login(process.env.DISCORD_TOKEN).catch((error) => {
  console.error('❌ Discord 로그인 실패:', error.message);
  void shutdown('Discord 로그인 실패', 1);
});
