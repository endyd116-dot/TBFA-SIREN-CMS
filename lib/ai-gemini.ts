// lib/ai-gemini.ts
/**
 * Google Gemini API 래퍼 (2026-05 v3.6 — 기능별 비용 집계·토글 통합)
 *
 * 모델 정책:
 *   1차 (디폴트): GEMINI_MODEL_PRO / FLASH (기본 gemini-3-flash)
 *   2차: gemini-3.0-flash
 *   3차: gemini-3.1-flash-lite-preview (단, 첨부 있으면 자동 스킵)
 *
 * v3.6 변경 (Phase 1.5):
 *   - GeminiOptions.featureKey 필수 — 어드민이 끈 기능이면 즉시 차단,
 *     성공 응답 직후 ai_usage_logs INSERT + ai_cost_summary UPSERT 자동
 *   - featureKey 누락 시 런타임 경고만 + "unknown" 폴백 (운영 깨짐 방지)
 *
 * v3.5 변경:
 *   - parts 순서: 파일 먼저, 텍스트 나중에 (Gemini 공식 권장)
 *   - base64 'data:' prefix 자동 정리 (방어 코드)
 *   - 첨부 전송 직전 진단 로그 강화
 */

import { checkFeatureBeforeCall, recordFeatureUsage, isKnownFeature } from "./ai-feature";
import { ensurePromptCache } from "./ai-prompt-cache";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const PRO_MODEL = process.env.GEMINI_MODEL_PRO || "gemini-3.8-flash";
const FLASH_MODEL = process.env.GEMINI_MODEL_FLASH || "gemini-3.8-flash";

const LEGACY_MODEL = process.env.GEMINI_MODEL;
const EFFECTIVE_FLASH = LEGACY_MODEL && LEGACY_MODEL.includes("flash") ? LEGACY_MODEL : FLASH_MODEL;

const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta/models";

/* 비용 최적화 정책 (월 $100 이내 목표)
 *   pro   (복잡 분석 — 일일 브리핑·주간 보고서·심층 추론):
 *           gemini-2.5-flash → gemini-3.1-flash-lite (폴백)
 *   flash (단순 작업 — 요약·평가·짧은 응답):
 *           gemini-3.1-flash-lite → gemini-2.5-flash-lite (폴백)
 *   = 비용 폭발 방지를 위해 가장 비싼 모델(2.5-flash)은 cron 깊은 분석에만,
 *     나머지(작업 요약·트리거 평가·AI 추출)는 모두 lite 사용.
 *   env로 override 가능. */
/* 체인 기본값 — 🔴 **여기가 정본이다**(사장님 확정 2026-09-11 「MIS 도 3.8」).
 *
 *   ⚠️ 2026-06-10 에 「env GEMINI_CHAIN_HIGH/LOW 로 전 사이트 일괄 override」로 설계했고,
 *      그 env 가 계정 공유로 살아 있었다. 그래서 **AM 이 2026-09-11 에 3.8 로 올렸는데 라이브가 안 바뀌었다**
 *      — 코드는 `env || 기본값` 이라 env 가 이긴다. 그날 AM 전략브리프가 `modelServed: gemini-3.5-flash`
 *      로 찍혀서야 알았다.
 *   ⇒ **그 env 를 지웠다.** 이제 두 리포 다 「코드가 유일한 답」이다 — 모델을 올릴 때 커밋 한 번으로 끝난다.
 *      env 로 덮는 «기능»은 그대로 남는다(급할 때 넣으면 즉시 이긴다). 문은 두고 낡은 쪽지만 뗀 것이다.
 *
 *   🔴 **헤드를 올리면 단가표(ai-cost-monitor)도 «같은 커밋»에서 올려라.**
 *      3.8 은 3-flash 의 **20배**($1.50 vs $0.075)다. 단가가 없으면 __default($0.075)로 떨어져
 *      실제의 1/20 로 기록된다(AM 이 2026-09-11 에 그 사고를 낼 뻔했다).
 *
 *   🔴 **«0.1씩 내린다»를 규칙으로 만들지 마라** — 실재하는 판은 3.8·3.7·3.6·3.5·3.1·3 뿐이고
 *      3.4·3.3·3.2 는 **없다**. 실측 목록을 내림차순으로 적는다.
 *
 *   HIGH(pro·복잡 — 일일 브리핑·주간 보고서·심층 추론): 3.8 헤드.
 *   LOW(flash·간단·대량): 🔴 **헤드를 lite 로 두는 것이 이 체인의 «목적»이다.** 최신이라고 헤드를 올리면
 *      대량 경로 비용이 통째로 바뀐다(월 $100 목표). 꼬리만 최신 — 앞이 다 죽었을 때는 품질로 마감한다.
 *      AM 정본(lib/ai-models.ts CHAIN_LOW)과 같은 문법이다. */
