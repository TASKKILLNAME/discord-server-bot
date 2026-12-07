'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { MessageFlags, ButtonStyle, PermissionFlagsBits } = require('discord.js');

const { lckMessage } = require('../src/services/chzzkService');
const { patchPayloads, patchLinkOf, highlightChanges, SECTIONS } = require('../src/services/patchLayout');
const { nodes, texts, buttons } = require('./helpers/v2');
const { loadWithMocks } = require('./helpers/load-with-mocks');
const { formatForDiscord } = require('../src/services/aiSummarizer');
const { isGameEnabled } = require('../src/services/unifiedPatchScheduler');
const { welcomeMessage } = require('../src/services/welcomeService');
const { noticeMessage, NOTICE_TITLE_MAX, NOTICE_BODY_MAX } = require('../src/services/noticeLayout');
const notice = require('../src/commands/notice');

const json = (payload) => payload.components.map((c) => (c.toJSON ? c.toJSON() : c));
const textOf = (payload) => JSON.stringify(json(payload));

// 그림 이모지(🏆📢👋 등)만 잡는다. 화살표·가운뎃점 같은 문장 부호는 허용.
const PICTOGRAPH = /\p{Extended_Pictographic}/u;

test('LCK 카드는 본문 링크 없는 브로드캐스트 V2 단일 카드 + 인라인 링크 버튼이고, 썸네일 {type} 을 실제 크기로 바꾼다', () => {
  const match = lckMessage({ liveTitle: 'LCK 1주차', concurrentUserCount: 1234, liveImageUrl: 'https://img/y_{type}.jpg' }, ['T1', 'Gen.G'], 'lck');
  assert.equal(match.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.equal(match.content, undefined, 'content 에 URL 이 있으면 디스코드가 미리보기 카드를 하나 더 붙인다');
  assert.doesNotMatch(textOf(match), /\{type\}/);
  assert.match(textOf(match), /_720\.jpg/);
  const [btn] = buttons(match);
  assert.equal(btn.style, ButtonStyle.Link);
  assert.equal(btn.url, 'https://chzzk.naver.com/live/lck');
  assert.equal(btn.emoji, undefined);
  assert.match(textOf(match), /● LIVE/);
  assert.match(textOf(match), /# T1  vs  Gen\.G/);
  assert.match(textOf(match), /\*\*1,234명\*\* 시청 중/);
  assert.doesNotMatch(textOf(match), PICTOGRAPH);
});

test('패치 카드(컬러 블록형): 헤더(배너·제목·요약·원문 버튼·규모 바) → 섹션별 컬러 컨테이너 → 꼬리말, 없는 섹션은 생략', () => {
  const summary = '## 패치 요약\n겨울 맵이 돌아옵니다.\n## 챔피언 상향\n• **이즈리얼** — W·R 피해 증가\n• **아지르** — 사거리 525 → 550\n## 신규 스킨\n귀염둥이 카페 니코 · 귀염둥이 카페 조이';
  const patch = { title: '리그 오브 레전드 26.23 패치 노트', url: 'https://example.com/p', image: 'https://img.example/banner.jpg' };
  const payloads = patchPayloads(formatForDiscord(summary, patch), patch, { gameName: 'League of Legends', sections: SECTIONS.lol });
  assert.equal(payloads.length, 1, '원문 링크 메시지를 따로 보내지 않는다');
  const [card] = payloads;
  assert.equal(card.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.deepEqual(card.allowedMentions, { parse: [] });

  // 헤더(골드) · 챔피언 상향(초록) · 신규 스킨(블루) 3개 컨테이너 — 하향·조정·아이템 컨테이너는 생략
  assert.equal(card.components.length, 3);
  assert.deepEqual(card.components.map((c) => c.accent_color), [0xc89b3c, 0x2ecc71, 0x5865f2]);

  const parts = nodes(card);
  assert.equal(parts[0].type, 17, '헤더 컨테이너');
  assert.equal(parts[1].type, 12, '맨 위 배너');
  assert.equal(parts[1].items[0].media.url, patch.image);

  const allTexts = texts(card);
  assert.equal(allTexts[0], '-# League of Legends 패치노트\n## 26.23 패치');
  assert.equal(allTexts[1], '겨울 맵이 돌아옵니다.');
  assert.equal(allTexts[2], '-# ▲ 상향 2  ·  신규 스킨 2');
  assert.equal(allTexts[3], '### ▲ 챔피언 상향 (2)\n• **이즈리얼** — W·R 피해 증가\n• **아지르** — 사거리 `525 → 550`');
  assert.equal(allTexts[4], '### 신규 스킨 (2)\n귀염둥이 카페 니코 · 귀염둥이 카페 조이');
  assert.match(allTexts.at(-1), /^-# 시스템·모드·버그 수정은 원문에서 · <t:\d+:D>$/);
  assert.deepEqual(buttons(card).map((b) => [b.label, b.style, b.url]), [['원문 보기', ButtonStyle.Link, patch.url]]);
  assert.doesNotMatch(JSON.stringify(card), PICTOGRAPH);

  // 이미 백틱 안에 있는 수치는 중복 감싸지 않는다
  assert.equal(highlightChanges('사거리 `525 → 550`, 계수 40% → 35%'), '사거리 `525 → 550`, 계수 `40% → 35%`');
});

test('패치 카드는 배너가 없으면 이미지 없이 그린다', () => {
  const patch = { title: '26.23 패치', url: 'https://example.com/p' };
  const [card] = patchPayloads(formatForDiscord('## 패치 요약\n요약', patch), patch, { sections: SECTIONS.lol });
  assert.ok(!nodes(card).some((n) => n.type === 12));
});

test('중복 확인은 지금의 원문 버튼과 예전 링크 메시지를 모두 알아본다', () => {
  const patch = { title: '26.23', url: 'https://example.com/p' };
  const [card] = patchPayloads(formatForDiscord('## 패치 요약\n요약', patch), patch, {});
  assert.equal(patchLinkOf({ content: '', components: card.components }), patch.url);
  assert.equal(patchLinkOf({ content: '📎 **원문 보기:** https://example.com/old', components: [] }), 'https://example.com/old');
  assert.equal(patchLinkOf({ content: '**원문 보기** https://example.com/old2', components: [] }), 'https://example.com/old2');
  assert.equal(patchLinkOf({ content: '그냥 https://example.com/p', components: [] }), null);
});

test('공지 카드는 전체알림일 때만 @everyone 을 허용하고, 최대 길이에서도 V2 4000자 제한 안에 든다', () => {
  const base = { title: '가'.repeat(NOTICE_TITLE_MAX), body: '나'.repeat(NOTICE_BODY_MAX), authorName: '서버장', createdAt: new Date() };
  const quiet = noticeMessage(base);
  const loud = noticeMessage({ ...base, mentionEveryone: true });
  assert.deepEqual(quiet.allowedMentions, { parse: [] });
  assert.doesNotMatch(textOf(quiet), PICTOGRAPH, '공지 카드 틀에는 이모지를 넣지 않는다');
  assert.doesNotMatch(textOf(quiet), /@everyone/);
  assert.deepEqual(loud.allowedMentions, { parse: ['everyone'] });
  assert.match(textOf(loud), /@everyone/);

  let total = 0;
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 10) total += n.content.length;
    for (const v of Object.values(n)) if (Array.isArray(v)) v.forEach(walk);
  };
  json(loud).forEach(walk);
  assert.ok(total <= 4000, `텍스트 합계 ${total}`);
});

function makeButtonInteraction({ customId, user, guild, member, onDefer }) {
  const interaction = {
    customId, user, guild, member,
    deferred: false, replied: false,
    deferCount: 0, result: null,
    async deferUpdate() {
      this.deferCount++;
      this.deferred = true;
      if (onDefer) await onDefer();
    },
    async update(p) { this.replied = true; this.result = p; },
    async editReply(p) { this.result = p; },
  };
  return interaction;
}

test('/공지 는 입력창 → 나만 보이는 미리보기 → 게시 순서로 동작하고, 다른 사람은 남의 초안을 게시할 수 없다', async () => {
  notice.drafts.clear();
  const sent = [];
  const channel = {
    id: 'c1',
    permissionsFor: () => ({ has: () => true }),
    async send(p) { sent.push(p); return { url: 'https://discord.com/channels/g/c1/m1' }; },
  };
  const guild = { id: 'g', members: { me: { id: 'bot' } }, channels: { fetch: async () => channel } };
  const member = { displayName: '서버장' };

  let modal;
  await notice.execute({
    guild, user: { id: 'owner' },
    options: { getChannel: () => channel, getAttachment: () => null, getBoolean: () => true },
    async showModal(m) { modal = m; },
  });
  const modalId = modal.toJSON().custom_id;
  assert.match(modalId, /^notice_modal:/);

  let preview;
  await notice.handleModal({
    customId: modalId, user: { id: 'owner' }, member,
    fields: { getTextInputValue: (k) => (k === 'title' ? '서버 개편 안내' : '본문') },
    async reply(p) { preview = p; },
  });
  assert.equal(preview.flags & MessageFlags.Ephemeral, MessageFlags.Ephemeral);
  assert.deepEqual(preview.allowedMentions, { parse: [] }, '미리보기에서는 @everyone 이 울리지 않음');
  const ids = buttons({ components: preview.components }).map((b) => b.custom_id);
  const postId = ids.find((id) => id.startsWith('notice_post:'));
  assert.ok(postId && ids.some((id) => id.startsWith('notice_cancel:')));

  const intruder = makeButtonInteraction({ customId: postId, user: { id: 'someone' }, guild, member });
  await notice.handleButton(intruder);
  assert.equal(sent.length, 0, '남의 초안은 게시 안 됨');
  assert.match(textOf(intruder.result), /만료/);

  const postClick = makeButtonInteraction({ customId: postId, user: { id: 'owner' }, guild, member });
  await notice.handleButton(postClick);
  assert.equal(postClick.deferCount, 1, '3초 타임아웃 방지를 위해 deferUpdate 호출');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.deepEqual(sent[0].allowedMentions, { parse: ['everyone'] });
  assert.match(textOf(sent[0]), /## 서버 개편 안내/);
  assert.match(textOf(postClick.result), /공지를 올렸어요/);
  assert.equal(notice.drafts.size, 0, '게시 후 초안 삭제');
});

test('/공지 게시 전 봇 권한이 없으면 올리지 않고 알려준다', async () => {
  notice.drafts.clear();
  const sent = [];
  const channel = { id: 'c2', permissionsFor: () => ({ has: (list) => !list.includes(PermissionFlagsBits.MentionEveryone) }), async send(p) { sent.push(p); } };
  const guild = { id: 'g', members: { me: { id: 'bot' } }, channels: { fetch: async () => channel } };
  let modal;
  await notice.execute({ guild, user: { id: 'owner' }, options: { getChannel: () => channel, getAttachment: () => null, getBoolean: () => true }, async showModal(m) { modal = m; } });
  const id = modal.toJSON().custom_id.split(':')[1];
  await notice.handleModal({ customId: `notice_modal:${id}`, user: { id: 'owner' }, member: {}, fields: { getTextInputValue: () => 'x' }, async reply() {} });
  const click = makeButtonInteraction({ customId: `notice_post:${id}`, user: { id: 'owner' }, guild, member: {} });
  await notice.handleButton(click);
  assert.equal(click.deferCount, 1);
  assert.equal(sent.length, 0);
  assert.match(textOf(click.result), /권한이 없어요/);
  assert.match(textOf(click.result), /@everyone 멘션/);
});

test('/공지 이미지 첨부는 deferUpdate 후 axios로 내려받아 attachment:// 로 게시하고, 다운로드 실패·용량 초과를 차단한다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const order = [];
  const axiosCalls = [];
  let failDownload = false;
  const mockedNotice = loadWithMocks(path.resolve(__dirname, '../src/commands/notice.js'), {
    axios: {
      async get(url, opts) {
        order.push('axios');
        axiosCalls.push({ url, opts });
        if (failDownload) throw new Error('maxContentLength size exceeded');
        return { data: Buffer.from('fake-png-bytes') };
      },
    },
  });

  const sent = [];
  const channel = {
    id: 'c3',
    permissionsFor: () => ({ has: () => true }),
    async send(p) { order.push('send'); sent.push(p); return { url: 'https://discord.com/channels/g/c3/m1' }; },
  };
  const guild = { id: 'g', members: { me: { id: 'bot' } }, channels: { fetch: async () => channel } };

  // 10MB 초과 첨부는 모달 열기 전에 거절
  let oversizedReply;
  await mockedNotice.execute({
    guild, user: { id: 'owner' },
    options: {
      getChannel: () => channel,
      getAttachment: () => ({ url: 'https://cdn.example/huge.png', name: 'huge.png', contentType: 'image/png', size: mockedNotice.MAX_IMAGE_BYTES + 1 }),
      getBoolean: () => false,
    },
    async reply(p) { oversizedReply = p; },
  });
  assert.match(oversizedReply.content, /10MB 이하/);

  // 정상 이미지 첨부 → deferUpdate → axios(maxContentLength 포함) → attachment:// 전송
  let modal;
  await mockedNotice.execute({
    guild, user: { id: 'owner' },
    options: {
      getChannel: () => channel,
      getAttachment: () => ({ url: 'https://cdn.example/banner.png', name: '한글 배너.png', contentType: 'image/png', size: 1024 }),
      getBoolean: () => false,
    },
    async showModal(m) { modal = m; },
  });
  const id = modal.toJSON().custom_id.split(':')[1];
  await mockedNotice.handleModal({
    customId: `notice_modal:${id}`, user: { id: 'owner' }, member: { displayName: '서버장' },
    fields: { getTextInputValue: (k) => (k === 'title' ? '이미지 공지' : '본문 내용') },
    async reply() {},
  });

  const click = makeButtonInteraction({
    customId: `notice_post:${id}`, user: { id: 'owner' }, guild, member: { displayName: '서버장' },
    onDefer: () => order.push('defer'),
  });
  await mockedNotice.handleButton(click);

  assert.deepEqual(order, ['defer', 'axios', 'send']);
  assert.equal(axiosCalls.length, 1);
  assert.equal(axiosCalls[0].url, 'https://cdn.example/banner.png');
  assert.equal(axiosCalls[0].opts.responseType, 'arraybuffer');
  assert.equal(axiosCalls[0].opts.maxContentLength, mockedNotice.MAX_IMAGE_BYTES);
  assert.equal(axiosCalls[0].opts.maxBodyLength, mockedNotice.MAX_IMAGE_BYTES);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].files.length, 1);
  const uploadedName = sent[0].files[0].name;
  assert.match(uploadedName, /^[\w.\-]+$/);
  assert.deepEqual(sent[0].files[0].attachment, Buffer.from('fake-png-bytes'));
  const gallery = nodes(sent[0]).find((n) => n.type === 12);
  assert.equal(gallery.items[0].media.url, `attachment://${uploadedName}`);

  // 다운로드 실패 시 게시하지 않고 사용자에게 안내
  failDownload = true;
  await mockedNotice.execute({
    guild, user: { id: 'owner' },
    options: {
      getChannel: () => channel,
      getAttachment: () => ({ url: 'https://cdn.example/fail.png', name: 'fail.png', contentType: 'image/png', size: 1024 }),
      getBoolean: () => false,
    },
    async showModal(m) { modal = m; },
  });
  const id2 = modal.toJSON().custom_id.split(':')[1];
  await mockedNotice.handleModal({
    customId: `notice_modal:${id2}`, user: { id: 'owner' }, member: {},
    fields: { getTextInputValue: () => 'x' },
    async reply() {},
  });
  const click2 = makeButtonInteraction({ customId: `notice_post:${id2}`, user: { id: 'owner' }, guild, member: {} });
  await mockedNotice.handleButton(click2);
  assert.equal(sent.length, 1, '다운로드 실패 시 게시하지 않음');
  assert.match(textOf(click2.result), /이미지를 가져오지 못했어요/);
});

