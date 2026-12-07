'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, MessageFlags, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const guestInvite = require('../src/commands/guestInvite');
const { TRIGGER_NAME } = require('../src/services/tempVoiceService');
const { texts } = require('./helpers/v2');

function makeVoiceChannel({ id, name, everyoneAllow = true, callerAllow = true, botAllow = true }) {
  const createdInvites = [];
  return {
    id,
    name,
    type: ChannelType.GuildVoice,
    createdInvites,
    toString: () => `<#${id}>`,
    permissionsFor(target) {
      if (target?.id === 'everyone') {
        return new PermissionsBitField(everyoneAllow ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] : []);
      }
      if (target?.id === 'bot') {
        return new PermissionsBitField(botAllow ? [PermissionFlagsBits.CreateInstantInvite, PermissionFlagsBits.ViewChannel] : []);
      }
      return new PermissionsBitField(callerAllow ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] : []);
    },
    async createInvite(opts) {
      createdInvites.push(opts);
      return { url: `https://discord.gg/guest-${id}`, code: `guest-${id}`, ...opts };
    },
  };
}

function makeInteraction({ channels, chosen = null, currentVoice = null, maxAge = null, maxUses = null }) {
  const guild = {
    id: 'g1',
    roles: { everyone: { id: 'everyone' } },
    members: { me: { id: 'bot' } },
    channels: { cache: new Map(channels.map((c) => [c.id, c])) },
  };
  let replyPayload = null;
  return {
    guild,
    user: { id: 'u1', tag: 'friend#0001' },
    member: { id: 'u1', voice: { channel: currentVoice } },
    options: {
      getChannel: () => chosen,
      getInteger: (k) => (k === '유효시간' ? maxAge : maxUses),
    },
    async reply(p) { replyPayload = p; },
    getReply: () => replyPayload,
  };
}

test('/게스트초대: 공개 게임 음성 채널에 temporary:true 초대 링크를 발급한다', async () => {
  const gameVoice = makeVoiceChannel({ id: 'v1', name: '게임 음성' });
  const freeVoice = makeVoiceChannel({ id: 'v2', name: '자유 음성' });
  const ix = makeInteraction({ channels: [freeVoice, gameVoice], maxAge: 3600, maxUses: 5 });

  await guestInvite.execute(ix);

  assert.equal(gameVoice.createdInvites.length, 1);
  assert.equal(gameVoice.createdInvites[0].temporary, true);
  assert.equal(gameVoice.createdInvites[0].maxAge, 3600);
  assert.equal(gameVoice.createdInvites[0].maxUses, 5);
  assert.equal(gameVoice.createdInvites[0].unique, true);

  const reply = ix.getReply();
  assert.equal(reply.flags & MessageFlags.Ephemeral, MessageFlags.Ephemeral);
  assert.equal(reply.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  const body = texts(reply).join('\n');
  assert.match(body, /https:\/\/discord\.gg\/guest-v1/);
  assert.match(body, /게임 음성/);
  assert.match(body, /1시간/);
  assert.match(body, /최대 5명/);
  assert.doesNotMatch(body, /\p{Extended_Pictographic}/u);
});

test('/게스트초대: 숨김 단톡방 음성 채널을 지정하면 거절하고, 현재 숨김 방에 있어도 공개 방으로 폴백한다', async () => {
  const privateVoice = makeVoiceChannel({ id: 'vp', name: '증바람팟', everyoneAllow: false });
  const gameVoice = makeVoiceChannel({ id: 'v1', name: '게임 음성' });

  // 숨김 방을 직접 지정하면 거절
  const explicit = makeInteraction({ channels: [privateVoice, gameVoice], chosen: privateVoice });
  await guestInvite.execute(explicit);
  assert.equal(privateVoice.createdInvites.length, 0);
  assert.match(explicit.getReply().content, /숨김 단톡방|비공개/);

  // 채널 미지정 + 본인이 숨김 방에 있을 때는 숨김 방이 아닌 공개 게임 음성으로 발급
  const implicit = makeInteraction({ channels: [privateVoice, gameVoice], currentVoice: privateVoice });
  await guestInvite.execute(implicit);
  assert.equal(privateVoice.createdInvites.length, 0);
  assert.equal(gameVoice.createdInvites.length, 1);
});

test('/게스트초대: ➕ 방 만들기 트리거 채널과 봇 권한 누락을 안전하게 거절한다', async () => {
  const trigger = makeVoiceChannel({ id: 'vt', name: TRIGGER_NAME });
  const ix1 = makeInteraction({ channels: [trigger], chosen: trigger });
  await guestInvite.execute(ix1);
  assert.equal(trigger.createdInvites.length, 0);
  assert.match(ix1.getReply().content, /트리거/);

  const noPermVoice = makeVoiceChannel({ id: 'v3', name: '게임 음성', botAllow: false });
  const ix2 = makeInteraction({ channels: [noPermVoice], chosen: noPermVoice });
  await guestInvite.execute(ix2);
  assert.equal(noPermVoice.createdInvites.length, 0);
  assert.match(ix2.getReply().content, /초대 코드 만들기/);
});
