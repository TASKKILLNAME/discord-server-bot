const {
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');

// ============================================
// 알림 카드 (Components V2)
// ============================================
// 예전 알림은 본문에 링크를 넣고 embed 도 따로 붙여서, 디스코드 자동 미리보기(치지직)와
// 봇 카드가 겹쳐 큰 카드가 두 장씩 올라갔다. V2 카드는 본문 링크가 자동 미리보기를 만들지 않으므로
// 카드 한 장 + 인라인 "보러가기" 버튼으로 끝난다.

function unixSeconds(date) {
  return Math.floor(new Date(date).getTime() / 1000);
}

/**
 * @param {object} o
 * @param {number} o.accent       왼쪽 강조 색
 * @param {string} o.eyebrow      맨 위 작은 머리말 (출처·종류)
 * @param {string} o.heading      큰 제목 (마크다운 그대로)
 * @param {string} [o.subheading] 제목 아래 한 줄
 * @param {string} [o.image]      큰 이미지 URL
 * @param {string[]} [o.meta]     맨 아래 작은 정보 (첫 줄: · 로 이어 붙임)
 * @param {string} [o.submeta]    맨 아래 둘째 줄 작은 정보 (예: 감지 시각)
 * @param {{label: string, url: string, emoji?: string}} [o.button] 링크 버튼
 */
function linkCard({ accent, eyebrow, heading, subheading, image, meta = [], submeta, button }) {
  const container = new ContainerBuilder().setAccentColor(accent);
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`-# ${eyebrow}\n${heading}`)
  );
  if (subheading) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(subheading));
  }
  if (image) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(image))
    );
  }
  const metaLines = [];
  const primaryMeta = meta.filter(Boolean).join('  ·  ');
  if (primaryMeta) metaLines.push(`-# ${primaryMeta}`);
  if (submeta) metaLines.push(`-# ${submeta}`);

  const btn = button
    ? (() => {
        const b = new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(button.url).setLabel(button.label.slice(0, 80));
        if (button.emoji) b.setEmoji(button.emoji);
        return b;
      })()
    : null;

  if (metaLines.length && btn) {
    container
      .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(metaLines.join('\n')))
          .setButtonAccessory(btn)
      );
  } else {
    if (metaLines.length) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(metaLines.join('\n')));
    }
    if (btn) {
      container.addActionRowComponents(new ActionRowBuilder().addComponents(btn));
    }
  }
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

/** 치지직 썸네일 URL 의 {type} 자리표시자를 실제 크기로 바꾼다 (그대로 두면 이미지가 안 뜬다). */
function chzzkImage(url, size = '720') {
  return url ? url.replace('{type}', size) : null;
}

module.exports = { linkCard, unixSeconds, chzzkImage };
