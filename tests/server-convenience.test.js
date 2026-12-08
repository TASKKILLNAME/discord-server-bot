'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const {
  ButtonStyle,
  ChannelType,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
} = require('discord.js');

const { loadWithMocks } = require('./helpers/load-with-mocks');
const { buttons } = require('./helpers/v2');

const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const textOf = (payload) => JSON.stringify(payload.components.map((c) => (c.toJSON ? c.toJSON() : c)));

function makeMemoryFs(initialFiles = {}) {
  const files = new Map();
  for (const [k, v] of Object.entries(initialFiles)) files.set(k, v);
  const keyOf = (p) => path.basename(String(p));
  return {
    files,
    module: {
      existsSync: (p) => files.has(keyOf(p)),
      readFileSync: (p) => {
        const key = keyOf(p);
        if (!files.has(key)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return files.get(key);
      },
      writeFileSync: (p, data) => { files.set(keyOf(p), String(data)); },
      mkdirSync: () => {},
    },
  };
}

// ============================================
// 1. 임시 음성방 1클릭 버튼 패널 + /방설정 동기화
// ============================================
test('임시 음성방 패널: 권한·쿨다운·상설 공개 채널 초대, 숨김 방 차단, deferUpdate 잠금 및 /방설정 동기화', async () => {
  const tempVoiceService = require('../src/services/tempVoiceService');
  const tempVoicePanel = require('../src/services/tempVoicePanel');
  const voiceCmd = require('../src/commands/voice');
  tempVoicePanel.resetPanelCooldownsForTests();

  const channelId = 'vc-panel-test-1';
  const publicVoiceId = 'vc-public-game';
  let channelName = '동준의 방';
  let userLimit = 0;
  const edits = [];
  const tempInvites = [];
  const publicInvites = [];
  const panelEdits = [];
  const disconnected = [];

  const makeMember = (id, displayName, { staff = false, highestPos = 1, canInvite = true } = {}) => ({
    id,
    displayName,
    canInvite,
    permissions: {
      has: (flag) => staff && (flag === PermissionFlagsBits.ManageChannels || flag === PermissionFlagsBits.Administrator),
    },
    roles: { highest: { position: highestPos } },
    voice: {
      channelId,
      get channel() { return mockChannel; },
      disconnect: async () => { disconnected.push(id); },
    },
  });

  const ownerMember = makeMember('owner-1', '동준', { highestPos: 1, canInvite: true });
  const tempGuestMember = makeMember('guest-2', '게스트', { highestPos: 0, canInvite: false });
  const staffMember = makeMember('staff-3', '운영진', { staff: true, highestPos: 4, canInvite: true });

  const everyoneRole = { id: 'g-1' };
  const botMember = { id: 'bot-1' };

  const publicVoiceChannel = {
    id: publicVoiceId,
    name: '게임 음성',
    type: ChannelType.GuildVoice,
    parent: null,
    permissionsFor: (target) => {
      if (target === everyoneRole) {
        return new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]);
      }
      if (target === botMember) {
        return new PermissionsBitField([PermissionFlagsBits.CreateInstantInvite]);
      }
      return new PermissionsBitField(target?.canInvite ? [PermissionFlagsBits.CreateInstantInvite] : []);
    },
    createInvite: async (opts) => {
      publicInvites.push(opts);
      return { url: 'https://discord.gg/public-guest' };
    },
  };

  let mockParent = null;
  const mockChannel = {
    id: channelId,
    type: ChannelType.GuildVoice,
    get name() { return channelName; },
    get userLimit() { return userLimit; },
    get parent() { return mockParent; },
    guild: {
      id: 'g-1',
      roles: { everyone: everyoneRole },
      members: {
        me: botMember,
        fetch: async (id) => {
          if (id === 'owner-1') return ownerMember;
          if (id === 'guest-2') return tempGuestMember;
          if (id === 'staff-3') return staffMember;
          return null;
        },
      },
      channels: {
        cache: new Map(),
      },
    },
    members: new Map([[ownerMember.id, ownerMember], [tempGuestMember.id, tempGuestMember]]),
    messages: {
      fetch: async () => ({
        edit: async (payload) => { panelEdits.push(payload); },
      }),
    },
    permissionOverwrites: {
      cache: new Map(),
      edit: async (target, perms) => { edits.push({ target, perms }); },
      delete: async () => {},
    },
    setName: async (next) => { channelName = next; },
    setUserLimit: async (next) => { userLimit = next; },
    createInvite: async (opts) => {
      tempInvites.push(opts);
      return { url: 'https://discord.gg/should-not-use-temp' };
    },
  };
  mockChannel.guild.channels.cache.set(channelId, mockChannel);
  mockChannel.guild.channels.cache.set(publicVoiceId, publicVoiceChannel);

  tempVoiceService.activeTempChannels.set(channelId, {
    ownerId: ownerMember.id,
    ownerName: '동준',
    guildId: 'g-1',
    createdAt: Date.now(),
    locked: false,
    panelMessageId: 'panel-msg-1',
  });

  try {
    // 1) 패널 구조 검증
    const panel = tempVoicePanel.buildVoicePanel(mockChannel, '동준', { locked: false });
    assert.equal(panel.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
    assert.doesNotMatch(textOf(panel), PICTOGRAPH);
    const panelButtons = buttons(panel);
    assert.equal(panelButtons.length, 5);
    assert.deepEqual(
      panelButtons.map((b) => b.label),
      ['이름 변경', '인원 제한', '방 잠금', '멤버 추방', '게스트 초대']
    );

    // 2) 방장이 아닌 유저가 잠금 버튼 클릭 시 거부
    let lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_lock:${channelId}`,
      guild: mockChannel.guild,
      member: tempGuestMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.match(lastReply.content, /방장이나 운영진만/);

    // 3) 임시 게스트(CreateInstantInvite 권한 없음)는 방 안에 있어도 [게스트 초대] 차단
    lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_guest:${channelId}`,
      guild: mockChannel.guild,
      user: { tag: 'guest#0001' },
      member: tempGuestMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(publicInvites.length, 0);
    assert.match(lastReply.content, /초대 코드 만들기 권한/);

    // 4) 숨김 단톡방 안의 임시 방에서는 방장이라도 [게스트 초대] 차단
    mockParent = {
      type: ChannelType.GuildCategory,
      permissionOverwrites: {
        cache: new Map([
          [everyoneRole.id, { id: everyoneRole.id, type: OverwriteType.Role, deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]) }],
        ]),
      },
    };
    lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_guest:${channelId}`,
      guild: mockChannel.guild,
      user: { tag: '동준#0001' },
      member: ownerMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(publicInvites.length, 0);
    assert.match(lastReply.content, /숨김 단톡방/);
    mockParent = null;

    // 5) 공개 임시 방에서 방장이 [게스트 초대] 클릭 → 상설 공개 음성방(게임 음성) 대상 temporary:true, maxUses:5 발급
    lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_guest:${channelId}`,
      guild: mockChannel.guild,
      user: { tag: '동준#0001' },
      member: ownerMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(tempInvites.length, 0, '곧 삭제될 임시 방에 초대 링크를 만들지 않는다');
    assert.equal(publicInvites.length, 1);
    assert.equal(publicInvites[0].temporary, true);
    assert.equal(publicInvites[0].maxUses, 5);
    assert.match(lastReply.content, /게임 음성/);
    assert.match(lastReply.content, /https:\/\/discord\.gg\/public-guest/);

    // 6) 30초 쿨다운 중 연속 클릭 차단
    lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_guest:${channelId}`,
      guild: mockChannel.guild,
      user: { tag: '동준#0001' },
      member: ownerMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(publicInvites.length, 1);
    assert.match(lastReply.content, /초 뒤에 다시 발급/);

    // 7) tv_lock은 deferUpdate() 후 editReply()로 패널 갱신
    let deferredUpdate = false;
    let editedPanel = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_lock:${channelId}`,
      guild: mockChannel.guild,
      member: ownerMember,
      deferUpdate: async () => { deferredUpdate = true; },
      editReply: async (payload) => { editedPanel = payload; },
    });
    assert.equal(deferredUpdate, true);
    assert.equal(tempVoiceService.activeTempChannels.get(channelId).locked, true);
    assert.equal(buttons(editedPanel).find((b) => b.custom_id === `tv_lock:${channelId}`).label, '잠금 해제');

    // 8) 잠긴 방에서는 게스트 초대 차단
    tempVoicePanel.resetPanelCooldownsForTests();
    lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_guest:${channelId}`,
      guild: mockChannel.guild,
      user: { tag: '동준#0001' },
      member: ownerMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.match(lastReply.content, /방이 잠겨 있어서/);

    // 9) /방설정 공개 → state.locked=false 및 패널 메시지 자동 갱신
    const prevPanelEdits = panelEdits.length;
    await voiceCmd.unlock({ guild: mockChannel.guild, reply: async () => {} }, mockChannel);
    assert.equal(tempVoiceService.activeTempChannels.get(channelId).locked, false);
    assert.equal(panelEdits.length, prevPanelEdits + 1);
    assert.equal(buttons(panelEdits.at(-1)).find((b) => b.custom_id === `tv_lock:${channelId}`).label, '방 잠금');

    // 10) 모달: 이름 변경 + 인원 제한 반영
    lastReply = null;
    await tempVoicePanel.handleVoicePanelModal({
      customId: `tv_modal_rename:${channelId}`,
      guild: mockChannel.guild,
      member: ownerMember,
      fields: { getTextInputValue: () => '발로란트 5인팟' },
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(channelName, '🔊 발로란트 5인팟');
    assert.match(lastReply.content, /발로란트 5인팟/);

    lastReply = null;
    await tempVoicePanel.handleVoicePanelModal({
      customId: `tv_modal_limit:${channelId}`,
      guild: mockChannel.guild,
      member: ownerMember,
      fields: { getTextInputValue: () => '5' },
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(userLimit, 5);
    assert.match(lastReply.content, /5명/);

    // 11) 추방: 상위 운영진은 추방 불가, 일반 유저는 연결 해제 + Connect: false
    let selectUpdate = null;
    await tempVoicePanel.handleVoicePanelSelect({
      customId: `tv_kick_select:${channelId}`,
      guild: mockChannel.guild,
      member: ownerMember,
      values: ['staff-3'],
      update: async (payload) => { selectUpdate = payload; },
    });
    assert.match(selectUpdate.content, /운영진은 방에서 내보낼 수 없어요/);

    await tempVoicePanel.handleVoicePanelSelect({
      customId: `tv_kick_select:${channelId}`,
      guild: mockChannel.guild,
      member: ownerMember,
      values: ['guest-2'],
      update: async (payload) => { selectUpdate = payload; },
    });
    assert.deepEqual(disconnected, ['guest-2']);
    assert.match(selectUpdate.content, /게스트/);
  } finally {
    tempVoiceService.activeTempChannels.delete(channelId);
    tempVoicePanel.resetPanelCooldownsForTests();
  }
});

// ============================================
// 2. X · 인스타 · 틱톡 영상 미리보기 자동 복구
// ============================================
test('링크 복구: 순서 유지·숨김 무시·최대 3개, 읽기 전용 채널(SendMessages 없음)은 조용히 건너뜀', async () => {
  const { extractFixedLinks, handleLinkFix } = require('../src/services/linkFixerService');

  const links = extractFixedLinks([
    'https://x.com/faker/status/123456789?s=20',
    'https://www.instagram.com/reel/ABC123xyz/?igsh=foo',
    'https://vt.tiktok.com/ZSY123abc/',
    'https://twitter.com/extra/status/999999999',
  ].join('\n'));

  assert.deepEqual(links, [
    { label: 'X', url: 'https://fxtwitter.com/faker/status/123456789' },
    { label: 'Instagram', url: 'https://ddinstagram.com/reel/ABC123xyz' },
    { label: 'TikTok', url: 'https://vt.vxtiktok.com/ZSY123abc' },
  ]);

  const suppressed = extractFixedLinks(
    '<https://x.com/a/status/1> ||https://x.com/b/status/2|| `https://instagram.com/reel/C1` ```https://vt.tiktok.com/Z1```'
  );
  assert.deepEqual(suppressed, []);

  // 정상 채널: 답글 + 원본 임베드 숨김
  const replies = [];
  let suppressedEmbeds = false;
  const handled = await handleLinkFix({
    guild: { members: { me: { id: 'bot-1' } } },
    channel: {
      permissionsFor: () => new PermissionsBitField([PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages]),
    },
    author: { bot: false },
    content: '이거 봐 https://x.com/lck/status/424242',
    reply: async (payload) => { replies.push(payload); },
    suppressEmbeds: async (val) => { suppressedEmbeds = val; },
  });

  assert.equal(handled, true);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, '[X](https://fxtwitter.com/lck/status/424242)');
  assert.deepEqual(replies[0].allowedMentions, { parse: [], repliedUser: false });
  assert.equal(suppressedEmbeds, true);

  // 읽기 전용 채널: SendMessages 권한 없으면 답글 시도 없이 false 반환
  let readonlyReplyCalled = false;
  const skipped = await handleLinkFix({
    guild: { members: { me: { id: 'bot-1' } } },
    channel: {
      permissionsFor: () => new PermissionsBitField([PermissionFlagsBits.ViewChannel]),
    },
    author: { bot: false },
    content: 'https://x.com/lck/status/424242',
    reply: async () => { readonlyReplyCalled = true; },
  });
  assert.equal(skipped, false);
  assert.equal(readonlyReplyCalled, false);
});