const DEFAULT_CHAIN_HIGH = "gemini-3.8-flash,gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash,gemini-3.1-flash-lite";
const DEFAULT_CHAIN_LOW = "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash";
function buildFallbackChain(mode: "pro" | "flash"): string[] {
  const raw = mode === "pro"
    ? (process.env.GEMINI_CHAIN_HIGH || DEFAULT_CHAIN_HIGH)
    : (process.env.GEMINI_CHAIN_LOW || DEFAULT_CHAIN_LOW);
  const chain = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return chain.length ? chain : [mode === "pro" ? PRO_MODEL : EFFECTIVE_FLASH];
}

/* ★ 2026-12-03 — 간단(flash) 모드 «생각 끄기» 사다리 + 400 은 다음 모델로.
 *   9-11 체인 교체로 LOW 헤드가 gemini-3.5-flash-lite 가 된 뒤, 이 모델이 `thinkingBudget: 0` 이 붙은 요청을
 *   400 INVALID_ARGUMENT(«Request contains an invalid argument.»)로 거절했다. 그런데 400 은 «재시도 불가»로 보고
 *   체인을 그 자리에서 끊었다 ⇒ **간단 모드 호출 전부가 조용히 실패**했다
 *   (딥릴리프 자료 분류·아침 브리핑·작업 위험도 보정·근태 AI 요약 … — 라이브 기록 11-26~12-03 매일 확인,
 *    함수 기록은 7일만 남아 시작일은 못 봄. 폴백 문구가 있는 기능은 실패가 겉으로 안 드러났다).
 *   ⇒ ① 같은 모델에 «생각 끄는 방식»을 차례로 보낸다:
 *        budget0(thinkingBudget 0 — 2.5 계열) → levelMinimal(thinkingLevel "minimal" — 3 계열) → none(설정 없음·모델 기본)
 *      앞 방식이 400 이고 뒤 방식이 통하면, 그 거절을 이 인스턴스가 살아 있는 동안 기억해 그 모델엔 다시 안 보낸다.
 *      (minimal·설정 없음은 사고가 출력 한도를 먹을 수 있어 한도 바닥 2048 — pro 와 같은 규칙.)
 *   ② 세 방식이 다 400 이면 사고 설정 탓이 아니다 → 체인의 다음 모델로 간다(400 = «이 모델이 이 요청을 못 받는다»).
 *      단 API 키 오류(400 API_KEY_INVALID)는 어느 모델이든 같으니 바로 멈춘다. */
type ThinkingShape = "budget0" | "levelMinimal" | "none";
const FLASH_THINKING_LADDER: ThinkingShape[] = ["budget0", "levelMinimal", "none"];
const rejectedThinking = new Map<string, Set<ThinkingShape>>();

/** 이 모델이 요청 모양을 못 받는 400 인가 (API 키 오류는 제외 — 모델을 바꿔도 같다) */
function isBadRequest(err: string): boolean {
  return /^400\b/.test(err) && !/API[_ ]?key/i.test(err);
}

