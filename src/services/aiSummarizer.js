const { buildSummaryPrompt, sectionFields } = require('./patchLayout');
const Anthropic = require('@anthropic-ai/sdk');
const axios = require('axios');
const { AI_MODEL } = require('../constants/aiModel');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GEMINI_MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite'];

// 요약 실패 시 앞에 붙는 표식. 스케줄러가 이걸로 실패를 감지해
// "AI가 요약했습니다" 문구 대신 실패 안내를 띄운다.
const SUMMARY_FAILED_MARKER = '## AI 요약 실패';

// 카드 맨 아래 작은 글씨. 롤 카드는 챔피언·아이템·스킨만 싣는다.
const PATCH_FOOTER = '시스템·모드·버그 수정은 원문에서';
const TFT_FOOTER = 'AI 요약 · 정확한 수치는 원문을 확인하세요';

const MAX_ATTEMPTS = 3;

let client = null;

function getClient() {
  if (!client) {
    if (!process.env.ANTHROPIC_API_KEY?.trim()) {
      if (!process.env.GEMINI_API_KEY?.trim()) {
        console.error('❌ ANTHROPIC_API_KEY / GEMINI_API_KEY가 모두 설정되지 않았습니다.');
      }
      return null;
    }
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return client;
}

/**
 * Claude 호출 + 재시도. 실패하면 마지막 에러를 throw한다.
 * 429/5xx/네트워크만 재시도하고, 404(은퇴 모델)·401 같은 영구 오류는 즉시 포기.
 */
async function callClaude(anthropic, prompt, label) {
  let lastErr = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const message = await anthropic.messages.create({
        model: AI_MODEL,
        max_tokens: 8000,
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: prompt }],
      });
      return message.content[0].text;
    } catch (err) {
      lastErr = err;
      const retryable = !err.status || err.status === 429 || err.status >= 500;
      console.error(
        `❌ [${label}] AI 요약 호출 실패 (${attempt}/${MAX_ATTEMPTS}) ` +
          `model=${AI_MODEL} status=${err.status} type=${err.type}: ${err.message}`
      );
      if (!retryable) break;
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }

  throw lastErr;
}

function getGeminiModelList() {
  const custom = process.env.GEMINI_MODEL?.trim();
  return custom
    ? [custom, ...DEFAULT_GEMINI_MODELS.filter((m) => m !== custom)]
    : DEFAULT_GEMINI_MODELS;
}

/**
 * Gemini REST API 호출 (Claude 키 미설정 또는 호출 실패 시 폴백)
 */
async function callGemini(prompt, label) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  let lastErr = null;
  for (const model of getGeminiModelList()) {
    try {
      const { data } = await axios.post(
        `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`,
        {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            maxOutputTokens: 8192,
            temperature: 0.3,
          },
        },
        {
          headers: { 'x-goog-api-key': apiKey },
          timeout: 45_000,
        }
      );
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((p) => p.text || '').join('').trim();
      if (!text) throw new Error('EMPTY_RESPONSE');
      console.log(`✨ [${label}] Gemini(${model})로 패치노트 요약 완료`);
      return text;
    } catch (err) {
      lastErr = err;
      const status = err?.response?.status;
      console.error(
        `❌ [${label}] Gemini 요약 실패 model=${model} status=${status || 'network'}: ${err.message}`
      );
      if (status === 404 || status === 429 || status === 503) {
        continue;
      }
      break;
    }
  }

  throw lastErr || new Error('GEMINI_UNAVAILABLE');
}

async function generateSummaryWithFallback(prompt, label) {
  const anthropic = getClient();
  let claudeErr = null;

  if (anthropic) {
    try {
      return await callClaude(anthropic, prompt, label);
    } catch (err) {
      claudeErr = err;
    }
  }

  if (process.env.GEMINI_API_KEY?.trim()) {
    try {
      return await callGemini(prompt, label);
    } catch (geminiErr) {
      const reason = claudeErr
        ? `Claude(${claudeErr.status || 'network'}) & Gemini(${geminiErr?.response?.status || 'network'}) 실패`
        : `Gemini(${geminiErr?.response?.status || 'network'}) — ${geminiErr.message}`;
      return getFallbackSummary(reason);
    }
  }

  if (claudeErr) {
    return getFallbackSummary(`${claudeErr.status || 'network'} — ${claudeErr.message}`);
  }
  return getFallbackSummary('ANTHROPIC_API_KEY / GEMINI_API_KEY가 설정되지 않았습니다');
}