// ============================================
// 3. 에픽게임즈 · 스팀 100% 무료 배포 게임 알림 + /무료게임
// ============================================
test('무료 게임 알림: 에픽·스팀 100% 필터링, 월 경계 없는 스팀 키, 단건 실패 격리 및 /무료게임 권한 검증', async () => {
  const notified = new Set();
  const seenQueries = [];
  let savedChannel = null;
  const mockDb = {
    pool: {
      query: async (sql, params) => {
        seenQueries.push(sql);
        if (sql.includes('SELECT guild_id, channel_id FROM free_game_channels')) {
          return { rows: [{ guild_id: 'g-free', channel_id: 'ch-free' }] };
        }
        if (sql.includes('INSERT INTO free_game_channels')) {
          savedChannel = params[1];
          return { rows: [] };
        }
        if (sql.includes('SELECT channel_id FROM free_game_channels')) {
          return { rows: savedChannel ? [{ channel_id: savedChannel }] : [] };
        }
        if (sql.includes('SELECT 1 FROM free_game_notified')) {
          return { rows: notified.has(`${params[0]}:${params[1]}`) ? [{ 1: 1 }] : [] };
        }
        if (sql.includes('INSERT INTO free_game_notified')) {
          notified.add(`${params[0]}:${params[1]}`);
          return { rows: [] };
        }
        return { rows: [] };
      },
    },
  };

  const now = Date.parse('2026-12-08T12:00:00.000Z');
  const sampleElements = [
    {
      id: 'epic-1',
      title: 'Strange Antiquities',
      description: '오컬트 골동품 상점을 운영하는 추리 게임',
      offerType: 'BASE_GAME',
      catalogNs: { mappings: [{ pageSlug: 'strange-antiquities' }] },
      price: { totalPrice: { originalPrice: 18400, discountPrice: 0, fmtPrice: { originalPrice: '₩18,400' } } },
      keyImages: [{ type: 'OfferImageWide', url: 'https://cdn.example/banner.jpg' }],
      promotions: {
        promotionalOffers: [{
          promotionalOffers: [{
            startDate: '2026-12-03T16:00:00.000Z',
            endDate: '2026-12-10T16:00:00.000Z',
            discountSetting: { discountPercentage: 0 },
          }],
        }],
      },
    },
    {
      id: 'epic-old',
      title: 'Old Game',
      price: { totalPrice: { originalPrice: 10000, discountPrice: 0 } },
      promotions: {
        promotionalOffers: [{
          promotionalOffers: [{
            startDate: '2026-11-01T00:00:00.000Z',
            endDate: '2026-11-08T00:00:00.000Z',
            discountSetting: { discountPercentage: 0 },
          }],
        }],
      },
    },
  ];

  const mockAxios = {
    get: async (url, config) => {
      if (url.includes('epicgames')) {
        return { data: { data: { Catalog: { searchStore: { elements: sampleElements } } } } };
      }
      if (url.includes('search/results')) {
        return {
          data: {
            items: [
              { name: 'Free Promo Game', logo: 'https://cdn/apps/11111/capsule.jpg' },
              { name: 'Free DLC', logo: 'https://cdn/apps/22222/capsule.jpg' },
            ],
          },
        };
      }
      if (url.includes('appdetails')) {
        const appId = config.params.appids;
        if (appId === '11111') {
          return {
            data: {
              11111: {
                data: {
                  type: 'game',
                  name: 'Free Promo Game',
                  short_description: '한시적 100% 무료 배포 게임',
                  price_overview: { discount_percent: 100, initial: 1500000, initial_formatted: '₩ 15,000' },
                  header_image: 'https://cdn.example/steam-11111.jpg',
                },
              },
            },
          };
        }
        return {
          data: {
            22222: {
              data: { type: 'dlc', name: 'Free DLC', price_overview: { discount_percent: 100, initial: 500000 } },
            },
          },
        };
      }
      return { data: {} };
    },
  };

  const freeGamesService = loadWithMocks(
    path.resolve(__dirname, '../src/services/freeGamesService.js'),
    { '../db': mockDb, axios: mockAxios }
  );

  // 에픽 + 스팀 파싱 검증
  const parsedEpic = freeGamesService.parseEpicElements(sampleElements, now);
  assert.equal(parsedEpic.length, 1);
  const steamGames = await freeGamesService.fetchSteamFreeGames();
  assert.equal(steamGames.length, 1, 'DLC는 제외하고 100% 할인 본편 게임만 포함');
  assert.equal(steamGames[0].key, 'steam:11111', '월 경계 중복을 막기 위해 월 문자열 없이 steam:appId 키 사용');

  // V2 카드 검증
  const card = freeGamesService.freeGameCard(parsedEpic[0]);
  assert.equal(card.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.doesNotMatch(textOf(card), PICTOGRAPH);
  const [btn] = buttons(card);
  assert.equal(btn.style, ButtonStyle.Link);
  assert.equal(btn.url, 'https://store.epicgames.com/ko/p/strange-antiquities');

  // 첫 게임 전송이 실패해도 두 번째 게임은 정상 전송(단건 격리) + 스팀은 30일 윈도우 쿼리 사용
  const sent = [];
  let attempt = 0;
  const fakeClient = {
    channels: {
      fetch: async () => ({
        send: async (p) => {
          attempt += 1;
          if (attempt === 1) throw new Error('400 Invalid image');
          sent.push(p);
        },
      }),
    },
  };

  await freeGamesService.checkAndNotifyFreeGames(fakeClient);
  assert.equal(sent.length, 1, '첫 번째 게임 전송이 실패해도 두 번째 게임은 정상 전송');
  assert.ok(seenQueries.some((q) => q.includes("INTERVAL '30 days'")), '스팀은 30일 중복 윈도우를 조회한다');

  // /무료게임 명령어 권한 및 설정 검증
  const freeGamesCmd = loadWithMocks(
    path.resolve(__dirname, '../src/commands/freeGames.js'),
    { '../services/freeGamesService': freeGamesService }
  );

  let nonAdminReply = null;
  await freeGamesCmd.execute({
    guild: { id: 'g-free' },
    member: { permissions: new PermissionsBitField() },
    options: { getSubcommand: () => '설정', getChannel: () => ({ id: 'ch-info' }) },
    reply: async (p) => { nonAdminReply = p; },
  });
  assert.match(nonAdminReply.content, /서버 관리 권한/);

  let adminReply = null;
  await freeGamesCmd.execute({
    guild: { id: 'g-free' },
    member: { permissions: new PermissionsBitField([PermissionFlagsBits.ManageGuild]) },
    options: { getSubcommand: () => '설정', getChannel: () => ({ id: 'ch-info', toString: () => '<#ch-info>' }) },
    reply: async (p) => { adminReply = p; },
  });
  assert.equal(savedChannel, 'ch-info');
  assert.match(adminReply.content, /알림을 받습니다/);
});

// ============================================
// 4. 치지직 방송 알림 다중 등록 (메모리 FS 완전 격리)
// ============================================
test('치지직 다중 등록: 메모리 FS 격리, 길드별 lastMatch 독립, 일반 스트리머 vs 오인 방지, 없는 ID 거절', async () => {
  // 구버전 unscoped 키(guild-A 기록)가 남아 있어도 guild-B의 첫 알림이 스킵되지 않아야 한다
  const memFs = makeMemoryFs({
    'lastLckMatch.json': JSON.stringify({
      'streamer-id': { liveId: 'live-99', title: 'T1 vs GenG 같이보기' },
    }),
  });

  const chzzk = loadWithMocks(
    path.resolve(__dirname, '../src/services/chzzkService.js'),
    {
      fs: memFs.module,
      'node-cron': { schedule: () => ({ stop() {} }) },
      axios: {
        get: async (url) => {
          if (url.includes('/streamer-id/live-detail')) {
            return {
              data: {
                content: {
                  liveId: 'live-99',
                  liveTitle: 'T1 vs GenG 같이보기',
                  status: 'OPEN',
                  concurrentUserCount: 4200,
                  liveImageUrl: 'https://img/s_{type}.jpg',
                  channel: { channelId: 'streamer-id', channelName: '침착맨' },
                },
              },
            };
          }
          return { data: { content: null } };
        },
      },
    }
  );

  chzzk.addChzzkSubscription('guild-B', 'ch-live', 'lck-id', 'LCK');
  chzzk.addChzzkSubscription('guild-B', 'ch-live', 'streamer-id', '침착맨');
  assert.equal(chzzk.getGuildSubscriptions('guild-B').length, 2);

  // 개별 해제 시 나머지 유지
  assert.equal(chzzk.removeChzzkSubscription('guild-B', 'lck-id'), true);
  assert.equal(chzzk.getGuildSubscriptions('guild-B').length, 1);

  // checkLckLive 실행 시 unscoped legacy 키에 막히지 않고 guild-B로 전송되며,
  // 일반 스트리머의 "T1 vs GenG 같이보기"는 LCK 경기 시작 카드가 아닌 스트리머 카드로 전송된다
  const sentCards = [];
  await chzzk.checkLckLive({
    channels: {
      fetch: async () => ({ send: async (payload) => { sentCards.push(payload); } }),
    },
  });
  assert.equal(sentCards.length, 1);
  assert.match(textOf(sentCards[0]), /CHZZK  ·  침착맨/);
  assert.doesNotMatch(textOf(sentCards[0]), /LCK 경기 시작/);
  assert.doesNotMatch(textOf(sentCards[0]), PICTOGRAPH);

  // /lck알림 설정: 존재하지 않는 채널 ID는 저장하지 않고 에러 안내
  const lckAlertCmd = loadWithMocks(
    path.resolve(__dirname, '../src/commands/lckAlert.js'),
    { '../services/chzzkService': chzzk }
  );
  let invalidReply = null;
  await lckAlertCmd.execute({
    guild: { id: 'guild-B' },
    options: {
      getSubcommand: () => '추가',
      getChannel: () => ({ id: 'ch-live' }),
      getString: () => 'nonexistent-channel-xyz',
    },
    deferReply: async () => {},
    editReply: async (p) => { invalidReply = p; },
  });
  assert.match(invalidReply.content, /찾을 수 없어요/);
  assert.equal(chzzk.getGuildSubscriptions('guild-B').length, 1, '없는 ID는 저장되지 않는다');
});

// ============================================
// 5. 안 읽은 채팅 3줄 요약 (실패 시 쿨다운/한도 미차감 · 장문 절단 · 컨텍스트 메뉴)
// ============================================
test('채팅 요약: API 실패 시 쿨다운·한도 미차감, 장문 출력 안전 절단, /요약·여기서부터 요약 동작', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';

  let failNext = true;
  let nextText = 'A'.repeat(4500);
  const geminiService = loadWithMocks(
    path.resolve(__dirname, '../src/services/geminiService.js'),
    {
      '../db': { pool: { query: async () => ({ rows: [] }) } },
      axios: {
        post: async () => {
          if (failNext) {
            const err = new Error('500 Upstream error');
            err.response = { status: 500 };
            throw err;
          }
          return {
            data: {
              candidates: [{ content: { parts: [{ text: nextText }] } }],
            },
          };
        },
      },
    }
  );
  geminiService.resetRuntimeStateForTests();

  try {
    // 1) API 실패 시 쿨다운·일일 사용량 차감 안 됨
    await assert.rejects(() =>
      geminiService.summarizeChatLines({
        guildId: 'g-sum',
        userId: 'u-1',
        channelName: '자유채팅',
        lines: ['[철수]: 안녕'],
        now: 1000,
      })
    );
    assert.equal(geminiService.getGuildDailyUsage('g-sum', 1000), 0);

    // 2) 직후 재시도(같은 시각)에도 쿨다운에 걸리지 않고 성공하며 3500자 이하로 안전 절단
    failNext = false;
    const res = await geminiService.summarizeChatLines({
      guildId: 'g-sum',
      userId: 'u-1',
      channelName: '자유채팅',
      lines: ['[철수]: 안녕'],
      now: 1500,
    });
    assert.ok(res.text.length <= 3500 && res.text.length > 0);
    assert.equal(geminiService.getGuildDailyUsage('g-sum', 1500), 1);

    // 3) 성공 후 15초 내 재호출은 쿨다운 적용
    const cooled = await geminiService.summarizeChatLines({
      guildId: 'g-sum',
      userId: 'u-1',
      channelName: '자유채팅',
      lines: ['[철수]: 안녕'],
      now: 5000,
    });
    assert.match(cooled.error, /초 뒤에 다시 요약/);

    // 4) /요약 및 여기서부터 요약 명령어 테스트
    let receivedLines = null;
    const mockGemini = {
      summarizeChatLines: async ({ lines }) => {
        receivedLines = lines;
        return { text: '• 오늘 저녁 9시에 내전하기로 함\n• 미드 자리가 아직 비어 있음\n• 9시 전까지 자유음성 집합' };
      },
    };
    const summarizeCmd = loadWithMocks(
      path.resolve(__dirname, '../src/commands/summarize.js'),
      { '../services/geminiService': mockGemini }
    );
    const summarizeFromHereCmd = loadWithMocks(
      path.resolve(__dirname, '../src/commands/summarizeFromHere.js'),
      { '../services/geminiService': mockGemini, './summarize': summarizeCmd }
    );

    const mkMsg = (id, ts, author, content, { bot = false } = {}) => ({
      id,
      createdTimestamp: ts,
      author: { bot, username: author },
      member: { displayName: author },
      content,
      attachments: new Map(),
    });

    const sampleMessages = new Map([
      ['m4', mkMsg('m4', 4000, '봇', '자동 메시지', { bot: true })],
      ['m1', mkMsg('m1', 1000, '철수', '오늘 9시에 내전할 사람?')],
      ['m2', mkMsg('m2', 2000, '영희', '나 가능! 미드 한 자리 비었대')],
      ['m3', mkMsg('m3', 3000, '민수', '9시 전에 자유음성 모이자')],
    ]);

    let editedPayload = null;
    let deferredOpts = null;
    await summarizeCmd.execute({
      guild: { id: 'g-sum' },
      user: { id: 'u-1' },
      channel: { name: '자유채팅', messages: { fetch: async () => sampleMessages } },
      options: { getInteger: () => 30 },
      deferReply: async (opts) => { deferredOpts = opts; },
      editReply: async (payload) => { editedPayload = payload; },
    });

    assert.deepEqual(deferredOpts, { ephemeral: true });
    assert.equal(receivedLines.length, 3);
    assert.equal(editedPayload.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
    assert.deepEqual(editedPayload.allowedMentions, { parse: [] });
    assert.doesNotMatch(textOf(editedPayload), PICTOGRAPH);

    let ctxEdited = null;
    await summarizeFromHereCmd.execute({
      guild: { id: 'g-sum' },
      user: { id: 'u-1' },
      targetMessage: mkMsg('m1', 1000, '철수', '오늘 9시에 내전할 사람?'),
      channel: {
        name: '자유채팅',
        messages: {
          fetch: async () => new Map([
            ['m2', mkMsg('m2', 2000, '영희', '나 가능!')],
            ['m3', mkMsg('m3', 3000, '민수', '오케이 ㄱㄱ')],
          ]),
        },
      },
      deferReply: async () => {},
      editReply: async (payload) => { ctxEdited = payload; },
    });

    assert.equal(ctxEdited.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
    assert.match(textOf(ctxEdited), /선택한 메시지 이후/);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    geminiService.resetRuntimeStateForTests();
  }
});

// ============================================
// 6. 채널별 고정 사용법 · #공지 명령어 모음 자동 동기화
// ============================================
test('채널 안내 동기화: 숨김 단톡방 동명 채널은 무시하고, 변경된 공개 고정 카드만 제자리 수정한다', async () => {
  const { GUIDE_DEFS, buildGuideCard, syncGuildGuides } = require('../src/services/channelGuides');

  assert.deepEqual(
    GUIDE_DEFS.map((d) => d.channelName),
    ['공지', '게임-정보', '봇-음악', '제미나이']
  );

  const everyoneRole = { id: 'g-1' };
  const privateParent = {
    type: ChannelType.GuildCategory,
    permissionOverwrites: {
      cache: new Map([
        [everyoneRole.id, { id: everyoneRole.id, type: OverwriteType.Role, deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]) }],
      ]),
    },
  };

  let noticeEdits = 0;
  let geminiEdits = 0;
  const freshGemini = buildGuideCard(GUIDE_DEFS.find((d) => d.channelName === '제미나이'));

  const oldNoticeMsg = {
    author: { id: 'bot-1', bot: true },
    components: [{ type: 17, components: [{ type: 10, content: '-# NOTICE\n## 서버 봇 명령어 모음' }, { type: 10, content: '구버전 내용' }] }],
    edit: async (payload) => {
      noticeEdits += 1;
      oldNoticeMsg.components = payload.components;
    },
  };
  const sameGeminiMsg = {
    author: { id: 'bot-1', bot: true },
    components: freshGemini.components,
    edit: async () => { geminiEdits += 1; },
  };
  const otherAnnouncement = {
    author: { id: 'bot-1', bot: true },
    components: [{ type: 17, components: [{ type: 10, content: '## 일반 공지사항' }] }],
    edit: async () => { throw new Error('다른 공지 메시지는 건드리면 안 된다'); },
  };

  const mockGuild = {
    id: 'g-1',
    roles: { everyone: everyoneRole },
    channels: {
      fetch: async () => new Map([
        // 숨김 단톡방 안에 동명의 #공지 채널이 먼저 있어도 절대 건드리지 않아야 한다
        ['c-private-notice', {
          name: '공지',
          type: ChannelType.GuildText,
          parent: privateParent,
          messages: {
            fetchPins: async () => { throw new Error('숨김 단톡방 채널은 조회하면 안 된다'); },
          },
        }],
        ['c-notice', {
          name: '공지',
          type: ChannelType.GuildText,
          parent: null,
          messages: { fetchPins: async () => ({ items: [{ message: otherAnnouncement }, { message: oldNoticeMsg }] }) },
        }],
        ['c-gemini', {
          name: '제미나이',
          type: ChannelType.GuildText,
          parent: null,
          messages: { fetchPins: async () => ({ items: [{ message: sameGeminiMsg }] }) },
        }],
      ]),
    },
  };

  const first = await syncGuildGuides(mockGuild, { createIfMissing: false, botId: 'bot-1' });
  assert.deepEqual(first.updated, ['공지']);
  assert.deepEqual(first.unchanged, ['제미나이']);
  assert.equal(noticeEdits, 1);
  assert.equal(geminiEdits, 0);

  const second = await syncGuildGuides(mockGuild, { createIfMissing: false, botId: 'bot-1' });
  assert.deepEqual(second.updated, []);
  assert.deepEqual(second.unchanged, ['공지', '제미나이']);
  assert.equal(noticeEdits, 1);
});