test('/공지 [게시] 버튼을 동시에 두 번 눌러도 1번만 게시된다', async () => {
  notice.drafts.clear();
  let releaseSend;
  const sendGate = new Promise((resolve) => { releaseSend = resolve; });
  const sent = [];
  const channel = {
    id: 'c4',
    permissionsFor: () => ({ has: () => true }),
    async send(p) {
      await sendGate;
      sent.push(p);
      return { url: 'https://discord.com/channels/g/c4/m1' };
    },
  };
  const guild = { id: 'g', members: { me: { id: 'bot' } }, channels: { fetch: async () => channel } };
  let modal;
  await notice.execute({
    guild, user: { id: 'owner' },
    options: { getChannel: () => channel, getAttachment: () => null, getBoolean: () => true },
    async showModal(m) { modal = m; },
  });
  const id = modal.toJSON().custom_id.split(':')[1];
  await notice.handleModal({
    customId: `notice_modal:${id}`, user: { id: 'owner' }, member: { displayName: '서버장' },
    fields: { getTextInputValue: (k) => (k === 'title' ? '중복 방지 테스트' : '내용') },
    async reply() {},
  });

  const first = makeButtonInteraction({ customId: `notice_post:${id}`, user: { id: 'owner' }, guild, member: { displayName: '서버장' } });
  const second = makeButtonInteraction({ customId: `notice_post:${id}`, user: { id: 'owner' }, guild, member: { displayName: '서버장' } });

  const pending = Promise.all([notice.handleButton(first), notice.handleButton(second)]);
  releaseSend();
  await pending;

  assert.equal(sent.length, 1, '동시 클릭에도 공지는 1번만 게시');
  assert.match(textOf(first.result), /공지를 올렸어요/);
  assert.match(textOf(second.result), /만료/);
  assert.equal(notice.drafts.size, 0);
});

