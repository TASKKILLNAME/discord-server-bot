const axios = require('axios');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const { linkCard, chzzkImage, unixSeconds } = require('../utils/cardLayout');

const LCK_CHANNELS_FILE = path.join(__dirname, '../../data/lckChannels.json');
const LAST_MATCH_FILE = path.join(__dirname, '../../data/lastLckMatch.json');

const CHZZK_API = 'https://api.chzzk.naver.com';

let scheduledTask = null;

// ============================================
// 📁 서버별 LCK 알림 채널 데이터 관리
// ============================================
function loadLckChannels() {
  try {
    if (fs.existsSync(LCK_CHANNELS_FILE)) {
      return JSON.parse(fs.readFileSync(LCK_CHANNELS_FILE, 'utf-8'));
    }
  } catch (err) {
    console.error('LCK 채널 데이터 로드 오류:', err);
  }
  return {};
}

function saveLckChannels(data) {
  try {
    const dir = path.dirname(LCK_CHANNELS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LCK_CHANNELS_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('LCK 채널 데이터 저장 오류:', err);
  }
}

function normalizeSubscriptions(entry) {
  if (!entry) return [];
  if (Array.isArray(entry.subscriptions)) return entry.subscriptions.filter((s) => s?.chzzkChannelId);
  if (entry.chzzkChannelId) return [entry];
  return [];
}

function getGuildSubscriptions(guildId) {
  return normalizeSubscriptions(loadLckChannels()[guildId]);
}

function addChzzkSubscription(guildId, discordChannelId, chzzkChannelId, chzzkChannelName) {
  const data = loadLckChannels();
  const list = normalizeSubscriptions(data[guildId]).filter((s) => s.chzzkChannelId !== chzzkChannelId);
  list.push({
    discordChannelId,
    chzzkChannelId,
    chzzkChannelName: chzzkChannelName || 'LCK',
    setAt: new Date().toISOString(),
  });
  data[guildId] = { subscriptions: list };
  saveLckChannels(data);
  return list;
}

function setLckChannel(guildId, discordChannelId, chzzkChannelId, chzzkChannelName) {
  return addChzzkSubscription(guildId, discordChannelId, chzzkChannelId, chzzkChannelName);
}

function removeChzzkSubscription(guildId, chzzkChannelId) {
  const data = loadLckChannels();
  if (!chzzkChannelId) {
    delete data[guildId];
    saveLckChannels(data);
    return true;
  }
  const prev = normalizeSubscriptions(data[guildId]);
  const next = prev.filter((s) => s.chzzkChannelId !== chzzkChannelId);
  if (next.length === prev.length) return false;
  if (next.length === 0) delete data[guildId];
  else data[guildId] = { subscriptions: next };
  saveLckChannels(data);
  return true;
}

function removeLckChannel(guildId, chzzkChannelId) {
  return removeChzzkSubscription(guildId, chzzkChannelId);
}

function getLckChannel(guildId) {
  return getGuildSubscriptions(guildId)[0] || null;
}

function getAllLckChannels() {
  const all = loadLckChannels();
  const out = [];
  for (const [guildId, entry] of Object.entries(all)) {
    for (const sub of normalizeSubscriptions(entry)) {
      out.push({ guildId, ...sub });
    }
  }
  return out;
}

// ============================================
// 📁 마지막 알림 LCK 매치 상태 관리
// ============================================
function loadLastMatch() {
  try {
    if (fs.existsSync(LAST_MATCH_FILE)) {
      return JSON.parse(fs.readFileSync(LAST_MATCH_FILE, 'utf-8'));
    }
  } catch (err) {
    console.error('LCK 매치 데이터 로드 오류:', err);
  }
  return {};
}

function matchStateKey(guildId, chzzkChannelId) {
  return guildId ? `${guildId}:${chzzkChannelId}` : chzzkChannelId;
}

function saveLastMatch(key, data) {
  try {
    const dir = path.dirname(LAST_MATCH_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const all = loadLastMatch();
    all[key] = data;
    fs.writeFileSync(LAST_MATCH_FILE, JSON.stringify(all, null, 2));
  } catch (err) {
    console.error('LCK 매치 데이터 저장 오류:', err);
  }
}

function getLastMatch(chzzkChannelId, guildId) {
  const all = loadLastMatch();
  if (guildId) {
    return all[matchStateKey(guildId, chzzkChannelId)] || { liveId: null, title: null };
  }
  return all[chzzkChannelId] || { liveId: null, title: null };
}

// ============================================
// 🔍 Chzzk API 연동
// ============================================

/**
 * Chzzk 채널 검색
 */
async function searchChzzkChannel(keyword) {
  try {
    const response = await axios.get(`${CHZZK_API}/service/v1/search/channels`, {
      params: { keyword, offset: 0, size: 10 },
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      },
      timeout: 10000,
    });

    const content = response.data?.content;
    if (!content?.data || !Array.isArray(content.data)) return [];

    return content.data.map((item) => ({
      channelId: item.channel?.channelId || '',
      channelName: item.channel?.channelName || '',
      followerCount: item.channel?.followerCount || 0,
      isLive: item.channel?.openLive || false,
    }));
  } catch (err) {
    console.error('Chzzk 채널 검색 실패:', err.message);
    return [];
  }
}

/**
 * Chzzk 채널 기본 정보 조회 (오프라인 채널 존재 여부 확인용)
 */
async function getChannelInfo(chzzkChannelId) {
  try {
    const response = await axios.get(
      `${CHZZK_API}/service/v1/channels/${encodeURIComponent(chzzkChannelId)}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        timeout: 10000,
      }
    );
    const content = response.data?.content;
    if (!content?.channelId) return null;
    return {
      channelId: content.channelId,
      channelName: content.channelName || content.channelId,
      openLive: Boolean(content.openLive),
    };
  } catch (err) {
    if (err.response?.status === 404) return null;
    console.error(`Chzzk 채널 정보 조회 실패 (${chzzkChannelId}):`, err.message);
    return null;
  }
}

/**
 * Chzzk 채널 라이브 정보 가져오기
 */
async function getLiveDetail(chzzkChannelId) {
  try {
    const response = await axios.get(
      `${CHZZK_API}/service/v2/channels/${chzzkChannelId}/live-detail`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        timeout: 10000,
      }
    );

    const content = response.data?.content;
    if (!content) return null;

    return {
      liveId: content.liveId,
      liveTitle: content.liveTitle || '',
      status: content.status, // 'OPEN' | 'CLOSE'
      categoryType: content.categoryType || '',
      liveCategory: content.liveCategory || '',
      concurrentUserCount: content.concurrentUserCount || 0,
      liveImageUrl: content.liveImageUrl || null,
      channelId: content.channel?.channelId || chzzkChannelId,
      channelName: content.channel?.channelName || '',
    };
  } catch (err) {
    // 404 = 채널 없음 or 방송 없음
    if (err.response?.status === 404) return null;
    console.error(`Chzzk 라이브 정보 가져오기 실패 (${chzzkChannelId}):`, err.message);
    return null;
  }
}

const OFFICIAL_LCK_CHANNEL_ID = '9381e7d6816e6d915a4b113c0c79c741';

function isLckChannel(chzzkChannelId, chzzkChannelName, liveChannelName) {
  if (chzzkChannelId === OFFICIAL_LCK_CHANNEL_ID) return true;
  return /\blck\b/i.test(String(chzzkChannelName || '')) || /\blck\b/i.test(String(liveChannelName || ''));
}

// ============================================
// 📡 팀 이름 파싱
// ============================================

/**
 * 방송 제목에서 대전 팀 추출
 * 예: "2026 LCK 스프링 || T1 vs Gen.G"  →  ["T1", "Gen.G"]
 * 예: "[LIVE] T1 vs 한화생명 | LCK Spring"  →  ["T1", "한화생명"]
 */
function parseTeams(title) {
  if (!title) return null;

  // "팀A vs 팀B" 또는 "팀A VS 팀B" 패턴
  const vsMatch = title.match(/([^\s|[\]()]+(?:\s[^\s|[\]()vs]+)*)\s+[Vv][Ss]\.?\s+([^\s|[\]()]+(?:\s[^\s|[\]()]+)*)/);
  if (vsMatch) {
    const team1 = vsMatch[1].trim().replace(/[[\]|]/g, '').trim();
    const team2 = vsMatch[2].trim().replace(/[[\]|]/g, '').trim();
    if (team1 && team2) return [team1, team2];
  }

  return null;
}

// ============================================
// 📣 LCK 알림 전송
// ============================================

function lckMessage(liveData, teams, chzzkChannelId, fallbackChannelName = null) {
  const liveUrl = `https://chzzk.naver.com/live/${chzzkChannelId}`;
  const matchup = teams && teams.length === 2;
  const channelLabel = liveData.channelName || fallbackChannelName || 'LCK';
  const eyebrow = matchup
    ? '● LIVE  ·  CHZZK  ·  LCK 경기 시작'
    : `● LIVE  ·  CHZZK  ·  ${channelLabel}`;
  return linkCard({
    accent: 0x00ffa3, // 치지직 네온 민트
    eyebrow,
    heading: matchup
      ? `# ${teams[0]}  vs  ${teams[1]}`
      : `## ${liveData.liveTitle || `${channelLabel} 방송 시작`}`,
    subheading: matchup && liveData.liveTitle ? liveData.liveTitle : null,
    image: chzzkImage(liveData.liveImageUrl),
    meta: [
      `**${(liveData.concurrentUserCount || 0).toLocaleString('ko-KR')}명** 시청 중`,
      channelLabel,
    ],
    submeta: `<t:${unixSeconds(new Date())}:t> 방송 감지`,
    button: { label: '치지직에서 보기', url: liveUrl },
  });
}

async function sendLckNotification(channel, liveData, teams, chzzkChannelId, fallbackChannelName = null) {
  await channel.send(lckMessage(liveData, teams, chzzkChannelId, fallbackChannelName));
}

// ============================================
// 🔄 LCK 라이브 체크 스케줄러
// ============================================

/**
 * 모든 등록된 서버의 Chzzk 채널 라이브 상태 체크
 */
async function checkLckLive(client) {
  const servers = getAllLckChannels();
  if (servers.length === 0) return;

  // 중복 채널 ID 방지: 같은 chzzkChannelId는 한 번만 API 호출
  const checkedChannels = new Map();

  for (const server of servers) {
    const { guildId, discordChannelId, chzzkChannelId, chzzkChannelName } = server;

    if (!chzzkChannelId) continue;

    let liveData;
    if (checkedChannels.has(chzzkChannelId)) {
      liveData = checkedChannels.get(chzzkChannelId);
    } else {
      liveData = await getLiveDetail(chzzkChannelId);
      checkedChannels.set(chzzkChannelId, liveData);
    }

    if (!liveData || liveData.status !== 'OPEN') continue;

    const lastMatch = getLastMatch(chzzkChannelId, guildId);

    // 이미 알림을 보낸 라이브 세션이면 스킵
    if (lastMatch.liveId === liveData.liveId) continue;

    console.log(`🏆 치지직 라이브 감지! (채널: ${chzzkChannelName}, 제목: ${liveData.liveTitle})`);

    // 라이브 ID 저장 (서버×채널별 중복 알림 방지)
    saveLastMatch(matchStateKey(guildId, chzzkChannelId), {
      liveId: liveData.liveId,
      title: liveData.liveTitle,
      notifiedAt: new Date().toISOString(),
    });

    // 팀 파싱은 LCK 채널에만 적용 (일반 스트리머의 'T1 vs GenG 같이보기' 오인 방지)
    const teams = isLckChannel(chzzkChannelId, chzzkChannelName, liveData.channelName)
      ? parseTeams(liveData.liveTitle)
      : null;

    // Discord 알림 전송
    try {
      const discordChannel = await client.channels.fetch(discordChannelId);
      if (discordChannel) {
        await sendLckNotification(discordChannel, liveData, teams, chzzkChannelId, chzzkChannelName);
        console.log(`✅ 치지직 방송 알림 전송 완료 (서버: ${guildId}, 채널: ${chzzkChannelName || chzzkChannelId})`);
      }
    } catch (err) {
      console.error(`❌ LCK 알림 전송 실패 (서버: ${guildId}):`, err.message);
    }
  }
}

/**
 * 봇 시작 시 현재 라이브 상태 동기화 (알림 없음, 중복 알림 방지)
 */
async function syncCurrentLive() {
  try {
    const subscriptions = getAllLckChannels();
    const fetchedLive = new Map();

    for (const { guildId, chzzkChannelId, chzzkChannelName } of subscriptions) {
      if (!chzzkChannelId) continue;

      let liveData;
      if (fetchedLive.has(chzzkChannelId)) {
        liveData = fetchedLive.get(chzzkChannelId);
      } else {
        liveData = await getLiveDetail(chzzkChannelId);
        fetchedLive.set(chzzkChannelId, liveData);
      }

      if (liveData && liveData.status === 'OPEN' && liveData.liveId) {
        const lastMatch = getLastMatch(chzzkChannelId, guildId);
        if (lastMatch.liveId !== liveData.liveId) {
          saveLastMatch(matchStateKey(guildId, chzzkChannelId), {
            liveId: liveData.liveId,
            title: liveData.liveTitle,
            notifiedAt: null, // null = 알림 안 보냄 (동기화만)
          });
          console.log(`📋 치지직 현재 라이브 기록 완료 (알림 없음): ${chzzkChannelName} - ${liveData.liveTitle}`);
        }
      }
    }
  } catch (err) {
    console.error('치지직 라이브 동기화 실패:', err.message);
  }
}

/**
 * LCK 알림 스케줄러 시작 (5분마다 체크)
 */
async function startLckScheduler(client) {
  const servers = getAllLckChannels();

  if (servers.length === 0) {
    console.log('⚠️ LCK 알림이 설정된 서버가 없습니다.');
  } else {
    console.log(`🏆 LCK 알림 스케줄러 시작 (5분 간격, ${servers.length}개 서버)`);
  }

  // ✅ 시작 전 현재 라이브 동기화 (봇 재시작 시 중복 알림 방지)
  console.log('🔍 LCK 초기 라이브 상태 동기화 (알림 없음)...');
  await syncCurrentLive();

  // 5분마다 라이브 체크
  scheduledTask = cron.schedule('*/5 * * * *', async () => {
    await checkLckLive(client);
  });
}

function stopLckScheduler() {
  if (scheduledTask) {
    scheduledTask.stop();
    console.log('⏹️ LCK 알림 스케줄러 중지됨');
  }
}

module.exports = {
  lckMessage,
  startLckScheduler,
  stopLckScheduler,
  checkLckLive,
  searchChzzkChannel,
  getChannelInfo,
  getLiveDetail,
  isLckChannel,
  parseTeams,
  addChzzkSubscription,
  removeChzzkSubscription,
  getGuildSubscriptions,
  setLckChannel,
  removeLckChannel,
  getLckChannel,
  getAllLckChannels,
  loadLckChannels,
};
