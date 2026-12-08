#!/usr/bin/env node
// ============================================
// 🧪 개편 미리보기 — 빈 테스트 서버에 개편 후 구조를 그대로 만든다
// ============================================
// 사용법:
//   node scripts/preview-server.js <테스트서버ID> [--env /경로/.env]
//
// - 실제 서버를 건드리지 않도록: GUILD_ID 와 같거나 멤버가 5명을 넘는 서버면 중단한다.
// - 테스트 서버엔 친구들이 없으므로, 친구마다 같은 이름의 역할을 만들어 대신 초대한다.
//   서버 설정 → 역할 → 친구 이름 → "역할로 서버 보기" 를 누르면 그 친구 화면이 그대로 보인다.
//   (실서버에서는 역할이 아니라 사람에게 직접 초대 — 보이는 결과는 같다)
// - 봇 이벤트 처리/스케줄러는 켜지 않는다. 만들고 바로 종료하므로 실서버에서 돌고 있는 봇과 겹치지 않는다.
// - 다시 실행하면 이미 있는 카테고리/역할은 건너뛴다.

const fs = require('node:fs');
const path = require('node:path');
const {
  ChannelType,
  ForumLayoutType,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  SortOrderType,
} = require('discord.js');
const { createRoom, MEMBER_ALLOW } = require('../src/services/privateRoomService');
const { LEADER_ROLE_NAME } = require('../src/constants/serverLayout');
const { TRIGGER_NAME } = require('../src/services/tempVoiceService');

// 방·친구 구성은 JSON 으로 둔다. 실제 친구 이름은 저장소(공개)에 올리지 않도록
// scripts/preview-layout.local.json (gitignore) 에 두고, 없으면 example 을 쓴다.
//   rooms           : 단톡방 (카테고리 + 채팅 + 음성) — { key, name, withTrigger? }
//   privateChannels : 방 없이 공용 카테고리 안에 숨겨 두는 채널 — { key, name }
//   personas        : 친구 대역 역할 — { name, rooms: [key], channels?: [key], admin? }
const LOCAL_LAYOUT = path.join(__dirname, 'preview-layout.local.json');
const EXAMPLE_LAYOUT = path.join(__dirname, 'preview-layout.example.json');

function loadLayout(file) {
  const target = file || (fs.existsSync(LOCAL_LAYOUT) ? LOCAL_LAYOUT : EXAMPLE_LAYOUT);
  const layout = JSON.parse(fs.readFileSync(target, 'utf8'));
  const roomKeys = new Set(layout.rooms.map((r) => r.key));
  const channelKeys = new Set((layout.privateChannels ?? []).map((c) => c.key));
  for (const p of layout.personas) {
    for (const k of p.rooms ?? []) if (!roomKeys.has(k)) throw new Error(`${p.name}: 없는 방 key "${k}"`);
    for (const k of p.channels ?? []) if (!channelKeys.has(k)) throw new Error(`${p.name}: 없는 채널 key "${k}"`);
  }
  return { ...layout, privateChannels: layout.privateChannels ?? [], file: target };
}

// OCP 코어(수정 닫힘): 공용 + 메인 게임방은 전원 공개 (게스트·신규 멤버가 권한 요청 없이 바로 합류)
const PUBLIC = {
  name: '공용',
  channels: [
    { name: '공지', type: ChannelType.GuildText, readOnly: true },
    { name: '자유채팅', type: ChannelType.GuildText },
    {
      name: '패치노트',
      type: ChannelType.GuildText,
      preferForum: true,
      readOnly: true,
      topic: '롤 패치노트 요약 아카이브 — 패치별 댓글로 자유롭게 얘기해요',
      availableTags: [{ name: 'LoL' }],
    },
    { name: '방송알림', type: ChannelType.GuildText, readOnly: true, topic: 'LCK 등 방송 시작 알림' },
    { name: '자유 음성', type: ChannelType.GuildVoice },
  ],
};

