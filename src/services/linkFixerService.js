const { PermissionFlagsBits } = require('discord.js');

// ============================================
// X(트위터) · 인스타 · 틱톡 영상 미리보기 자동 복구
// ============================================
// <URL>, ||스포일러||, `코드` 안에 넣은 링크는 사용자가 숨긴 의도로 보고 건드리지 않는다.

const MAX_LINKS_PER_MESSAGE = 3;

const RULES = [
  {
    label: 'X',
    pattern: /\bhttps?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,30}\/status\/\d+)/gi,
    rewrite: (match) => `https://fxtwitter.com/${match[1]}`,
  },
  {
    label: 'Instagram',
    pattern: /\bhttps?:\/\/(?:www\.)?instagram\.com\/((?:reel|reels|p)\/[A-Za-z0-9_-]+)/gi,
    rewrite: (match) => `https://ddinstagram.com/${match[1]}`,
  },
  {
    label: 'TikTok',
    pattern: /\bhttps?:\/\/(?:www\.|m\.)?tiktok\.com\/(@[^/\s?#<>]+\/(?:video|photo)\/\d+)/gi,
    rewrite: (match) => `https://vxtiktok.com/${match[1]}`,
  },
  {
    label: 'TikTok',
    pattern: /\bhttps?:\/\/(vm|vt)\.tiktok\.com\/([A-Za-z0-9]+)/gi,
    rewrite: (match) => `https://${match[1].toLowerCase()}.vxtiktok.com/${match[2]}`,
  },
];

function stripSuppressedSegments(content) {
  return String(content || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\|\|[\s\S]*?\|\|/g, ' ')
    .replace(/<https?:\/\/[^>\s]+>/gi, ' ');
}

function extractFixedLinks(content) {
  const cleaned = stripSuppressedSegments(content);
  const candidates = [];

  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    for (const match of cleaned.matchAll(rule.pattern)) {
      candidates.push({
        index: match.index ?? 0,
        label: rule.label,
        url: rule.rewrite(match),
      });
    }
  }

  candidates.sort((a, b) => a.index - b.index);

  const seen = new Set();
  const results = [];
  for (const item of candidates) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    results.push({ label: item.label, url: item.url });
    if (results.length >= MAX_LINKS_PER_MESSAGE) break;
  }
  return results;
}

async function handleLinkFix(message) {
  if (!message?.guild || !message.channel || !message.author) return false;
  if (message.author.bot || message.webhookId || message.system) return false;
  if (!message.content) return false;

  const fixed = extractFixedLinks(message.content);
  if (!fixed.length) return false;

  // 읽기 전용 채널 등 메시지 전송 권한이 없는 곳에서는 조용히 건너뛴다
  const botPerms = message.channel.permissionsFor?.(message.guild.members?.me);
  const sendPerm = message.channel.isThread?.()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  if (botPerms && !botPerms.has(sendPerm)) {
    return false;
  }

  const lines = fixed.map((item) => `[${item.label}](${item.url})`);
  await message.reply({
    content: lines.join('\n'),
    allowedMentions: { parse: [], repliedUser: false },
  });

  // 봇에 메시지 관리 권한이 있으면 깨진 원본 임베드를 숨겨 중복 표시를 막는다
  const canSuppress = botPerms?.has?.(PermissionFlagsBits.ManageMessages);
  if (canSuppress && typeof message.suppressEmbeds === 'function') {
    await message.suppressEmbeds(true).catch(() => {});
  }

  return true;
}

module.exports = {
  extractFixedLinks,
  handleLinkFix,
};
