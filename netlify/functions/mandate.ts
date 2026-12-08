/**
 * 유족 서명 API — 로그인 없음. 문자로 받은 주소(토큰) + 휴대전화 인증번호로 본인 확인.
 *
 *   GET  ?t=TOKEN                          : 첫 화면(본인 확인 전) — 가린 이름·가린 번호·담당자 연락처만
 *   POST {action:'otp', t}                 : 인증번호 문자 보내기 (1분 간격·주소당 10번 상한)
 *   POST {action:'verify', t, code}        : 인증번호 확인(5번 틀리면 새로 받기) → 30분 세션
 *   POST {action:'view', t, s}             : 계약서·위임장·동의 항목 (본인 확인 뒤)
 *   POST {action:'sign', t, s, agree, birthDate, address?, consents, signatureType:'draw'|'type', signaturePng|signedName}
 *   POST {action:'pdf', t, s, kind}        : 완료본 PDF (모두 서명한 뒤)
 *
 * 토큰·인증번호·세션은 원문을 저장하지 않고 해시만 저장한다.
 */
import type { Context } from "@netlify/functions";
import { jsonKST } from "../../lib/kst";
import { db } from "../../db";
import { sql } from "drizzle-orm";
import { uploadToR2 } from "../../lib/r2-server";
import { solapiSendSms } from "../../lib/solapi-client";
import { normalizeSignaturePng } from "../../lib/contract-document";
import * as T from "../../lib/mandate-terms";
import * as S from "../../lib/mandate-service";

export const config = { path: "/api/mandate" };

const H = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const ok = (data: any, message?: string) => new Response(jsonKST({ ok: true, message, data }), { status: 200, headers: H });
const bad = (msg: string, status = 400, extra: any = {}) => new Response(jsonKST({ ok: false, error: msg, ...extra }), { status, headers: H });

