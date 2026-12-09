'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { createRequire } = require('node:module');
const { texts, buttons } = require('./helpers/v2');

const PROJECT_ROOT = path.resolve(__dirname, '..');

test.beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
});

/**
 * CommonJS 모듈을 실제 network/DB 대신 지정한 stub으로 로드한다.
 * production module cache를 건드리지 않아 테스트끼리 상태가 섞이지 않는다.
 */
function loadModule(relativePath, mocks = {}) {
  const filename = path.join(PROJECT_ROOT, relativePath);
  const source = fs.readFileSync(filename, 'utf8');
  const localRequire = createRequire(filename);
  const testModule = { exports: {} };

  function requireWithMocks(request) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return localRequire(request);
  }

  const wrapper = new vm.Script(Module.wrap(source), { filename }).runInThisContext();
  wrapper.call(
    testModule.exports,
    testModule.exports,
    requireWithMocks,
    testModule,
    filename,
    path.dirname(filename)
  );
  return testModule.exports;
}

function createLolCrawlerFixture({
  lastUrl = null,
  latestUrl = 'https://www.leagueoflegends.com/ko-kr/news/game-updates/patch-25-18-notes/',
  saveError = null,
  beforeSelectReturn = null,
} = {}) {
  let state = lastUrl
    ? { lastUrl, lastTitle: '이전 패치' }
    : null;
  const calls = { list: 0, detail: 0, select: 0, insert: 0 };
  const articleBody = Array.from(
    { length: 60 },
    (_, index) => `챔피언 ${index + 1}의 능력치가 조정되었습니다.`
  ).join(' ');

  const axios = {
    async get(url) {
      if (url.includes('/news/tags/patch-notes/')) {
        calls.list++;
        return {
          data: `<a href="${latestUrl}"><h2>25.18 패치노트</h2></a>`,
        };
      }

      calls.detail++;
      return {
        data: `<article><h1>25.18 패치노트</h1><p>${articleBody}</p></article>`,
      };
    },
  };

  const pool = {
    async query(sql, params) {
      if (/^\s*SELECT/i.test(sql)) {
        calls.select++;
        const snapshot = state
          ? [{ last_url: state.lastUrl, last_title: state.lastTitle }]
          : [];
        if (beforeSelectReturn) await beforeSelectReturn();
        return { rows: snapshot };
      }

      if (/^\s*INSERT/i.test(sql)) {
        calls.insert++;
        if (saveError) throw saveError;
        state = { lastUrl: params[1], lastTitle: params[2] };
        return { rows: [] };
      }

      throw new Error(`예상하지 못한 SQL: ${sql}`);
    },
  };

  const crawler = loadModule('src/services/patchCrawler.js', {
    axios,
    '../db': { pool },
  });

  return { crawler, calls, getState: () => state };
}

function createBarrier(expectedArrivals) {
  let arrivals = 0;
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });

  return async () => {
    arrivals++;
    if (arrivals === expectedArrivals) release();
    await ready;
  };
}

function loadAiSummarizerWithoutApiKey() {
  return loadModule('src/services/aiSummarizer.js', {
    '@anthropic-ai/sdk': class AnthropicMustNotBeCreated {
      constructor() {
        throw new Error('fallback 테스트에서 Anthropic client를 생성하면 안 됩니다.');
      }
    },
    '../constants/aiModel': { AI_MODEL: 'offline-test-model' },
  });
}