/** 답 글자 = 첫 후보의 text 조각을 모두 이은 것(사고 조각 제외).
 *  ★ 2026-12-03: 예전엔 첫 조각만 읽었다 — 검색 근거 응답·사고 모델 응답은 조각이 여럿이라 비거나 잘릴 수 있다. */
function joinAnswerText(data: any): string {
  const parts: any[] = data?.candidates?.[0]?.content?.parts || [];
  const joined = parts
    .filter((p: any) => p && typeof p.text === "string" && !p.thought)
    .map((p: any) => p.text)
    .join("");
  return joined || data?.candidates?.[0]?.output || "";
}

/* B-9: 인라인 파일 정의 */
export interface InlineFile {
  data: string;        // base64 (data: prefix 없이)
  mimeType: string;    // 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf'
}

/* 2026-05-26: Files API로 업로드한 대용량 파일 참조(음성·영상 등 인라인 20MB 초과) */
export interface FilePart {
  fileUri: string;     // 'https://generativelanguage.googleapis.com/v1beta/files/xxx'
  mimeType: string;
}

export interface GeminiOptions {
  temperature?: number;
  maxOutputTokens?: number;
  systemInstruction?: string;
  mode?: "pro" | "flash";
  inlineFiles?: InlineFile[];
  /** 2026-05-26: Files API 업로드 파일 참조(대용량 음성·영상). inlineFiles와 별개. */
  fileParts?: FilePart[];
  /** Phase 1.5 — 어떤 AI 기능이 호출했는지 식별 (15개 feature_key 중 하나).
   *  생략하면 'unknown'으로 기록되며 토글·한도 적용 안 됨. 호출자가 명시할 것. */
  featureKey?: string;
  /** 운영자/사용자 식별 (admin-action 계열) */
  adminId?: number | null;
  /** ai_agent_chat용 — 대화 ID 연결 */
  conversationId?: number | null;
  /** 2026-05-26: fetch 타임아웃(ms). 미지정 시 8000(동기 함수 10초 한도 방어).
   *  background 함수(-background·15분 한도)의 무거운 호출(Vision OCR·사건 구조 추출)은
   *  8초가 턱없이 짧아 대량 abort 실패 → 호출처에서 넉넉히 지정(예: 60000~120000). */
  timeoutMs?: number;
  /** 2026-05-26: 운영자가 의도한 대량 background 작업(딥릴리프 일괄 추출·분류 등).
   *  true면 5분 비용 급증 cooldown(마이크로가드)을 면제 — 작업 자신의 비용 급증으로
   *  나머지 호출이 줄줄이 차단되는 자기차단 방지. (월 예산·기능 토글은 그대로 적용) */
  internalBulk?: boolean;
}

interface GeminiResult {
  ok: boolean;
  text?: string;
  error?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  modelUsed?: string;
  /** Phase 1.5 — 어드민이 기능을 끄거나 한도를 넘긴 경우 true */
  disabled?: boolean;
  /** disabled=true일 때 사유 */
  disabledReason?: "disabled" | "feature_budget_exceeded" | "monthly_budget_exceeded" | "surge_cooldown";
}

