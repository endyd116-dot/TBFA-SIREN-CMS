/**
 * 1회용 마이그레이션 — 유가족 대리 위임 계약(딥릴리프 «위임 계약» 탭) 표 4개 + 기본 양식
 *   GET  /api/migrate-martyrdom-mandates        : 진단(인증 불필요) — 표가 있는지만 알려 줌
 *   GET  /api/migrate-martyrdom-mandates?run=1  : 관리자 로그인 후 실제 실행(멱등)
 * 호출 성공 확인 뒤 이 파일은 삭제한다(CLAUDE.md §6.8).
 */
import type { Context } from "@netlify/functions";
import { db } from "../../db";
import { sql } from "drizzle-orm";
import { requireAdmin, guardFailed } from "../../lib/admin-guard";
import { DEFAULT_CONTRACT_TEMPLATE, DEFAULT_POA_TEMPLATE, DEFAULT_CONTRACT_TITLE, DEFAULT_POA_TITLE } from "../../lib/mandate-terms";

export const config = { path: "/api/migrate-martyrdom-mandates" };

const H = { "Content-Type": "application/json; charset=utf-8" };
const rowsOf = (r: any) => ((r as any)?.rows ?? r ?? []) as any[];
const TABLES = ["martyrdom_mandates", "martyrdom_mandate_signers", "martyrdom_mandate_events", "martyrdom_mandate_templates"];

async function exists(): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const t of TABLES) {
    const r = await db.execute(sql`SELECT to_regclass(${"public." + t}) AS reg`);
    out[t] = !!rowsOf(r)[0]?.reg;
  }
  return out;
}

export default async function handler(req: Request, _ctx: Context) {
  let step = "start";
  try {
    const url = new URL(req.url);
    if (url.searchParams.get("run") !== "1") {
      step = "diagnose";
      const ex = await exists();
      return new Response(JSON.stringify({ ok: true, mode: "diagnose", tables: ex, ready: Object.values(ex).every(Boolean) }), { headers: H });
    }

    step = "auth";
    const auth = await requireAdmin(req);
    if (guardFailed(auth)) return auth.res;

    const done: string[] = [];

    step = "mandates";
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS martyrdom_mandates (
        id SERIAL PRIMARY KEY,
        case_id INTEGER NOT NULL,
        template_id INTEGER,
        poa_template_id INTEGER,
        entity_id INTEGER,
        status VARCHAR(20) NOT NULL DEFAULT 'draft',
        title TEXT NOT NULL DEFAULT '유가족 대리 위임 계약서',
        fields JSONB NOT NULL DEFAULT '{}'::jsonb,
        body_snapshot TEXT,
        poa_snapshot TEXT,
        company_seal_r2_key TEXT,
        company_signed_at TIMESTAMPTZ,
        company_signed_by INTEGER,
        document_r2_key TEXT,
        document_sha256 TEXT,
        poa_r2_key TEXT,
        poa_sha256 TEXT,
        sent_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        voided_at TIMESTAMPTZ,
        voided_reason TEXT,
        voided_by INTEGER,
        created_by INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS martyrdom_mandates_case_idx ON martyrdom_mandates(case_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS martyrdom_mandates_status_idx ON martyrdom_mandates(status)`);
    done.push("martyrdom_mandates");

    step = "signers";
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS martyrdom_mandate_signers (
        id SERIAL PRIMARY KEY,
        mandate_id INTEGER NOT NULL REFERENCES martyrdom_mandates(id) ON DELETE CASCADE,
        role VARCHAR(20) NOT NULL DEFAULT 'representative',
        sort_order INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        relationship TEXT,
        phone VARCHAR(20) NOT NULL,
        birth_date VARCHAR(20),
        address TEXT,
        consents JSONB,
        token_hash VARCHAR(64),
        token_expires_at TIMESTAMPTZ,
        otp_hash VARCHAR(64),
        otp_expires_at TIMESTAMPTZ,
        otp_attempts INTEGER NOT NULL DEFAULT 0,
        otp_sent_count INTEGER NOT NULL DEFAULT 0,
        otp_last_sent_at TIMESTAMPTZ,
        verified_at TIMESTAMPTZ,
        session_hash VARCHAR(64),
        session_expires_at TIMESTAMPTZ,
        sig_r2_key TEXT,
        sig_type VARCHAR(10),
        signed_name TEXT,
        signed_at TIMESTAMPTZ,
        sign_ip VARCHAR(64),
        sign_device TEXT,
        link_sent_at TIMESTAMPTZ,
        link_sent_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS martyrdom_mandate_signers_mandate_idx ON martyrdom_mandate_signers(mandate_id)`);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS martyrdom_mandate_signers_token_uq ON martyrdom_mandate_signers(token_hash) WHERE token_hash IS NOT NULL`);
    done.push("martyrdom_mandate_signers");

    step = "events";
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS martyrdom_mandate_events (
        id SERIAL PRIMARY KEY,
        mandate_id INTEGER NOT NULL,
        signer_id INTEGER,
        actor VARCHAR(20) NOT NULL,
        action VARCHAR(30) NOT NULL,
        ip VARCHAR(64),
        user_agent TEXT,
        meta JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS martyrdom_mandate_events_mandate_idx ON martyrdom_mandate_events(mandate_id)`);
    done.push("martyrdom_mandate_events");

    step = "templates";
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS martyrdom_mandate_templates (
        id SERIAL PRIMARY KEY,
        kind VARCHAR(20) NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        updated_by INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS martyrdom_mandate_templates_kind_idx ON martyrdom_mandate_templates(kind, is_active)`);
    done.push("martyrdom_mandate_templates");

    step = "seed";
    const seeded: string[] = [];
    const cnt = async (kind: string) => Number(rowsOf(await db.execute(sql`SELECT COUNT(*)::int AS n FROM martyrdom_mandate_templates WHERE kind = ${kind}`))[0]?.n || 0);
    if ((await cnt("contract")) === 0) {
      await db.execute(sql`
        INSERT INTO martyrdom_mandate_templates (kind, title, body, version, is_active, updated_by)
        VALUES ('contract', ${DEFAULT_CONTRACT_TITLE}, ${DEFAULT_CONTRACT_TEMPLATE}, 1, TRUE, ${auth.ctx.member.id})
      `);
      seeded.push("contract");
    }
    if ((await cnt("poa")) === 0) {
      await db.execute(sql`
        INSERT INTO martyrdom_mandate_templates (kind, title, body, version, is_active, updated_by)
        VALUES ('poa', ${DEFAULT_POA_TITLE}, ${DEFAULT_POA_TEMPLATE}, 1, TRUE, ${auth.ctx.member.id})
      `);
      seeded.push("poa");
    }

    step = "verify";
    const ex = await exists();
    return new Response(JSON.stringify({
      ok: true, mode: "run", created: done, seededTemplates: seeded, tables: ex,
      ready: Object.values(ex).every(Boolean),
      message: "위임 계약 표 준비 완료 — 이제 딥릴리프 사건 화면의 «위임 계약» 탭을 쓸 수 있습니다.",
    }), { headers: H });
  } catch (err: any) {
    return new Response(JSON.stringify({
      ok: false, error: "위임 계약 표 만들기 실패", step,
      detail: String(err?.message || err).slice(0, 500),
      stack: String(err?.stack || "").slice(0, 1000),
    }), { status: 500, headers: H });
  }
}
