/**
 * 딥릴리프 «위임 계약» — 관리자 API (사건별 유가족 대리 위임 계약 작성·발송·관리)
 *
 *   GET  ?caseId=N                 : 그 사건의 위임 계약 목록 + 새 계약 기본값(고인 정보·담당자)
 *   GET  ?id=N&pdf=contract|poa    : 계약서/위임장 PDF (완료본 고정본, 미완료는 «미리보기» 표시)
 *   GET  ?templates=1              : 현재 양식(계약서·위임장) 본문
 *   POST {action:'create', caseId, fields, signers}
 *   POST {action:'update', id, fields, signers}        — 작성 중만
 *   POST {action:'send', id}                            — 본문 고정 + 협의회 날인 + 유족별 서명 주소 문자
 *   POST {action:'resend', id, signerId}                — 새 주소 문자(완료 뒤엔 내려받기 주소)
 *   POST {action:'void', id, reason}                    — 무효·해지 처리(주소 모두 막힘)
 *   POST {action:'delete', id}                          — 작성 중만
 *   POST {action:'reissue', id}                         — 완료본 PDF 다시 만들기
 *   POST {action:'saveTemplate', kind:'contract'|'poa', title, body} — 양식 새 판 저장(이미 보낸 계약은 그대로)
 *
 * 권한: requireAdmin + PATH_FEATURE(딥릴리프 = martyrdom_external_review, 통합 CMS 메뉴와 같은 키)
 */
import type { Context } from "@netlify/functions";
import { jsonKST } from "../../lib/kst";
import { db } from "../../db";
import { sql } from "drizzle-orm";
import { requireAdmin, guardFailed } from "../../lib/admin-guard";
import * as T from "../../lib/mandate-terms";
import * as S from "../../lib/mandate-service";

export const config = { path: "/api/admin-martyrdom-mandates" };

const H = { "Content-Type": "application/json; charset=utf-8" };
const ok = (data: any, message?: string) => new Response(jsonKST({ ok: true, message, data }), { status: 200, headers: H });
const bad = (msg: string, status = 400, extra: any = {}) => new Response(jsonKST({ ok: false, error: msg, ...extra }), { status, headers: H });
function jsonError(step: string, err: any) {
  if (S.isMissingTable(err)) return bad(S.NEEDS_MIGRATION_MSG, 200, { needsMigration: true, step });
  return new Response(jsonKST({
    ok: false, error: "위임 계약 처리 실패", step,
    detail: String(err?.message || err).slice(0, 500),
    stack: String(err?.stack || "").slice(0, 1000),
  }), { status: 500, headers: H });
}

function signerOut(s: any) {
  return {
    id: Number(s.id), role: s.role, roleLabel: T.roleLabel(s.role), name: s.name, relationship: s.relationship || "",
    phone: T.formatPhone(s.phone), state: T.signerState(s),
    linkSentAt: s.link_sent_at || null, linkSentCount: Number(s.link_sent_count || 0),
    verifiedAt: s.verified_at || null, signedAt: s.signed_at || null, signedName: s.signed_name || null,
    birthDate: s.birth_date || null, address: s.address || null, consents: s.consents || null,
    signIp: s.sign_ip || null,
  };
}
function mandateOut(m: any, signers: any[]) {
  return {
    id: Number(m.id), caseId: Number(m.case_id), status: m.status, statusLabel: T.STATUS_LABELS[m.status] || m.status,
    title: m.title, fields: S.parseFields(m.fields),
    createdAt: m.created_at, sentAt: m.sent_at || null, completedAt: m.completed_at || null,
    voidedAt: m.voided_at || null, voidedReason: m.voided_reason || null,
    hasDocument: !!(m.document_r2_key && m.poa_r2_key), documentSha256: m.document_sha256 || null, poaSha256: m.poa_sha256 || null,
    signers: signers.map(signerOut),
  };
}

