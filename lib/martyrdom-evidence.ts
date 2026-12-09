/**
 * 딥릴리프 «① 필요 자료» — 기준표 + AI 맞춤 + 사건별 진행표 (2026-12-09)
 *
 * 흐름
 *  1. 운영자가 [필요 자료 분석] → 직무·사망 유형·학교 구분 확인(startEvidenceGeneration)
 *  2. 백그라운드(admin-martyrdom-generate-background type 'evidence')가 buildEvidencePlan 실행
 *     - 기준표(martyrdom_evidence_catalog)에서 조건이 맞는 항목을 «빠짐없이» 뽑는다
 *     - AI는 범위·기간을 구체화하고(학교에 보내도 되는 중립 문구), 이 사건에서 왜 중요한지 붙이고,
 *       기준표에 없는 사건 고유 항목과 쟁점을 더한다. AI가 실패해도 기준표 항목은 그대로 나온다.
 *     - 사건별 행(martyrdom_case_evidence)에 합친다: 운영자가 적은 상태·요청일·메모·확인 결과·직접 고친 글은 지킨다.
 *  3. 화면은 getEvidencePlan으로 구역별(먼저 할 일·학교·교육청·유족·확인할 쟁점·안내) 표를 그린다.
 *
 * 표: martyrdom_evidence_catalog(기준표) · martyrdom_case_evidence(사건별 행) · martyrdom_cases.school_type/death_type
 * 마이그: migrate-martyrdom-evidence (2026-12-09 Swain 실행·기준표 160개 시드 → 파일 삭제, 정의는 db/schema.ts 끝)
 * 기준표 기본 항목을 고친 뒤에는 화면 [기준표 관리] › [빠진 기본 항목 넣기]가 없는 코드만 넣는다(seedCatalog).
 */
import { db } from "../db";
import { sql } from "drizzle-orm";
import { callGeminiJSON } from "./ai-gemini";
import * as C from "./martyrdom-evidence-catalog";

export function rowsOf(res: any): any[] { return (res?.rows ?? res ?? []) as any[]; }

export function isMissingEvidenceTable(err: any): boolean {
  const m = String(err?.message || err || "");
  if (err?.code === "42P01" || err?.code === "42703") return /martyrdom_evidence_catalog|martyrdom_case_evidence|school_type|death_type/i.test(m) || err?.code === "42P01";
  return /(martyrdom_evidence_catalog|martyrdom_case_evidence).*does not exist|column "(school_type|death_type)" .*does not exist/i.test(m);
}
export const NEEDS_MIGRATION_MSG = "필요 자료 저장 표를 찾지 못했습니다. 개발 담당에게 알려 주세요 (표 2개: martyrdom_evidence_catalog·martyrdom_case_evidence)";

const SECTIONS_ROW: C.EvSection[] = ["first", "school", "office", "family", "issue"];
const SECTION_RANK: Record<string, number> = { first: 0, school: 1, office: 2, family: 3, issue: 4, guide: 5 };
const URGENCY_RANK: Record<string, number> = { now: 0, weeks2: 1, claim: 2 };
const IMPORTANCE_RANK: Record<string, number> = { required: 0, key: 1, support: 2 };
const ROLE_KEYS = Object.keys(C.ROLE_LABELS) as C.EvRole[];
const DEATH_KEYS = Object.keys(C.DEATH_TYPE_LABELS) as C.EvDeathType[];
const SCHOOL_TYPE_KEYS = Object.keys(C.SCHOOL_TYPE_LABELS);

