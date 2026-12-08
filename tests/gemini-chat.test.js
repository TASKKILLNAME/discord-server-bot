'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks } = require('./helpers/load-with-mocks');

function loadGemini({ postImpl, getImpl } = {}) {
  const posts = [];
  const gets = [];
  const rows = [];
  const service = loadWithMocks(path.resolve(__dirname, '../src/services/geminiService.js'), {
    '../db': {
      pool: {
        async query(sql, params) {
          if (/SELECT/i.test(sql)) return { rows: [...rows] };
          if (/INSERT/i.test(sql)) {
            const idx = rows.findIndex((r) => r.guild_id === params[0]);
            if (idx >= 0) rows[idx].channel_id = params[1];
            else rows.push({ guild_id: params[0], channel_id: params[1] });
            return { rows: [] };
          }
          if (/DELETE/i.test(sql)) {
            const idx = rows.findIndex((r) => r.guild_id === params[0]);
            if (idx >= 0) rows.splice(idx, 1);
            return { rows: [] };
          }
          return { rows: [] };
        },
      },
    },
    axios: {
      async post(url, body, opts) {
        posts.push({ url, body, opts });
        if (postImpl) return postImpl(url, body, opts);
        return { data: { candidates: [{ content: { parts: [{ text: '안녕! @everyone 테스트 답장이야.' }] } }] } };
      },
      async get(url, opts) {
        gets.push({ url, opts });
        if (getImpl) return getImpl(url, opts);
        return { data: Buffer.from('fake-image') };
      },
    },
  });
  return { service, posts, gets };
}

function makeMessage({
  guildId = 'g1',
  channelId = 'c-gemini',
  userId = 'u1',
  displayName = '친구1',
  content = '오늘 저녁 뭐 먹지?',
  bot = false,
  attachments = [],
} = {}) {
  const replies = [];
  const reactions = [];
  let typingCount = 0;
  return {
    guild: { id: guildId },
    channel: {
      id: channelId,
      async sendTyping() { typingCount++; },
    },
    author: { id: userId, username: displayName, bot },
    member: { displayName },
    content,
    attachments: new Map(attachments.map((a, i) => [String(i), a])),
    async reply(p) { replies.push(p); },
    async react(e) { reactions.push(e); },
    replies,
    reactions,
    getTypingCount: () => typingCount,
  };
}

test('Gemini 전용 채널: 지정 채널만 응답하고, @everyone 멘션 무력화 및 allowedMentions 차단을 적용한다', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  try {
    const { service, posts } = loadGemini();
    await service.setGeminiChannel('g1', 'c-gemini');

    // 다른 채널은 무시
    const other = makeMessage({ channelId: 'c-other', content: '안녕' });
    assert.equal(await service.handleGeminiMessage(other, 100_000), false);
    assert.equal(posts.length, 0);

    // // 및 . 접두사 스킵
    const skip1 = makeMessage({ content: '//친구끼리 잡담' });
    const skip2 = makeMessage({ content: '.스킵' });
    assert.equal(await service.handleGeminiMessage(skip1, 100_000), false);
    assert.equal(await service.handleGeminiMessage(skip2, 100_000), false);
    assert.equal(posts.length, 0);

    // 정상 응답: 도구(tools) 없음, allowedMentions 차단, @everyone 무력화
    const msg = makeMessage({ content: '저녁 추천해줘' });
    assert.equal(await service.handleGeminiMessage(msg, 100_000), true);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.tools, undefined, '서버 조작 도구(tools)가 절대 전달되지 않는다');
    assert.equal(msg.replies.length, 1);
    assert.deepEqual(msg.replies[0].allowedMentions, { parse: [], repliedUser: false });
    assert.doesNotMatch(msg.replies[0].content, /@everyone/);
    assert.match(msg.replies[0].content, /@\u200beveryone/);
    assert.equal(service.getHistoryCount('c-gemini', 100_000), 2);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Gemini 전용 채널: 유저 쿨다운, 이미지 크기 제한, 503 모델 폴백을 처리한다', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  try {
    let callCount = 0;
    const { service, posts, gets } = loadGemini({
      postImpl(url) {
        callCount++;
        if (callCount === 1) {
          const err = new Error('overloaded');
          err.response = { status: 503 };
          throw err;
        }
        return { data: { candidates: [{ content: { parts: [{ text: `폴백 성공 (${url})` }] } }] } };
      },
    });
    await service.setGeminiChannel('g1', 'c-gemini');

    // 첫 호출: 1차 모델 503 → 2차 모델(gemini-3.5-flash-lite) 자동 폴백 + 이미지 첨부 포함
    const withImg = makeMessage({
      content: '이 스샷 봐줘',
      attachments: [{ url: 'https://cdn.example/shot.png', contentType: 'image/png', size: 1024 }],
    });
    assert.equal(await service.handleGeminiMessage(withImg, 200_000), true);
    assert.equal(posts.length, 2, '503 시 다음 모델로 자동 폴백');
    assert.equal(gets.length, 1);
    assert.equal(gets[0].opts.maxContentLength, service.MAX_IMAGE_BYTES);
    assert.equal(posts[1].body.contents.at(-1).parts[1].inline_data.mime_type, 'image/png');

    // 10초 이내 재호출 → ⏳ 반응만 남기고 API 호출 안 함
    const tooFast = makeMessage({ content: '빨리 답해줘' });
    assert.equal(await service.handleGeminiMessage(tooFast, 203_000), false);
    assert.deepEqual(tooFast.reactions, ['⏳']);
    assert.equal(posts.length, 2);

    // 5MB 초과 이미지는 다운로드하지 않고 거절
    const hugeImg = makeMessage({
      userId: 'u2',
      content: '큰 이미지',
      attachments: [{ url: 'https://cdn.example/huge.png', contentType: 'image/png', size: service.MAX_IMAGE_BYTES + 1 }],
    });
    assert.equal(await service.handleGeminiMessage(hugeImg, 205_000), false);
    assert.equal(gets.length, 1, '크기 초과 시 axios.get 호출 안 함');
    assert.match(hugeImg.replies[0].content, /5MB 이하/);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});