const PUBLIC_GAME = {
  name: '게임방',
  channels: [
    { name: '게임-채팅', type: ChannelType.GuildText },
    { name: '게임-정보', type: ChannelType.GuildText, topic: '할 게임 추천·스샷 · 추리게임 등 인게임 스샷 공유' },
    { name: '게임 음성', type: ChannelType.GuildVoice },
    { name: TRIGGER_NAME, type: ChannelType.GuildVoice },
  ],
};

const MAX_MEMBERS = 5;

function findCategory(guild, name) {
  return guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === name) || null;
}

async function ensureRole(guild, name, opts = {}) {
  const found = guild.roles.cache.find((r) => r.name === name);
  if (found) return { role: found, created: false };
  const role = await guild.roles.create({ name, mentionable: false, hoist: false, ...opts, reason: '개편 미리보기' });
  return { role, created: true };
}

/** 미리보기 전용: 사람 대신 역할에 방 권한을 준다 (카테고리 + 안의 모든 채널). */
async function allowRole(guild, category, role) {
  const allow = Object.fromEntries(new PermissionsBitField(MEMBER_ALLOW).toArray().map((f) => [f, true]));
  const targets = [category, ...guild.channels.cache.filter((c) => c.parentId === category.id).values()];
  for (const t of targets) {
    await t.permissionOverwrites.edit(role.id, allow, { type: OverwriteType.Role, reason: '개편 미리보기' });
  }
}

/**
 * 테스트 서버에 개편 구조를 만든다. 이미 있는 것은 건너뛴다.
 * @returns {string[]} 한 일 목록
 */
async function buildPreview(guild, botMember, layout = loadLayout()) {
  const { rooms: ROOMS, privateChannels: PRIVATE_CHANNELS, personas: PERSONAS } = layout;
  const log = [];

  // 1) 고정 코어 카테고리 (전원 공개: 공용 + 메인 게임방)
  const hasCommunity = Boolean(guild.features?.includes?.('COMMUNITY'));
  const ensurePublicCategory = async (spec) => {
    let cat = findCategory(guild, spec.name);
    if (!cat) {
      cat = await guild.channels.create({ name: spec.name, type: ChannelType.GuildCategory, reason: '개편 미리보기' });
      log.push(`🆕 ${spec.name}`);
    }
    for (const ch of spec.channels) {
      const useForum = Boolean(ch.preferForum && hasCommunity);
      const channelType = useForum ? ChannelType.GuildForum : ch.type;
      const exists = guild.channels.cache.find((c) =>
        c.parentId === cat.id &&
        c.name === ch.name &&
        (c.type === channelType || (ch.preferForum && (c.type === ChannelType.GuildForum || c.type === ChannelType.GuildText)))
      );
      if (!exists) {
        await guild.channels.create({
          name: ch.name,
          type: channelType,
          parent: cat.id,
          topic: ch.topic,
          ...(useForum
            ? {
                defaultForumLayout: ForumLayoutType.GalleryView,
                defaultSortOrder: SortOrderType.CreationDate,
                availableTags: ch.availableTags,
              }
            : {}),
          permissionOverwrites: useForum
            ? [{
                id: guild.roles.everyone.id,
                type: OverwriteType.Role,
                deny: [PermissionFlagsBits.SendMessages],
                allow: [PermissionFlagsBits.SendMessagesInThreads],
              }]
            : ch.readOnly
              ? [{ id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.SendMessages] }]
              : undefined,
          reason: '개편 미리보기',
        });
        log.push(`🆕 ${spec.name} › ${ch.name}`);
      }
    }
    return cat;
  };

  const publicCat = await ensurePublicCategory(PUBLIC);
  await ensurePublicCategory(PUBLIC_GAME);

  // 2) 단톡방 — 실서버와 같은 createRoom 사용
  const rooms = {};
  for (const r of ROOMS) {
    let cat = findCategory(guild, r.name);
    if (!cat) {
      cat = await createRoom(guild, {
        name: r.name,
        withTrigger: Boolean(r.withTrigger),
        botMember,
        reason: '개편 미리보기',
      });
      log.push(`🆕 단톡방 ${r.name}`);
    }
    rooms[r.key] = cat;
  }

  // 2-1) 방 없이 숨긴 채널
  const privateChannels = {};
  for (const pc of PRIVATE_CHANNELS) {
    let ch = guild.channels.cache.find((c) => c.parentId === publicCat.id && c.name === pc.name);
    if (!ch) {
      ch = await guild.channels.create({
        name: pc.name,
        type: ChannelType.GuildText,
        parent: publicCat.id,
        permissionOverwrites: [
          { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
          { id: botMember.id, type: OverwriteType.Member, allow: [PermissionFlagsBits.ViewChannel] },
        ],
        reason: '개편 미리보기',
      });
      log.push(`🆕 숨긴 채널 ${PUBLIC.name} › ${pc.name}`);
    }
    privateChannels[pc.key] = ch;
  }

  // 3) 방장 역할
  if ((await ensureRole(guild, LEADER_ROLE_NAME)).created) log.push(`🆕 역할 ${LEADER_ROLE_NAME}`);

  // 4) 친구 대역 역할 + 방 권한
  for (const p of PERSONAS) {
    const { role, created } = await ensureRole(guild, p.name, {
      permissions: p.admin ? [PermissionFlagsBits.Administrator] : [],
    });
    if (created) log.push(`🆕 역할 ${p.name}`);
    for (const key of p.rooms) await allowRole(guild, rooms[key], role);
    for (const key of p.channels ?? []) await allowRole(guild, privateChannels[key], role);
  }
  return log;
}