async function callSingleModel(
  modelName: string,
  prompt: string,
  opts: GeminiOptions,
  thinking?: ThinkingShape
): Promise<GeminiResult> {
  if (!GEMINI_API_KEY) {
    return { ok: false, error: "GEMINI_API_KEY not configured" };
  }

  const url = `${GEMINI_API_URL}/${modelName}:generateContent?key=${GEMINI_API_KEY}`;

  /* v3.5 핵심: 파일을 먼저, 텍스트(질문)를 나중에 — Gemini 공식 권장 순서 */
  const parts: any[] = [];

  /* 2026-05-26: Files API 업로드 파일 참조(대용량 음성·영상) — 파일 먼저 */
  if (opts.fileParts && opts.fileParts.length > 0) {
    for (const fp of opts.fileParts) {
      parts.push({ fileData: { mimeType: fp.mimeType, fileUri: fp.fileUri } });
    }
  }

  if (opts.inlineFiles && opts.inlineFiles.length > 0) {
    for (const f of opts.inlineFiles) {
      /* v3.5: 'data:application/pdf;base64,XXX' prefix 자동 정리 */
      let cleanData = f.data || "";
      const hadPrefix = cleanData.startsWith("data:");
      if (hadPrefix) {
        const idx = cleanData.indexOf(",");
        if (idx >= 0) cleanData = cleanData.slice(idx + 1);
      }
      parts.push({
        inlineData: {
          mimeType: f.mimeType,
          data: cleanData,
        },
      });
    }

    /* v3.5: 첨부 전송 직전 상세 진단 로그 */
    console.info(`[Gemini-${modelName}] inlineFiles 전송:`,
      opts.inlineFiles.map((f, i) => ({
        idx: i,
        mimeType: f.mimeType,
        base64KB: Math.round((f.data?.length || 0) / 1024),
        prefixCleaned: (f.data || "").startsWith("data:"),
      }))
    );
  }

  /* 텍스트는 파일 뒤에 배치 */
  parts.push({ text: prompt });

  const _mode = opts.mode ?? "flash";
  /* 사고 설정 — flash=사다리 단계(기본 budget0 = 사고 끄기·빠름·저비용), pro=모델 기본(사고 ON·정확).
     ★ 2026-12-03: 모델마다 받는 방식이 달라 단계로 나눴다(위 FLASH_THINKING_LADDER 주석). */
  const shape: ThinkingShape = _mode === "flash" ? (thinking ?? "budget0") : "none";
  const thinkingConfig =
    shape === "budget0" ? { thinkingBudget: 0 }
    : shape === "levelMinimal" ? { thinkingLevel: "minimal" }
    : null;
  const body: any = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature: opts.temperature ?? 0.7,
      /* 적정 수준. 사고가 켜질 수 있으면(budget0 외 — pro 포함) 사고+답변 위해 최소 2048 확보(안 그러면 답변 잘림). */
      maxOutputTokens: shape !== "budget0" ? Math.max(opts.maxOutputTokens ?? 2000, 2048) : (opts.maxOutputTokens ?? 2000),
      topP: 0.95,
      topK: 40,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  };

  /* === Phase 4: Context Caching (systemInstruction이 있고 32k 이상이면) === */
  let cachedName: string | null = null;
  if (opts.systemInstruction) {
    cachedName = await ensurePromptCache({
      model: modelName,
      systemPrompt: opts.systemInstruction,
      tools: [],   // lib/ai-gemini는 tool calling 미사용 (admin-ai-agent만 별도 사용)
    });
  }

  if (cachedName) {
    body.cachedContent = cachedName;
    /* systemInstruction은 캐시에 포함됨 → body에 다시 안 넣음 */
  } else if (opts.systemInstruction) {
    body.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
  }

  try {
    /* 2026-05-17: Gemini API fetch에 timeout 명시. 옛 코드에 timeout 없어
       API 응답 늦을 시 Netlify Functions 10초 한도까지 무한 대기 → 504.
       8초로 두면 폴백 chain의 첫 모델 시도 가능. */
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    });

    if (!res.ok) {
      const errText = await res.text();
      return {
        ok: false,
        error: `${res.status}: ${errText.slice(0, 200)}`,
        modelUsed: modelName,
      };
    }

    const data: any = await res.json();
    const text = joinAnswerText(data);

    if (!text) {
      return { ok: false, error: "빈 응답", modelUsed: modelName };
    }

    const usage = data?.usageMetadata
      ? {
          promptTokens: data.usageMetadata.promptTokenCount || 0,
          completionTokens: data.usageMetadata.candidatesTokenCount || 0,
          totalTokens: data.usageMetadata.totalTokenCount || 0,
        }
      : undefined;

    return { ok: true, text: text.trim(), usage, modelUsed: modelName };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || "Unknown error",
      modelUsed: modelName,
    };
  }
}