function createSchedulerHarness({ summary, embedData, startupLastUrls = {} }) {
  const patchData = {
    title: '25.18 패치노트',
    url: 'https://example.invalid/patch-25-18',
    content: 'RAW_SCHEDULER_PATCH_CONTENT',
  };
  const sent = [];
  const startupSaves = [];
  const delivered = new Set();
  for (const game of ['lol', 'tft']) {
    if (!startupLastUrls[game]) delivered.add(`https://example.invalid/${game}/current`);
  }
  let scheduledCallback = null;

  const channel = {
    async send(payload) {
      sent.push(payload);
    },
  };

  const calls = {};
  const makeCrawler = (game, hasPatch) => ({
    async getLatestPatchUrl() {
      calls[game] = (calls[game] || 0) + 1;
      if (game === 'lol' && calls[game] > 1) return { url: patchData.url, title: patchData.title };
      return { url: `https://example.invalid/${game}/current`, title: `${game} current` };
    },
    async crawlPatchContent() { return patchData; },
    async loadLastPatch() {
      const currentUrl = `https://example.invalid/${game}/current`;
      return {
        lastUrl: Object.prototype.hasOwnProperty.call(startupLastUrls, game)
          ? startupLastUrls[game]
          : currentUrl,
        lastTitle: `${game} previous`,
      };
    },
    async saveLastPatch(data) {
      startupSaves.push({ game, ...data });
    },
    async checkForNewPatch() {
      return hasPatch ? patchData : null;
    },
    async forceGetLatestPatch() {
      return patchData;
    },
  });

  const lolCrawler = makeCrawler('lol', true);
  const tftCrawler = makeCrawler('tft', false);

  const scheduler = loadModule('src/services/unifiedPatchScheduler.js', {
    './patchDelivery': {
      canonicalUrl: value => value,
      async deliverPatch(game, channel, url, build) {
        if (delivered.has(url)) return true;
        for (const payload of await build()) {
          await channel.send(payload);
        }
        delivered.add(url);
        return true;
      },
    },
    'node-cron': {
      schedule(_expression, callback) {
        scheduledCallback = callback;
        return { stop() {} };
      },
    },
    '../db': {
      pool: {
        async query(sql, params) {
          if (/INSERT INTO patch_state/.test(sql)) return { rows: [] };
          if (/SELECT guild_id, channel_id FROM patch_channels/i.test(sql)) {
            return params[0] === 'lol'
              ? { rows: [{ guild_id: 'guild-1', channel_id: 'channel-1' }] }
              : { rows: [] };
          }
          throw new Error(`예상하지 못한 scheduler SQL: ${sql}`);
        },
      },
    },
    './patchCrawler': lolCrawler,
    './tftCrawler': tftCrawler,
    './aiSummarizer': {
      SUMMARY_FAILED_MARKER: '## AI 요약 실패',
      async summarizePatchNotes() {
        return summary;
      },
      formatForDiscord() {
        return embedData;
      },
      async extractStructuredPatchData() {
        return null;
      },
      async summarizeTftPatchNotes() {
        throw new Error('TFT 요약은 호출되면 안 됩니다.');
      },
      formatTftForDiscord() {
        throw new Error('TFT formatter는 호출되면 안 됩니다.');
      },
    },
  });

  const client = {
    channels: {
      async fetch(channelId) {
        assert.equal(channelId, 'channel-1');
        return channel;
      },
    },
  };

  return {
    scheduler,
    client,
    sent,
    startupSaves,
    patchData,
    calls,
    getScheduledCallback: () => scheduledCallback,
  };
}

test('시작 시 봇이 꺼진 사이 올라온 패치를 전송한다', async () => {
  const harness = createSchedulerHarness({
    summary: '## 패치 요약\n정상 요약',
    embedData: {
      title: '25.18 패치노트',
      url: 'https://example.invalid/patch-25-18',
      color: 0x1a78ae,
      footer: { text: 'offline test' },
      fields: [{ name: '패치 요약', value: '정상 요약' }],
    },
    startupLastUrls: { lol: 'https://example.invalid/lol/previous' },
  });

  await harness.scheduler.startUnifiedPatchScheduler(harness.client);

  // 카드 한 장 (원문은 카드 안 버튼)
  assert.equal(harness.sent.length, 1);
  assert.deepEqual(harness.startupSaves, []);
  // TFT 는 당분간 꺼져 있으므로 크롤링조차 하지 않는다
  assert.equal(harness.calls.tft, undefined);
  await harness.getScheduledCallback()();
  assert.equal(harness.calls.tft, undefined);

  harness.scheduler.stopUnifiedPatchScheduler();
});

test('동일한 URL은 새 패치로 반환하지 않고 상세 페이지와 DB 저장을 건너뛴다', async () => {
  const url = 'https://www.leagueoflegends.com/ko-kr/news/game-updates/patch-25-18-notes/';
  const { crawler, calls } = createLolCrawlerFixture({ lastUrl: url, latestUrl: url });

  const result = await crawler.checkForNewPatch();

  assert.equal(result, null);
  assert.equal(calls.detail, 0);
  assert.equal(calls.insert, 0);
});

test('crawler parser는 article에서 제목과 본문을 추출해 patchData로 만든다', async () => {
  const url = 'https://www.leagueoflegends.com/ko-kr/news/game-updates/patch-25-18-notes/';
  const { crawler, calls } = createLolCrawlerFixture({ latestUrl: url });

  const patchData = await crawler.crawlPatchContent(url);

  assert.equal(patchData.title, '25.18 패치노트');
  assert.equal(patchData.url, url);
  assert.match(patchData.content, /챔피언 1의 능력치가 조정되었습니다/);
  assert.doesNotMatch(patchData.content, /<article>|<p>/);
  assert.equal(calls.detail, 1);
});