function parseArgs(argv) {
  const args = { guildId: null, envPath: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env') args.envPath = argv[++i];
    else if (!args.guildId) args.guildId = argv[i];
  }
  return args;
}

async function main() {
  const { guildId, envPath } = parseArgs(process.argv.slice(2));
  require('dotenv').config(envPath ? { path: path.resolve(envPath) } : undefined);

  if (!guildId) {
    console.error('사용법: node scripts/preview-server.js <테스트서버ID> [--env /경로/.env]');
    process.exit(1);
  }
  if (!process.env.DISCORD_TOKEN) {
    console.error('❌ DISCORD_TOKEN 이 없어요. --env 로 봇 .env 경로를 넘겨주세요.');
    process.exit(1);
  }
  if (process.env.GUILD_ID && process.env.GUILD_ID === guildId) {
    console.error('❌ 실제 서버(GUILD_ID)예요. 테스트용 빈 서버 ID를 넣어주세요.');
    process.exit(1);
  }

  const { Client, GatewayIntentBits } = require('discord.js');
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const ready = new Promise((resolve) => client.once('clientReady', resolve));
  await client.login(process.env.DISCORD_TOKEN);
  await ready;

  try {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      console.error('❌ 봇이 그 서버에 없어요. 먼저 봇을 테스트 서버에 초대해주세요.');
      process.exitCode = 1;
      return;
    }
    if (guild.memberCount > MAX_MEMBERS) {
      console.error(`❌ 멤버가 ${guild.memberCount}명이에요. 실서버 보호를 위해 ${MAX_MEMBERS}명 이하 빈 서버에서만 실행해요.`);
      process.exitCode = 1;
      return;
    }
    await guild.channels.fetch();
    await guild.roles.fetch();
    const me = await guild.members.fetchMe();
    if (!me.permissions.has(PermissionFlagsBits.Administrator)) {
      console.error('❌ 테스트 서버에서 봇에 관리자 권한을 주세요.');
      process.exitCode = 1;
      return;
    }

    const layout = loadLayout();
    console.log(`🧪 "${guild.name}"에 개편 구조를 만듭니다... (구성: ${path.basename(layout.file)})`);
    const log = await buildPreview(guild, me, layout);
    console.log(log.length ? log.join('\n') : '이미 모두 만들어져 있어요.');
    console.log('\n✅ 완료! 디스코드에서: 서버 설정 → 역할 → 친구 이름 → "역할로 서버 보기"');
  } finally {
    client.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ 미리보기 실패:', err);
    process.exit(1);
  });
}

module.exports = { buildPreview, loadLayout, EXAMPLE_LAYOUT, PUBLIC, PUBLIC_GAME };