/** 간단(flash) 모드 — 한 모델에 사고 설정 사다리를 적용해 부른다(★ 2026-12-03 FLASH_THINKING_LADDER 주석).
 *  사고 설정과 무관한 실패(503·429·시간 초과·키 오류)는 바로 돌려줘 체인이 판단하게 한다. */
async function callFlashModel(model: string, prompt: string, opts: GeminiOptions): Promise<GeminiResult> {
  const known = rejectedThinking.get(model);
  const shapes = FLASH_THINKING_LADDER.filter((s) => !known || !known.has(s));
  if (!shapes.length) shapes.push("none");
  const refused: ThinkingShape[] = [];
  let last: GeminiResult = { ok: false, error: "시도 없음", modelUsed: model };
  for (const shape of shapes) {
    last = await callSingleModel(model, prompt, opts, shape);
    if (last.ok) {
      if (refused.length) {
        const set = known || new Set<ThinkingShape>();
        refused.forEach((s) => set.add(s));
        rejectedThinking.set(model, set);
        console.info(`[Gemini-flash] ${model} 사고 설정 ${refused.join("·")} 거절 → ${shape} 로 성공 (이 인스턴스 동안 기억)`);
      }
      return last;
    }
    if (!isBadRequest(last.error || "")) return last;
    refused.push(shape);
  }
  return last;
}

export async function callGemini(
  prompt: string,
  opts: GeminiOptions = {}
): Promise<GeminiResult> {
  if (!GEMINI_API_KEY) {
    console.warn("[Gemini] GEMINI_API_KEY 환경변수가 설정되지 않음");
    return { ok: false, error: "GEMINI_API_KEY not configured" };
  }

  /* Phase 1.5 — featureKey 확인 + 어드민 토글·한도 체크 */
  let featureKey = opts.featureKey || "";
  if (!featureKey) {
    console.warn(`[Gemini] featureKey 누락 — 'unknown'으로 기록. 호출 스택 확인 필요.`);
    featureKey = "unknown";
  } else if (!isKnownFeature(featureKey)) {
    console.warn(`[Gemini] 등록되지 않은 featureKey='${featureKey}' — 그대로 기록`);
  }

  const featureCheck = await checkFeatureBeforeCall(featureKey, { skipSurge: opts.internalBulk });
  if (!featureCheck.ok) {
    return {
      ok: false,
      disabled: true,
      disabledReason: featureCheck.reason,
      error: featureCheck.message || "AI 기능이 비활성화되었습니다.",
    };
  }

  const mode = opts.mode || "flash";
  const chain = buildFallbackChain(mode);
  let lastError = "";

  if (opts.inlineFiles && opts.inlineFiles.length > 0) {
    console.info(`[Gemini-${mode}] 첨부 파일 ${opts.inlineFiles.length}개 포함:`,
      opts.inlineFiles.map(f => f.mimeType).join(", "));
  }

  const callStart = Date.now();
  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    /* ★ 2026-12-03: flash 는 모델마다 사고 설정 사다리를 탄다(FLASH_THINKING_LADDER 주석) */
    const result = mode === "flash"
      ? await callFlashModel(model, prompt, opts)
      : await callSingleModel(model, prompt, opts);

    if (result.ok) {
      if (i > 0) {
        console.info(`[Gemini-${mode}] 폴백 #${i + 1} 성공: ${model} 사용 (1차 ${chain[0]} 실패)`);
      }
      /* Phase 1.5 — 성공 응답 직후 사용량 기록 (fire-and-forget) */
      try {
        if (result.usage) {
          await recordFeatureUsage({
            featureKey,
            model: result.modelUsed || model,
            inputTokens: result.usage.promptTokens || 0,
            outputTokens: result.usage.completionTokens || 0,
            adminId: opts.adminId ?? null,
            conversationId: opts.conversationId ?? null,
            durationMs: Date.now() - callStart,
            success: true,
          });
        }
      } catch (_) { /* 기록 실패는 응답에 영향 없음 */ }
      return result;
    }

    lastError = result.error || "Unknown";
    console.warn(`[Gemini-${mode}] ${i + 1}/${chain.length} ${model} 실패:`, lastError.slice(0, 120));

    const isRetryable =
      lastError.includes("503") ||
      lastError.includes("429") ||
      lastError.includes("404") ||
      lastError.includes("UNAVAILABLE") ||
      lastError.includes("NOT_FOUND") ||
      lastError.includes("timeout") ||
      lastError.includes("timed out") ||
      lastError.includes("abort") ||
      lastError.includes("Abort") ||
      lastError.includes("network") ||
      /* ★ 2026-12-03: 400 도 다음 모델로 — 모델마다 받는 요청 모양이 다르다(API 키 오류는 제외) */
      isBadRequest(lastError);

    if (!isRetryable) break;
  }

  /* 실패도 기록 (success=false) — 비용 0이지만 호출 시도 카운트는 남김 */
  try {
    await recordFeatureUsage({
      featureKey,
      model: chain[chain.length - 1] || "unknown",
      inputTokens: 0, outputTokens: 0,
      adminId: opts.adminId ?? null,
      conversationId: opts.conversationId ?? null,
      durationMs: Date.now() - callStart,
      success: false,
      error: lastError.slice(0, 200),
    });
  } catch (_) { /* noop */ }

  if (lastError.includes("503") || lastError.includes("UNAVAILABLE")) {
    return {
      ok: false,
      error: "AI 서비스가 일시적으로 과부하 상태입니다. 1~2분 후 다시 시도해주세요.",
    };
  }
  if (lastError.includes("429")) {
    return {
      ok: false,
      error: "AI 호출 한도를 초과했습니다. 잠시 후 다시 시도해주세요.",
    };
  }
  if (lastError.includes("PERMISSION_DENIED") || lastError.includes("API key")) {
    return {
      ok: false,
      error: "AI 서비스 인증 오류가 발생했습니다. 관리자에게 문의해주세요.",
    };
  }

  return { ok: false, error: `AI 호출 실패: ${lastError.slice(0, 100)}` };
}

