// lib/mandate-service.ts
// 유가족 대리 위임 계약 — 저장소 접근·문서 고정·완료 처리·문자 발송 (관리자 API와 유족 서명 API가 함께 씀)
//
// 표(마이그 migrate-martyrdom-mandates · 2026-12-08 적용 완료·파일 삭제 · 정의 기록은 db/schema.ts 끝): martyrdom_mandates · martyrdom_mandate_signers ·
//   martyrdom_mandate_events(증적·append-only) · martyrdom_mandate_templates(양식 판)
// 사건(martyrdom_cases)과 FK로 묶지 않는다 — 사건을 지워도 서명된 계약은 남아야 하므로 고인 정보는 계약에 복사.

import { db } from "../db";
import { sql } from "drizzle-orm";
import { uploadToR2, downloadFromR2 } from "./r2-server";
import { solapiSendSms } from "./solapi-client";
import { notifyMany } from "./notify";
import { sha256Hex } from "./contract-document";
import * as T from "./mandate-terms";
import { generateMandateContractPdf, generateMandatePoaPdf, mandateFilename, MandatePdfInput } from "./mandate-pdf";

export function rowsOf(res: any): any[] {
  return ((res as any)?.rows ?? res ?? []) as any[];
}

export function isMissingTable(err: any): boolean {
  const m = String(err?.message || err || "");
  return err?.code === "42P01" || /martyrdom_mandate[a-z_]* .*does not exist|relation "martyrdom_mandate/i.test(m);
}
export const NEEDS_MIGRATION_MSG =
  "위임 계약 저장 표를 찾지 못했습니다. 개발 담당에게 알려 주세요 (표 4개: martyrdom_mandates 외)";

export function parseFields(v: any): any {
  if (!v) return {};
  if (typeof v === "string") { try { return JSON.parse(v); } catch { return {}; } }
  return v;
}

export async function loadMandate(id: number): Promise<any | null> {
  const r = await db.execute(sql`SELECT * FROM martyrdom_mandates WHERE id = ${id} LIMIT 1`);
  const row = rowsOf(r)[0] || null;
  if (row) row.fields = parseFields(row.fields);
  return row;
}

export async function loadSigners(mandateId: number): Promise<any[]> {
  const r = await db.execute(sql`
    SELECT * FROM martyrdom_mandate_signers WHERE mandate_id = ${mandateId} ORDER BY sort_order ASC, id ASC
  `);
  return rowsOf(r).map((s) => ({ ...s, consents: parseFields(s.consents) }));
}

