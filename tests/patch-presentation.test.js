const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { MessageFlags } = require('discord.js');
const { nodes, texts, buttons, textLength } = require('./helpers/v2');
const { loadWithMocks } = require('./helpers/load-with-mocks');
const { sectionFields, patchPayloads, SECTIONS } = require('../src/services/patchLayout');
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
  assert.match(body, /### 신규 스킨\n마지막 스킨/);
  assert.deepEqual(buttons(payloads.at(-1)).map((b) => [b.label, b.url]), [['원문 보기', patch.url]]);
});

test('롤 카드는 챔피언·아이템·스킨만 싣고, AI 가 덧붙인 시스템·버그 수정 섹션은 걸러낸다', () => {
  const summary = '## 패치 요약\n요약\n## 챔피언 상향\n• **아리** — Q 피해 증가\n## 시스템 변경\n• **겨울 맵** — 다시 적용\n## 버그 수정\n• **스웨인** — 수정\n## 신규 스킨\n귀염둥이 카페 니코';
  const [card] = patchPayloads(ai.formatForDiscord(summary, patch), patch, { sections: SECTIONS.lol, gameName: 'League of Legends' });
  const body = texts(card).join('\n');
  assert.match(body, /### 챔피언 상향/);
  assert.match(body, /### 신규 스킨/);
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
