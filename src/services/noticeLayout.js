const {
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
} = require('discord.js');
const { unixSeconds } = require('../utils/cardLayout');

// ============================================
// 공지 카드 (Components V2)
// ============================================
// 제목 → 구분선 → 본문 → (이미지) → 작성자·시각. 전체알림이면 카드 위에 @everyone 한 줄.
// V2 메시지는 텍스트 합계 4000자 제한이 있어서 본문은 NOTICE_BODY_MAX 로 막는다.

const NOTICE_TITLE_MAX = 100;
const NOTICE_BODY_MAX = 3500;
const NOTICE_COLOR = 0x5865f2;
const NOTICE_EVERYONE_COLOR = 0xc89b3c;

function noticeContainer({ title, body, imageUrl, authorName, createdAt, mentionEveryone = false }) {
  const cleanTitle = String(title ?? '').trim();
  const cleanBody = String(body ?? '').trim();
  if (!cleanTitle || !cleanBody) {
    throw new Error('공지 제목과 내용은 비워둘 수 없습니다.');
  }
  const eyebrow = mentionEveryone ? 'NOTICE  ·  전체 공지' : 'NOTICE  ·  서버 공지';
  const container = new ContainerBuilder()
    .setAccentColor(mentionEveryone ? NOTICE_EVERYONE_COLOR : NOTICE_COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${eyebrow}\n## ${cleanTitle}`))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(cleanBody));
  if (imageUrl) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(imageUrl))
    );
  }
  container
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${authorName}  ·  <t:${unixSeconds(createdAt)}:f>`)
    );
  return container;
}

/**
 * @param {object} o
 * @param {string} o.title
 * @param {string} o.body
 * @param {string} [o.imageUrl]       이미지 URL (게시할 땐 attachment://파일명)
 * @param {string} o.authorName
 * @param {Date}   o.createdAt
 * @param {boolean} [o.mentionEveryone] 카드 위에 @everyone 알림
 */
function noticeMessage(o) {
  const components = [];
  if (o.mentionEveryone) components.push(new TextDisplayBuilder().setContent('@everyone'));
  components.push(noticeContainer(o));
  return {
    components,
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: o.mentionEveryone ? ['everyone'] : [] },
  };
}

module.exports = { noticeMessage, noticeContainer, NOTICE_TITLE_MAX, NOTICE_BODY_MAX };