export async function logEvent(p: {
  mandateId: number; signerId?: number | null; actor: "admin" | "signer" | "system";
  action: string; ip?: string | null; ua?: string | null; meta?: any;
}): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO martyrdom_mandate_events (mandate_id, signer_id, actor, action, ip, user_agent, meta)
      VALUES (${p.mandateId}, ${p.signerId ?? null}, ${p.actor}, ${p.action}, ${p.ip ?? null},
              ${p.ua ? String(p.ua).slice(0, 300) : null}, ${p.meta ? JSON.stringify(p.meta) : null}::jsonb)
    `);
  } catch (e) {
    console.warn("[mandate] 증적 기록 실패", p.action, e);
  }
}

/** 현재 쓰는 양식(가장 최근 활성 판). 표에 판이 없으면 기본 문구. */
export async function activeTemplate(kind: "contract" | "poa"): Promise<{ id: number | null; title: string; body: string; version: number }> {
  try {
    const r = await db.execute(sql`
      SELECT id, title, body, version FROM martyrdom_mandate_templates
       WHERE kind = ${kind} AND is_active = TRUE ORDER BY version DESC, id DESC LIMIT 1
    `);
    const row = rowsOf(r)[0];
    if (row && row.body) return { id: Number(row.id), title: row.title, body: row.body, version: Number(row.version || 1) };
  } catch (e) {
    if (!isMissingTable(e)) console.warn("[mandate] 양식 조회 실패", e);
  }
  return kind === "poa"
    ? { id: null, title: T.DEFAULT_POA_TITLE, body: T.DEFAULT_POA_TEMPLATE, version: 0 }
    : { id: null, title: T.DEFAULT_CONTRACT_TITLE, body: T.DEFAULT_CONTRACT_TEMPLATE, version: 0 };
}

/** 협의회 사업자(전자 근로계약에 등록된 법인) — 도장 이미지가 있으면 날인에 쓴다. 없으면 (인) 표시. */
export async function orgEntity(): Promise<{ id: number | null; sealKey: string | null }> {
  try {
    const r = await db.execute(sql`
      SELECT id, seal_r2_key FROM contract_business_entities
       WHERE is_active = TRUE AND name LIKE ${"%교사유가족협의회%"}
       ORDER BY (entity_type = 'corporation') DESC, id ASC LIMIT 1
    `);
    const row = rowsOf(r)[0];
    if (row) return { id: Number(row.id), sealKey: row.seal_r2_key || null };
  } catch (e) { console.warn("[mandate] 협의회 사업자 조회 실패", e); }
  return { id: null, sealKey: null };
}

/** 화면·PDF에 보여 줄 본문 두 개(계약서·위임장) — 발송 전이면 현재 양식, 발송 뒤면 고정본에 서명 정보를 채운다. */
export async function renderTexts(m: any, signers: any[], opts: { pending?: string } = {}) {
  const fields = parseFields(m.fields);
  const months = Number(fields.periodMonths) || 12;
  let contractBody = m.body_snapshot as string | null;
  let poaBody = m.poa_snapshot as string | null;
  let title = m.title || T.DEFAULT_CONTRACT_TITLE;
  if (!contractBody || !poaBody) {
    const [ct, pt] = await Promise.all([activeTemplate("contract"), activeTemplate("poa")]);
    if (!contractBody) { contractBody = T.fillVars(ct.body, T.baseVars(fields)); title = m.title || ct.title; }
    if (!poaBody) poaBody = T.fillVars(pt.body, T.baseVars(fields));
  }
  const vars: Record<string, string> = {
    ...T.baseVars(fields),
    "유족목록": T.familyLines(signers, opts),
    "위임인목록": T.grantorLines(signers, opts),
    "위임기간": T.poaPeriodText(m.completed_at || null, months),
  };
  return {
    title,
    body: T.fillVars(contractBody || "", vars),
    poa: T.fillVars(poaBody || "", vars),
    vars,
    consents: T.consentItems(vars),
  };
}

export async function buildPdfInput(m: any, signers: any[], opts: { draft?: boolean } = {}): Promise<MandatePdfInput> {
  const texts = await renderTexts(m, signers, { pending: opts.draft ? "서명할 때 입력" : "" });
  let seal: Uint8Array | null = null;
  const sealKey = m.company_seal_r2_key || (await orgEntity()).sealKey;
  if (sealKey) { try { seal = await downloadFromR2(sealKey); } catch { /* (인) 폴백 */ } }
  const outSigners = [] as MandatePdfInput["signers"];
  for (const s of signers) {
    let sig: Uint8Array | null = null;
    if (s.sig_r2_key) { try { sig = await downloadFromR2(s.sig_r2_key); } catch { /* 무시 */ } }
    outSigners.push({
      role: s.role, name: s.name, relationship: s.relationship, birthDate: s.birth_date, phone: s.phone,
      address: s.address, signedAt: s.signed_at, signIp: s.sign_ip, signDevice: s.sign_device,
      signedName: s.signed_name, signature: sig, consents: s.consents || null,
    });
  }
  return {
    mandateId: m.id,
    title: texts.title,
    bodyText: texts.body,
    poaText: texts.poa,
    contractDate: m.completed_at || null,
    companySignedAt: m.company_signed_at || null,
    seal,
    signers: outSigners,
    consents: texts.consents,
    draft: !!opts.draft,
  };
}

/** 완료본 PDF 두 개를 만들어 R2에 고정하고 지문(sha256)을 남긴다. 이미 있으면 그대로(force면 다시). */
export async function issueDocuments(mandateId: number, opts: { force?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  const m = await loadMandate(mandateId);
  if (!m) return { ok: false, error: "계약을 찾을 수 없습니다" };
  if (m.status !== "completed") return { ok: false, error: "서명이 모두 끝난 계약만 완료본을 만들 수 있습니다" };
  if (!opts.force && m.document_r2_key && m.poa_r2_key) return { ok: true };
  const signers = await loadSigners(mandateId);
  const input = await buildPdfInput(m, signers, { draft: false });
  const fields = parseFields(m.fields);
  let cBytes: Uint8Array, pBytes: Uint8Array;
  try {
    cBytes = await generateMandateContractPdf(input);
    pBytes = await generateMandatePoaPdf(input);
  } catch (err: any) {
    return { ok: false, error: `문서 생성 실패: ${String(err?.message ?? err).slice(0, 200)}` };
  }
  const up1 = await uploadToR2({
    buffer: cBytes, originalName: mandateFilename("contract", m.id, fields.deceasedName), mimeType: "application/pdf",
    context: "mandate", isPublic: false, expiresInDays: null,
  } as any);
  if (!up1.ok || !up1.blobKey) return { ok: false, error: up1.error || "계약서 저장 실패" };
  const up2 = await uploadToR2({
    buffer: pBytes, originalName: mandateFilename("poa", m.id, fields.deceasedName), mimeType: "application/pdf",
    context: "mandate", isPublic: false, expiresInDays: null,
  } as any);
  if (!up2.ok || !up2.blobKey) return { ok: false, error: up2.error || "위임장 저장 실패" };
  const cSha = sha256Hex(cBytes), pSha = sha256Hex(pBytes);
  await db.execute(sql`
    UPDATE martyrdom_mandates
       SET document_r2_key = ${up1.blobKey}, document_sha256 = ${cSha},
           poa_r2_key = ${up2.blobKey}, poa_sha256 = ${pSha}, updated_at = NOW()
     WHERE id = ${mandateId}
  `);
  await logEvent({ mandateId, actor: "system", action: "DOCUMENT_ISSUED", meta: { contractSha256: cSha, poaSha256: pSha } });
  return { ok: true };
}

/** PDF 바이트 — 완료본이 있으면 고정본, 없으면 즉석 생성(미완료는 «미리보기» 표시). */
export async function fetchDocument(mandateId: number, kind: "contract" | "poa"): Promise<{ ok: boolean; bytes?: Uint8Array; filename?: string; error?: string }> {
  let m = await loadMandate(mandateId);
  if (!m) return { ok: false, error: "계약을 찾을 수 없습니다" };
  const fields = parseFields(m.fields);
  const filename = mandateFilename(kind, m.id, fields.deceasedName);
  if (m.status === "completed") {
    if (!m.document_r2_key || !m.poa_r2_key) {
      const iss = await issueDocuments(mandateId);
      if (iss.ok) m = await loadMandate(mandateId);
    }
    const key = kind === "poa" ? m.poa_r2_key : m.document_r2_key;
    if (key) {
      try {
        const b = await downloadFromR2(key);
        if (b && b.length) return { ok: true, bytes: b, filename };
      } catch { /* 아래 즉석 생성 */ }
    }
  }
  const signers = await loadSigners(mandateId);
  const input = await buildPdfInput(m, signers, { draft: m.status !== "completed" });
  try {
    const bytes = kind === "poa" ? await generateMandatePoaPdf(input) : await generateMandateContractPdf(input);
    return { ok: true, bytes, filename };
  } catch (err: any) {
    return { ok: false, error: `문서 생성 실패: ${String(err?.message ?? err).slice(0, 200)}` };
  }
}

/** 서명 요청(또는 내려받기) 주소를 새로 만들어 문자로 보낸다. 이전 주소는 더 이상 열리지 않는다. */
export async function issueLink(m: any, signer: any, opts: { validDays?: number; kind?: "sign" | "done" } = {}) {
  const token = T.newToken();
  const days = opts.validDays ?? T.LINK_VALID_DAYS;
  await db.execute(sql`
    UPDATE martyrdom_mandate_signers
       SET token_hash = ${T.sha256(token)},
           token_expires_at = NOW() + ((${days} || ' days')::interval),
           otp_hash = NULL, otp_expires_at = NULL, otp_attempts = 0, otp_sent_count = 0,
           session_hash = NULL, session_expires_at = NULL,
           link_sent_at = NOW(), link_sent_count = link_sent_count + 1, updated_at = NOW()
     WHERE id = ${signer.id}
  `);
  const url = T.signUrl(token);
  const sms = await sendLinkSms(m, signer, url, opts.kind || "sign");
  await logEvent({
    mandateId: Number(m.id), signerId: Number(signer.id), actor: "system",
    action: opts.kind === "done" ? "DONE_LINK_SENT" : "LINK_SENT",
    meta: { smsOk: sms.ok, smsError: sms.error || null, testMode: sms.testMode || false },
  });
  return { url, ...sms };
}

export async function sendLinkSms(m: any, signer: any, url: string, kind: "sign" | "done") {
  const fields = parseFields(m.fields);
  const staff = [fields.staffName, fields.staffPhone ? T.formatPhone(fields.staffPhone) : ""].filter(Boolean).join(" ");
  const msg = kind === "done"
    ? T.doneSmsText({ url })
    : T.linkSmsText({ signerName: signer.name, deceasedName: fields.deceasedName || "", url, staff });
  try {
    const r: any = await solapiSendSms({ receiver: signer.phone, msg, title: "위임 계약" });
    const testMode = r?.message === "테스트모드";
    return { ok: !!r?.ok && !testMode, error: r?.ok ? (testMode ? "문자 시험 모드라 실제로 보내지 않았습니다" : undefined) : (r?.error || "문자 발송 실패"), testMode };
  } catch (err: any) {
    return { ok: false, error: `문자 발송 실패: ${String(err?.message || err).slice(0, 200)}`, testMode: false };
  }
}

/**
 * 모든 유족이 서명했으면 완료 처리 — 상태 전환은 조건부 UPDATE 한 번이라 동시에 두 명이 서명해도 한 번만 완료된다.
 * 완료되면: 완료본 PDF 고정 → 운영자 알림 → 다른 유족에게 내려받기 주소 문자(지금 서명한 유족은 쓰던 주소를 연장).
 */
export async function completeIfReady(mandateId: number, current: { signerId: number; token: string }): Promise<{ completed: boolean; docError?: string }> {
  const r = await db.execute(sql`
    UPDATE martyrdom_mandates m
       SET status = 'completed', completed_at = NOW(), updated_at = NOW()
     WHERE m.id = ${mandateId} AND m.status = 'sent'
       AND NOT EXISTS (SELECT 1 FROM martyrdom_mandate_signers s WHERE s.mandate_id = m.id AND s.signed_at IS NULL)
     RETURNING m.id
  `);
  if (!rowsOf(r).length) return { completed: false };
  await logEvent({ mandateId, actor: "system", action: "COMPLETED" });

  const iss = await issueDocuments(mandateId);

  const m = await loadMandate(mandateId);
  const signers = await loadSigners(mandateId);
  const fields = parseFields(m?.fields);

  /* 운영자 알림 — 응답 전에 끝낸다(Netlify는 응답 뒤 남은 비동기 작업을 끊는다) */
  try {
    const ids = rowsOf(await db.execute(sql`
      SELECT id FROM members
       WHERE type = 'admin' AND status = 'active'
         AND (role = 'super_admin' OR id = ${Number(m?.created_by) || 0}
              OR id = (SELECT assigned_admin_id FROM martyrdom_cases WHERE id = ${Number(m?.case_id) || 0}))
    `)).map((x) => Number(x.id)).filter(Boolean);
    const uniq = Array.from(new Set(ids));
    if (uniq.length) {
      await notifyMany(uniq, {
        recipientType: "admin", category: "system" as any, severity: "info" as any,
        title: "위임 계약 서명 완료",
        message: `고(故) ${fields.deceasedName || ""} 선생님 사건의 위임 계약에 유족 ${signers.length}명이 모두 서명했습니다. 딥릴리프에서 계약서와 위임장을 내려받을 수 있습니다.`,
        link: "/cms-tbfa.html#martyrdom", refTable: "martyrdom_mandates", refId: mandateId,
      } as any);
    }
  } catch (e) { console.warn("[mandate] 완료 알림 실패", e); }

  /* 유족에게 완료 문자 */
  for (const s of signers) {
    try {
      if (Number(s.id) === Number(current.signerId)) {
        await db.execute(sql`
          UPDATE martyrdom_mandate_signers
             SET token_expires_at = NOW() + ((${T.DONE_LINK_VALID_DAYS} || ' days')::interval), updated_at = NOW()
           WHERE id = ${s.id}
        `);
        const sms = await sendLinkSms(m, s, T.signUrl(current.token), "done");
        await logEvent({ mandateId, signerId: Number(s.id), actor: "system", action: "DONE_LINK_SENT", meta: { smsOk: sms.ok, smsError: sms.error || null } });
      } else {
        await issueLink(m, s, { validDays: T.DONE_LINK_VALID_DAYS, kind: "done" });
      }
    } catch (e) { console.warn("[mandate] 완료 문자 실패", s.id, e); }
  }
  return { completed: true, docError: iss.ok ? undefined : iss.error };
}

export function clientIp(req: Request): string | null {
  return req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || null;
}