/** 입력 검증 — 고인·교육청·담당자·기간 + 유족 1~5명(대표 정확히 1명) */
function validate(body: any): { ok: true; fields: any; signers: any[] } | { ok: false; error: string } {
  const f = body?.fields || {};
  const str = (v: any, max: number) => String(v ?? "").trim().slice(0, max);
  const fields = {
    deceasedName: str(f.deceasedName, 30),
    schoolName: str(f.schoolName, 80),
    position: str(f.position, 30),
    deceasedAt: str(f.deceasedAt, 10),
    eduOffice: str(f.eduOffice, 60),
    staffName: str(f.staffName, 30),
    staffPhone: T.normalizePhone(f.staffPhone).slice(0, 11),
    periodMonths: [6, 12, 24].includes(Number(f.periodMonths)) ? Number(f.periodMonths) : 12,
  };
  if (!fields.deceasedName) return { ok: false, error: "고인 성명을 입력하세요" };
  if (!fields.schoolName) return { ok: false, error: "학교명을 입력하세요" };
  if (!fields.position) return { ok: false, error: "직위를 입력하세요 (예: 교사)" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.deceasedAt)) return { ok: false, error: "사망일을 입력하세요 (예: 2026-11-30)" };
  if (!fields.eduOffice) return { ok: false, error: "교육청 이름을 입력하세요 (예: 대구광역시교육청)" };
  if (!fields.staffName) return { ok: false, error: "협의회 담당자 이름을 입력하세요" };
  if (fields.staffPhone.length < 9) return { ok: false, error: "담당자 연락처를 입력하세요" };

  const raw = Array.isArray(body?.signers) ? body.signers : [];
  if (raw.length < 1) return { ok: false, error: "유족을 한 명 이상 입력하세요" };
  if (raw.length > T.MAX_SIGNERS) return { ok: false, error: `유족은 ${T.MAX_SIGNERS}명까지 넣을 수 있습니다` };
  const signers = raw.map((s: any, i: number) => ({
    role: i === 0 ? "representative" : "co",
    name: str(s?.name, 30),
    relationship: str(s?.relationship, 20),
    phone: T.normalizePhone(s?.phone),
  }));
  for (const s of signers) {
    if (!s.name) return { ok: false, error: "유족 이름을 모두 입력하세요" };
    if (!s.relationship) return { ok: false, error: `${s.name}님의 고인과의 관계를 입력하세요 (예: 배우자)` };
    if (!T.isValidMobile(s.phone)) return { ok: false, error: `${s.name}님의 휴대전화 번호를 확인하세요 (인증번호 문자를 받을 번호)` };
  }
  const phones = new Set(signers.map((s: any) => s.phone));
  if (phones.size !== signers.length) return { ok: false, error: "유족마다 다른 휴대전화 번호여야 합니다 (본인 확인용)" };
  return { ok: true, fields, signers };
}

async function insertSigners(mandateId: number, signers: any[]) {
  let i = 0;
  for (const s of signers) {
    await db.execute(sql`
      INSERT INTO martyrdom_mandate_signers (mandate_id, role, sort_order, name, relationship, phone)
      VALUES (${mandateId}, ${s.role}, ${i++}, ${s.name}, ${s.relationship}, ${s.phone})
    `);
  }
}