const MAX_SIGNATURE_BYTES = 2_000_000;
function parsePngDataUrl(dataUrl: string): Uint8Array | null {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || "").trim());
  if (!m) return null;
  try {
    const buf = Buffer.from(m[1].replace(/\s/g, ""), "base64");
    if (buf.length === 0 || buf.length > MAX_SIGNATURE_BYTES) return null;
    if (!(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return null;
    return new Uint8Array(buf);
  } catch { return null; }
}

function maskName(n: string): string {
  const a = Array.from(String(n || ""));
  if (a.length <= 1) return a.join("");
  if (a.length === 2) return a[0] + "*";
  return a[0] + "*".repeat(a.length - 2) + a[a.length - 1];
}

/** DB 시각(Date·글자 모두) → 밀리초. 값이 없거나 읽지 못하면 0 */
const msOf = (d: any): number => (T.toDate(d)?.getTime() ?? 0);

function normBirth(v: any): string | null {
  const s = String(v || "").trim();
  let m = /^(\d{4})[-.\/ ]?(\d{1,2})[-.\/ ]?(\d{1,2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (y < 1900 || y > 2030 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 주소 토큰 → 유족·계약. 쓸 수 없는 주소면 화면에 보여 줄 문구와 함께 실패. */
async function resolve(t: any): Promise<{ ok: true; s: any; m: any } | { ok: false; res: Response }> {
  const tok = String(t || "").trim();
  if (tok.length < 20 || tok.length > 100) return { ok: false, res: bad("주소가 올바르지 않습니다. 문자로 받은 주소를 그대로 열어 주세요.", 404, { code: "bad_link" }) };
  const s = S.rowsOf(await db.execute(sql`
    SELECT * FROM martyrdom_mandate_signers WHERE token_hash = ${T.sha256(tok)} LIMIT 1
  `))[0];
  if (!s) return { ok: false, res: bad("더 이상 쓸 수 없는 주소입니다. 새 주소를 받으셨다면 가장 최근 문자의 주소를 열어 주세요.", 404, { code: "bad_link" }) };
  if (s.token_expires_at && msOf(s.token_expires_at) < Date.now()) {
    return { ok: false, res: bad("주소의 사용 기간이 지났습니다. 담당자에게 새 주소를 요청해 주세요.", 410, { code: "expired" }) };
  }
  const m = await S.loadMandate(Number(s.mandate_id));
  if (!m || m.status === "draft") return { ok: false, res: bad("계약을 찾을 수 없습니다.", 404, { code: "bad_link" }) };
  if (m.status === "voided") return { ok: false, res: bad("이 계약은 무효 처리되었습니다. 담당자에게 문의해 주세요.", 410, { code: "voided" }) };
  s.consents = S.parseFields(s.consents);
  return { ok: true, s, m };
}

function sessionValid(s: any, sess: any): boolean {
  const v = String(sess || "");
  if (!v || !s.session_hash || !s.session_expires_at) return false;
  if (msOf(s.session_expires_at) < Date.now()) return false;
  return T.sha256(v) === s.session_hash;
}

function staffOf(m: any) {
  const f = S.parseFields(m.fields);
  return { name: f.staffName || "", phone: f.staffPhone ? T.formatPhone(f.staffPhone) : "" };
}

export default async function handler(req: Request, _ctx: Context) {
  let step = "start";
  try {
    const ip = S.clientIp(req);
    const ua = (req.headers.get("user-agent") || "").slice(0, 300);

    /* ───────────── GET: 첫 화면 ───────────── */
    if (req.method === "GET") {
      step = "resolve";
      const url = new URL(req.url);
      const r = await resolve(url.searchParams.get("t"));
      if (!r.ok) return (r as any).res;
      const { s, m } = r;
      return ok({
        status: m.status,
        signerState: T.signerState(s),
        name: maskName(s.name),
        maskedPhone: T.maskPhone(s.phone),
        org: T.ORG.name,
        staff: staffOf(m),
      });
    }

    if (req.method !== "POST") return bad("지원하지 않는 요청입니다", 405);
    step = "body";
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "");
    step = "resolve";
    const r = await resolve(body?.t);
    if (!r.ok) return (r as any).res;
    const { s, m } = r;
    const mandateId = Number(m.id);
    const signerId = Number(s.id);

    /* ───────────── 인증번호 보내기 ───────────── */
    if (action === "otp") {
      step = "otp";
      if (s.otp_last_sent_at && Date.now() - msOf(s.otp_last_sent_at) < T.OTP_RESEND_SECONDS * 1000) {
        const wait = Math.ceil((T.OTP_RESEND_SECONDS * 1000 - (Date.now() - msOf(s.otp_last_sent_at))) / 1000);
        return bad(`인증번호는 ${wait}초 뒤에 다시 받을 수 있습니다.`, 429, { retryAfter: wait });
      }
      if (Number(s.otp_sent_count || 0) >= T.OTP_MAX_SENDS) {
        return bad("인증번호를 너무 여러 번 받았습니다. 담당자에게 새 주소를 요청해 주세요.", 429, { code: "too_many" });
      }
      const code = T.newOtp();
      await db.execute(sql`
        UPDATE martyrdom_mandate_signers
           SET otp_hash = ${T.hashOtp(signerId, code)},
               otp_expires_at = NOW() + ((${T.OTP_VALID_SECONDS} || ' seconds')::interval),
               otp_attempts = 0, otp_sent_count = otp_sent_count + 1, otp_last_sent_at = NOW(), updated_at = NOW()
         WHERE id = ${signerId}
      `);
      const sms: any = await solapiSendSms({ receiver: s.phone, msg: T.otpSmsText(code), title: "본인 확인" });
      const testMode = sms?.message === "테스트모드";
      await S.logEvent({ mandateId, signerId, actor: "signer", action: "OTP_SENT", ip, ua, meta: { smsOk: !!sms?.ok, testMode, err: sms?.ok ? null : String(sms?.error || "").slice(0, 200) } });
      if (!sms?.ok) return bad("인증번호 문자를 보내지 못했습니다. 잠시 뒤 다시 시도하거나 담당자에게 알려 주세요.", 502);
      return ok({ maskedPhone: T.maskPhone(s.phone), expiresIn: T.OTP_VALID_SECONDS }, `${T.maskPhone(s.phone)}로 인증번호를 보냈습니다.`);
    }

    /* ───────────── 인증번호 확인 ───────────── */
    if (action === "verify") {
      step = "verify";
      const code = String(body?.code || "").replace(/[^0-9]/g, "");
      if (!s.otp_hash || !s.otp_expires_at) return bad("먼저 [인증번호 받기]를 눌러 주세요.");
      if (msOf(s.otp_expires_at) < Date.now()) return bad("인증번호 입력 시간이 지났습니다. 새 인증번호를 받아 주세요.", 400, { code: "otp_expired" });
      if (Number(s.otp_attempts || 0) >= T.OTP_MAX_ATTEMPTS) return bad("인증번호를 여러 번 틀렸습니다. 새 인증번호를 받아 주세요.", 400, { code: "otp_locked" });
      if (code.length !== 6 || T.hashOtp(signerId, code) !== s.otp_hash) {
        const left = T.OTP_MAX_ATTEMPTS - Number(s.otp_attempts || 0) - 1;
        await db.execute(sql`
          UPDATE martyrdom_mandate_signers
             SET otp_attempts = otp_attempts + 1,
                 otp_hash = CASE WHEN otp_attempts + 1 >= ${T.OTP_MAX_ATTEMPTS} THEN NULL ELSE otp_hash END,
                 updated_at = NOW()
           WHERE id = ${signerId}
        `);
        await S.logEvent({ mandateId, signerId, actor: "signer", action: "OTP_FAILED", ip, ua });
        return bad(left > 0 ? `인증번호가 맞지 않습니다. (남은 기회 ${left}번)` : "인증번호를 여러 번 틀렸습니다. 새 인증번호를 받아 주세요.", 400, { code: left > 0 ? "otp_wrong" : "otp_locked" });
      }
      const sess = T.newToken();
      await db.execute(sql`
        UPDATE martyrdom_mandate_signers
           SET otp_hash = NULL, otp_expires_at = NULL, otp_attempts = 0,
               verified_at = COALESCE(verified_at, NOW()),
               session_hash = ${T.sha256(sess)},
               session_expires_at = NOW() + ((${T.SESSION_VALID_SECONDS} || ' seconds')::interval),
               updated_at = NOW()
         WHERE id = ${signerId}
      `);
      await S.logEvent({ mandateId, signerId, actor: "signer", action: "OTP_VERIFIED", ip, ua });
      return ok({ session: sess, expiresIn: T.SESSION_VALID_SECONDS }, "본인 확인이 끝났습니다.");
    }

    /* 여기부터는 본인 확인이 끝난 세션만 */
    if (!sessionValid(s, body?.s)) return bad("본인 확인 시간이 지났습니다. 인증번호를 다시 받아 주세요.", 401, { code: "session" });

    /* ───────────── 계약서 보기 ───────────── */
    if (action === "view") {
      step = "view";
      const signers = await S.loadSigners(mandateId);
      const texts = await S.renderTexts(m, signers, { pending: "서명할 때 입력" });
      const f = S.parseFields(m.fields);
      await S.logEvent({ mandateId, signerId, actor: "signer", action: "VIEWED", ip, ua });
      return ok({
        status: m.status,
        title: texts.title,
        body: texts.body,
        poaTitle: T.DEFAULT_POA_TITLE,
        poa: texts.poa,
        consentIntro: T.CONSENT_INTRO,
        consentFooter: T.CONSENT_FOOTER,
        consents: texts.consents,
        deceasedName: f.deceasedName || "",
        me: {
          role: s.role, roleLabel: T.roleLabel(s.role), name: s.name, relationship: s.relationship || "",
          state: T.signerState(s), signedAt: s.signed_at || null, birthDate: s.birth_date || "", address: s.address || "",
          needsAddress: s.role === "representative", consents: s.consents || null,
        },
        others: signers.filter((x) => Number(x.id) !== signerId).map((x) => ({ name: x.name, roleLabel: T.roleLabel(x.role), signed: !!x.signed_at })),
        staff: staffOf(m),
        completedAt: m.completed_at || null,
        canDownload: m.status === "completed",
      });
    }

    /* ───────────── 서명 ───────────── */
    if (action === "sign") {
      step = "sign_check";
      if (m.status !== "sent") return bad(m.status === "completed" ? "이미 모든 서명이 끝난 계약입니다." : "지금은 서명할 수 없는 계약입니다.", 409);
      if (s.signed_at) return bad("이미 서명하셨습니다.", 409);
      if (body?.agree !== true) return bad("계약서 내용을 확인했다는 칸에 체크해 주세요.");
      const birth = normBirth(body?.birthDate);
      if (!birth) return bad("생년월일을 확인해 주세요. (예: 1965-03-07)");
      const address = String(body?.address || "").trim().slice(0, 200);
      if (s.role === "representative" && address.length < 5) return bad("주소를 입력해 주세요.");

      const vars = T.baseVars(m.fields);
      const items = T.consentItems(vars);
      const cIn = body?.consents || {};
      const consents: Record<string, boolean> = {};
      for (const it of items) {
        consents[it.key] = cIn[it.key] === true;
        if (it.required && !consents[it.key]) return bad(`필수 동의 항목(${it.no}. ${it.title})에 동의해야 서명할 수 있습니다.`);
      }

      step = "sign_signature";
      const sigType = body?.signatureType === "type" ? "type" : "draw";
      let sigKey: string | null = null;
      let signedName = s.name;
      if (sigType === "draw") {
        const raw = parsePngDataUrl(body?.signaturePng);
        if (!raw) return bad("서명을 다시 그려 주세요.");
        const norm = await normalizeSignaturePng(raw);
        if (!norm.ok) return bad((norm as any).error);
        const up = await uploadToR2({
          buffer: norm.bytes, originalName: `mandate-sign-${mandateId}-${signerId}.png`, mimeType: "image/png",
          context: "mandate", isPublic: false, expiresInDays: null,
        } as any);
        if (!up.ok || !up.blobKey) return bad("서명 이미지를 저장하지 못했습니다. 다시 시도해 주세요.", 500);
        sigKey = up.blobKey;
      } else {
        const typed = String(body?.signedName || "").replace(/\s+/g, "");
        if (!typed) return bad("이름을 입력해 주세요.");
        if (typed !== String(s.name || "").replace(/\s+/g, "")) return bad(`계약서에 적힌 이름(${s.name})과 똑같이 입력해 주세요.`);
        signedName = s.name;
      }

      step = "sign_update";
      const upd = S.rowsOf(await db.execute(sql`
        UPDATE martyrdom_mandate_signers
           SET birth_date = ${birth}, address = ${address || null}, consents = ${JSON.stringify(consents)}::jsonb,
               sig_r2_key = ${sigKey}, sig_type = ${sigType}, signed_name = ${signedName},
               signed_at = NOW(), sign_ip = ${ip}, sign_device = ${ua}, updated_at = NOW()
         WHERE id = ${signerId} AND signed_at IS NULL
         RETURNING id
      `));
      if (!upd.length) return bad("이미 서명하셨습니다.", 409);
      await S.logEvent({ mandateId, signerId, actor: "signer", action: "SIGNED", ip, ua, meta: { sigType, consents } });

      step = "sign_complete";
      const c = await S.completeIfReady(mandateId, { signerId, token: String(body.t) });
      return ok(
        { completed: c.completed, docError: c.docError || null },
        c.completed
          ? "서명이 끝났습니다. 모든 유족의 서명이 끝나 계약이 맺어졌습니다. 아래에서 계약서와 위임장을 내려받을 수 있습니다."
          : "서명이 끝났습니다. 다른 유족의 서명이 끝나면 계약서를 내려받을 수 있는 주소를 문자로 보내 드립니다.",
      );
    }

    /* ───────────── 완료본 내려받기 ───────────── */
    if (action === "pdf") {
      step = "pdf";
      if (m.status !== "completed") return bad("모든 유족의 서명이 끝난 뒤에 내려받을 수 있습니다.", 409);
      const kind = body?.kind === "poa" ? "poa" : "contract";
      const d = await S.fetchDocument(mandateId, kind);
      if (!d.ok || !d.bytes) return bad(d.error || "문서를 준비하지 못했습니다. 담당자에게 알려 주세요.", 500);
      await S.logEvent({ mandateId, signerId, actor: "signer", action: "PDF_DOWNLOADED", ip, ua, meta: { kind } });
      return new Response(Buffer.from(d.bytes), {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(d.filename || "mandate.pdf")}`,
          "Cache-Control": "no-store",
        },
      });
    }

    return bad("알 수 없는 요청입니다");
  } catch (err: any) {
    if (S.isMissingTable(err)) return bad("서명 기능을 준비하고 있습니다. 잠시 뒤 다시 열어 주세요.", 503);
    return new Response(jsonKST({
      ok: false, error: "처리 중 문제가 생겼습니다. 잠시 뒤 다시 시도해 주세요.", step,
      detail: String(err?.message || err).slice(0, 300),
    }), { status: 500, headers: H });
  }
}