export async function callGeminiJSON<T = any>(
  prompt: string,
  opts: GeminiOptions = {}
): Promise<{ ok: boolean; data?: T; error?: string; raw?: string; modelUsed?: string }> {
  const result = await callGemini(prompt, {
    temperature: 0.3,
    ...opts,
  });

  if (!result.ok || !result.text) {
    return { ok: false, error: result.error };
  }

  let cleaned = result.text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");

  try {
    const parsed = JSON.parse(cleaned) as T;
    return { ok: true, data: parsed, raw: result.text, modelUsed: result.modelUsed };
  } catch (_first) {
    /* 2026-05-26: 폴백 — 모델이 JSON 앞뒤에 설명·마크다운을 섞어 보내거나
       앞쪽에 코드펜스가 없어 strip이 안 된 경우, 첫 { 부터 마지막 } 까지(또는 배열)
       만 추출해 재파싱. (딥릴리프 분류 "AI 응답 파싱 실패" 대량 발생 원인) */
    const m = cleaned.match(/[\{\[][\s\S]*[\}\]]/);
    if (m) {
      try {
        return { ok: true, data: JSON.parse(m[0]) as T, raw: result.text, modelUsed: result.modelUsed };
      } catch (_second) { /* 아래 실패 처리로 */ }
    }
    console.error("[Gemini] JSON 파싱 실패:", cleaned.slice(0, 300));
    return {
      ok: false,
      error: "AI 응답 파싱 실패 — 다시 시도해주세요",
      raw: result.text,
    };
  }
}

/* =========================================================
   2026-05-26: Gemini Files API — 대용량 미디어(음성·영상) 업로드
   인라인 한도(~20MB) 초과 파일을 업로드(최대 2GB)하고 fileUri로 generateContent 참조.
   ========================================================= */
const GEMINI_FILE_BASE = "https://generativelanguage.googleapis.com";