export default async function handler(req: Request, _ctx: Context) {
  let step = "start";
  try {
    step = "auth";
    const auth = await requireAdmin(req);
    if (guardFailed(auth)) return auth.res;
    const me: any = auth.ctx.member;
    const url = new URL(req.url);
    const ip = S.clientIp(req);
    const ua = (req.headers.get("user-agent") || "").slice(0, 300);

    /* ───────────── GET ───────────── */
    if (req.method === "GET") {
      const pdf = url.searchParams.get("pdf");
      const id = Number(url.searchParams.get("id") || 0);
      if (pdf && id) {
        step = "pdf";
        const kind = pdf === "poa" ? "poa" : "contract";
        const r = await S.fetchDocument(id, kind);
        if (!r.ok || !r.bytes) return bad(r.error || "문서를 만들지 못했습니다", 500);
        await S.logEvent({ mandateId: id, actor: "admin", action: "PDF_DOWNLOADED", ip, ua, meta: { kind, by: me.id } });
        return new Response(Buffer.from(r.bytes), {
          status: 200,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(r.filename || "mandate.pdf")}`,
            "Cache-Control": "no-store",
          },
        });
      }

      if (url.searchParams.get("templates") === "1") {
        step = "templates";
        const [c, p] = await Promise.all([S.activeTemplate("contract"), S.activeTemplate("poa")]);
        return ok({
          contract: c, poa: p,
          placeholders: ["고인성명", "학교명", "직위", "사망일", "교육청명", "담당자", "계약기간", "유족목록(계약서)", "위임인목록(위임장)", "위임기간(위임장)"],
        });
      }

      const caseId = Number(url.searchParams.get("caseId") || 0);
      if (!caseId) return bad("caseId가 필요합니다");
      step = "case";
      const cr = S.rowsOf(await db.execute(sql`
        SELECT id, deceased_name, school_name, position, deceased_at FROM martyrdom_cases WHERE id = ${caseId} LIMIT 1
      `))[0];
      step = "list";
      const ms = S.rowsOf(await db.execute(sql`
        SELECT * FROM martyrdom_mandates WHERE case_id = ${caseId} ORDER BY id DESC LIMIT 50
      `));
      const ids = Array.from(new Set(ms.map((m) => Number(m.id))));
      let signerRows: any[] = [];
      if (ids.length) {
        step = "signers";
        signerRows = S.rowsOf(await db.execute(sql`
          SELECT * FROM martyrdom_mandate_signers
           WHERE mandate_id IN (${sql.join(ids.map((x) => sql`${x}`), sql`, `)})
           ORDER BY sort_order ASC, id ASC
        `)).map((s) => ({ ...s, consents: S.parseFields(s.consents) }));
      }
      const byM = new Map<number, any[]>();
      for (const s of signerRows) {
        const k = Number(s.mandate_id);
        if (!byM.has(k)) byM.set(k, []);
        byM.get(k)!.push(s);
      }
      const deceasedAt = cr?.deceased_at ? String(cr.deceased_at instanceof Date ? cr.deceased_at.toISOString() : cr.deceased_at).slice(0, 10) : "";
      return ok({
        mandates: ms.map((m) => mandateOut({ ...m, fields: S.parseFields(m.fields) }, byM.get(Number(m.id)) || [])),
        defaults: {
          deceasedName: cr?.deceased_name || "", schoolName: cr?.school_name || "", position: cr?.position || "교사",
          deceasedAt, eduOffice: "", staffName: me?.name || "", staffPhone: me?.phone ? T.formatPhone(me.phone) : "",
          periodMonths: 12,
        },
      });
    }

    if (req.method !== "POST") return bad("지원하지 않는 요청입니다", 405);
    step = "body";
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "");

    /* ───────────── create ───────────── */
    if (action === "create") {
      const caseId = Number(body.caseId || 0);
      if (!caseId) return bad("사건 id가 없습니다");
      const v = validate(body);
      if (!v.ok) return bad((v as any).error);
      step = "create_case";
      const cr = S.rowsOf(await db.execute(sql`SELECT id FROM martyrdom_cases WHERE id = ${caseId} LIMIT 1`))[0];
      if (!cr) return bad("사건을 찾을 수 없습니다", 404);
      step = "create_insert";
      const ins = S.rowsOf(await db.execute(sql`
        INSERT INTO martyrdom_mandates (case_id, status, title, fields, created_by)
        VALUES (${caseId}, 'draft', ${T.DEFAULT_CONTRACT_TITLE}, ${JSON.stringify(v.fields)}::jsonb, ${me.id})
        RETURNING id
      `))[0];
      const id = Number(ins?.id);
      if (!id) return bad("계약을 만들지 못했습니다", 500);
      step = "create_signers";
      await insertSigners(id, v.signers);
      await S.logEvent({ mandateId: id, actor: "admin", action: "CREATED", ip, ua, meta: { by: me.id } });
      const m = await S.loadMandate(id);
      return ok(mandateOut(m, await S.loadSigners(id)), "위임 계약을 저장했습니다. 미리보기로 확인한 뒤 [보내기]를 누르세요");
    }

    /* ───────────── saveTemplate (최고 관리자) ───────────── */
    if (action === "saveTemplate") {
      if (me?.role !== "super_admin") return bad("계약 양식은 최고 관리자만 고칠 수 있습니다");
      const kind = body.kind === "poa" ? "poa" : body.kind === "contract" ? "contract" : "";
      if (!kind) return bad("양식 종류가 올바르지 않습니다");
      const text = String(body.body || "").replace(/\r\n/g, "\n").trim();
      if (text.length < 100) return bad("양식 본문이 너무 짧습니다");
      if (text.length > 60000) return bad("양식 본문이 너무 깁니다");
      if (kind === "contract" && !text.includes("{{유족목록}}")) return bad("계약서 양식에는 {{유족목록}} 자리가 꼭 있어야 합니다 (서명한 유족 정보가 들어가는 곳)");
      if (kind === "poa" && !text.includes("{{위임인목록}}")) return bad("위임장 양식에는 {{위임인목록}} 자리가 꼭 있어야 합니다");
      const ttl = String(body.title || (kind === "poa" ? T.DEFAULT_POA_TITLE : T.DEFAULT_CONTRACT_TITLE)).trim().slice(0, 100);
      step = "save_template";
      const cur = S.rowsOf(await db.execute(sql`
        SELECT COALESCE(MAX(version), 0)::int AS v FROM martyrdom_mandate_templates WHERE kind = ${kind}
      `))[0];
      const nextV = Number(cur?.v || 0) + 1;
      await db.execute(sql`UPDATE martyrdom_mandate_templates SET is_active = FALSE WHERE kind = ${kind}`);
      await db.execute(sql`
        INSERT INTO martyrdom_mandate_templates (kind, title, body, version, is_active, updated_by)
        VALUES (${kind}, ${ttl}, ${text}, ${nextV}, TRUE, ${me.id})
      `);
      return ok({ kind, version: nextV }, `양식 ${nextV}판을 저장했습니다. 앞으로 보내는 계약부터 적용됩니다`);
    }

    const id = Number(body.id || 0);
    if (!id) return bad("계약 id가 없습니다");
    step = "load";
    const m = await S.loadMandate(id);
    if (!m) return bad("계약을 찾을 수 없습니다", 404);

    /* ───────────── update ───────────── */
    if (action === "update") {
      if (m.status !== "draft") return bad("이미 보낸 계약은 고칠 수 없습니다. 무효 처리 뒤 새로 만드세요", 409);
      const v = validate(body);
      if (!v.ok) return bad((v as any).error);
      step = "update";
      await db.execute(sql`
        UPDATE martyrdom_mandates SET fields = ${JSON.stringify(v.fields)}::jsonb, updated_at = NOW() WHERE id = ${id}
      `);
      await db.execute(sql`DELETE FROM martyrdom_mandate_signers WHERE mandate_id = ${id}`);
      await insertSigners(id, v.signers);
      await S.logEvent({ mandateId: id, actor: "admin", action: "UPDATED", ip, ua, meta: { by: me.id } });
      return ok(mandateOut(await S.loadMandate(id), await S.loadSigners(id)), "고친 내용을 저장했습니다");
    }

    /* ───────────── send ───────────── */
    if (action === "send") {
      if (m.status !== "draft") return bad("작성 중인 계약만 보낼 수 있습니다", 409);
      const v = validate({ fields: m.fields, signers: await S.loadSigners(id) });
      if (!v.ok) return bad(`보내기 전에 고칠 곳이 있습니다: ${(v as any).error}`);
      step = "send_snapshot";
      const [ct, pt] = await Promise.all([S.activeTemplate("contract"), S.activeTemplate("poa")]);
      const vars = T.baseVars(m.fields);
      const bodySnap = T.fillVars(ct.body, vars);
      const poaSnap = T.fillVars(pt.body, vars);
      const ent = await S.orgEntity();
      const upd = S.rowsOf(await db.execute(sql`
        UPDATE martyrdom_mandates
           SET status = 'sent', title = ${ct.title || T.DEFAULT_CONTRACT_TITLE},
               template_id = ${ct.id}, poa_template_id = ${pt.id}, entity_id = ${ent.id},
               body_snapshot = ${bodySnap}, poa_snapshot = ${poaSnap},
               company_seal_r2_key = ${ent.sealKey}, company_signed_at = NOW(), company_signed_by = ${me.id},
               sent_at = NOW(), updated_at = NOW()
         WHERE id = ${id} AND status = 'draft'
         RETURNING id
      `));
      if (!upd.length) return bad("이미 처리된 계약입니다", 409);
      await S.logEvent({ mandateId: id, actor: "admin", action: "SENT", ip, ua, meta: { by: me.id, templateVersion: ct.version, poaVersion: pt.version, seal: !!ent.sealKey } });
      step = "send_links";
      const fresh = await S.loadMandate(id);
      const links: any[] = [];
      for (const s of await S.loadSigners(id)) {
        const r = await S.issueLink(fresh, s, { kind: "sign" });
        links.push({ signerId: Number(s.id), name: s.name, url: r.url, smsOk: r.ok, smsError: r.error || null });
      }
      const failed = links.filter((l) => !l.smsOk);
      const msg = failed.length
        ? `계약을 보냈지만 문자 ${failed.length}건이 실패했습니다. 아래 주소를 유족에게 직접 전달하세요`
        : `유족 ${links.length}명에게 서명 요청 문자를 보냈습니다`;
      return ok({ mandate: mandateOut(await S.loadMandate(id), await S.loadSigners(id)), links }, msg);
    }

    /* ───────────── resend ───────────── */
    if (action === "resend") {
      if (m.status !== "sent" && m.status !== "completed") return bad("서명 대기 또는 완료 상태에서만 다시 보낼 수 있습니다", 409);
      const signerId = Number(body.signerId || 0);
      const s = (await S.loadSigners(id)).find((x) => Number(x.id) === signerId);
      if (!s) return bad("유족을 찾을 수 없습니다", 404);
      if (m.status === "sent" && s.signed_at) return bad("이미 서명한 유족입니다. 모두 서명하면 내려받기 문자가 자동으로 갑니다", 409);
      step = "resend";
      const kind = m.status === "completed" ? "done" : "sign";
      const r = await S.issueLink(m, s, { kind, validDays: kind === "done" ? T.DONE_LINK_VALID_DAYS : T.LINK_VALID_DAYS });
      await S.logEvent({ mandateId: id, signerId, actor: "admin", action: "RESENT", ip, ua, meta: { by: me.id, kind } });
      return ok({ url: r.url, smsOk: r.ok, smsError: r.error || null },
        r.ok ? `${s.name}님께 새 주소를 문자로 보냈습니다 (이전 주소는 더 이상 열리지 않습니다)` : `문자 발송 실패 — 아래 주소를 직접 전달하세요`);
    }

    /* ───────────── void ───────────── */
    if (action === "void") {
      if (m.status === "draft") return bad("작성 중인 계약은 [삭제]를 쓰세요", 409);
      if (m.status === "voided") return bad("이미 무효 처리된 계약입니다", 409);
      const reason = String(body.reason || "").trim().slice(0, 300);
      if (!reason) return bad("무효·해지 사유를 입력하세요");
      step = "void";
      await db.execute(sql`
        UPDATE martyrdom_mandates SET status = 'voided', voided_at = NOW(), voided_reason = ${reason}, voided_by = ${me.id}, updated_at = NOW()
         WHERE id = ${id}
      `);
      await db.execute(sql`
        UPDATE martyrdom_mandate_signers SET token_hash = NULL, session_hash = NULL, otp_hash = NULL, updated_at = NOW() WHERE mandate_id = ${id}
      `);
      await S.logEvent({ mandateId: id, actor: "admin", action: "VOIDED", ip, ua, meta: { by: me.id, reason } });
      return ok(mandateOut(await S.loadMandate(id), await S.loadSigners(id)), "무효 처리했습니다. 유족에게 보낸 주소는 더 이상 열리지 않습니다");
    }

    /* ───────────── delete ───────────── */
    if (action === "delete") {
      if (m.status !== "draft") return bad("보낸 계약은 지울 수 없습니다. [무효 처리]를 쓰세요", 409);
      step = "delete";
      await db.execute(sql`DELETE FROM martyrdom_mandate_signers WHERE mandate_id = ${id}`);
      await db.execute(sql`DELETE FROM martyrdom_mandate_events WHERE mandate_id = ${id}`);
      await db.execute(sql`DELETE FROM martyrdom_mandates WHERE id = ${id} AND status = 'draft'`);
      return ok({ id }, "작성 중이던 계약을 지웠습니다");
    }

    /* ───────────── reissue ───────────── */
    if (action === "reissue") {
      if (m.status !== "completed") return bad("서명이 모두 끝난 계약만 다시 만들 수 있습니다", 409);
      step = "reissue";
      const r = await S.issueDocuments(id, { force: true });
      if (!r.ok) return bad(r.error || "문서를 만들지 못했습니다", 500);
      await S.logEvent({ mandateId: id, actor: "admin", action: "REISSUED", ip, ua, meta: { by: me.id } });
      return ok(mandateOut(await S.loadMandate(id), await S.loadSigners(id)), "완료본 PDF를 다시 만들었습니다");
    }

    return bad("알 수 없는 요청입니다");
  } catch (err: any) {
    return jsonError(step, err);
  }
}
