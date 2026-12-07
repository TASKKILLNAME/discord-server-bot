const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { MessageFlags } = require('discord.js');
const { nodes, texts, buttons, textLength } = require('./helpers/v2');
const { loadWithMocks } = require('./helpers/load-with-mocks');
const { sectionFields, patchPayloads, sendPatchPayload, SECTIONS } = require('../src/services/patchLayout');
const { bannerUrl } = require('../src/services/patchCrawler');
const ai = require('../src/services/aiSummarizer');
const patch = { title: '테스트 패치', url: 'https://example.com/patch', content: '원문' };

test('스킨·크로마는 독립 항목이며 빈 항목을 숨기고 강조를 유지한다', () => {
  const fields = sectionFields('## 하향\n해당 없음\n## 신규 스킨\n• **악의 여단** — 잔나\n## 신규 크로마\n• **고대 신** — 애니비아');
  assert.deepEqual(fields.map(f => f.name), ['신규 스킨', '신규 크로마']);
  assert.ok(fields.every(f => f.inline === false));
  assert.match(fields[0].value, /\*\*악의 여단\*\*/);
});

test('긴 요약은 V2 한도(텍스트 4000자·컴포넌트 40개)를 지키며 카드를 이어 보내고 마지막 스킨까지 싣는다', () => {
  const fields = Array.from({ length: 30 }, (_, i) => ({ name: i ? '챔피언 상향 (계속)' : '챔피언 상향', value: `${i}${'가'.repeat(900)}`, inline: false }));
  fields.push({ name: '신규 스킨', value: '마지막 스킨' });
  const payloads = patchPayloads({ ...ai.formatForDiscord('', patch), fields }, patch, { sections: SECTIONS.lol });
  assert.ok(payloads.length > 1);
  for (const p of payloads) {
    assert.equal(p.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
    assert.ok(textLength(p) <= 4000, `텍스트 ${textLength(p)}`);
    assert.ok(nodes(p).length <= 40, `컴포넌트 ${nodes(p).length}`);
    assert.equal(p.content, undefined);
  }
  const body = payloads.map((p) => texts(p).join('\n')).join('\n');
  for (let i = 0; i < 30; i++) assert.ok(body.includes(`${i}${'가'.repeat(900)}`), `조각 ${i}`);
  assert.match(body, /### 신규 스킨 \(1\)\n마지막 스킨/);
  assert.deepEqual(buttons(payloads.at(-1)).map((b) => [b.label, b.url]), [['원문 보기', patch.url]]);
});

test('롤 카드는 챔피언·아이템·스킨만 싣고, AI 가 덧붙인 시스템·버그 수정 섹션은 걸러낸다', () => {
  const summary = '## 패치 요약\n요약\n## 챔피언 상향\n• **아리** — Q 피해 증가\n## 시스템 변경\n• **겨울 맵** — 다시 적용\n## 버그 수정\n• **스웨인** — 수정\n## 신규 스킨\n귀염둥이 카페 니코';
  const [card] = patchPayloads(ai.formatForDiscord(summary, patch), patch, { sections: SECTIONS.lol, gameName: 'League of Legends' });
  const body = texts(card).join('\n');
  assert.match(body, /### ▲ 챔피언 상향 \(1\)/);
  assert.match(body, /### 신규 스킨 \(1\)/);
  assert.doesNotMatch(body, /### 시스템 변경|겨울 맵|### 버그 수정|스웨인/);
  assert.match(body, /시스템·모드·버그 수정은 원문에서/);
});

test('수동 명령도 자동 알림과 같은 카드로 모든 항목과 원문 버튼을 보낸다', async () => {
  const scheduler = loadWithMocks(path.resolve(__dirname, '../src/services/unifiedPatchScheduler'), {
    './aiSummarizer': {
      ...ai,
      summarizePatchNotes: async () => `## ${SECTIONS.lol[1]}\n${Array.from({ length: 28 }, (_, i) => `• **항목${i}** — 내용`).join('\n')}`,
      summarizeTftPatchNotes: async () => `## ${SECTIONS.tft[1]}\n${Array.from({ length: 28 }, (_, i) => `• **항목${i}** — 내용`).join('\n')}`,
    },
  });
  for (const game of ['lol', 'tft']) {
    const sent = [];
    await scheduler[game].sendPatchToChannel({ send: async p => sent.push(p) }, patch);
    const body = sent.map((p) => texts(p).join('\n')).join('\n');
    for (let i = 0; i < 28; i++) assert.ok(body.includes(`**항목${i}**`), `${game} 항목${i}`);
    assert.deepEqual(buttons(sent.at(-1)).map((b) => b.url), [patch.url]);
  }
});

test('롤·TFT crawler는 15000자 이후 스킨을 보존하고 관련 글은 제외한다', async () => {
  const html = `<article><h1>패치</h1><p>${'앞부분'.repeat(6000)}</p><h2>신규 스킨</h2><p>꼬리의 스킨</p><h2>관련 글</h2><p>이전 패치</p></article>`;
  for (const file of ['patchCrawler', 'tftCrawler']) {
    const crawler = loadWithMocks(path.resolve(__dirname, `../src/services/${file}`), { axios: { get: async () => ({ data: html }) } });
    const result = await crawler.crawlPatchContent(patch.url);
    assert.ok(result.content.length > 15000);
    assert.match(result.content, /꼬리의 스킨/);
    assert.doesNotMatch(result.content, /이전 패치/);
  }
});

test('헤더 없는 4000자 초과 AI 응답과 긴 head + 첫 섹션 조각도 V2 4000자 한도 안에서 분할한다', () => {
  // 1) ## 헤더 없이 6000자 응답 → sectionFields가 패치 요약 (계속) 여러 개로 나눔
  const rawLong = Array.from({ length: 60 }, (_, i) => `요약줄${String(i).padStart(2, '0')}:${'가'.repeat(95)}`).join('\n');
  const fromUnheaded = patchPayloads(ai.formatForDiscord(rawLong, patch), patch, {
    gameName: 'League of Legends',
    sections: SECTIONS.lol,
  });
  assert.ok(fromUnheaded.length >= 2, '긴 요약은 여러 카드로 나뉘어야 한다');
  for (const p of fromUnheaded) {
    assert.ok(textLength(p) <= 4000, `텍스트 ${textLength(p)}`);
    assert.ok(nodes(p).length <= 40, `컴포넌트 ${nodes(p).length}`);
  }
  const joinedUnheaded = fromUnheaded.map((p) => texts(p).join('\n')).join('\n');
  assert.ok(joinedUnheaded.includes('요약줄00:'));
  assert.ok(joinedUnheaded.includes('요약줄59:'));

  // 2) 단일 패치 요약이 5000자 + 첫 섹션이 3200자인 극단 입력 → head + 첫 조각이 한 카드로 합쳐져 4000자를 넘지 않는다
  const extreme = patchPayloads(
    {
      ...ai.formatForDiscord('', patch),
      fields: [
        { name: '패치 요약', value: '갑'.repeat(5000), inline: false },
        { name: '챔피언 상향', value: '을'.repeat(3200), inline: false },
      ],
    },
    patch,
    { gameName: 'League of Legends', sections: SECTIONS.lol }
  );
  assert.ok(extreme.length >= 3);
  for (const p of extreme) {
    assert.ok(textLength(p) <= 4000, `극단 케이스 텍스트 ${textLength(p)}`);
    assert.ok(nodes(p).length <= 40, `극단 케이스 컴포넌트 ${nodes(p).length}`);
  }
  const allText = extreme.map((p) => texts(p).join('')).join('');
  assert.equal((allText.match(/갑/g) || []).length, 5000);
  assert.equal((allText.match(/을/g) || []).length, 3200);

  // 3) head + 첫 섹션 조각만으로 3700자 예산을 넘으면 첫 조각을 다음 카드로 넘긴다
  const splitFirst = patchPayloads(
    {
      ...ai.formatForDiscord('', patch),
      fields: [
        { name: '패치 요약', value: '병'.repeat(1000), inline: false },
        { name: '챔피언 상향', value: '정'.repeat(3000), inline: false },
      ],
    },
    patch,
    { gameName: 'League of Legends', sections: SECTIONS.lol }
  );
  assert.equal(splitFirst.length, 2, 'head와 첫 섹션 조각이 서로 다른 카드로 분리된다');
  for (const p of splitFirst) {
    assert.ok(textLength(p) <= 4000, `분리 케이스 텍스트 ${textLength(p)}`);
  }
  assert.doesNotMatch(texts(splitFirst[0]).join('\n'), /### ▲ 챔피언 상향/);
  assert.match(texts(splitFirst[1]).join('\n'), /### ▲ 챔피언 상향/);
});

test('AI 가 유사 섹션 제목을 쓰면 표준 제목으로 정규화해 보존하고, 허용 목록 외 섹션은 경고 로그 후 제외한다', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')));

  const summary = [
    '## 요약',
    '핵심 요약입니다.',
    '## 챔피언 버프',
    '• **아리** — Q 피해 증가',
    '## 아이템',
    '• **무한의 대검** — 공격력 증가',
    '## 스킨',
    '겨울의 축복 아리',
    '## 아레나 전용 변경',
    '• **증강** — 조정',
  ].join('\n');
  const [card] = patchPayloads(ai.formatForDiscord(summary, patch), patch, {
    gameName: 'League of Legends',
    sections: SECTIONS.lol,
  });
  const body = texts(card).join('\n');
  assert.match(body, /핵심 요약입니다\./);
  assert.match(body, /### ▲ 챔피언 상향 \(1\)\n• \*\*아리\*\*/);
  assert.match(body, /### 아이템 변경 \(1\)\n• \*\*무한의 대검\*\*/);
  assert.match(body, /### 신규 스킨 \(1\)\n겨울의 축복 아리/);
  assert.doesNotMatch(body, /아레나 전용 변경|증강/);
  assert.ok(warns.some((w) => w.includes('아레나 전용 변경')), '탈락 섹션은 경고 로그를 남긴다');
});

test('bannerUrl은 cmsassets.rgpub.io 기존 쿼리를 보존하며 깨진 ?를 복구하고, sendPatchPayload는 배너 400 실패 시 배너 없이 재전송한다', async (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')));

  const fixed = bannerUrl('https://cmsassets.rgpub.io/sanity/images/a.jpg?accountingTag=LoL?w=500');
  assert.equal(fixed, 'https://cmsassets.rgpub.io/sanity/images/a.jpg?accountingTag=LoL&w=1200&h=630&fit=crop&crop=center');
  assert.equal(bannerUrl('http://cmsassets.rgpub.io/a.jpg'), null);

  const withBanner = { ...patch, image: fixed };
  const [payload] = patchPayloads(ai.formatForDiscord('## 패치 요약\n요약', withBanner), withBanner, { sections: SECTIONS.lol });
  assert.ok(nodes(payload).some((n) => n.type === 12));

  const attempts = [];
  const channel = {
    async send(p) {
      attempts.push(p);
      if (attempts.length === 1) {
        const err = new Error('Invalid Form Body');
        err.status = 400;
        err.code = 50035;
        throw err;
      }
      return { id: 'ok' };
    },
  };

  await sendPatchPayload(channel, payload);
  assert.equal(attempts.length, 2, '배너 400 실패 시 배너를 빼고 1회 재시도');
  assert.ok(!nodes(attempts[1]).some((n) => n.type === 12), '재시도 payload에는 MediaGallery가 없다');
  assert.deepEqual(texts(attempts[1]), texts(payload), '본문 텍스트는 그대로 유지');
  assert.deepEqual(buttons(attempts[1]), buttons(payload), '원문 버튼은 그대로 유지');
  assert.ok(warns.some((w) => w.includes('배너 없이 재시도')));

  // 403 등 비미디어 오류는 배너 제거로 폴백하지 않고 그대로 전파한다
  const permChannel = {
    async send() {
      const err = new Error('Missing Permissions');
      err.status = 403;
      err.code = 50013;
      throw err;
    },
  };
  await assert.rejects(() => sendPatchPayload(permChannel, payload), /Missing Permissions/);
});

test('수동 sendPatchToChannel도 포럼 채널이면 버전 제목·태그로 게시물을 만들고 후속 카드를 스레드에 이어 보낸다', async () => {
  const { ChannelType } = require('discord.js');
  const scheduler = loadWithMocks(path.resolve(__dirname, '../src/services/unifiedPatchScheduler'), {
    './aiSummarizer': {
      ...ai,
      summarizePatchNotes: async () => `## ${SECTIONS.lol[1]}\n${Array.from({ length: 28 }, (_, i) => `• **항목${i}** — 내용`).join('\n')}`,
    },
  });

  const created = [];
  const replies = [];
  const forum = {
    type: ChannelType.GuildForum,
    availableTags: [{ id: 't-lol', name: 'LoL' }],
    threads: {
      async create(opts) {
        created.push(opts);
        return {
          url: 'https://discord.com/channels/g/t1',
          async send(p) { replies.push(p); },
        };
      },
    },
  };

  const thread = await scheduler.lol.sendPatchToChannel(forum, {
    ...patch,
    title: '리그 오브 레전드 26.23 패치 노트',
  });
  assert.equal(thread.url, 'https://discord.com/channels/g/t1');
  assert.equal(created.length, 1);
  assert.equal(created[0].name, '26.23 패치');
  assert.deepEqual(created[0].appliedTags, ['t-lol']);
  const allPayloads = [created[0].message, ...replies];
  const body = allPayloads.map((p) => texts(p).join('\n')).join('\n');
  for (let i = 0; i < 28; i++) assert.ok(body.includes(`**항목${i}**`), `항목${i}`);
});