test('현재 결함 재현: DB 상태 저장 실패 시 같은 패치가 연속 두 번 게시 대상으로 반환된다', async () => {
  const { crawler, calls } = createLolCrawlerFixture({
    lastUrl: 'https://www.leagueoflegends.com/old-patch/',
    saveError: new Error('offline test DB failure'),
  });

  const first = await crawler.checkForNewPatch();
  const second = await crawler.checkForNewPatch();

  assert.ok(first, '첫 번째 실행에서 새 패치가 반환되어야 재현 조건이 성립한다.');
  assert.ok(second, '저장 실패가 전파되지 않아 두 번째 실행에서도 같은 패치가 반환된다.');
  assert.equal(first.url, second.url);
  assert.equal(calls.insert, 2);
});

test('현재 결함 재현: 동시에 실행된 두 checker가 같은 패치를 모두 게시 대상으로 반환한다', async () => {
  const { crawler, calls } = createLolCrawlerFixture({
    lastUrl: 'https://www.leagueoflegends.com/old-patch/',
    beforeSelectReturn: createBarrier(2),
  });

  const results = await Promise.all([
    crawler.checkForNewPatch(),
    crawler.checkForNewPatch(),
  ]);

  assert.equal(results.filter(Boolean).length, 2);
  assert.equal(results[0].url, results[1].url);
  assert.equal(calls.insert, 2);
});

test('현재 결함 재현: trailing slash만 달라도 이미 처리한 URL을 새 패치로 판단한다', async () => {
  const canonical = 'https://www.leagueoflegends.com/ko-kr/news/game-updates/patch-25-18-notes';
  const { crawler, calls } = createLolCrawlerFixture({
    lastUrl: canonical,
    latestUrl: `${canonical}/`,
  });

  const result = await crawler.checkForNewPatch();

  assert.ok(result);
  assert.equal(calls.detail, 1);
  assert.equal(calls.insert, 1);
});

test('AI key가 없으면 LoL/TFT 모두 원문 대신 명시적 실패 요약을 만든다', async () => {
  const originalApiKey = process.env.ANTHROPIC_API_KEY;
  const originalGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;

  try {
    const ai = loadAiSummarizerWithoutApiKey();
    const rawMarker = 'RAW_PATCH_CONTENT_MUST_NOT_BE_POSTED';
    const patchData = {
      title: '오프라인 테스트 패치',
      url: 'https://example.invalid/patch',
      content: `${rawMarker}\n${'원문 변경사항 '.repeat(300)}`,
    };
    const summarizeFunctions = [
      ai.summarizePatchNotes,
      ai.summarizeTftPatchNotes,
    ];

    for (const summarize of summarizeFunctions) {
      const summary = await summarize(patchData);
      assert.ok(summary.startsWith(ai.SUMMARY_FAILED_MARKER));
      assert.doesNotMatch(summary, new RegExp(rawMarker));
      assert.match(summary, /원문/);
    }
  } finally {
    if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalApiKey;
    if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGeminiKey;
  }
});

