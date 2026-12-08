const {
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} = require('discord.js');
const { isPrivateRoom } = require('./privateRoomService');

// ============================================
// 채널별 고정 사용법 · #공지 명령어 모음 단일 소스
// ============================================
// 기능이 추가·삭제·변경될 때 이 파일(과 src/commands/help.js)만 갱신하면
// 봇 시작 시(및 npm run sync-guides 실행 시) 서버의 기존 고정 메시지가 자동으로 최신 내용으로 수정된다.

const GUIDE_DEFS = [
  {
    channelName: '공지',
    matchTitle: '## 서버 봇 명령어 모음',
    accent: 0x5865f2,
    eyebrow: 'NOTICE  ·  서버 공지',
    title: '서버 봇 명령어 모음',
    body: [
      '이 서버에서 바로 쓸 수 있는 봇 명령어와 자동 편의 기능 정리입니다. (언제든 `/도움말`로 다시 볼 수 있어요.)',
      '',
      '**음성방 · 지인 초대**',
      '• `➕ 방 만들기` — 입장하면 96kbps 임시 음성방이 자동 생성되고, 방 채팅창에 **1클릭 관리 패널**(`이름 변경` · `인원 제한` · `방 잠금` · `멤버 추방` · `게스트 초대`)이 올라옵니다 (비면 자동 삭제)',
      '• `/방설정 이름|제한|잠금|공개|초대|추방|음소거해제` — 내가 만든 임시 음성방 명령어 관리',
      '• `/게스트초대` — 잠깐 같이 놀 지인용 1회성 임시 게스트 링크 생성 (접속 종료 시 자동 퇴장)',
      '',
      '**편의 · AI · 자동 알림**',
      '• `/요약 [개수]` · 메시지 우클릭 → 앱 → `여기서부터 요약` — 놓친 대화를 3~5줄로 AI 요약 (나에게만 표시)',
      '• `#제미나이` — 채팅만 치면 바로 답장하는 Gemini AI 전용 대화방 (이미지 첨부 가능 · `//` 또는 `.`으로 무시)',
      '• **X · 인스타 릴스 · 틱톡 영상 자동 복구** — 링크를 올리면 깨지지 않는 미리보기로 자동 답글 (`<링크>` · `||스포일러||` · `` `코드` ``는 건드리지 않음)',
      '• `/무료게임 지금` — 현재 에픽게임즈·스팀 100% 무료 배포 게임 확인 (`#게임-정보`에 자동 알림)',
      '',
      '**롤 전적 · AI 분석**',
      '• `/전적 등록|해제|목록` — 내 롤 계정 등록 및 관리',
      '• `/전적 실시간` — 현재 게임 아군 4명 위험도 스캔',
      '• `/전적 최근전적` — 최근 게임 AI 전적 분석 (유저 우클릭 → 앱 → `전적 검색`도 가능)',
      '• `/전적 승부예측` — 최근 솔랭 기반 승패 및 첩자 참고 추정',
      '• `/분석` — 최근 게임 의사결정 AI 심층 분석',
      '• `/메타` — 최근 50판 기반 개인화 메타 코칭',
      '• `/랜덤챔피언` — lol.ps 기준 라인별 랜덤 챔피언 뽑기',
      '',
      '**일정 · 레벨**',
      '• `/빠른이벤트` · `/이벤트 생성|목록|삭제|정보` — 모임 일정 등록 및 시작 전 리마인더',
      '• `/레벨 내정보|순위|정보` — 서버 활동 레벨·경험치 확인',
      '',
      '**운영진 · 관리자 전용**',
      '• `/공지` — 미리보기 확인 후 공지 카드 게시',
      '• `/패치노트 최신|설정|해제|상태` — 롤 패치노트 포럼/채널 자동 알림',
      '• `/무료게임 설정|해제|상태` — 에픽·스팀 100% 무료 게임 자동 알림 채널 설정',
      '• `/lck알림 설정|추가|목록|해제|상태|검색` — 치지직 LCK · 스트리머 방송 다중 알림',
      '• `/제미나이 설정|해제|상태|초기화` — 제미나이 전용 대화 채널 관리',
      '• `/환영 설정|테스트|상태|끄기` — 입장 환영 카드 설정',
      '• `/단톡방 만들기|가져오기|초대|내보내기|멤버|현황` — 소수 전용 숨김 방 관리 (서버장 전용)',
      '• `/채널` · `/역할` · `/멤버` · `/칭호` · `/청소` · `/서버설정` — 서버 운영 관리',
    ].join('\n'),
    footer: '동준  ·  기능 추가·변경 시 자동 최신화',
  },
  {
    channelName: '게임-정보',
    matchTitle: '## #게임-정보 사용법',
    accent: 0x2ecc71,
    eyebrow: 'CHANNEL GUIDE  ·  게임 정보',
    title: '#게임-정보 사용법',
    body: [
      '같이 할 게임 추천, 에픽·스팀 100% 무료 배포 알림, 추리게임 등 인게임 스샷을 공유하는 공간입니다.',
      '',
      '**이렇게 쓰면 편해요**',
      '• **무료 게임 자동 알림**: 에픽게임즈·스팀에서 100% 무료 배포 유료 게임이 뜨면 봇이 자동으로 알려줘요 (`/무료게임 지금`으로 지금 배포 중인 게임 바로 확인 가능).',
      '• **할 게임 추천**: 스팀/스토어 링크나 인게임 스샷과 함께 한 줄 소개를 올려주세요.',
      '• **추리·퍼즐 게임 단서 공유**: 스샷을 올린 뒤 그 메시지에 **스레드(쓰레드)를 열어서** 단서를 이어 올리면 다른 게임 글과 안 섞여요.',
      '• **스포일러 주의**: 스토리·결말이 담긴 스샷은 업로드 전 **스포일러로 표시**를 체크해 주세요.',
    ].join('\n'),
    footer: '가벼운 파티 모집과 잡담은 #게임-채팅 을 이용해 주세요',
  },
  {
    channelName: '봇-음악',
    matchTitle: '## #봇-음악 사용법',
    accent: 0x5865f2,
    eyebrow: 'CHANNEL GUIDE  ·  봇 · 음악',
    title: '#봇-음악 사용법',
    body: [
      '채팅방 도배를 막기 위해 음악 봇과 각종 봇 명령어를 모아 쓰는 채널입니다.',
      '',
      '**음악 봇 (2대 운영)**',
      '• 음성방에 먼저 들어간 뒤 `music bot` 또는 `music-bot2` 명령어로 노래를 틀어주세요.',
      '• 방이 2개로 갈리면 각 방에서 봇을 1대씩 나눠 쓰면 겹치지 않아요.',
      '',
      '**롤 전적 · 랜덤챔피언**',
      '• `/전적 등록` — 내 롤 계정 등록 (한 번만 해두면 편해요)',
      '• `/전적 실시간` — 현재 게임 아군 4명 위험도 스캔',
      '• `/전적 최근전적` · `/전적 승부예측` — 최근 전적 AI 분석 및 승패 참고 추정',
      '• `/분석` · `/메타` — 최근 경기 심층 분석 · 50판 메타 코칭',
      '• `/랜덤챔피언` — lol.ps 기준 라인별 랜덤 챔피언 뽑기',
      '',
      '**임시 음성방 · 지인 초대 · 편의 기능**',
      '• `➕ 방 만들기` — 입장 시 임시 음성방 생성 + 방 채팅창에 1클릭 관리 버튼 패널 자동 전송 (`/방설정`도 가능)',
      '• `/게스트초대` — 잠깐 같이 놀 지인용 1회성 임시 게스트 초대 링크 생성 (접속 종료 시 자동 퇴장)',
      '• `/요약 [개수]` · 우클릭 `여기서부터 요약` — 놓친 대화 3~5줄 AI 요약 (본인만 보임)',
      '• `/무료게임 지금` — 에픽·스팀 100% 무료 배포 게임 확인',
      '• `/레벨 내정보|순위` · `/빠른이벤트` — 활동 레벨 및 모임 일정 등록',
    ].join('\n'),
    footer: '전체 명령어 목록은 /도움말 또는 #공지 고정 메시지를 확인하세요',
  },
  {
    channelName: '제미나이',
    matchTitle: '## #제미나이 사용법',
    accent: 0x4285f4,
    eyebrow: 'CHANNEL GUIDE  ·  GEMINI AI',
    title: '#제미나이 사용법',
    body: [
      '이 채널에 채팅을 치면 **Gemini AI**가 바로 답장해 주는 전용 대화방입니다.',
      '',
      '**기본 사용법**',
      '• 아무 질문이나 드립을 채팅으로 치면 바로 답장해요 (최근 8턴 문맥 기억, 30분 유지).',
      '• **이미지 첨부 가능** (1장 · 5MB 이하): 게임 스샷, 짤, 추리 단서 등을 올려서 물어볼 수 있어요.',
      '• **AI 무시하고 친구끼리 말하기**: 메시지 맨 앞에 `//` 또는 `.` 을 붙이면 제미나이가 응답하지 않아요.',
      '• **다른 채널 밀린 대화 요약**: 아무 텍스트 채널에서 `/요약` 또는 메시지 우클릭 → 앱 → `여기서부터 요약`을 쓰면 나에게만 3~5줄 요약이 떠요.',
      '',
      '**이용 규칙 · 제한**',
      '• 유저당 쿨다운 **10초** (슬로우모드 5초) · 서버 일일 한도 **300회** (요약 기능과 공유)',
      '• 순수 대화 전용이라 서버 권한·역할·채널은 건드리지 않습니다.',
      '• 무료 티어 API를 사용하므로 **개인정보·비밀번호 등 민감한 내용은 입력하지 마세요.**',
    ].join('\n'),
    footer: '대화가 꼬였을 땐 운영진·관리자가 /제미나이 초기화 로 기억을 비울 수 있어요',
  },
];

