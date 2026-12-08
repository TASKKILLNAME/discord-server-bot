const axios = require('axios');
const cron = require('node-cron');
const {
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} = require('discord.js');
const { pool } = require('../db');

const EPIC_FREE_API =
  'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=ko&country=KR&allowCountries=KR';
const STEAM_FREE_SEARCH_API =
  'https://store.steampowered.com/search/results/?query&maxprice=free&specials=1&category1=998&json=1&l=koreana&cc=KR';
const STEAM_APPDETAILS_API = 'https://store.steampowered.com/api/appdetails';

let scheduledTask = null;

function pickEpicImage(keyImages = []) {
  const priority = ['OfferImageWide', 'DieselStoreFrontWide', 'FeaturedMedia', 'Thumbnail'];
  for (const type of priority) {
    const found = keyImages.find((img) => img.type === type && /^https:\/\//i.test(img.url || ''));
    if (found) return found.url;
  }
  return keyImages.find((img) => /^https:\/\//i.test(img.url || ''))?.url || null;
}

function parseEpicElements(elements, now = Date.now()) {
  const games = [];
  for (const el of elements || []) {
    const promos = (el.promotions?.promotionalOffers || []).flatMap((g) => g.promotionalOffers || []);
    const active = promos.find((p) => {
      const pct = p.discountSetting?.discountPercentage;
      const start = Date.parse(p.startDate);
      const end = Date.parse(p.endDate);
      return pct === 0 && Number.isFinite(start) && Number.isFinite(end) && start <= now && now <= end;
    });
    if (!active) continue;

    const total = el.price?.totalPrice;
    if (!total || total.discountPrice !== 0 || !(total.originalPrice > 0)) continue;

    const slug =
      el.catalogNs?.mappings?.[0]?.pageSlug ||
      el.offerMappings?.[0]?.pageSlug ||
      el.productSlug ||
      el.urlSlug;
    const isBundle = el.offerType === 'BUNDLE';
    const url = slug
      ? `https://store.epicgames.com/ko/${isBundle ? 'bundles' : 'p'}/${String(slug).replace(/\/home$/, '')}`
      : 'https://store.epicgames.com/ko/free-games';

    games.push({
      key: `epic:${el.id}:${active.endDate}`,
      store: 'epic',
      storeLabel: 'EPIC GAMES',
      title: el.title,
      description: String(el.description || '').trim().slice(0, 160),
      originalPrice: total.fmtPrice?.originalPrice || `${total.originalPrice.toLocaleString('ko-KR')}원`,
      endDate: active.endDate,
      image: pickEpicImage(el.keyImages),
      url,
    });
  }
  return games;
}

async function fetchEpicFreeGames(now = Date.now()) {
  try {
    const { data } = await axios.get(EPIC_FREE_API, { timeout: 12_000 });
    const elements = data?.data?.Catalog?.searchStore?.elements || [];
    return parseEpicElements(elements, now);
  } catch (err) {
    console.error('에픽 무료 게임 조회 실패:', err.message);
    return [];
  }
}

async function fetchSteamFreeGames() {
  try {
    const { data } = await axios.get(STEAM_FREE_SEARCH_API, { timeout: 12_000 });
    const items = (data?.items || []).slice(0, 5);
    const games = [];
    for (const item of items) {
      const appId = /\/apps\/(\d+)\//.exec(item.logo || '')?.[1];
      if (!appId) continue;
      try {
        const detailRes = await axios.get(STEAM_APPDETAILS_API, {
          params: { appids: appId, cc: 'kr', l: 'korean' },
          timeout: 10_000,
        });
        const info = detailRes.data?.[appId]?.data;
        if (!info || info.type !== 'game') continue;
        // 상시 무료(F2P)가 아닌 100% 한시적 할인 게임만 필터링
        const po = info.price_overview;
        if (!po || po.discount_percent !== 100) continue;
        games.push({
          key: `steam:${appId}`,
          store: 'steam',
          storeLabel: 'STEAM',
          title: info.name || item.name,
          description: String(info.short_description || '').trim().slice(0, 160),
          originalPrice: po.initial_formatted || `${Math.round(po.initial / 100).toLocaleString('ko-KR')}원`,
          endDate: null,
          image: info.header_image || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
          url: `https://store.steampowered.com/app/${appId}/`,
        });
      } catch {
        // 개별 앱 상세 조회 실패 시 건너뜀
      }
    }
    return games;
  } catch (err) {
    console.error('스팀 무료 게임 조회 실패:', err.message);
    return [];
  }
}

async function fetchAllFreeGames(now = Date.now()) {
  const [epic, steam] = await Promise.all([fetchEpicFreeGames(now), fetchSteamFreeGames()]);
  return [...epic, ...steam];
}

function freeGameCard(game) {
  const accent = game.store === 'steam' ? 0x1a9fff : 0x2ecc71;
  const container = new ContainerBuilder()
    .setAccentColor(accent)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# FREE GAME  ·  ${game.storeLabel}\n## ${game.title}`)
    );

  if (game.description) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(game.description));
  }
  if (game.image) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(game.image))
    );
  }

  const endUnix = game.endDate ? Math.floor(Date.parse(game.endDate) / 1000) : null;
  const metaLines = [
    `-# ~~${game.originalPrice}~~ → **무료 (100% 할인)**`,
    endUnix ? `-# 마감 <t:${endUnix}:f> (<t:${endUnix}:R>)` : '-# 기간 한정 무료 배포',
  ];

  container
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(metaLines.join('\n')))
        .setButtonAccessory(
          new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('바로 받기').setURL(game.url)
        )
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