export async function uploadToGeminiFiles(
  bytes: Buffer | Uint8Array,
  mimeType: string,
  displayName: string,
): Promise<{ ok: boolean; fileUri?: string; fileName?: string; error?: string }> {
  if (!GEMINI_API_KEY) return { ok: false, error: "GEMINI_API_KEY 미설정" };
  const numBytes = (bytes as any).length || (bytes as any).byteLength || 0;
  try {
    /* 1) resumable 업로드 시작 → 업로드 URL 수신 */
    const startRes = await fetch(`${GEMINI_FILE_BASE}/upload/v1beta/files?key=${GEMINI_API_KEY}`, {
      method: "POST",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(numBytes),
        "X-Goog-Upload-Header-Content-Type": mimeType,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
      signal: AbortSignal.timeout(60000),
    });
    if (!startRes.ok) {
      return { ok: false, error: `start ${startRes.status}: ${(await startRes.text().catch(() => "")).slice(0, 150)}` };
    }
    const uploadUrl = startRes.headers.get("x-goog-upload-url") || startRes.headers.get("X-Goog-Upload-URL");
    if (!uploadUrl) return { ok: false, error: "업로드 URL 수신 실패" };

    /* 2) 바이트 업로드 + finalize */
    const upRes = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        "X-Goog-Upload-Offset": "0",
        "X-Goog-Upload-Command": "upload, finalize",
        "Content-Length": String(numBytes),
      },
      body: bytes as any,
      signal: AbortSignal.timeout(300000), // 대용량 5분
    });
    if (!upRes.ok) return { ok: false, error: `upload ${upRes.status}` };
    const data: any = await upRes.json();
    const file = data?.file;
    if (!file?.uri || !file?.name) return { ok: false, error: "파일 메타 수신 실패" };

    /* 3) ACTIVE 될 때까지 폴링(미디어는 PROCESSING) — 최대 ~5분 */
    let state = file.state;
    let tries = 0;
    while (state === "PROCESSING" && tries < 100) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const pRes = await fetch(`${GEMINI_FILE_BASE}/v1beta/${file.name}?key=${GEMINI_API_KEY}`, { signal: AbortSignal.timeout(20000) });
        if (pRes.ok) { const pd: any = await pRes.json(); state = pd.state; }
      } catch (_) { /* 폴링 실패는 다음 회차 재시도 */ }
      tries++;
    }
    if (state !== "ACTIVE") return { ok: false, error: `파일 처리 상태=${state}`, fileName: file.name };
    return { ok: true, fileUri: file.uri, fileName: file.name };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err).slice(0, 150) };
  }
}