function str(v: any, max = 2000): string { return String(v ?? "").trim().slice(0, max); }
function arr(v: any): any[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") { try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } }
  return [];
}
function obj(v: any): any {
  if (!v) return {};
  if (typeof v === "string") { try { return JSON.parse(v) || {}; } catch { return {}; } }
  return v;
}
function oneOf<T extends string>(v: any, allowed: readonly T[], fallback: T): T {
  const s = String(v || "") as T;
  return allowed.includes(s) ? s : fallback;
}
function dateOrNull(v: any): string | null {
  const s = String(v || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function ymd(d: any): string | null {
  if (!d) return null;
  if (typeof d === "string") return dateOrNull(d);
  try {
    const x = new Date(d);
    if (isNaN(x.getTime())) return null;
    /* DB date 값은 KST 날짜 — 시간대 영향 없이 날짜만 쓴다 */
    return new Date(x.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  } catch { return null; }
}
/** 기한 = 사망일 − lookback + deadline (날짜 계산만, 시간대 무관) */
export function computeDue(deceasedAt: string | null, deadlineDays: any, lookbackDays: any): string | null {
  const base = dateOrNull(deceasedAt);
  const dd = Number(deadlineDays);
  if (!base || !Number.isFinite(dd) || dd <= 0) return null;
  const lb = Number(lookbackDays) || 0;
  const [y, m, d] = base.split("-").map(Number);
  const t = Date.UTC(y, m - 1, d) + (dd - lb) * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

/* ─────────────── 프로필(직무·사망 유형·학교 구분) ─────────────── */
export interface EvProfile { roles: C.EvRole[]; deathType: C.EvDeathType | ""; schoolType: string }

export function normalizeProfile(p: any): EvProfile {
  const roles = arr(p?.roles).map(String).filter((r: string) => (ROLE_KEYS as string[]).includes(r)) as C.EvRole[];
  const deathType = (DEATH_KEYS as string[]).includes(String(p?.deathType || "")) ? (String(p.deathType) as C.EvDeathType) : "";
  const schoolType = SCHOOL_TYPE_KEYS.includes(String(p?.schoolType || "")) ? String(p.schoolType) : "";
  return { roles: Array.from(new Set(roles)), deathType, schoolType };
}
function schoolKind(schoolType: string): C.EvSchoolKind { return schoolType === "private" ? "private" : "public"; }

/** 사건 자료에서 사망 유형 짐작(운영자 확인 전 기본값) */
export function guessDeathType(caseRow: any): C.EvDeathType | "" {
  const ex = obj(caseRow?.extraction_json);
  const cause = `${ex?.death?.cause || ""} ${caseRow?.occurred_summary || ""} ${caseRow?.title || ""}`;
  if (/자살|자해|극단적|투신|목맴|스스로/.test(cause)) return "suicide";
  const t = String(ex?.caseType || "");
  if (t === "accident" || /사고|교통/.test(cause)) return "accident";
  if (t === "overwork" || t === "disease" || /과로|심근|뇌출혈|뇌졸중|심장|돌연사/.test(cause)) return "disease";
  return "";
}

export function catalogMatches(item: any, p: EvProfile): boolean {
  const roles = arr(item.roles);
  if (roles.length && !roles.some((r: string) => p.roles.includes(r as C.EvRole))) return false;
  const dts = arr(item.death_types);
  if (dts.length && !dts.includes(p.deathType || "other")) return false;
  const sts = arr(item.school_types);
  if (sts.length && !sts.includes(schoolKind(p.schoolType))) return false;
  return true;
}

/* ─────────────── 읽기 ─────────────── */
async function loadCase(caseId: number): Promise<any | null> {
  const r = await db.execute(sql`
    SELECT id, case_no, title, deceased_name, school_name, position, deceased_at, occurred_summary,
           extraction_json, school_type, death_type
      FROM martyrdom_cases WHERE id = ${caseId} LIMIT 1`);
  return rowsOf(r)[0] || null;
}

/** 최신 «필요 자료 분석» 기록(처리 중 포함) */
async function loadLatestPlanOutput(caseId: number): Promise<any | null> {
  const r = await db.execute(sql`
    SELECT id, status, version, content_json, model_used, review_note, created_at,
           (created_at < NOW() - INTERVAL '10 minutes') AS is_old
      FROM martyrdom_ai_outputs
     WHERE case_id = ${caseId} AND output_type = 'evidence_plan'
     ORDER BY version DESC, id DESC LIMIT 1`);
  return rowsOf(r)[0] || null;
}

export async function loadCatalog(activeOnly = true): Promise<any[]> {
  const r = activeOnly
    ? await db.execute(sql`SELECT * FROM martyrdom_evidence_catalog WHERE active = TRUE ORDER BY sort_order ASC, id ASC`)
    : await db.execute(sql`SELECT * FROM martyrdom_evidence_catalog ORDER BY sort_order ASC, id ASC`);
  return rowsOf(r);
}

function profileFrom(caseRow: any, latest: any): EvProfile {
  const saved = obj(latest?.content_json)?.profile || {};
  const roles = arr(saved.roles).length ? saved.roles : C.detectRoles(caseRow?.position);
  return normalizeProfile({
    roles,
    deathType: caseRow?.death_type || saved.deathType || guessDeathType(caseRow),
    schoolType: caseRow?.school_type || saved.schoolType || "",
  });
}

function rowOut(r: any, idLabel: Map<number, string>, docNames: Map<number, string>) {
  const refs = arr(r.refs).map(Number).filter((n: number) => idLabel.has(n)).map((n: number) => ({ id: n, label: idLabel.get(n) as string }));
  const docs = arr(r.doc_ids).map(Number).filter((n: number) => docNames.has(n)).map((n: number) => ({ id: n, name: docNames.get(n) as string }));
  return {
    id: Number(r.id), section: r.section, seq: Number(r.seq) || 0, code: r.catalog_code || null, origin: r.origin,
    title: r.title || "", detail: r.detail || "", channel: r.channel || "", urgency: r.urgency || "", importance: r.importance || "",
    proves: r.proves || "", howTo: r.how_to || "", legalRef: r.legal_ref || "", actor: r.actor || "", whyNow: r.why_now || "",
    caseNote: r.case_note || "", refs, applicable: r.applicable !== false, status: r.status || C.defaultStatus(r.section),
    requestedAt: ymd(r.requested_at), dueDate: ymd(r.due_date), answer: r.answer || "", memo: r.memo || "",
    docs, edited: !!r.edited_at, updatedAt: r.updated_at || null,
  };
}

async function loadRows(caseId: number): Promise<any[]> {
  const r = await db.execute(sql`SELECT * FROM martyrdom_case_evidence WHERE case_id = ${caseId} ORDER BY seq ASC, id ASC`);
  return rowsOf(r);
}

async function loadDocs(caseId: number): Promise<any[]> {
  try {
    const r = await db.execute(sql`
      SELECT id, file_name, doc_type, doc_summary, extract_status
        FROM martyrdom_case_documents WHERE case_id = ${caseId}
       ORDER BY id ASC LIMIT 200`);
    return rowsOf(r);
  } catch { return []; }
}

/** 요청서·엑셀에 쓸 협의회·위임 정보(없어도 계속) */
async function loadLetterInfo(caseId: number): Promise<any> {
  const out: any = { org: null, mandate: null };
  try {
    const r = await db.execute(sql`
      SELECT name, representative, address, phone FROM contract_business_entities
       WHERE is_active = TRUE AND name LIKE ${"%교사유가족협의회%"}
       ORDER BY (entity_type = 'corporation') DESC, id ASC LIMIT 1`);
    const o = rowsOf(r)[0];
    if (o) out.org = { name: o.name || "", representative: o.representative || "", address: o.address || "", phone: o.phone || "" };
  } catch { /* 표가 없거나 실패 — 요청서에서 직접 채움 */ }
  try {
    const r = await db.execute(sql`
      SELECT id, status, fields, completed_at, sent_at FROM martyrdom_mandates
       WHERE case_id = ${caseId} AND status IN ('completed','sent')
       ORDER BY (status = 'completed') DESC, id DESC LIMIT 1`);
    const m = rowsOf(r)[0];
    if (m) {
      const f = obj(m.fields);
      let rep = "";
      try {
        const s = await db.execute(sql`SELECT name FROM martyrdom_mandate_signers WHERE mandate_id = ${m.id} AND role = 'representative' LIMIT 1`);
        rep = rowsOf(s)[0]?.name || "";
      } catch { /* 무시 */ }
      out.mandate = {
        id: Number(m.id), status: m.status, completedAt: m.completed_at || null,
        eduOffice: f.eduOffice || "", staffName: f.staffName || "", staffPhone: f.staffPhone || "",
        representativeName: rep,
      };
    }
  } catch { /* 위임 계약 표가 없을 수 있음 */ }
  return out;
}

export function labelsOut() {
  return {
    sections: C.SECTION_LABELS, channels: C.CHANNEL_LABELS, urgency: C.URGENCY_LABELS, importance: C.IMPORTANCE_LABELS,
    roles: C.ROLE_LABELS, deathTypes: C.DEATH_TYPE_LABELS, schoolTypes: C.SCHOOL_TYPE_LABELS, schoolKinds: C.SCHOOL_KIND_LABELS,
    status: C.STATUS_LABELS,
  };
}

/** 화면용 — 사건 하나의 필요 자료 전체 */
export async function getEvidencePlan(caseId: number) {
  const caseRow = await loadCase(caseId);
  if (!caseRow) return null;
  const [latest, rows, docs, catalog, letter] = await Promise.all([
    loadLatestPlanOutput(caseId), loadRows(caseId), loadDocs(caseId), loadCatalog(true), loadLetterInfo(caseId),
  ]);
  const profile = profileFrom(caseRow, latest);

  const idLabel = new Map<number, string>();
  for (const r of rows) idLabel.set(Number(r.id), `${C.SECTION_LABELS[r.section as C.EvSection] || r.section} ${r.seq}`);
  const docNames = new Map<number, string>();
  for (const d of docs) docNames.set(Number(d.id), String(d.file_name || `자료 ${d.id}`));

  const guide = catalog
    .filter((c: any) => c.section === "guide" && catalogMatches(c, profile))
    .map((c: any) => ({ code: c.code, title: c.title, detail: c.detail || "", legalRef: c.legal_ref || "" }));

  /* 처리 중이 10분 넘으면 멈춘 것으로 본다 */
  let planStatus = "none";
  if (latest) {
    planStatus = latest.status === "processing" ? "processing" : latest.status === "discarded" ? "failed" : "ready";
    if (planStatus === "processing" && latest.is_old === true) planStatus = "stale";
  }
  const meta = obj(latest?.content_json);
  return {
    case: {
      id: Number(caseRow.id), caseNo: caseRow.case_no, title: caseRow.title, deceasedName: caseRow.deceased_name || "",
      schoolName: caseRow.school_name || "", position: caseRow.position || "", deceasedAt: ymd(caseRow.deceased_at),
      schoolType: caseRow.school_type || "", deathType: caseRow.death_type || "",
    },
    profile,
    detectedRoles: C.detectRoles(caseRow.position),
    guessedDeathType: guessDeathType(caseRow),
    plan: {
      status: planStatus, outputId: latest ? Number(latest.id) : null, version: latest ? Number(latest.version) : 0,
      createdAt: latest?.created_at || null, summary: meta.summary || "", aiOk: meta.aiOk !== false,
      aiError: meta.aiError || "", counts: meta.counts || null, failNote: latest?.status === "discarded" ? (latest.review_note || "") : "",
    },
    rows: rows.map(r => rowOut(r, idLabel, docNames)),
    guide,
    docs: docs.map(d => ({ id: Number(d.id), name: String(d.file_name || ""), docType: d.doc_type || "" })),
    letter,
    labels: labelsOut(),
  };
}

/* ─────────────── 분석 시작(버튼) ─────────────── */
export async function startEvidenceGeneration(caseId: number, rawProfile: any): Promise<{ outputId: number; reused: boolean }> {
  const profile = normalizeProfile(rawProfile);
  await db.execute(sql`
    UPDATE martyrdom_cases
       SET school_type = ${profile.schoolType || null}, death_type = ${profile.deathType || null}, updated_at = NOW()
     WHERE id = ${caseId}`);
  /* 5분 안에 시작한 분석이 아직 처리 중이면 그것을 그대로 쓴다(연타 방지) */
  const cur = rowsOf(await db.execute(sql`
    SELECT id FROM martyrdom_ai_outputs
     WHERE case_id = ${caseId} AND output_type = 'evidence_plan' AND status = 'processing'
       AND created_at > NOW() - INTERVAL '5 minutes'
     ORDER BY id DESC LIMIT 1`))[0];
  if (cur) return { outputId: Number(cur.id), reused: true };
  const v = rowsOf(await db.execute(sql`
    SELECT COALESCE(MAX(version), 0) AS v FROM martyrdom_ai_outputs WHERE case_id = ${caseId} AND output_type = 'evidence_plan'`))[0];
  const ver = Number(v?.v || 0) + 1;
  const ins = rowsOf(await db.execute(sql`
    INSERT INTO martyrdom_ai_outputs (case_id, output_type, version, status, content_json, created_at)
    VALUES (${caseId}, 'evidence_plan', ${ver}, 'processing', ${JSON.stringify({ profile })}::jsonb, NOW())
    RETURNING id`))[0];
  return { outputId: Number(ins?.id || 0), reused: false };
}

/** 백그라운드 함수 깨우기(요청 전송을 기다림) */
export async function triggerEvidenceBackground(caseId: number, outputId: number): Promise<{ bgStatus: number; bgError?: string }> {
  const base = process.env.URL || process.env.SITE_URL || "https://tbfa.co.kr";
  const baseUrl = base.startsWith("http") ? base : `https://${base}`;
  const secret = process.env.INTERNAL_TRIGGER_SECRET || "";
  try {
    const resp = await fetch(`${baseUrl}/.netlify/functions/admin-martyrdom-generate-background`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ caseId, type: "evidence", outputId, secret }),
    });
    if (resp.status !== 202 && resp.status !== 200) return { bgStatus: resp.status, bgError: (await resp.text().catch(() => "")).slice(0, 200) };
    return { bgStatus: resp.status };
  } catch (err: any) {
    return { bgStatus: 0, bgError: String(err?.message || err).slice(0, 200) };
  }
}

/* ─────────────── AI 맞춤 ─────────────── */
interface AiRow { code: string; applicable?: boolean; detail?: string; caseNote?: string; haveDocIds?: number[] }
interface AiExtra { key?: string; section?: string; title?: string; detail?: string; channel?: string; urgency?: string; importance?: string; proves?: string; howTo?: string; caseNote?: string; actor?: string; whyNow?: string }
interface AiIssue { code?: string; question?: string; why?: string; refCodes?: string[] }
interface AiPlan { rows?: AiRow[]; extra?: AiExtra[]; issues?: AiIssue[]; summary?: string }

function buildPrompt(caseRow: any, profile: EvProfile, base: any[], baseIssues: any[], docs: any[], strategy: any): string {
  const ex = obj(caseRow.extraction_json);
  const exSlim = ex && Object.keys(ex).length ? JSON.stringify({
    deceased: ex.deceased, death: ex.death, dutyRelevance: ex.dutyRelevance, medicalCausation: ex.medicalCausation,
    timeline: arr(ex.timeline).slice(0, 60), evidenceHave: ex.evidenceHave, evidenceMissing: ex.evidenceMissing, keyIssues: ex.keyIssues,
  }).slice(0, 9000) : "(사건 구조 추출 없음)";
  const st = obj(strategy);
  const stSlim = st && Object.keys(st).length ? JSON.stringify({
    missingEvidence: arr(st.missingEvidence).slice(0, 20),
    gaps: arr(st.masterTimeline).filter((t: any) => t && t.gap).slice(0, 15),
    conflicts: arr(st.conflicts).slice(0, 10),
  }).slice(0, 3500) : "(전략 분석 없음)";
  const docLines = docs.slice(0, 80).map(d => `${d.id} | ${str(d.file_name, 80)} | ${d.doc_type || "-"} | ${str(d.doc_summary, 120).replace(/\s+/g, " ")}`).join("\n") || "(업로드 자료 없음)";
  const baseLines = base.map(b => `${b.code} | ${C.SECTION_LABELS[b.section as C.EvSection]} | ${C.IMPORTANCE_LABELS[b.importance as C.EvImportance] || "-"} | ${b.title} | ${str(b.detail, 90)}`).join("\n");
  const issueLines = baseIssues.map(q => `${q.code} | ${q.title} | 답이 있는 자료: ${arr(q.refs).join(", ")}`).join("\n");
  const roles = profile.roles.map(r => C.ROLE_LABELS[r]).join("·") || "미정";

  const system = `당신은 교사 순직 인정 청구를 돕는 자료 확보 전문가입니다. 협의회 기준표에서 이 사건 조건(직무·사망 유형·학교 구분)에 맞게 뽑은 [기준 항목]을 사건 자료에 맞게 구체화합니다.
원칙:
- 기준 항목은 하나도 지우지 않습니다. 이 사건에 해당하지 않는 것이 분명할 때만 applicable:false로 하고 caseNote에 이유를 씁니다(애매하면 true).
- detail: 학교·교육청에 그대로 보낼 수 있는 중립적인 표현으로 범위·기간·대상만 구체화합니다(예: "2025년 3월 2일~2026년 11월 16일, 보건실 앞·교무실 앞"). 사람 이름, 특정인을 겨냥하는 말(예: "교감과 고인 간"), 의심 정황, 평가하는 말은 쓰지 않습니다(예: "고인이 주고받은 업무 메신저 대화 전체"). 구체화할 것이 없으면 빈 문자열.
- 보관 기간이 짧아 곧 지워지는 자료(CCTV·전화 녹음·출입 기록·통신 기록)의 detail은 아직 남아 있을 수 있는 기간(사망 직전 근무 주간, 사망 당일 등)을 먼저 적습니다. 이미 지워졌을 가능성이 큰 옛 날짜만 적지 않습니다(옛 사건 날짜는 caseNote에 «이미 지났을 수 있음»과 함께).
- detail에는 괄호·«»로 덧붙이는 메모나 판단(예: «이미 지났을 수 있음», «확인 필요»)을 넣지 않습니다. 그런 말은 모두 caseNote에 씁니다(detail은 학교·교육청 요청서에 그대로 실립니다).
- caseNote: 내부용. 이 사건에서 이 자료가 왜 중요한지 1~2문장(사건 정황·날짜·관련 기록 반영). 필수·중요 항목은 꼭 쓰고, 참고 항목은 할 말이 있을 때만 씁니다.
- haveDocIds: [업로드 자료] 가운데 이 항목을 이미 채운 자료 번호(확실할 때만).
- extra: [기준 항목]에 없는 자료나 할 일만(최대 12개). 기준 항목과 같은 자료(예: 사망진단서·경찰 기록·진료 기록·녹음 녹취록)는 extra로 만들지 말고 그 기준 항목의 detail·caseNote에 반영합니다. section은 first(먼저 할 일)|school|office|family. key는 "X1","X2"…
- issues: [기준 쟁점]은 code를 유지하고, 질문의 요지는 그대로 둔 채 이 사건의 날짜·사실만 넣어 구체화합니다(다른 질문으로 바꾸지 않습니다 — 예: "휴직이 일반 질병휴직이었나, 공무상 요양 승인이었나?"는 그 양자택일을 남깁니다). 이 사건 고유의 쟁점은 code 빈 문자열로 더합니다(최대 8개). refCodes에는 답이 있는 자료의 code(기준 항목 code 또는 extra의 key).
- summary: 이 사건 자료 확보 전략 3~5문장(가장 급한 것, 가장 비어 있는 시기, 다툴 쟁점).
- 날짜·사실은 사건 자료에 있는 것만 씁니다. 지어내지 않습니다. 법령 조문 번호를 새로 만들지 않습니다.
- 한국어. JSON만.

응답 형식:
{
  "rows": [{ "code": "기준 항목 code", "applicable": true, "detail": "", "caseNote": "", "haveDocIds": [] }],
  "extra": [{ "key": "X1", "section": "school", "title": "", "detail": "", "channel": "online|offline|both", "urgency": "now|weeks2|claim", "importance": "required|key|support", "proves": "", "howTo": "", "caseNote": "", "actor": "", "whyNow": "" }],
  "issues": [{ "code": "", "question": "", "why": "", "refCodes": [] }],
  "summary": ""
}`;

  const user = `[사건]
직위: ${caseRow.position || "-"} / 직무: ${roles} / 사망 유형: ${profile.deathType ? C.DEATH_TYPE_LABELS[profile.deathType] : "미정"} / 학교 구분: ${C.SCHOOL_TYPE_LABELS[profile.schoolType] || "미정"}
학교: ${caseRow.school_name || "-"} / 사망일: ${ymd(caseRow.deceased_at) || "-"}
사건 개요: ${str(caseRow.occurred_summary, 1500) || "-"}

[사건 구조 추출]
${exSlim}

[전략 분석의 부족 자료·타임라인 공백·모순]
${stSlim}

[업로드 자료] (번호 | 파일명 | 분류 | 요약)
${docLines}

[기준 항목] (code | 구역 | 중요도 | 제목 | 범위)
${baseLines}

[기준 쟁점] (code | 질문 | 답이 있는 자료)
${issueLines || "(없음)"}

JSON만 응답하세요.`;
  return `${system}\n\n${user}`;
}

async function loadLatestStrategy(caseId: number): Promise<any> {
  try {
    const r = await db.execute(sql`
      SELECT content_json FROM martyrdom_ai_outputs
       WHERE case_id = ${caseId} AND output_type = 'strategy' AND status <> 'processing'
       ORDER BY version DESC, id DESC LIMIT 1`);
    return obj(rowsOf(r)[0]?.content_json);
  } catch { return {}; }
}

function sortKey(it: { section: string; urgency?: string; importance?: string; sort_order?: number }): number[] {
  const firstOrIssue = it.section === "first" || it.section === "issue";
  return [
    SECTION_RANK[it.section] ?? 9,
    firstOrIssue ? 0 : (URGENCY_RANK[it.urgency || ""] ?? 1),
    firstOrIssue ? 0 : (IMPORTANCE_RANK[it.importance || ""] ?? 1),
    Number(it.sort_order) || 0,
  ];
}
function cmpKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? 0) - (b[i] ?? 0); if (d) return d; }
  return 0;
}