test('/공지 모달에 공백만 입력하면 미리보기 없이 거절하고, noticeMessage도 빈 제목·본문을 거부한다', async () => {
  notice.drafts.clear();
  const channel = { id: 'c5' };
  const guild = { id: 'g' };

  for (const [title, body] of [['   \t ', '정상 내용'], ['정상 제목', ' \n  ']]) {
    let modal;
    await notice.execute({
      guild, user: { id: 'owner' },
      options: { getChannel: () => channel, getAttachment: () => null, getBoolean: () => false },
      async showModal(m) { modal = m; },
    });
    const modalId = modal.toJSON().custom_id;
    let reply;
    await notice.handleModal({
      customId: modalId, user: { id: 'owner' }, member: { displayName: '서버장' },
      fields: { getTextInputValue: (k) => (k === 'title' ? title : body) },
      async reply(p) { reply = p; },
    });
    assert.equal(reply.ephemeral, true);
    assert.match(reply.content, /공백만 입력할 수 없어요/);
    assert.equal(reply.components, undefined, 'V2 미리보기를 만들지 않는다');
    assert.equal(notice.drafts.size, 0, '거절된 초안은 메모리에서 제거');
  }

  assert.throws(() => noticeMessage({ title: '   ', body: '내용', authorName: '서버장', createdAt: new Date() }));
  assert.throws(() => noticeMessage({ title: '제목', body: '\n  ', authorName: '서버장', createdAt: new Date() }));
});

