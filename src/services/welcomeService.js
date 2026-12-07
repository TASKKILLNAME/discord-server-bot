const { pool } = require('../db');
const {
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MessageFlags,
} = require('discord.js');
const { unixSeconds } = require('../utils/cardLayout');

// ============================================
// 📁 DB 설정 관리 (welcomeSettings)
// ============================================
async function getGuildSettings(guildId) {
  const { rows } = await pool.query(
    'SELECT * FROM welcome_settings WHERE guild_id = $1',
    [guildId]
  );
  return rows[0] || null;
}

async function updateGuildSettings(guildId, newSettings) {
  const { enabled, channel_id, message } = newSettings;
  await pool.query(
    `INSERT INTO welcome_settings (guild_id, enabled, channel_id, message)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (guild_id) DO UPDATE
     SET enabled = COALESCE($2, welcome_settings.enabled),
         channel_id = COALESCE($3, welcome_settings.channel_id),
         message = COALESCE($4, welcome_settings.message)`,
    [guildId, enabled ?? null, channel_id ?? null, message ?? null]
  );
  return getGuildSettings(guildId);
}

// ============================================
// 📝 템플릿 파싱
// ============================================
function parseTemplate(template, member) {
  return template
    .replace(/\{\{user\}\}/g, `${member}`)
    .replace(/\{\{username\}\}/g, member.displayName || member.user.username)
    .replace(/\{\{server\}\}/g, member.guild.name)
    .replace(/\{\{memberCount\}\}/g, member.guild.memberCount.toString());
}

// ============================================
// 👋 환영 임베드 생성
// ============================================
const DEFAULT_WELCOME =
  '**{{server}}**에 온 걸 환영해요.\n서버장이 곧 같이 놀 방을 열어드릴 거예요. 잠깐만 기다려주세요!';

/**
 * 환영 카드 (Components V2). 프로필 사진 옆에 인사, 아래에 몇 번째 멤버인지.
 * 예전 embed 의 "가입일: 방금 전" 처럼 의미 없는 칸은 뺐다. 멘션은 알림이 가지 않게 둔다(예전과 동일).
 */
function welcomeMessage(member, settings) {
  const body = parseTemplate(settings?.message || DEFAULT_WELCOME, member);
  const name = member.displayName || member.user.username;
  const serverLabel = String(member.guild.name || '').toUpperCase();
  const section = new SectionBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# WELCOME TO ${serverLabel}`),
      new TextDisplayBuilder().setContent(`## ${name}님, 어서 와요`),
      new TextDisplayBuilder().setContent(body)
    )
    .setThumbnailAccessory(
      new ThumbnailBuilder().setURL(member.user.displayAvatarURL({ size: 256 }))
    );
  const container = new ContainerBuilder()
    .setAccentColor(0x2ecc71)
    .addSectionComponents(section)
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `-# ${member.guild.memberCount}번째 멤버  ·  입장 <t:${unixSeconds(new Date())}:t>  ·  \`/도움말\`로 명령어 확인`
      )
    );
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

// ============================================
// 👋 멤버 입장 처리
// ============================================
async function handleMemberJoin(member) {
  let settings;
  try {
    settings = await getGuildSettings(member.guild.id);
  } catch (err) {
    console.error('환영 설정 로드 오류 (DB):', err.message);
    return;
  }

  if (!settings || !settings.enabled || !settings.channel_id) return;

  try {
    const channel = member.guild.channels.cache.get(settings.channel_id);
    if (!channel) {
      console.error(`환영 채널을 찾을 수 없음: ${settings.channel_id}`);
      return;
    }

    await channel.send(welcomeMessage(member, settings));
    console.log(`👋 환영 메시지 전송: ${member.user.tag} → ${member.guild.name}`);
  } catch (err) {
    console.error('환영 메시지 전송 오류:', err);
  }
}

// ============================================
// 🎮 (폐지) 게임 선택 메뉴
// ============================================
// 2026-12-10 개편으로 게임별 역할이 없어졌다. 예전 환영 메시지에 남은 메뉴를 누르면 안내만 한다.
async function handleRetiredGameSelect(interaction) {
  await interaction.reply({
    content: '이 메뉴는 더 이상 쓰지 않아요. 방은 서버장이 직접 열어드려요!',
    ephemeral: true,
  });
}

module.exports = {
  getGuildSettings,
  updateGuildSettings,
  welcomeMessage,
  handleMemberJoin,
  handleRetiredGameSelect,
};