const UNTOUCHED_SQL = (alias = "") => {
  const p = alias ? `${alias}.` : "";
  return `(${p}edited_at IS NULL AND COALESCE(${p}memo,'') = '' AND COALESCE(${p}answer,'') = '' AND ${p}requested_at IS NULL
           AND ${p}status IN ('none','todo','open') AND ${p}applicable_manual = FALSE)`;
};

/**
 * 백그라운드에서 실행 — 기준표 뽑기 + AI 맞춤 + 사건별 행 합치기.
 * 반환 contentJson은 ai_outputs(evidence_plan)에 저장된다.
 */
export async function buildEvidencePlan(caseId: number, outputId: number): Promise<{ contentJson: any; modelUsed: string }> {
  const caseRow = await loadCase(caseId);
  if (!caseRow) throw new Error("사건 없음");
  let profile: EvProfile;
  {
    const r = rowsOf(await db.execute(sql`SELECT content_json FROM martyrdom_ai_outputs WHERE id = ${outputId} LIMIT 1`))[0];
    const saved = obj(r?.content_json)?.profile;
    profile = saved ? normalizeProfile(saved) : profileFrom(caseRow, null);
  }

  const catalog = await loadCatalog(true);
  const matched = catalog.filter(c => c.section !== "guide" && catalogMatches(c, profile));
  const baseItems = matched.filter(c => c.section !== "issue");
  const baseIssues = matched.filter(c => c.section === "issue");
  const docs = await loadDocs(caseId);
  const strategy = await loadLatestStrategy(caseId);
  const deceasedAt = ymd(caseRow.deceased_at);

  /* ── AI 맞춤 (실패해도 기준표 항목은 그대로) ── */
  let ai: AiPlan = {};
  let aiOk = false; let aiError = ""; let modelUsed = process.env.GEMINI_MODEL_PRO || "gemini";
  try {
    const res = await callGeminiJSON<AiPlan>(buildPrompt(caseRow, profile, baseItems, baseIssues, docs, strategy), {
      mode: "pro", featureKey: "martyrdom_ai", maxOutputTokens: 24000, timeoutMs: 240000, internalBulk: true,
    });
    if (res.ok && res.data && typeof res.data === "object") { ai = res.data; aiOk = true; modelUsed = res.modelUsed || modelUsed; }
    else aiError = String(res.error || "AI 응답 없음").slice(0, 200);
  } catch (e: any) { aiError = String(e?.message || e).slice(0, 200); }

  const docIdSet = new Set(docs.map(d => Number(d.id)));
  const aiRowByCode = new Map<string, AiRow>();
  for (const r of arr(ai.rows)) if (r && r.code) aiRowByCode.set(String(r.code), r);

  /* ── 기존 행 ── */
  const existing = await loadRows(caseId);
  const byCode = new Map<string, any>();
  for (const r of existing) if (r.catalog_code) byCode.set(String(r.catalog_code), r);
  const seqMax: Record<string, number> = {};
  for (const r of existing) seqMax[r.section] = Math.max(seqMax[r.section] || 0, Number(r.seq) || 0);
  const nextSeq = (section: string) => { seqMax[section] = (seqMax[section] || 0) + 1; return seqMax[section]; };

  /* 조건이 바뀌어 빠진 기준 항목 — 손대지 않은 것만 지운다 */
  const matchedCodes = new Set(matched.map(c => String(c.code)));
  await db.execute(sql.raw(`
    DELETE FROM martyrdom_case_evidence
     WHERE case_id = ${Number(caseId)} AND origin = 'catalog' AND catalog_code IS NOT NULL
       AND catalog_code NOT IN (${Array.from(matchedCodes).map(c => `'${c.replace(/'/g, "''")}'`).join(",") || "''"})
       AND ${UNTOUCHED_SQL()}`));
  /* 지난번 AI 추가분 — 손대지 않은 것은 새로 만든다 */
  await db.execute(sql.raw(`DELETE FROM martyrdom_case_evidence WHERE case_id = ${Number(caseId)} AND origin = 'ai' AND ${UNTOUCHED_SQL()}`));
  /* 지운 뒤 번호 최대값 다시 계산 */
  {
    const r = rowsOf(await db.execute(sql`SELECT section, MAX(seq) AS m FROM martyrdom_case_evidence WHERE case_id = ${caseId} GROUP BY section`));
    for (const k of Object.keys(seqMax)) seqMax[k] = 0;
    for (const x of r) seqMax[x.section] = Number(x.m) || 0;
  }

  /* 새로 넣을 것(기준 + AI 추가)을 함께 정렬해 번호를 매긴다 */
  type NewRow = { kind: "catalog" | "ai"; section: string; urgency?: string; importance?: string; sort_order?: number; data: any };
  const toInsert: NewRow[] = [];
  let aiTailored = 0;

  for (const c of baseItems) {
    const a = aiRowByCode.get(String(c.code));
    const aiDetail = a ? str(a.detail, 600) : "";
    const caseNote = a ? str(a.caseNote, 800) : "";
    const applicable = a && a.applicable === false ? false : true;
    const haveDocs = a ? arr(a.haveDocIds).map(Number).filter((n: number) => docIdSet.has(n)).slice(0, 10) : [];
    if (a && (aiDetail || caseNote || !applicable)) aiTailored++;
    const due = computeDue(deceasedAt, c.deadline_days, c.lookback_days);
    const ex = byCode.get(String(c.code));
    if (ex) {
      await db.execute(sql`
        UPDATE martyrdom_case_evidence SET
          title      = CASE WHEN edited_at IS NULL THEN ${c.title} ELSE title END,
          detail     = CASE WHEN edited_at IS NULL THEN ${aiDetail || c.detail || null} ELSE detail END,
          channel    = CASE WHEN edited_at IS NULL THEN ${c.channel || null} ELSE channel END,
          urgency    = CASE WHEN edited_at IS NULL THEN ${c.urgency || null} ELSE urgency END,
          importance = CASE WHEN edited_at IS NULL THEN ${c.importance || null} ELSE importance END,
          proves     = CASE WHEN edited_at IS NULL THEN ${c.proves || null} ELSE proves END,
          how_to     = CASE WHEN edited_at IS NULL THEN ${c.how_to || null} ELSE how_to END,
          legal_ref  = CASE WHEN edited_at IS NULL THEN ${c.legal_ref || null} ELSE legal_ref END,
          actor      = CASE WHEN edited_at IS NULL THEN ${c.actor || null} ELSE actor END,
          why_now    = CASE WHEN edited_at IS NULL THEN ${c.why_now || null} ELSE why_now END,
          case_note  = CASE WHEN edited_at IS NULL THEN ${caseNote || null} ELSE case_note END,
          applicable = CASE WHEN applicable_manual THEN applicable ELSE ${applicable} END,
          due_date   = ${due}::date,
          doc_ids    = ${JSON.stringify(haveDocs)}::jsonb,
          updated_at = NOW()
        WHERE id = ${Number(ex.id)}`);
    } else {
      toInsert.push({ kind: "catalog", section: c.section, urgency: c.urgency, importance: c.importance, sort_order: c.sort_order, data: {
        code: c.code, title: c.title, detail: aiDetail || c.detail || null, channel: c.channel || null, urgency: c.urgency || null,
        importance: c.importance || null, proves: c.proves || null, howTo: c.how_to || null, legalRef: c.legal_ref || null,
        actor: c.actor || null, whyNow: c.why_now || null, caseNote: caseNote || null, applicable, due, docIds: haveDocs,
      } });
    }
  }

  const extras = arr(ai.extra).slice(0, 12);
  const extraKeyToTitle = new Map<string, string>();
  for (const e of extras) {
    const section = oneOf(e?.section, ["first", "school", "office", "family"] as const, "family");
    const title = str(e?.title, 280);
    if (!title) continue;
    const key = str(e?.key, 10);
    if (key) extraKeyToTitle.set(key, title);
    toInsert.push({ kind: "ai", section, urgency: oneOf(e?.urgency, ["now", "weeks2", "claim"] as const, "weeks2"),
      importance: oneOf(e?.importance, ["required", "key", "support"] as const, "key"), sort_order: 99999, data: {
        code: null, key, title, detail: str(e?.detail, 600) || null,
        channel: oneOf(e?.channel, ["online", "offline", "both"] as const, "offline"),
        urgency: oneOf(e?.urgency, ["now", "weeks2", "claim"] as const, "weeks2"),
        importance: oneOf(e?.importance, ["required", "key", "support"] as const, "key"),
        proves: str(e?.proves, 400) || null, howTo: str(e?.howTo, 500) || null, legalRef: null,
        actor: section === "first" ? (str(e?.actor, 190) || null) : null, whyNow: section === "first" ? (str(e?.whyNow, 400) || null) : null,
        caseNote: str(e?.caseNote, 800) || null, applicable: true, due: null, docIds: [],
      } });
  }

  toInsert.sort((a, b) => cmpKeys(sortKey(a), sortKey(b)));
  const newIdByCode = new Map<string, number>();
  const newIdByKey = new Map<string, number>();
  for (const n of toInsert) {
    const d = n.data;
    const seq = nextSeq(n.section);
    const ins = rowsOf(await db.execute(sql`
      INSERT INTO martyrdom_case_evidence
        (case_id, section, seq, catalog_code, origin, title, detail, channel, urgency, importance, proves, how_to, legal_ref,
         actor, why_now, case_note, applicable, status, due_date, doc_ids, created_at, updated_at)
      VALUES (${caseId}, ${n.section}, ${seq}, ${d.code}, ${n.kind}, ${d.title}, ${d.detail}, ${d.channel}, ${d.urgency}, ${d.importance},
              ${d.proves}, ${d.howTo}, ${d.legalRef}, ${d.actor}, ${d.whyNow}, ${d.caseNote}, ${d.applicable},
              ${C.defaultStatus(n.section)}, ${d.due}::date, ${JSON.stringify(d.docIds || [])}::jsonb, NOW(), NOW())
      ON CONFLICT DO NOTHING
      RETURNING id`))[0];
    if (ins?.id) {
      if (d.code) newIdByCode.set(String(d.code), Number(ins.id));
      if (d.key) newIdByKey.set(String(d.key), Number(ins.id));
    }
  }

  /* ── 쟁점: 기준 쟁점 + AI 쟁점, 답이 있는 자료는 행 번호로 연결 ── */
  const allRows = await loadRows(caseId);
  const idByCode = new Map<string, number>();
  for (const r of allRows) if (r.catalog_code) idByCode.set(String(r.catalog_code), Number(r.id));
  const resolveRefs = (codes: any[]): number[] => {
    const out: number[] = [];
    for (const c of arr(codes).map(String)) {
      const id = idByCode.get(c) ?? newIdByKey.get(c);
      if (id && !out.includes(id)) out.push(id);
    }
    return out.slice(0, 12);
  };
  const aiIssues = arr(ai.issues);
  const aiIssueByCode = new Map<string, AiIssue>();
  for (const q of aiIssues) if (q && q.code) aiIssueByCode.set(String(q.code), q);

  const issueInserts: any[] = [];
  for (const q of baseIssues) {
    const a = aiIssueByCode.get(String(q.code));
    const title = (a && str(a.question, 280)) || q.title;
    const why = (a && str(a.why, 600)) || q.proves || null;
    const refs = resolveRefs(arr(q.refs).concat(a ? arr(a.refCodes) : []));
    const ex = byCode.get(String(q.code));
    if (ex) {
      await db.execute(sql`
        UPDATE martyrdom_case_evidence SET
          title  = CASE WHEN edited_at IS NULL THEN ${title} ELSE title END,
          proves = CASE WHEN edited_at IS NULL THEN ${why} ELSE proves END,
          refs   = ${JSON.stringify(refs)}::jsonb,
          updated_at = NOW()
        WHERE id = ${Number(ex.id)}`);
    } else {
      issueInserts.push({ code: q.code, origin: "catalog", title, why, refs, sort: Number(q.sort_order) || 0 });
    }
  }
  for (const a of aiIssues) {
    if (a && a.code && baseIssues.some(q => String(q.code) === String(a.code))) continue;
    const title = str(a?.question, 280);
    if (!title) continue;
    issueInserts.push({ code: null, origin: "ai", title, why: str(a?.why, 600) || null, refs: resolveRefs(arr(a?.refCodes)), sort: 99999 });
    if (issueInserts.filter(x => x.origin === "ai").length >= 8) break;
  }
  issueInserts.sort((x, y) => x.sort - y.sort);
  for (const q of issueInserts) {
    await db.execute(sql`
      INSERT INTO martyrdom_case_evidence (case_id, section, seq, catalog_code, origin, title, proves, refs, applicable, status, created_at, updated_at)
      VALUES (${caseId}, 'issue', ${nextSeq("issue")}, ${q.code}, ${q.origin}, ${q.title}, ${q.why}, ${JSON.stringify(q.refs)}::jsonb, TRUE, 'open', NOW(), NOW())
      ON CONFLICT DO NOTHING`);
  }

  /* ── 집계 ── */
  const finalRows = await loadRows(caseId);
  const bySection: Record<string, number> = {};
  for (const r of finalRows) bySection[r.section] = (bySection[r.section] || 0) + 1;
  const contentJson = {
    profile,
    summary: str(ai.summary, 1500),
    aiOk, aiError,
    counts: {
      total: finalRows.length, bySection,
      catalog: finalRows.filter(r => r.origin === "catalog").length,
      ai: finalRows.filter(r => r.origin === "ai").length,
      manual: finalRows.filter(r => r.origin === "manual").length,
      aiTailored,
    },
    generatedAt: new Date().toISOString(),
  };
  return { contentJson, modelUsed };
}

/* ─────────────── 행 고치기·추가·삭제 ─────────────── */
const TEXT_FIELDS: Record<string, { col: string; max: number }> = {
  title: { col: "title", max: 280 }, detail: { col: "detail", max: 1500 }, proves: { col: "proves", max: 800 },
  howTo: { col: "how_to", max: 1000 }, legalRef: { col: "legal_ref", max: 290 }, actor: { col: "actor", max: 190 },
  whyNow: { col: "why_now", max: 800 }, caseNote: { col: "case_note", max: 1500 },
};

export async function loadRow(id: number): Promise<any | null> {
  return rowsOf(await db.execute(sql`SELECT * FROM martyrdom_case_evidence WHERE id = ${id} LIMIT 1`))[0] || null;
}

export async function updateRow(id: number, patch: any, memberId: number | null): Promise<{ ok: boolean; error?: string }> {
  const row = await loadRow(id);
  if (!row) return { ok: false, error: "항목을 찾을 수 없습니다" };
  const sets: any[] = [];
  const group = C.statusGroup(row.section);
  if (patch.status !== undefined) {
    const allowed = Object.keys(C.STATUS_LABELS[group]);
    if (!allowed.includes(String(patch.status))) return { ok: false, error: "상태 값이 맞지 않습니다" };
    sets.push(sql`status = ${String(patch.status)}`);
  }
  if (patch.requestedAt !== undefined) sets.push(sql`requested_at = ${dateOrNull(patch.requestedAt)}::date`);
  if (patch.dueDate !== undefined) sets.push(sql`due_date = ${dateOrNull(patch.dueDate)}::date`);
  if (patch.memo !== undefined) sets.push(sql`memo = ${str(patch.memo, 2000) || null}`);
  if (patch.answer !== undefined) sets.push(sql`answer = ${str(patch.answer, 3000) || null}`);
  if (patch.applicable !== undefined) sets.push(sql`applicable = ${!!patch.applicable}, applicable_manual = TRUE`);
  if (patch.channel !== undefined) sets.push(sql`channel = ${oneOf(patch.channel, ["online", "offline", "both"] as const, "offline")}`);
  if (patch.urgency !== undefined) sets.push(sql`urgency = ${oneOf(patch.urgency, ["now", "weeks2", "claim"] as const, "weeks2")}`);
  if (patch.importance !== undefined) sets.push(sql`importance = ${oneOf(patch.importance, ["required", "key", "support"] as const, "key")}`);
  let textEdited = patch.channel !== undefined || patch.urgency !== undefined || patch.importance !== undefined;
  for (const [k, f] of Object.entries(TEXT_FIELDS)) {
    if (patch[k] === undefined) continue;
    const v = str(patch[k], f.max);
    if (k === "title" && !v) return { ok: false, error: "제목을 비울 수 없습니다" };
    sets.push(sql`${sql.raw(f.col)} = ${v || null}`);
    textEdited = true;
  }
  if (!sets.length) return { ok: false, error: "바꿀 내용이 없습니다" };
  if (textEdited) sets.push(sql`edited_at = NOW()`);
  sets.push(sql`updated_by = ${memberId}`);
  sets.push(sql`updated_at = NOW()`);
  await db.execute(sql`UPDATE martyrdom_case_evidence SET ${sql.join(sets, sql`, `)} WHERE id = ${id}`);
  return { ok: true };
}

export async function addRow(caseId: number, row: any, memberId: number | null): Promise<{ ok: boolean; id?: number; error?: string }> {
  const section = oneOf(row?.section, SECTIONS_ROW as any, "family") as C.EvSection;
  const title = str(row?.title, 280);
  if (!title) return { ok: false, error: "제목을 입력하세요" };
  const m = rowsOf(await db.execute(sql`SELECT COALESCE(MAX(seq),0) AS m FROM martyrdom_case_evidence WHERE case_id = ${caseId} AND section = ${section}`))[0];
  const seq = Number(m?.m || 0) + 1;
  const isItem = C.statusGroup(section) === "item" || section === "first";
  const ins = rowsOf(await db.execute(sql`
    INSERT INTO martyrdom_case_evidence
      (case_id, section, seq, origin, title, detail, channel, urgency, importance, proves, how_to, legal_ref, actor, why_now, case_note,
       applicable, applicable_manual, status, edited_at, updated_by, created_at, updated_at)
    VALUES (${caseId}, ${section}, ${seq}, 'manual', ${title}, ${str(row?.detail, 1500) || null},
            ${isItem ? oneOf(row?.channel, ["online", "offline", "both"] as const, "offline") : null},
            ${isItem ? oneOf(row?.urgency, ["now", "weeks2", "claim"] as const, "weeks2") : null},
            ${isItem ? oneOf(row?.importance, ["required", "key", "support"] as const, "key") : null},
            ${str(row?.proves, 800) || null}, ${str(row?.howTo, 1000) || null}, ${str(row?.legalRef, 290) || null},
            ${section === "first" ? (str(row?.actor, 190) || null) : null}, ${section === "first" ? (str(row?.whyNow, 800) || null) : null},
            ${str(row?.caseNote, 1500) || null}, TRUE, FALSE, ${C.defaultStatus(section)}, NOW(), ${memberId}, NOW(), NOW())
    RETURNING id`))[0];
  return { ok: true, id: Number(ins?.id || 0) };
}

export async function deleteRow(id: number): Promise<{ ok: boolean; error?: string }> {
  const row = await loadRow(id);
  if (!row) return { ok: false, error: "항목을 찾을 수 없습니다" };
  if (row.origin === "catalog") return { ok: false, error: "기준표 항목은 지우지 말고 «해당 없음»으로 표시하세요(다시 분석하면 돌아옵니다)" };
  await db.execute(sql`DELETE FROM martyrdom_case_evidence WHERE id = ${id}`);
  /* 이 행을 가리키던 쟁점 연결도 뺀다 */
  await db.execute(sql`
    UPDATE martyrdom_case_evidence
       SET refs = COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements(refs) x WHERE x::text <> ${String(id)}), '[]'::jsonb)
     WHERE case_id = ${Number(row.case_id)} AND section = 'issue' AND refs @> ${JSON.stringify([id])}::jsonb`);
  return { ok: true };
}

/** 기한이 있는 항목을 ⑤ 기한 탭에 등록 */
export async function rowToDeadline(id: number, memberId: number | null): Promise<{ ok: boolean; id?: number; error?: string; existed?: boolean }> {
  const row = await loadRow(id);
  if (!row) return { ok: false, error: "항목을 찾을 수 없습니다" };
  const due = ymd(row.due_date);
  if (!due) return { ok: false, error: "이 항목에는 기한 날짜가 없습니다" };
  const label = `[필요 자료] ${row.title}`.slice(0, 200);
  const kind = row.catalog_code === "F-DEADLINE" || row.urgency === "claim" ? "statute_limit" : "submission";
  const dup = rowsOf(await db.execute(sql`
    SELECT id FROM martyrdom_deadlines WHERE case_id = ${Number(row.case_id)} AND label = ${label} AND due_date = ${due}::date LIMIT 1`))[0];
  if (dup) return { ok: true, id: Number(dup.id), existed: true };
  const ins = rowsOf(await db.execute(sql`
    INSERT INTO martyrdom_deadlines (case_id, label, kind, due_date, status, note, created_by, created_at, updated_at)
    VALUES (${Number(row.case_id)}, ${label}, ${kind}, ${due}::date, 'pending', ${"필요 자료 탭에서 등록"}, ${memberId}, NOW(), NOW())
    RETURNING id`))[0];
  return { ok: true, id: Number(ins?.id || 0) };
}

/* ─────────────── 기준표 관리(super_admin) ─────────────── */
export function catalogOut(c: any) {
  return {
    id: Number(c.id), code: c.code, section: c.section, title: c.title, detail: c.detail || "", channel: c.channel || "",
    urgency: c.urgency || "", importance: c.importance || "", proves: c.proves || "", howTo: c.how_to || "",
    legalRef: c.legal_ref || "", actor: c.actor || "", whyNow: c.why_now || "", refs: arr(c.refs),
    roles: arr(c.roles), deathTypes: arr(c.death_types), schoolTypes: arr(c.school_types),
    deadlineDays: c.deadline_days ?? null, lookbackDays: c.lookback_days ?? null, sortOrder: Number(c.sort_order) || 0,
    active: c.active !== false, origin: c.origin || "seed", updatedAt: c.updated_at || null,
  };
}

export async function saveCatalogItem(item: any, memberId: number | null): Promise<{ ok: boolean; id?: number; error?: string }> {
  const section = oneOf(item?.section, ["first", "school", "office", "family", "issue", "guide"] as const, "family");
  const title = str(item?.title, 280);
  if (!title) return { ok: false, error: "제목을 입력하세요" };
  const roles = arr(item?.roles).map(String).filter((r: string) => (ROLE_KEYS as string[]).includes(r));
  const deathTypes = arr(item?.deathTypes).map(String).filter((r: string) => (DEATH_KEYS as string[]).includes(r));
  const schoolTypes = arr(item?.schoolTypes).map(String).filter((r: string) => r === "public" || r === "private");
  const refs = arr(item?.refs).map(String).map((s: string) => s.trim()).filter(Boolean).slice(0, 12);
  const deadlineDays = Number(item?.deadlineDays) > 0 ? Math.min(Math.round(Number(item.deadlineDays)), 3660) : null;
  const lookbackDays = Number(item?.lookbackDays) > 0 ? Math.min(Math.round(Number(item.lookbackDays)), 365) : null;
  const isItem = section !== "issue" && section !== "guide";
  const vals = {
    detail: str(item?.detail, 2000) || null,
    channel: isItem ? oneOf(item?.channel, ["online", "offline", "both"] as const, "offline") : null,
    urgency: isItem ? oneOf(item?.urgency, ["now", "weeks2", "claim"] as const, "weeks2") : null,
    importance: isItem ? oneOf(item?.importance, ["required", "key", "support"] as const, "key") : null,
    proves: str(item?.proves, 800) || null, howTo: str(item?.howTo, 1000) || null, legalRef: str(item?.legalRef, 290) || null,
    actor: str(item?.actor, 190) || null, whyNow: str(item?.whyNow, 800) || null,
    sortOrder: Number.isFinite(Number(item?.sortOrder)) ? Math.round(Number(item.sortOrder)) : 0,
  };
  const id = Number(item?.id || 0);
  if (id) {
    await db.execute(sql`
      UPDATE martyrdom_evidence_catalog SET
        section = ${section}, title = ${title}, detail = ${vals.detail}, channel = ${vals.channel}, urgency = ${vals.urgency},
        importance = ${vals.importance}, proves = ${vals.proves}, how_to = ${vals.howTo}, legal_ref = ${vals.legalRef},
        actor = ${vals.actor}, why_now = ${vals.whyNow}, refs = ${JSON.stringify(refs)}::jsonb,
        roles = ${JSON.stringify(roles)}::jsonb, death_types = ${JSON.stringify(deathTypes)}::jsonb, school_types = ${JSON.stringify(schoolTypes)}::jsonb,
        deadline_days = ${deadlineDays}, lookback_days = ${lookbackDays}, sort_order = ${vals.sortOrder},
        updated_by = ${memberId}, updated_at = NOW()
      WHERE id = ${id}`);
    return { ok: true, id };
  }
  const rawCode = str(item?.code, 40).toUpperCase().replace(/[^A-Z0-9-]/g, "");
  const code = rawCode || `U-${Date.now().toString(36).toUpperCase()}`;
  const dup = rowsOf(await db.execute(sql`SELECT id FROM martyrdom_evidence_catalog WHERE code = ${code} LIMIT 1`))[0];
  if (dup) return { ok: false, error: `코드 ${code}는 이미 있습니다` };
  const ins = rowsOf(await db.execute(sql`
    INSERT INTO martyrdom_evidence_catalog
      (code, section, title, detail, channel, urgency, importance, proves, how_to, legal_ref, actor, why_now, refs,
       roles, death_types, school_types, deadline_days, lookback_days, sort_order, active, origin, updated_by, created_at, updated_at)
    VALUES (${code}, ${section}, ${title}, ${vals.detail}, ${vals.channel}, ${vals.urgency}, ${vals.importance}, ${vals.proves},
            ${vals.howTo}, ${vals.legalRef}, ${vals.actor}, ${vals.whyNow}, ${JSON.stringify(refs)}::jsonb,
            ${JSON.stringify(roles)}::jsonb, ${JSON.stringify(deathTypes)}::jsonb, ${JSON.stringify(schoolTypes)}::jsonb,
            ${deadlineDays}, ${lookbackDays}, ${vals.sortOrder}, TRUE, 'admin', ${memberId}, NOW(), NOW())
    RETURNING id`))[0];
  return { ok: true, id: Number(ins?.id || 0) };
}

export async function setCatalogActive(id: number, active: boolean, memberId: number | null) {
  await db.execute(sql`UPDATE martyrdom_evidence_catalog SET active = ${active}, updated_by = ${memberId}, updated_at = NOW() WHERE id = ${id}`);
}

/** 기본 항목 넣기 — 없는 코드만 추가(운영자가 고친 항목은 그대로) */
export async function seedCatalog(): Promise<{ inserted: number; total: number }> {
  let inserted = 0;
  for (let i = 0; i < C.EVIDENCE_SEED.length; i++) {
    const s = C.EVIDENCE_SEED[i];
    const r = rowsOf(await db.execute(sql`
      INSERT INTO martyrdom_evidence_catalog
        (code, section, title, detail, channel, urgency, importance, proves, how_to, legal_ref, actor, why_now, refs,
         roles, death_types, school_types, deadline_days, lookback_days, sort_order, active, origin, created_at, updated_at)
      VALUES (${s.code}, ${s.section}, ${s.title}, ${s.detail || null}, ${s.channel || null}, ${s.urgency || null}, ${s.importance || null},
              ${s.proves || null}, ${s.howTo || null}, ${s.legalRef || null}, ${s.actor || null}, ${s.whyNow || null},
              ${JSON.stringify(s.refs || [])}::jsonb, ${JSON.stringify(s.roles || [])}::jsonb, ${JSON.stringify(s.deathTypes || [])}::jsonb,
              ${JSON.stringify(s.schoolTypes || [])}::jsonb, ${s.deadlineDays ?? null}, ${s.lookbackDays ?? null}, ${(i + 1) * 10},
              TRUE, 'seed', NOW(), NOW())
      ON CONFLICT (code) DO NOTHING
      RETURNING id`));
    if (r.length) inserted++;
  }
  const t = rowsOf(await db.execute(sql`SELECT COUNT(*)::int AS n FROM martyrdom_evidence_catalog`))[0];
  return { inserted, total: Number(t?.n || 0) };
}
