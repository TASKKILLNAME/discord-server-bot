const {
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  ChannelType,
  InteractionContextType,
} = require('discord.js');
const { LEGACY_GAME_ROLE_IDS, LEGACY_LEADER_ROLE_NAMES } = require('../constants/serverLayout');
const {
  isPrivateRoom,
  listPrivateRooms,
  invitedMemberIds,
  alwaysVisibleMembers,
  createRoom,
  adoptChannel,
  legacyRoleAccess,
  inviteToRoom,
  removeFromRoom,
} = require('../services/privateRoomService');

const REASON = '단톡방 관리';

/** 멘션 목록. 길면 잘라서 "외 N명" — 디스코드 메시지/필드 길이 제한을 넘지 않게. */
function mentions(ids, maxLength = 900) {
  if (!ids.length) return '없음';
  let out = '';
  let shown = 0;
  for (const id of ids) {
    const next = `${out ? ' ' : ''}<@${id}>`;
    if (out.length + next.length > maxLength) break;
    out += next;
    shown++;
  }
  return shown < ids.length ? `${out} 외 ${ids.length - shown}명` : out;
}

function legacyRoles(guild) {
  const byId = LEGACY_GAME_ROLE_IDS.map((id) => guild.roles.cache.get(id)).filter(Boolean);
  const byName = LEGACY_LEADER_ROLE_NAMES
    .map((n) => guild.roles.cache.find((r) => r.name === n))
    .filter(Boolean);
  return [...byId, ...byName];
}

const roomOption = (opt) =>
  opt
    .setName('방')
    .setDescription('단톡방 (카테고리)')
    .setRequired(true)
    .addChannelTypes(ChannelType.GuildCategory);