test('패치노트는 당분간 롤만: TFT 는 자동 알림도 슬래시 명령도 꺼져 있다', () => {
  assert.equal(isGameEnabled('lol'), true);
  assert.equal(isGameEnabled('tft'), false);
  assert.equal(require('../src/commands/tftPatchNotes').disabled, true);
  assert.equal(require('../src/commands/patchNotes').disabled, undefined);
});

test('AI 가 섹션 제목에 이모지를 붙여도 패치 카드에는 그림 이모지가 없다', () => {
  const summary = '## 📋 패치 요약\n한 줄 요약\n## 🔺 챔피언 상향\n• **아리** — Q 피해 증가\n## 🎨 신규 스킨\n겨울의 축복 아리';
  const patch = { title: '패치 26.24 노트', url: 'https://example.com/p' };
  const [card] = patchPayloads(formatForDiscord(summary, patch), patch, { gameName: 'League of Legends', sections: SECTIONS.lol });
  const headings = texts(card).filter((t) => t.startsWith('### ')).map((t) => t.split('\n')[0]);
  assert.deepEqual(headings, ['### ▲ 챔피언 상향 (1)', '### 신규 스킨 (1)']);
  assert.doesNotMatch(JSON.stringify(card), PICTOGRAPH);
});

test('환영 카드 틀에는 그림 이모지가 없다', () => {
  const member = {
    displayName: '새친구', user: { username: 'new', displayAvatarURL: () => 'https://cdn.example/a.png' },
    guild: { name: '서버', memberCount: 7 }, toString: () => '<@1>',
  };
  const p = welcomeMessage(member, {});
  assert.match(textOf(p), /## 새친구님, 어서 와요/);
  assert.doesNotMatch(textOf(p), PICTOGRAPH);
});