export async function deleteGeminiFile(fileName: string): Promise<void> {
  if (!GEMINI_API_KEY || !fileName) return;
  try {
    await fetch(`${GEMINI_FILE_BASE}/v1beta/${fileName}?key=${GEMINI_API_KEY}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(20000),
    });
  } catch (_) { /* 정리 실패 무시 — Gemini 파일은 48h 자동 만료 */ }
}

export async function pingGemini(): Promise<boolean> {
  const r = await callGemini("Reply with only the word: pong", {
    temperature: 0,
    maxOutputTokens: 10,
    mode: "flash",
  });
  return r.ok && (r.text || "").toLowerCase().includes("pong");
}

/* =========================================================
   R43 (2026-05-29): Gemini Search Grounding 신규 래퍼
   - tools: [{ googleSearch: {} }] 활성화 (2026-12-03 googleSearchRetrieval 에서 교체)
   - 응답 candidates[0].groundingMetadata.groundingChunks에서 출처 URL 추출
   - 기존 callGemini 미수정 (외부 검색 전용 신설)
   - featureKey 'martyrdom_ai_external' 표준 사용 (토글·월cap·surge·로깅)
   ========================================================= */
export interface GeminiCitation {
  uri: string;
  title?: string;
}

export interface GeminiSearchResult {
  ok: boolean;
  text?: string;
  citations?: GeminiCitation[];
  error?: string;
  disabled?: boolean;
  disabledReason?: "disabled" | "feature_budget_exceeded" | "monthly_budget_exceeded" | "surge_cooldown";
  modelUsed?: string;
}

export async function callGeminiWithSearch(
  prompt: string,
  opts: GeminiOptions = {},
): Promise<GeminiSearchResult> {
  if (!GEMINI_API_KEY) return { ok: false, error: "GEMINI_API_KEY not configured" };

  /* featureKey 게이트 (토글·월cap·surge) — callGemini와 동일 절차 */
  const featureKey = opts.featureKey || "unknown";
  if (!isKnownFeature(featureKey)) {
    console.warn(`[Gemini-search] 등록되지 않은 featureKey='${featureKey}'`);
  }
  const fc = await checkFeatureBeforeCall(featureKey, { skipSurge: opts.internalBulk });
  if (!fc.ok) {
    return { ok: false, disabled: true, disabledReason: fc.reason, error: fc.message || "AI 기능이 비활성화되었습니다." };
  }

  /* Search Grounding은 가장 안정적인 일반 flash 모델 1회 시도 — 폴백 chain 미사용
     (lite 모델은 tool calling 미지원 가능성·실패 시 그대로 에러 반환) */
  const model = opts.mode === "pro" ? PRO_MODEL : EFFECTIVE_FLASH;
  const url = `${GEMINI_API_URL}/${model}:generateContent?key=${GEMINI_API_KEY}`;

  const body: any = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    /* ★ 2026-12-03: googleSearchRetrieval → googleSearch. 새 모델이 옛 도구를 400 으로 거절
       («google_search_retrieval is not supported. Please use google_search tool instead.» — 딥릴리프 외부 자료 격주 수집 실패). */
    tools: [{ googleSearch: {} }],
    generationConfig: {
      temperature: opts.temperature ?? 0.4,
      maxOutputTokens: opts.maxOutputTokens ?? 2000,
      topP: 0.95,
      topK: 40,
    },
  };
  if (opts.systemInstruction) {
    body.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
  }

  const callStart = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),  // 검색은 일반 호출보다 느림(기본 30초)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return { ok: false, error: `${res.status}: ${errText.slice(0, 200)}`, modelUsed: model };
    }

    const data: any = await res.json();
    const text = joinAnswerText(data);

    /* 출처 추출 — groundingMetadata.groundingChunks[].web.{uri,title} */
    const citations: GeminiCitation[] = [];
    const gm = data?.candidates?.[0]?.groundingMetadata;
    const chunks: any[] = gm?.groundingChunks || gm?.grounding_chunks || [];
    for (const c of chunks) {
      const web = c?.web || c?.retrievedContext || null;
      if (web?.uri) citations.push({ uri: String(web.uri), title: web.title ? String(web.title) : undefined });
    }

    /* 사용량 기록 (fire-and-forget) */
    const usage = data?.usageMetadata;
    if (usage) {
      try {
        await recordFeatureUsage({
          featureKey,
          model,
          inputTokens: usage.promptTokenCount || 0,
          outputTokens: usage.candidatesTokenCount || 0,
          adminId: opts.adminId ?? null,
          conversationId: opts.conversationId ?? null,
          durationMs: Date.now() - callStart,
          success: true,
        });
      } catch (_) { /* noop */ }
    }

    return { ok: true, text: (text || "").trim(), citations, modelUsed: model };
  } catch (err: any) {
    /* 실패도 기록 */
    try {
      await recordFeatureUsage({
        featureKey, model,
        inputTokens: 0, outputTokens: 0,
        adminId: opts.adminId ?? null,
        conversationId: opts.conversationId ?? null,
        durationMs: Date.now() - callStart,
        success: false,
        error: String(err?.message || err).slice(0, 200),
      });
    } catch (_) { /* noop */ }
    return { ok: false, error: String(err?.message || err).slice(0, 200), modelUsed: model };
  }
}