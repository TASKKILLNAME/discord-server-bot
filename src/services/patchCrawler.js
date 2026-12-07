const axios = require('axios');
const cheerio = require('cheerio');
const { pool } = require('../db');

/**
 * 마지막으로 확인한 패치 정보 로드
 */
async function loadLastPatch(game = 'lol') {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM patch_state WHERE game = $1',
      [game]
    );
    if (rows[0]) {
      return { lastUrl: rows[0].last_url, lastTitle: rows[0].last_title };
    }
  } catch (err) {
    console.error('패치 데이터 로드 실패:', err.message);
  }
  return { lastUrl: null, lastTitle: null };
}

/**
 * 마지막 패치 정보 저장
 */
async function saveLastPatch(data, game = 'lol') {
  try {
    await pool.query(
      `INSERT INTO patch_state (game, last_url, last_title, checked_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (game) DO UPDATE
       SET last_url = $2, last_title = $3, checked_at = NOW()`,
      [game, data.lastUrl, data.lastTitle]
    );
  } catch (err) {
    console.error('패치 데이터 저장 실패:', err.message);
  }
}

/**
 * 라이엇 패치노트 목록 페이지에서 최신 패치노트 URL 가져오기
 */
async function getLatestPatchUrl() {
  try {
    // 라이엇 한국 패치노트 페이지
    const listUrl = 'https://www.leagueoflegends.com/ko-kr/news/tags/patch-notes/';
    const { data: html } = await axios.get(listUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'Accept-Language': 'ko-KR,ko;q=0.9',
      },
      timeout: 15000,
    });

    const $ = cheerio.load(html);

    // 최신 패치노트 링크 찾기
    let latestUrl = null;
    let latestTitle = null;

    // 패치노트 카드/링크 찾기
    $('a[href*="patch-"]').each((i, el) => {
      const href = $(el).attr('href');
      if (href && href.includes('patch-') && !latestUrl) {
        latestUrl = href.startsWith('http')
          ? href
          : `https://www.leagueoflegends.com${href}`;
        latestTitle = $(el).find('h2').text().trim() || $(el).text().trim();
      }
    });

    // 대체: 메타데이터에서 찾기
    if (!latestUrl) {
      $('a').each((i, el) => {
        const href = $(el).attr('href') || '';
        if (href.match(/patch-\d+-\d+/i) && !latestUrl) {
          latestUrl = href.startsWith('http')
            ? href
            : `https://www.leagueoflegends.com${href}`;
          latestTitle = $(el).text().trim();
        }
      });
    }

    return { url: latestUrl, title: latestTitle };
  } catch (err) {
    console.error('패치노트 목록 가져오기 실패:', err.message);
    return { url: null, title: null };
  }
}

/**
 * 패치 카드 맨 위 배너 (og:image). 라이엇 CDN 주소는 쿼리가 깨져 있는 경우가 있어
 * (?accountingTag=LoL?w=…) 깨진 `?`를 `&`로 복구한 뒤 기존 쿼리를 유지하고 크기 옵션을 덮어쓴다.
 * 없거나 이상하면 null → 배너 없이 게시.
 */
function bannerUrl(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (url.hostname === 'cmsassets.rgpub.io') {
      const params = new URLSearchParams(url.search.slice(1).replace(/\?/g, '&'));
      params.set('w', '1200');
      params.set('h', '630');
      params.set('fit', 'crop');
      params.set('crop', 'center');
      return `${url.origin}${url.pathname}?${params.toString()}`;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * 패치노트 상세 내용 크롤링
 */
async function crawlPatchContent(url) {
  try {
    const { data: html } = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'Accept-Language': 'ko-KR,ko;q=0.9',
      },
      timeout: 20000,
    });

    const $ = cheerio.load(html);
    const image = bannerUrl($('meta[property="og:image"]').attr('content'));
    $('script, style, nav, footer').remove();
    $('h1, h2, h3, h4, p, li').prepend('\n');


    // 패치노트 본문 추출
    let content = '';
    let title = '';

    // 제목 추출
    title =
      $('h1').first().text().trim() ||
      $('title').text().trim() ||
      '롤 패치노트';

    // 본문 내용 추출 - 여러 셀렉터 시도
    const selectors = [
      '.style__Wrapper-sc-1wye7eo-0',
      '.article-content',
      '[data-testid="article-content"]',
      '.style__ArticleContent',
      'article',
      '.patch-notes-container',
      '#patch-notes-container',
      'main',
    ];

    for (const selector of selectors) {
      const el = $(selector);
      if (el.length > 0) {
        content = el.text().trim();
        if (content.length > 200) break;
      }
    }

    // 그래도 없으면 body에서 추출
    if (content.length < 200) {
      // 스크립트/스타일 제거 후 body 텍스트
      $('script, style, nav, footer, header').remove();
      content = $('body').text().trim();
    }

    // Preserve the article tail: skins, chromas and bug fixes often appear last.
    content = content.split('관련 글')[0].trim();

    return { title, content, url, image };
  } catch (err) {
    console.error('패치노트 크롤링 실패:', err.message);
    return null;
  }
}

/**
 * 새 패치노트가 있는지 확인
 */
async function checkForNewPatch() {
  const lastPatch = await loadLastPatch();
  const latest = await getLatestPatchUrl();

  if (!latest.url) {
    console.log('⚠️ 최신 패치노트 URL을 가져올 수 없습니다.');
    return null;
  }

  // 같은 패치면 스킵
  if (latest.url === lastPatch.lastUrl) {
    console.log(`📋 새 패치 없음 (현재: ${lastPatch.lastTitle || latest.url})`);
    return null;
  }

  console.log(`🆕 새 패치노트 발견! ${latest.title || latest.url}`);

  // 상세 내용 크롤링
  const patchData = await crawlPatchContent(latest.url);

  if (patchData) {
    // 마지막 패치 정보 저장
    await saveLastPatch({
      lastUrl: latest.url,
      lastTitle: latest.title || patchData.title,
    });
  }

  return patchData;
}

/**
 * 강제로 최신 패치노트 가져오기 (명령어용)
 */
async function forceGetLatestPatch() {
  const latest = await getLatestPatchUrl();

  if (!latest.url) {
    return null;
  }

  const patchData = await crawlPatchContent(latest.url);

  if (patchData) {
    await saveLastPatch({
      lastUrl: latest.url,
      lastTitle: latest.title || patchData.title,
    });
  }

  return patchData;
}

module.exports = {
  checkForNewPatch,
  forceGetLatestPatch,
  getLatestPatchUrl,
  crawlPatchContent,
  bannerUrl,
  loadLastPatch,
  saveLastPatch,
};