/**
 * 패치노트를 AI로 요약
 * 챔피언 변경, 아이템 변경, 시스템 변경으로 분류
 */
async function summarizePatchNotes(patchData) {
  const prompt = buildSummaryPrompt('lol', patchData);
  return generateSummaryWithFallback(prompt, '롤');
}

/**
 * AI 실패 시 폴백. 원문을 그대로 쏟아내지 않고 실패를 명시한다.
 * 예전엔 영문 원문 1500자를 붙여 보내서, 모델 오류가 "요약이 좀 이상한 글"처럼 보였다.
 */
function getFallbackSummary(reason) {
  return (
    `${SUMMARY_FAILED_MARKER}\n\n` +
    `AI 요약을 생성하지 못했습니다. 원문을 확인해주세요.\n` +
    `사유: \`${reason}\``
  );
}

/**
 * 요약을 디스코드 Embed 형식으로 변환
 * 2000자 제한에 맞게 분할
 */
function formatForDiscord(summary, patchData) {
  const fields = sectionFields(summary);

  return {
    title: patchData.title,
    url: patchData.url,
    fields,
    color: 0x1a78ae, // 롤 블루 컬러
    timestamp: new Date().toISOString(),
    footer: { text: PATCH_FOOTER },
  };
}

/**
 * 패치노트에서 구조화된 데이터 추출 (patch.json용)
 * 챔피언/아이템/시스템 변경사항을 JSON으로 분리
 */
async function extractStructuredPatchData(patchData) {
  const prompt = `다음 패치노트에서 챔피언 변경사항, 아이템 변경사항, 시스템 변경사항을 JSON으로 추출해라.
반드시 아래 JSON 형식으로만 응답해라 (설명 없이 순수 JSON만):

{
  "champions": [{"name": "챔피언명(한글)", "type": "buff|nerf|adjust", "changes": "변경 요약(수치 포함)"}],
  "items": [{"name": "아이템명(한글)", "changes": "변경 요약(수치 포함)"}],
  "systemChanges": ["변경사항1", "변경사항2"]
}

규칙:
- champions의 name은 한글 챔피언명 사용 (아리, 징크스, 야스오 등)
- type은 buff(상향), nerf(하향), adjust(조정) 중 하나
- 수치 변경이 있으면 반드시 포함 (예: "Q 데미지 70 → 80")
- 변경이 없는 카테고리는 빈 배열 []

패치노트:
${patchData.content}`;

  const anthropic = getClient();
  let rawText = null;

  if (anthropic) {
    try {
      const message = await anthropic.messages.create({
        model: AI_MODEL,
        max_tokens: 8000,
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: prompt }],
      });
      rawText = message.content[0].text;
    } catch (err) {
      console.error(
        `패치 데이터 구조화 실패: model=${AI_MODEL} status=${err.status} type=${err.type}: ${err.message}`
      );
    }
  }

  if (!rawText && process.env.GEMINI_API_KEY?.trim()) {
    try {
      rawText = await callGemini(prompt, '구조화');
    } catch {}
  }
  if (!rawText) return null;

  try {
    const jsonStr = rawText
      .replace(/```json\n?/g, '')
      .replace(/```\n?/g, '')
      .trim();

    return JSON.parse(jsonStr);
  } catch (err) {
    console.error(`패치 데이터 JSON 파싱 실패: ${err.message}`);
    return null;
  }
}

// ============================================
// TFT 패치노트 요약
// ============================================

async function summarizeTftPatchNotes(patchData) {
  const prompt = buildSummaryPrompt('tft', patchData);
  return generateSummaryWithFallback(prompt, 'TFT');
}

function formatTftForDiscord(summary, patchData) {
  const fields = sectionFields(summary);

  return {
    title: patchData.title,
    url: patchData.url,
    fields,
    color: 0xc89b3c, // TFT 골드 컬러
    timestamp: new Date().toISOString(),
    footer: { text: TFT_FOOTER },
  };
}

module.exports = {
  SUMMARY_FAILED_MARKER,
  summarizePatchNotes,
  formatForDiscord,
  extractStructuredPatchData,
  summarizeTftPatchNotes,
  formatTftForDiscord,
};