test('ANTHROPIC_API_KEY가 없거나 Claude가 실패하면 GEMINI_API_KEY로 자동 폴백해 패치노트를 요약한다', async () => {
  const originalAnthropic = process.env.ANTHROPIC_API_KEY;
  const originalGemini = process.env.GEMINI_API_KEY;
  const calledModels = [];

  try {
    // 1) ANTHROPIC_API_KEY 없음 + GEMINI_API_KEY 있음 → Gemini로 바로 요약
    delete process.env.ANTHROPIC_API_KEY;
    process.env.GEMINI_API_KEY = 'fake-gemini-key';

    const aiNoClaude = loadModule('src/services/aiSummarizer.js', {
      '@anthropic-ai/sdk': class MustNotConstruct {
        constructor() { throw new Error('should not construct Anthropic without key'); }
      },
      axios: {
        post: async (url) => {
          calledModels.push(url);
          return {
            data: {
              candidates: [{ content: { parts: [{ text: '## 패치 요약\n시즌 마지막 밸런스 조정입니다.\n## 챔피언 상향\n• **아리** — Q 피해량 증가' }] } }],
            },
          };
        },
      },
      '../constants/aiModel': { AI_MODEL: 'offline-test-model' },
    });

    const summary1 = await aiNoClaude.summarizePatchNotes({
      title: '리그 오브 레전드 26.24 패치 노트',
      url: 'https://example.invalid/26-24',
      content: '아리 Q 피해량 증가',
    });
    assert.ok(!summary1.startsWith(aiNoClaude.SUMMARY_FAILED_MARKER));
    assert.match(summary1, /아리/);
    assert.equal(calledModels.length, 1);

    // 2) ANTHROPIC_API_KEY 있음 + Claude 401 실패 → Gemini로 자동 폴백
    process.env.ANTHROPIC_API_KEY = 'fake-claude-key';
    const aiClaudeFails = loadModule('src/services/aiSummarizer.js', {
      '@anthropic-ai/sdk': class FailingAnthropic {
        constructor() {
          this.messages = {
            create: async () => {
              const err = new Error('Unauthorized');
              err.status = 401;
              throw err;
            },
          };
        }
      },
      axios: {
        post: async (url) => {
          calledModels.push(url);
          return {
            data: {
              candidates: [{ content: { parts: [{ text: '## 패치 요약\n제미나이 폴백 요약 성공' }] } }],
            },
          };
        },
      },
      '../constants/aiModel': { AI_MODEL: 'offline-test-model' },
    });

    const summary2 = await aiClaudeFails.summarizePatchNotes({
      title: '리그 오브 레전드 26.24 패치 노트',
      url: 'https://example.invalid/26-24',
      content: '변경사항',
    });
    assert.match(summary2, /제미나이 폴백 요약 성공/);
    assert.equal(calledModels.length, 2);
  } finally {
    if (originalAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalAnthropic;
    if (originalGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGemini;
  }
});

test('shortPatchTitle은 Riot 카드의 ISO 타임스탬프(00.000Z)를 버전으로 오매칭하지 않는다', () => {
  const { shortPatchTitle } = require('../src/services/patchLayout');
  assert.equal(
    shortPatchTitle('게임 업데이트2026-12-08T19:00:00.000Z리그 오브 레전드 26.24 패치 노트2026년 마지막 패치!'),
    '26.24 패치'
  );
  assert.equal(shortPatchTitle('리그 오브 레전드 26.23 패치 노트'), '26.23 패치');
});

test('정상 요약은 게임별 formatter에서 section field 레이아웃으로 변환된다', () => {
  const ai = loadAiSummarizerWithoutApiKey();
  const summary = [
    '## 📋 패치 요약',
    '핵심 변경 한 줄',
    '두 번째 핵심 변경',
    '',
    '## 🔺 버프 (상향)',
    '- 아리: Q 피해량 70 → 80',
  ].join('\n');
  const patchData = { title: '25.18', url: 'https://example.invalid/patch' };
  const formatters = [
    ai.formatForDiscord,
    ai.formatTftForDiscord,
  ];

  for (const format of formatters) {
    const result = format(summary, patchData);
    assert.equal(result.fields.length, 2);
    // AI 가 제목에 이모지를 붙여도 섹션 이름은 글자만 남긴다
    assert.equal(result.fields[0].name, '패치 요약');
    assert.equal(result.fields[0].value, '핵심 변경 한 줄\n두 번째 핵심 변경');
    assert.equal(result.fields[1].name, '버프 (상향)');
    assert.match(result.fields[1].value, /아리/);
  }
});

test('긴 section은 내용 손실 없이 여러 field로 나뉜다', () => {
  const ai = loadAiSummarizerWithoutApiKey();
  const summary = `## 📋 패치 요약\n${'가'.repeat(1500)}`;
  const patchData = { title: '25.18', url: 'https://example.invalid/patch' };

  for (const format of [
    ai.formatForDiscord,
    ai.formatTftForDiscord,
  ]) {
    const fields = format(summary, patchData).fields;
    assert.equal(fields.length, 2);
    assert.ok(fields.every(field => field.value.length <= 1024));
    assert.equal(fields.map(field => field.value).join(''), '가'.repeat(1500));
  }
});

test('AI가 header 없이 응답해도 요약 본문을 보존한다', () => {
  const ai = loadAiSummarizerWithoutApiKey();
  const rawResponse = '이번 패치에서는 여러 챔피언과 아이템이 조정되었습니다.';
  const patchData = { title: '25.18', url: 'https://example.invalid/patch' };

  for (const format of [
    ai.formatForDiscord,
    ai.formatTftForDiscord,
  ]) {
    const result = format(rawResponse, patchData);
    assert.equal(result.fields[0].name, '패치 요약');
    assert.equal(result.fields[0].value, rawResponse);
  }
});

test('현재 결함 재현: AI가 원문을 section에 넣으면 1~2줄 요약 규칙 없이 그대로 통과한다', () => {
  const ai = loadAiSummarizerWithoutApiKey();
  const rawLines = Array.from(
    { length: 12 },
    (_, index) => `원문 세부 변경 ${index + 1}: 수치와 설명이 그대로 포함됩니다.`
  );
  const summary = `## 📋 패치 요약\n${rawLines.join('\n')}`;
  const patchData = { title: '25.18', url: 'https://example.invalid/patch' };

  for (const format of [
    ai.formatForDiscord,
    ai.formatTftForDiscord,
  ]) {
    const field = format(summary, patchData).fields[0];
    assert.equal(field.value.split('\n').length, 12);
    assert.match(field.value, /원문 세부 변경 12/);
  }
});

test('scheduler는 AI 실패 시 카드 한 장에 실패 안내와 원문 버튼만 보낸다', async () => {
  const summary = [
    '## AI 요약 실패',
    '',
    'AI 요약을 생성하지 못했습니다. 원문을 확인해주세요.',
    '사유: `offline test`',
  ].join('\n');
  const ai = loadAiSummarizerWithoutApiKey();
  const patchData = {
    title: '25.18 패치노트',
    url: 'https://example.invalid/patch-25-18',
  };
  const harness = createSchedulerHarness({
    summary,
    embedData: ai.formatForDiscord(summary, patchData),
  });

  await harness.scheduler.startUnifiedPatchScheduler(harness.client);
  assert.equal(harness.sent.length, 0, '초기 동기화 단계에서는 알림을 보내면 안 된다.');

  const callback = harness.getScheduledCallback();
  assert.equal(typeof callback, 'function');
  await callback();

  assert.equal(harness.sent.length, 1);
  const body = texts(harness.sent[0]).join('\n');
  assert.match(body, /AI 요약을 만들지 못했어요/);
  assert.doesNotMatch(body, /RAW_SCHEDULER_PATCH_CONTENT|offline test/, '실패 사유는 로그에만');
  assert.deepEqual(buttons(harness.sent[0]).map((b) => b.url), [harness.patchData.url]);

  harness.scheduler.stopUnifiedPatchScheduler();
});

test('scheduler는 긴 섹션을 카드 여러 장으로 이어 보내고, 제목은 첫 장·원문 버튼은 첫 장과 마지막 장에 둔다', async () => {
  const fields = [
    { name: '챔피언 상향', value: '• **항목 0** — 증가' },
    ...Array.from({ length: 25 }, (_, index) => ({ name: '챔피언 상향 (계속)', value: `• **항목 ${index + 1}** — 증가` })),
  ];
  const harness = createSchedulerHarness({
    summary: '## 패치 요약\n정상 요약',
    embedData: {
      title: '25.18 패치노트',
      url: 'https://example.invalid/patch-25-18',
      color: 0x1a78ae,
      footer: { text: 'offline test' },
      fields,
    },
  });

  await harness.scheduler.startUnifiedPatchScheduler(harness.client);
  await harness.getScheduledCallback()();

  assert.ok(harness.sent.length >= 2, '컴포넌트 40개 제한 때문에 나뉘어야 한다');
  const all = harness.sent.map((p) => texts(p).join('\n'));
  assert.match(all[0], /## 25\.18 패치/);
  for (const body of all.slice(1)) assert.doesNotMatch(body, /## 25\.18 패치/);
  for (let i = 0; i <= 25; i++) assert.match(all.join('\n'), new RegExp(`항목 ${i}\\*\\*`));
  assert.equal((all.join('\n').match(/### ▲ 챔피언 상향/g) || []).length, 1, '(계속) 조각은 제목 없이 이어 붙인다');
  assert.deepEqual(buttons(harness.sent[0]).map((b) => b.url), [harness.patchData.url]);
  assert.deepEqual(buttons(harness.sent.at(-1)).map((b) => b.url), [harness.patchData.url]);

  harness.scheduler.stopUnifiedPatchScheduler();
});

test('scheduler는 같은 patch를 다시 발견해도 배달 기록을 통해 한 번만 게시한다', async () => {
  const fields = [{ name: '패치 요약', value: '정상 요약' }];
  const harness = createSchedulerHarness({
    summary: '## 패치 요약\n정상 요약',
    embedData: {
      title: '25.18 패치노트',
      url: 'https://example.invalid/patch-25-18',
      color: 0x1a78ae,
      footer: { text: 'offline test' },
      fields,
    },
  });

  await harness.scheduler.startUnifiedPatchScheduler(harness.client);
  const callback = harness.getScheduledCallback();
  await callback();
  await callback();

  assert.equal(harness.sent.length, 1);
  assert.deepEqual(buttons(harness.sent[0]).map((b) => b.url), [harness.patchData.url]);

  harness.scheduler.stopUnifiedPatchScheduler();
});