module.exports = {
  data: new SlashCommandBuilder()
    .setName('단톡방')
    .setDescription('초대한 사람만 보이는 방을 관리합니다 (서버장 전용)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) =>
      sub
        .setName('만들기')
        .setDescription('새 단톡방을 만듭니다')
        .addStringOption((opt) => opt.setName('이름').setDescription('방 이름').setRequired(true).setMaxLength(90))
        .addBooleanOption((opt) => opt.setName('채팅만').setDescription('음성 채널 없이 채팅만 (기본: 채팅+음성)'))
        .addBooleanOption((opt) => opt.setName('방만들기').setDescription('➕ 방 만들기(임시 음성방)도 둡니다'))
    )
    .addSubcommand((sub) =>
      sub
        .setName('가져오기')
        .setDescription('기존 채널/카테고리를 대화 기록 그대로 단톡방으로 바꿉니다')
        .addChannelOption((opt) =>
          opt
            .setName('채널')
            .setDescription('바꿀 채널 또는 카테고리')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildCategory, ChannelType.GuildText, ChannelType.GuildVoice)
        )
        .addStringOption((opt) => opt.setName('이름').setDescription('방 이름 (비우면 기존 이름)').setMaxLength(90))
    )
    .addSubcommand((sub) =>
      sub
        .setName('초대')
        .setDescription('단톡방에 사람을 초대합니다')
        .addChannelOption(roomOption)
        .addUserOption((opt) => opt.setName('유저').setDescription('초대할 사람'))
        .addRoleOption((opt) => opt.setName('역할').setDescription('이 역할을 가진 사람 전원 초대 (예전 게임 역할 옮길 때)'))
    )
    .addSubcommand((sub) =>
      sub
        .setName('내보내기')
        .setDescription('단톡방에서 내보냅니다')
        .addChannelOption(roomOption)
        .addUserOption((opt) => opt.setName('유저').setDescription('내보낼 사람').setRequired(true))
    )
    .addSubcommand((sub) =>
      sub.setName('멤버').setDescription('단톡방에 누가 있는지 봅니다').addChannelOption(roomOption)
    )
    .addSubcommand((sub) =>
      sub.setName('현황').setDescription('모든 단톡방과 멤버를 한눈에 봅니다')
    )
    .addSubcommand((sub) =>
      sub
        .setName('예전역할정리')
        .setDescription('예전 게임 역할·방장 역할을 삭제합니다 (채널은 건드리지 않음)')
        .addBooleanOption((opt) => opt.setName('확인').setDescription('정말 삭제하려면 True').setRequired(true))
    ),

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({ content: '❌ 서버 안에서만 쓸 수 있어요.', ephemeral: true });
    }
    if (interaction.user.id !== interaction.guild.ownerId) {
      return interaction.reply({ content: '❌ 서버장만 쓸 수 있어요.', ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();
    try {
      switch (sub) {
        case '만들기': return await this.create(interaction);
        case '가져오기': return await this.adopt(interaction);
        case '초대': return await this.invite(interaction);
        case '내보내기': return await this.remove(interaction);
        case '멤버': return await this.members(interaction);
        case '현황': return await this.overview(interaction);
        case '예전역할정리': return await this.cleanupRoles(interaction);
      }
    } catch (err) {
      console.error(`단톡방 ${sub} 실패:`, err);
      const hint = err.code === 50013 ? '\n봇에 **채널 관리·역할 관리·멤버 이동** 권한이 있는지 확인해주세요.' : '';
      await interaction.editReply(`❌ 실패했어요: ${err.message}${hint}`);
    }
  },

  requireRoom(interaction) {
    const room = interaction.options.getChannel('방');
    if (!isPrivateRoom(interaction.guild, room)) {
      return { error: `❌ **${room.name}**은(는) 아직 단톡방이 아니에요 (전원 공개이거나 역할로 보는 카테고리).\n\`/단톡방 가져오기\`로 먼저 바꿔주세요.` };
    }
    return { room };
  },

  async create(interaction) {
    const guild = interaction.guild;
    const name = interaction.options.getString('이름');
    const exists = guild.channels.cache.find((c) => c.type === ChannelType.GuildCategory && c.name === name);
    if (exists) return interaction.editReply(`❌ **${name}** 카테고리가 이미 있어요.`);

    const room = await createRoom(guild, {
      name,
      withVoice: !interaction.options.getBoolean('채팅만'),
      withTrigger: Boolean(interaction.options.getBoolean('방만들기')),
      botMember: guild.members.me,
      reason: REASON,
    });
    await interaction.editReply(
      `✅ 단톡방 **${room.name}**을(를) 만들었어요. 지금은 나만 보여요.\n` +
      `\`/단톡방 초대 방:${room.name} 유저:@친구\`로 초대하세요.`
    );
  },

  async adopt(interaction) {
    const guild = interaction.guild;
    const channel = interaction.options.getChannel('채널');
    if (isPrivateRoom(guild, channel)) {
      return interaction.editReply(`ℹ️ **${channel.name}**은(는) 이미 단톡방이에요.`);
    }
    await guild.members.fetch().catch(() => {}); // 역할 멤버를 정확히 옮기기 위해
    let result;
    try {
      result = await adoptChannel(guild, channel, {
        name: interaction.options.getString('이름'),
        botMember: guild.members.me,
        reason: REASON,
      });
    } catch (err) {
      if (err.code !== 'MIXED_ACCESS') throw err;
      return interaction.editReply(
        `❌ **${channel.name}** 안 채널마다 볼 수 있는 사람이 달라서 한 방으로 합치면 못 보던 채널이 열려요.\n` +
        `다른 채널: ${err.channels.map((n) => `\`${n}\``).join(', ')}\n` +
        '카테고리 대신 **채널을 하나씩** 가져와주세요.'
      );
    }

    const lines = [`✅ **${result.category.name}** 단톡방으로 바꿨어요. 대화 기록은 그대로예요.`];
    if (result.wasPublic) {
      lines.push('⚠️ 원래 전원 공개 방이라 지금은 나만 보여요. `/단톡방 초대`로 초대하세요.');
    } else {
      lines.push(`👥 그대로 옮긴 멤버: ${mentions(result.invitedIds)}`);
      if (result.fromRoles.length) {
        lines.push(`↪️ 역할로 보던 사람도 개별 초대로 바꿨어요: ${result.fromRoles.join(', ')}`);
      }
    }
    await interaction.editReply(lines.join('\n'));
  },

  async invite(interaction) {
    const { room, error } = this.requireRoom(interaction);
    if (error) return interaction.editReply(error);
    const guild = interaction.guild;
    const user = interaction.options.getUser('유저');
    const role = interaction.options.getRole('역할');
    if (!user && !role) return interaction.editReply('❌ `유저`나 `역할` 중 하나는 골라주세요.');
    if (role && (role.id === guild.roles.everyone.id || role.managed)) {
      return interaction.editReply('❌ @everyone 이나 봇 역할로는 초대할 수 없어요. 친구 역할이나 유저를 골라주세요.');
    }

    const targets = new Map();
    if (user) {
      const m = await guild.members.fetch(user.id).catch(() => null);
      if (!m) return interaction.editReply('❌ 서버에 없는 사람이에요.');
      targets.set(m.id, m);
    }
    if (role) {
      await guild.members.fetch().catch(() => {});
      for (const m of role.members.values()) targets.set(m.id, m);
    }

    const { added, skipped } = await inviteToRoom(guild, room, [...targets.values()], REASON);
    const lines = [`✅ **${room.name}** 초대: ${mentions(added.map((m) => m.id))}`];
    if (skipped.length) lines.push(`ℹ️ 이미 있음: ${mentions(skipped.map((m) => m.id))}`);
    await interaction.editReply(lines.join('\n'));
  },

  async remove(interaction) {
    const { room, error } = this.requireRoom(interaction);
    if (error) return interaction.editReply(error);
    const guild = interaction.guild;
    const user = interaction.options.getUser('유저');
    // 이미 서버를 나간 사람도 남은 권한은 지울 수 있어야 한다 (재입장 시 바로 보이지 않게)
    const member = await guild.members.fetch(user.id).catch(() => null);

    const { removed, disconnected } = await removeFromRoom(guild, room, user.id, member, REASON);
    if (!removed) {
      return interaction.editReply(`ℹ️ <@${user.id}>님은 **${room.name}**에 초대돼 있지 않아요.`);
    }
    const lines = [`✅ <@${user.id}>님을 **${room.name}**에서 내보냈어요.${disconnected ? ' (음성 연결도 끊었어요)' : ''}`];
    if (member && alwaysVisibleMembers(guild).some((m) => m.id === member.id)) {
      lines.push('⚠️ 이 사람은 관리자(또는 서버장)라 내보내도 방이 계속 보여요.');
    }
    await interaction.editReply(lines.join('\n'));
  },

  async members(interaction) {
    const { room, error } = this.requireRoom(interaction);
    if (error) return interaction.editReply(error);
    const guild = interaction.guild;
    await guild.members.fetch().catch(() => {});
    const ids = invitedMemberIds(room, guild.members.me?.id);
    const admins = alwaysVisibleMembers(guild).filter((m) => !ids.includes(m.id));
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`👥 ${room.name}`)
          .addFields(
            { name: `초대된 멤버 (${ids.length}명)`, value: mentions(ids) },
            { name: '관리자라 항상 보이는 사람', value: mentions(admins.map((m) => m.id)) }
          )
          .setColor(0x5865f2),
      ],
    });
  },

  async overview(interaction) {
    const guild = interaction.guild;
    await guild.members.fetch().catch(() => {});
    const rooms = listPrivateRooms(guild).sort((a, b) => a.position - b.position);
    const admins = alwaysVisibleMembers(guild);
    const embed = new EmbedBuilder()
      .setTitle('🗂️ 단톡방 현황')
      .setDescription(
        rooms.length
          ? rooms
            .map((r) => {
              const ids = invitedMemberIds(r, guild.members.me?.id);
              return `**${r.name}** (${ids.length}명)\n${mentions(ids, Math.floor(3500 / rooms.length))}`;
            })
            .join('\n\n')
          : '아직 단톡방이 없어요. `/단톡방 만들기`나 `/단톡방 가져오기`로 시작하세요.'
      )
      .addFields({
        name: '👑 관리자라 모든 방이 보이는 사람',
        value: mentions(admins.map((m) => m.id)),
      })
      .setColor(0x5865f2);
    await interaction.editReply({ embeds: [embed] });
  },

  async cleanupRoles(interaction) {
    if (!interaction.options.getBoolean('확인')) {
      return interaction.editReply('취소했어요. 삭제하려면 `확인: True`로 실행하세요.');
    }
    const roles = legacyRoles(interaction.guild);
    // 아직 역할로 채널을 보는 곳이 남아 있으면 지우지 않는다 — 지우는 순간 멤버가 접근을 잃는다
    const stillUsed = legacyRoleAccess(interaction.guild, roles);
    if (stillUsed.length) {
      return interaction.editReply(
        '❌ 아직 예전 역할로 보는 채널이 있어서 지우지 않았어요. 남길 방은 `/단톡방 가져오기`로 옮기고, 필요 없는 방은 먼저 지워주세요.\n' +
        stillUsed.map(({ role, channels }) => `• \`${role.name}\` → ${channels.map((n) => `\`${n}\``).join(', ')}`)
          .join('\n').slice(0, 1700)
      );
    }
    const done = [];
    const failed = [];
    for (const role of roles) {
      try {
        await role.delete('서버 개편 — 예전 게임/방장 역할 정리');
        done.push(role.name);
      } catch (err) {
        failed.push(`${role.name} (${err.message})`);
      }
    }
    const lines = [
      done.length ? `🗑️ 삭제: ${done.join(', ')}` : '삭제할 예전 역할이 없어요.',
      failed.length ? `⚠️ 실패: ${failed.join(', ')}` : null,
    ].filter(Boolean);
    await interaction.editReply(lines.join('\n'));
  },
};