function buildGuideCard(def) {
  const container = new ContainerBuilder()
    .setAccentColor(def.accent)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${def.eyebrow}\n## ${def.title}`))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(def.body))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${def.footer}`));

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

function extractTextSignature(components = []) {
  const texts = [];
  const walk = (node) => {
    if (!node) return;
    const raw = typeof node.toJSON === 'function' ? node.toJSON() : node;
    if (typeof raw.content === 'string') texts.push(raw.content);
    if (Array.isArray(raw.components)) raw.components.forEach(walk);
  };
  for (const c of components) walk(c);
  return texts.join('\n---\n');
}

async function fetchPinnedMessages(channel) {
  if (typeof channel.messages?.fetchPins === 'function') {
    const res = await channel.messages.fetchPins();
    return (res?.items || []).map((item) => item.message).filter(Boolean);
  }
  if (typeof channel.messages?.fetchPinned === 'function') {
    const res = await channel.messages.fetchPinned();
    return [...res.values()];
  }
  return [];
}

async function syncGuildGuides(guild, { createIfMissing = false, botId } = {}) {
  const result = { updated: [], created: [], unchanged: [], skipped: [] };
  const channels = await guild.channels.fetch();

  for (const def of GUIDE_DEFS) {
    // 숨김 단톡방 안에 동명 채널이 있더라도 건드리지 않고, 공개 채널 후보만 대상으로 삼는다
    const candidates = [...channels.values()].filter(
      (ch) =>
        ch &&
        ch.name === def.channelName &&
        (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) &&
        !(ch.parent && isPrivateRoom(guild, ch.parent))
    );
    if (!candidates.length) {
      result.skipped.push(def.channelName);
      continue;
    }

    const payload = buildGuideCard(def);
    const desiredSig = extractTextSignature(payload.components);

    let existing = null;
    for (const candidate of candidates) {
      let pinned = [];
      try {
        pinned = await fetchPinnedMessages(candidate);
      } catch (err) {
        console.error(`고정 메시지 조회 실패 (#${def.channelName}):`, err.message);
        continue;
      }
      const match = pinned.find((msg) => {
        if (!msg?.author?.bot) return false;
        if (botId && msg.author.id !== botId) return false;
        return extractTextSignature(msg.components).includes(def.matchTitle);
      });
      if (match) {
        existing = match;
        break;
      }
    }

    if (existing) {
      const currentSig = extractTextSignature(existing.components);
      if (currentSig === desiredSig) {
        result.unchanged.push(def.channelName);
      } else {
        await existing.edit(payload);
        result.updated.push(def.channelName);
      }
      continue;
    }

    if (createIfMissing) {
      const sent = await candidates[0].send(payload);
      await sent.pin().catch(() => {});
      result.created.push(def.channelName);
    } else {
      result.skipped.push(def.channelName);
    }
  }

  return result;
}

async function syncChannelGuides(client, { createIfMissing = false, guildId = null } = {}) {
  const botId = client.user?.id || null;
  const targets = guildId
    ? [await client.guilds.fetch(guildId).catch(() => null)].filter(Boolean)
    : [...client.guilds.cache.values()];

  const summary = { updated: 0, created: 0, unchanged: 0 };
  for (const guild of targets) {
    try {
      const res = await syncGuildGuides(guild, { createIfMissing, botId });
      summary.updated += res.updated.length;
      summary.created += res.created.length;
      summary.unchanged += res.unchanged.length;
      if (res.updated.length || res.created.length) {
        console.log(
          `📌 채널 안내 동기화 (${guild.name}): 수정 [${res.updated.join(', ') || '-'}] / 신규 [${res.created.join(', ') || '-'}]`
        );
      }
    } catch (err) {
      console.error(`채널 안내 동기화 오류 (${guild.name}):`, err.message);
    }
  }
  return summary;
}

module.exports = {
  GUIDE_DEFS,
  buildGuideCard,
  extractTextSignature,
  syncGuildGuides,
  syncChannelGuides,
};
