const crypto = require('node:crypto');
const axios = require('axios');
const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  InteractionContextType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  TextDisplayBuilder,
} = require('discord.js');
const {
  noticeMessage,
  NOTICE_TITLE_MAX,
  NOTICE_BODY_MAX,
} = require('../services/noticeLayout');

// /공지 → 제목·내용 입력창 → 나만 보이는 미리보기 [게시] [취소] → 채널에 게시
// 초안은 메모리에만 둔다 (30분 뒤 만료). 봇이 재시작되면 다시 작성하면 된다.
const DRAFT_TTL_MS = 30 * 60 * 1000;
const drafts = new Map(); // id → { channelId, mentionEveryone, image, userId, title, body, createdAt }

function sweepDrafts(now = Date.now()) {
  for (const [id, d] of drafts) if (now - d.createdAt > DRAFT_TTL_MS) drafts.delete(id);
}

function noticeFromDraft(draft, member, imageUrl) {
  return noticeMessage({
    title: draft.title,
    body: draft.body,
    imageUrl,
    authorName: member?.displayName || '서버장',
    createdAt: new Date(draft.createdAt),
    mentionEveryone: draft.mentionEveryone,
  });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('공지')
    .setDescription('공지 카드를 작성해 채널에 올립니다 (미리보기 후 게시)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addChannelOption((opt) =>
      opt
        .setName('채널')
        .setDescription('공지를 올릴 채널')
        .setRequired(true)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    )
    .addBooleanOption((opt) => opt.setName('전체알림').setDescription('@everyone 으로 알림을 보냅니다'))
    .addAttachmentOption((opt) => opt.setName('이미지').setDescription('카드에 넣을 이미지 (선택)')),

  drafts,

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({ content: '서버 안에서만 쓸 수 있어요.', ephemeral: true });
    }
    sweepDrafts();
    const channel = interaction.options.getChannel('채널');
    const image = interaction.options.getAttachment('이미지');
    if (image && !image.contentType?.startsWith('image/')) {
      return interaction.reply({ content: '이미지 파일만 넣을 수 있어요.', ephemeral: true });
    }

    const id = crypto.randomUUID();
    drafts.set(id, {
      channelId: channel.id,
      mentionEveryone: Boolean(interaction.options.getBoolean('전체알림')),
      image: image ? { url: image.url, name: image.name } : null,
      userId: interaction.user.id,
      createdAt: Date.now(),
    });

    const modal = new ModalBuilder()
      .setCustomId(`notice_modal:${id}`)
      .setTitle('공지 작성')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('title').setLabel('제목')
            .setStyle(TextInputStyle.Short).setMaxLength(NOTICE_TITLE_MAX).setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('body').setLabel('내용 (마크다운 사용 가능)')
            .setStyle(TextInputStyle.Paragraph).setMaxLength(NOTICE_BODY_MAX).setRequired(true)
        )
      );
    await interaction.showModal(modal);
  },

  /** 입력창 제출 → 나만 보이는 미리보기 */
  async handleModal(interaction) {
    const id = interaction.customId.split(':')[1];
    const draft = drafts.get(id);
    if (!draft || draft.userId !== interaction.user.id) {
      return interaction.reply({ content: '초안이 만료됐어요. `/공지`를 다시 실행해주세요.', ephemeral: true });
    }
    draft.title = interaction.fields.getTextInputValue('title').trim();
    draft.body = interaction.fields.getTextInputValue('body').trim();

    const preview = noticeFromDraft(draft, interaction.member, draft.image?.url);
    await interaction.reply({
      flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
      components: [
        new TextDisplayBuilder().setContent(`-# 미리보기 · <#${draft.channelId}>에 이렇게 올라가요${draft.mentionEveryone ? ' (@everyone 알림 포함)' : ''}`),
        ...preview.components,
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`notice_post:${id}`).setLabel('게시').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`notice_cancel:${id}`).setLabel('취소').setStyle(ButtonStyle.Secondary)
        ),
      ],
    });
  },

  /** 미리보기의 [게시]/[취소] */
  async handleButton(interaction) {
    const [action, id] = interaction.customId.split(':');
    const draft = drafts.get(id);
    const done = (text) => interaction.update({
      flags: MessageFlags.IsComponentsV2,
      components: [new TextDisplayBuilder().setContent(text)],
    });
    if (!draft || draft.userId !== interaction.user.id) return done('초안이 만료됐어요. `/공지`를 다시 실행해주세요.');
    if (action === 'notice_cancel') {
      drafts.delete(id);
      return done('공지를 취소했어요.');
    }

    const channel = await interaction.guild.channels.fetch(draft.channelId).catch(() => null);
    const me = interaction.guild.members.me;
    const perms = channel?.permissionsFor(me);
    const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];
    if (draft.image) needed.push(PermissionFlagsBits.AttachFiles);
    if (draft.mentionEveryone) needed.push(PermissionFlagsBits.MentionEveryone);
    if (!channel || !perms?.has(needed)) {
      return done(`봇이 <#${draft.channelId}>에 글을 올릴 권한이 없어요 (보기·메시지 보내기${draft.image ? '·파일 첨부' : ''}${draft.mentionEveryone ? '·@everyone 멘션' : ''}).`);
    }

    // 슬래시 명령 첨부 URL 은 시간이 지나면 만료되므로 파일로 다시 올린다
    const files = [];
    let imageUrl = null;
    if (draft.image) {
      const { data } = await axios.get(draft.image.url, { responseType: 'arraybuffer', timeout: 15000 });
      const name = draft.image.name.replace(/[^\w.\-]/g, '_') || 'notice.png';
      files.push({ attachment: Buffer.from(data), name });
      imageUrl = `attachment://${name}`;
    }

    const posted = await channel.send({ ...noticeFromDraft(draft, interaction.member, imageUrl), files });
    drafts.delete(id);
    return done(`공지를 올렸어요. ${posted.url}`);
  },
};
