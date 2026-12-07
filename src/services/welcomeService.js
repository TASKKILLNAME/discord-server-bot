const { pool } = require('../db');
const { EmbedBuilder } = require('discord.js');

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
function createWelcomeEmbed(member, settings) {
  const defaultMessage =
    '{{user}}님, **{{server}}**에 오신 것을 환영합니다! 🎉\n곧 맞는 방을 열어드릴게요. 잠시만 기다려주세요!';
  const message = settings?.message || defaultMessage;
  const parsedMessage = parseTemplate(message, member);

  return new EmbedBuilder()
    .setTitle('👋 환영합니다!')
    .setDescription(parsedMessage)
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true, size: 256 }))
    .addFields(
      { name: '👤 멤버', value: member.user.tag, inline: true },
      { name: '👥 멤버 수', value: `${member.guild.memberCount}명`, inline: true },
      { name: '📅 가입일', value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`, inline: true }
    )
    .setColor(0x57f287)
    .setFooter({ text: member.guild.name })
    .setTimestamp();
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

    const embed = createWelcomeEmbed(member, settings);

    await channel.send({ embeds: [embed] });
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
  createWelcomeEmbed,
  handleMemberJoin,
  handleRetiredGameSelect,
};