// ============================================
// DB 관리
// ============================================
async function setFreeGameChannel(guildId, channelId) {
  await pool.query(
    `INSERT INTO free_game_channels (guild_id, channel_id, set_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (guild_id) DO UPDATE SET channel_id = $2, set_at = NOW()`,
    [guildId, channelId]
  );
}

async function removeFreeGameChannel(guildId) {
  await pool.query('DELETE FROM free_game_channels WHERE guild_id = $1', [guildId]);
}

async function getFreeGameChannel(guildId) {
  const { rows } = await pool.query('SELECT channel_id FROM free_game_channels WHERE guild_id = $1', [guildId]);
  return rows[0]?.channel_id || null;
}

async function getAllFreeGameChannels() {
  try {
    const { rows } = await pool.query('SELECT guild_id, channel_id FROM free_game_channels');
    return rows.map((r) => ({ guildId: r.guild_id, channelId: r.channel_id }));
  } catch (err) {
    console.error('무료 게임 알림 채널 조회 실패:', err.message);
    return [];
  }
}

async function checkAndNotifyFreeGames(client) {
  const targets = await getAllFreeGameChannels();
  if (!targets.length) return;

  const games = await fetchAllFreeGames();
  if (!games.length) return;

  for (const { guildId, channelId } of targets) {
    try {
      const channel = await client.channels.fetch(channelId).catch(() => null);
      if (!channel) continue;

      for (const game of games) {
        try {
          const checkSql = game.store === 'steam'
            ? "SELECT 1 FROM free_game_notified WHERE guild_id = $1 AND game_key = $2 AND notified_at > NOW() - INTERVAL '30 days'"
            : 'SELECT 1 FROM free_game_notified WHERE guild_id = $1 AND game_key = $2';
          const { rows } = await pool.query(checkSql, [guildId, game.key]);
          if (rows.length > 0) continue;

          await channel.send(freeGameCard(game));
          await pool.query(
            `INSERT INTO free_game_notified (guild_id, game_key, notified_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (guild_id, game_key) DO UPDATE SET notified_at = NOW()`,
            [guildId, game.key]
          );
          console.log(`🎁 무료 게임 알림 전송: [${game.storeLabel}] ${game.title} (서버: ${guildId})`);
        } catch (gameErr) {
          console.error(`무료 게임 개별 알림 실패 (${game.title}, 서버: ${guildId}):`, gameErr.message);
        }
      }
    } catch (err) {
      console.error(`무료 게임 알림 실패 (서버: ${guildId}):`, err.message);
    }
  }
}

async function startFreeGameScheduler(client) {
  const targets = await getAllFreeGameChannels();
  if (targets.length > 0) {
    console.log(`🎁 무료 게임 알림 스케줄러 시작 (3시간 간격, ${targets.length}개 서버)`);
  }
  scheduledTask = cron.schedule('0 */3 * * *', async () => {
    await checkAndNotifyFreeGames(client);
  });
  // 부팅 블로킹 방지를 위해 초기 체크는 백그라운드로 실행
  void checkAndNotifyFreeGames(client).catch((err) => {
    console.error('무료 게임 초기 체크 오류:', err.message);
  });
}

function stopFreeGameScheduler() {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }
}

module.exports = {
  parseEpicElements,
  fetchEpicFreeGames,
  fetchSteamFreeGames,
  fetchAllFreeGames,
  freeGameCard,
  setFreeGameChannel,
  removeFreeGameChannel,
  getFreeGameChannel,
  getAllFreeGameChannels,
  checkAndNotifyFreeGames,
  startFreeGameScheduler,
  stopFreeGameScheduler,
};
