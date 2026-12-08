'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');

const { loadWithMocks } = require('./helpers/load-with-mocks');
const { buttons } = require('./helpers/v2');

const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const textOf = (payload) => JSON.stringify(payload.components.map((c) => (c.toJSON ? c.toJSON() : c)));

// ============================================
// 1. 임시 음성방 1클릭 버튼 패널
// ============================================
test('임시 음성방 패널: 5개 버튼, 그림 이모지 없음, 잠금 토글·비방장 거부·게스트 초대 규칙 검증', async () => {
  const tempVoiceService = require('../src/services/tempVoiceService');
  const tempVoicePanel = require('../src/services/tempVoicePanel');

  const channelId = 'vc-panel-test-1';
  let channelName = '동준의 방';
  let userLimit = 0;
  const edits = [];
  const invitesCreated = [];

  const mockChannel = {
    id: channelId,
    get name() { return channelName; },
    get userLimit() { return userLimit; },
    parentId: 'cat-voice',
    guild: {
      id: 'g-1',
      roles: { everyone: { id: 'g-1' } },
      members: {
        me: { id: 'bot-1' },
        fetch: async (id) => {
          if (id === 'owner-1') return ownerMember;
          if (id === 'guest-2') return guestMember;
          if (id === 'staff-3') return staffMember;
          return null;
        },
      },
    },
    permissionsFor: () => ({ has: () => true }),
    members: new Map(),
    permissionOverwrites: {
      cache: new Map(),
      edit: async (target, perms) => {
        edits.push({ target, perms });
      },
      delete: async () => {},
    },
    setName: async (next) => { channelName = next; },
    setUserLimit: async (next) => { userLimit = next; },
    createInvite: async (opts) => {
      invitesCreated.push(opts);
      return { url: 'https://discord.gg/guest123' };
    },
  };

  const makeMember = (id, displayName, { staff = false, highestPos = 1 } = {}) => ({
    id,
    displayName,
    permissions: {
      has: (flag) => staff && (flag === PermissionFlagsBits.ManageChannels || flag === PermissionFlagsBits.Administrator),
    },
    roles: { highest: { position: highestPos } },
    voice: {
      channelId,
      disconnect: async () => { disconnected.push(id); },
    },
  });

  const disconnected = [];
  const ownerMember = makeMember('owner-1', '동준', { highestPos: 1 });
  const guestMember = makeMember('guest-2', '철수', { highestPos: 1 });
  const staffMember = makeMember('staff-3', '운영진', { staff: true, highestPos: 4 });
  mockChannel.members.set(ownerMember.id, ownerMember);

  tempVoiceService.activeTempChannels.set(channelId, {
    ownerId: ownerMember.id,
    guildId: 'g-1',
    createdAt: Date.now(),
    locked: false,
  });

  try {
    // 패널 구조 검증
    const panel = tempVoicePanel.buildVoicePanel(mockChannel, '동준', { locked: false });
    assert.equal(panel.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
    assert.doesNotMatch(textOf(panel), PICTOGRAPH);
    const panelButtons = buttons(panel);
    assert.equal(panelButtons.length, 5);
    assert.deepEqual(
      panelButtons.map((b) => b.label),
      ['이름 변경', '인원 제한', '방 잠금', '멤버 추방', '게스트 초대']
    );

    // 방장이 아닌 유저가 버튼 클릭 시 거부
    let lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_lock:${channelId}`,
      guild: { channels: { cache: new Map([[channelId, mockChannel]]) } },
      member: guestMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.match(lastReply.content, /방장이나 운영진만/);

    // 방장이 게스트 초대 클릭 → 공개방이므로 temporary: true 초대 링크 생성
    lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_guest:${channelId}`,
      guild: {
        channels: { cache: new Map([[channelId, mockChannel]]) },
        members: mockChannel.guild.members,
      },
      user: { tag: '동준#0001' },
      member: ownerMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(invitesCreated.length, 1);
    assert.equal(invitesCreated[0].temporary, true);
    assert.match(lastReply.content, /https:\/\/discord\.gg\/guest123/);

    // 방장이 잠금 버튼 클릭 → 잠금 전환 및 패널 업데이트
    let updatedPanel = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_lock:${channelId}`,
      guild: {
        channels: { cache: new Map([[channelId, mockChannel]]) },
        members: mockChannel.guild.members,
      },
      member: ownerMember,
      update: async (payload) => { updatedPanel = payload; },
    });
    assert.equal(tempVoiceService.activeTempChannels.get(channelId).locked, true);
    assert.equal(buttons(updatedPanel).find((b) => b.custom_id === `tv_lock:${channelId}`).label, '잠금 해제');

    // 잠긴 방에서는 게스트 초대 차단
    lastReply = null;
    await tempVoicePanel.handleVoicePanelButton({
      customId: `tv_guest:${channelId}`,
      guild: {
        channels: { cache: new Map([[channelId, mockChannel]]) },
        members: mockChannel.guild.members,
      },
      user: { tag: '동준#0001' },
      member: ownerMember,
      reply: async (payload) => { lastReply = payload; },
    });
    assert.match(lastReply.content, /방이 잠겨 있어서/);

    // 모달: 인원 제한 유효성 검증 및 반영
    lastReply = null;
    await tempVoicePanel.handleVoicePanelModal({
      customId: `tv_modal_limit:${channelId}`,
      guild: { channels: { cache: new Map([[channelId, mockChannel]]) } },
      member: ownerMember,
      fields: { getTextInputValue: () => '5' },
      reply: async (payload) => { lastReply = payload; },
    });
    assert.equal(userLimit, 5);
    assert.match(lastReply.content, /5명/);

    // 추방: 상위 운영진은 추방 불가, 일반 유저는 연결 해제 + Connect: false
    let selectUpdate = null;
    await tempVoicePanel.handleVoicePanelSelect({
      customId: `tv_kick_select:${channelId}`,
      guild: {
        channels: { cache: new Map([[channelId, mockChannel]]) },
        members: mockChannel.guild.members,
      },
      member: ownerMember,
      values: ['staff-3'],
      update: async (payload) => { selectUpdate = payload; },
    });
    assert.match(selectUpdate.content, /운영진은 방에서 내보낼 수 없어요/);

    await tempVoicePanel.handleVoicePanelSelect({
      customId: `tv_kick_select:${channelId}`,
      guild: {
        channels: { cache: new Map([[channelId, mockChannel]]) },
        members: mockChannel.guild.members,
      },
      member: ownerMember,
      values: ['guest-2'],
      update: async (payload) => { selectUpdate = payload; },
    });
    assert.deepEqual(disconnected, ['guest-2']);
    assert.match(selectUpdate.content, /철수/);
  } finally {
    tempVoiceService.activeTempChannels.delete(channelId);
  }
});

// ============================================
// 2. X · 인스타 · 틱톡 영상 미리보기 자동 복구
// ============================================
test('링크 복구: X/트위터/인스타/틱톡 변환, 스포일러·코드·꺾쇠 무시, 최대 3개, 원본 임베드 억제', async () => {
  const { extractFixedLinks, handleLinkFix } = require('../src/services/linkFixerService');

  const links = extractFixedLinks([
    'https://x.com/faker/status/123456789?s=20',
    'https://www.instagram.com/reel/ABC123xyz/?igsh=foo',
    'https://vt.tiktok.com/ZSY123abc/',
    'https://twitter.com/extra/status/999999999', // 4번째는 무시
  ].join('\n'));

  assert.deepEqual(links, [
    { label: 'X', url: 'https://fxtwitter.com/faker/status/123456789' },
    { label: 'Instagram', url: 'https://ddinstagram.com/reel/ABC123xyz' },
    { label: 'TikTok', url: 'https://vt.vxtiktok.com/ZSY123abc' },
  ]);

  // 숨김 표기 무시
  const suppressed = extractFixedLinks(
    '<https://x.com/a/status/1> ||https://x.com/b/status/2|| `https://instagram.com/reel/C1` ```https://vt.tiktok.com/Z1```'
  );
  assert.deepEqual(suppressed, []);

  // handleLinkFix 동작 확인 (멘션 비활성 + ManageMessages 있을 때 suppressEmbeds)
  const replies = [];
  let suppressedEmbeds = false;
  const handled = await handleLinkFix({
    guild: { members: { me: { id: 'bot-1' } } },
    channel: {
      permissionsFor: () => ({ has: (perm) => perm === PermissionFlagsBits.ManageMessages }),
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
});

// ============================================
// 3. 에픽게임즈 · 스팀 100% 무료 배포 게임 알림
// ============================================
test('무료 게임 알림: 에픽 파싱, V2 카드(이모지 없음·링크 버튼), DB 중복 방지 확인', async () => {
  const notified = new Set();
  const mockDb = {
    pool: {
      query: async (sql, params) => {
        if (sql.includes('SELECT guild_id, channel_id FROM free_game_channels')) {
          return { rows: [{ guild_id: 'g-free', channel_id: 'ch-free' }] };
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
      // 만료된 프로모션은 제외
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
    get: async (url) => {
      if (url.includes('epicgames')) {
        return { data: { data: { Catalog: { searchStore: { elements: sampleElements } } } } };
      }
      return { data: { items: [] } };
    },
  };

  const freeGamesService = loadWithMocks(
    path.resolve(__dirname, '../src/services/freeGamesService.js'),
    { '../db': mockDb, axios: mockAxios }
  );

  const parsed = freeGamesService.parseEpicElements(sampleElements, now);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, 'Strange Antiquities');
  assert.equal(parsed[0].url, 'https://store.epicgames.com/ko/p/strange-antiquities');

  const card = freeGamesService.freeGameCard(parsed[0]);
  assert.equal(card.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.doesNotMatch(textOf(card), PICTOGRAPH);
  const [btn] = buttons(card);
  assert.equal(btn.style, ButtonStyle.Link);
  assert.equal(btn.url, 'https://store.epicgames.com/ko/p/strange-antiquities');

  const sent = [];
  const fakeClient = {
    channels: { fetch: async () => ({ send: async (p) => { sent.push(p); } }) },
  };

  await freeGamesService.checkAndNotifyFreeGames(fakeClient);
  assert.equal(sent.length, 1);
  await freeGamesService.checkAndNotifyFreeGames(fakeClient);
  assert.equal(sent.length, 1, '이미 알린 게임은 중복 발송하지 않는다');
});

// ============================================
// 4. 치지직 방송 알림 다중 등록
// ============================================
test('치지직 다중 등록: 한 서버에 LCK + 스트리머 동시 등록, 개별 해제, 일반 스트리머 카드 포맷', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chzzk-multi-'));
  const dataFile = path.join(tmpDir, 'lckChannels.json');

  try {
    const chzzk = loadWithMocks(
      path.resolve(__dirname, '../src/services/chzzkService.js'),
      {
        axios: { get: async () => ({ data: { content: null } }) },
      }
    );

    // 임시 데이터 파일 대신 별도 경로를 쓰지 않으므로 테스트용 길드 ID로 검증 후 반드시 정리
    const testGuild = `test-multi-${Date.now()}`;
    try {
      chzzk.addChzzkSubscription(testGuild, 'ch-live', 'lck-id', 'LCK');
      chzzk.addChzzkSubscription(testGuild, 'ch-live', 'streamer-id', '침착맨');

      const subs = chzzk.getGuildSubscriptions(testGuild);
      assert.equal(subs.length, 2);
      assert.deepEqual(subs.map((s) => s.chzzkChannelId), ['lck-id', 'streamer-id']);

      // 하나만 해제해도 나머지 유지
      const removed = chzzk.removeChzzkSubscription(testGuild, 'lck-id');
      assert.equal(removed, true);
      assert.equal(chzzk.getGuildSubscriptions(testGuild).length, 1);
      assert.equal(chzzk.getGuildSubscriptions(testGuild)[0].chzzkChannelId, 'streamer-id');

      // 일반 스트리머(매치업 없는) 방송 카드 검증
      const streamerCard = chzzk.lckMessage(
        { liveTitle: '오늘의 게임 방송', concurrentUserCount: 4200, liveImageUrl: 'https://img/s_{type}.jpg' },
        null,
        'streamer-id',
        '침착맨'
      );
      assert.equal(streamerCard.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
      assert.match(textOf(streamerCard), /CHZZK  ·  침착맨/);
      assert.match(textOf(streamerCard), /오늘의 게임 방송/);
      assert.doesNotMatch(textOf(streamerCard), PICTOGRAPH);
    } finally {
      chzzk.removeChzzkSubscription(testGuild);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    void dataFile;
  }
});

// ============================================
// 5. 안 읽은 채팅 3줄 요약 (/요약 + 여기서부터 요약)
// ============================================
test('채팅 요약: /요약 및 여기서부터 요약이 봇 메시지 제외 후 에페메랄 V2 카드로 응답', async () => {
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
    {
      '../services/geminiService': mockGemini,
      './summarize': summarizeCmd,
    }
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
    channel: {
      name: '자유채팅',
      messages: { fetch: async () => sampleMessages },
    },
    options: { getInteger: () => 30 },
    deferReply: async (opts) => { deferredOpts = opts; },
    editReply: async (payload) => { editedPayload = payload; },
  });

  assert.deepEqual(deferredOpts, { ephemeral: true });
  assert.equal(receivedLines.length, 3, '봇 메시지는 제외되고 시간순 정렬');
  assert.equal(receivedLines[0], '[철수]: 오늘 9시에 내전할 사람?');
  assert.equal(editedPayload.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.deepEqual(editedPayload.allowedMentions, { parse: [] });
  assert.doesNotMatch(textOf(editedPayload), PICTOGRAPH);

  // 컨텍스트 메뉴: 여기서부터 요약
  let ctxEdited = null;
  const target = mkMsg('m1', 1000, '철수', '오늘 9시에 내전할 사람?');
  const afterMap = new Map([
    ['m2', mkMsg('m2', 2000, '영희', '나 가능!')],
    ['m3', mkMsg('m3', 3000, '민수', '오케이 ㄱㄱ')],
  ]);

  await summarizeFromHereCmd.execute({
    guild: { id: 'g-sum' },
    user: { id: 'u-1' },
    targetMessage: target,
    channel: {
      name: '자유채팅',
      messages: { fetch: async () => afterMap },
    },
    deferReply: async () => {},
    editReply: async (payload) => { ctxEdited = payload; },
  });

  assert.equal(ctxEdited.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.match(textOf(ctxEdited), /선택한 메시지 이후/);
});

// ============================================
// 6. 채널별 고정 사용법 · #공지 명령어 모음 자동 동기화
// ============================================
test('채널 안내 동기화: 변경된 고정 메시지는 제자리 수정하고, 동일한 메시지는 API 재호출을 건너뛴다', async () => {
  const { ChannelType } = require('discord.js');
  const { GUIDE_DEFS, buildGuideCard, syncGuildGuides } = require('../src/services/channelGuides');

  assert.deepEqual(
    GUIDE_DEFS.map((d) => d.channelName),
    ['공지', '게임-정보', '봇-음악', '제미나이']
  );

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
    channels: {
      fetch: async () => new Map([
        ['c-notice', {
          name: '공지',
          type: ChannelType.GuildText,
          messages: { fetchPins: async () => ({ items: [{ message: otherAnnouncement }, { message: oldNoticeMsg }] }) },
        }],
        ['c-gemini', {
          name: '제미나이',
          type: ChannelType.GuildText,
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

  // 두 번째 실행 시 이미 최신화됐으므로 추가 수정 0회
  const second = await syncGuildGuides(mockGuild, { createIfMissing: false, botId: 'bot-1' });
  assert.deepEqual(second.updated, []);
  assert.deepEqual(second.unchanged, ['공지', '제미나이']);
  assert.equal(noticeEdits, 1);
});
