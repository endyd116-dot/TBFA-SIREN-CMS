/**
 * 1회용 마이그레이션 — 딥릴리프 «① 필요 자료»(기준표 + 사건별 진행표) 표 2개 + 사건 칸 2개 + 기준표 기본 항목
 *   GET  /api/migrate-martyrdom-evidence        : 진단(인증 불필요) — 표·칸이 있는지만 알려 줌
 *   GET  /api/migrate-martyrdom-evidence?run=1  : 관리자 로그인 후 실제 실행(멱등 — 여러 번 눌러도 안전)
 * 호출 성공 확인 뒤 이 파일은 삭제한다(CLAUDE.md §6.8).
 */
import type { Context } from "@netlify/functions";
import { db } from "../../db";
import { sql } from "drizzle-orm";
import { requireAdmin, guardFailed } from "../../lib/admin-guard";
import { seedCatalog } from "../../lib/martyrdom-evidence";

export const config = { path: "/api/migrate-martyrdom-evidence" };

const H = { "Content-Type": "application/json; charset=utf-8" };
const rowsOf = (r: any) => ((r as any)?.rows ?? r ?? []) as any[];

async function state() {
  const t1 = rowsOf(await db.execute(sql`SELECT to_regclass('public.martyrdom_evidence_catalog') AS reg`))[0]?.reg;
  const t2 = rowsOf(await db.execute(sql`SELECT to_regclass('public.martyrdom_case_evidence') AS reg`))[0]?.reg;
  const cols = rowsOf(await db.execute(sql`
    SELECT column_name FROM information_schema.columns
     WHERE table_name = 'martyrdom_cases' AND column_name IN ('school_type','death_type')`)).map((r: any) => r.column_name);
  let catalogRows = 0;
  if (t1) catalogRows = Number(rowsOf(await db.execute(sql`SELECT COUNT(*)::int AS n FROM martyrdom_evidence_catalog`))[0]?.n || 0);
  return {
    tables: { martyrdom_evidence_catalog: !!t1, martyrdom_case_evidence: !!t2 },
    columns: { school_type: cols.includes("school_type"), death_type: cols.includes("death_type") },
    catalogRows,
  };
}

export default async function handler(req: Request, _ctx: Context) {
  let step = "start";
  try {
    const url = new URL(req.url);
    if (url.searchParams.get("run") !== "1") {
      step = "diagnose";
      const s = await state();
      const ready = s.tables.martyrdom_evidence_catalog && s.tables.martyrdom_case_evidence && s.columns.school_type && s.columns.death_type && s.catalogRows > 0;
      return new Response(JSON.stringify({ ok: true, mode: "diagnose", ...s, ready }), { headers: H });
    }

    step = "auth";
    const auth = await requireAdmin(req);
    if (guardFailed(auth)) return auth.res;

    step = "catalog";
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS martyrdom_evidence_catalog (
        id SERIAL PRIMARY KEY,
        code VARCHAR(40) NOT NULL UNIQUE,
        section VARCHAR(10) NOT NULL,
        title VARCHAR(300) NOT NULL,
        detail TEXT,
        channel VARCHAR(8),
        urgency VARCHAR(8),
        importance VARCHAR(10),
        proves TEXT,
        how_to TEXT,
        legal_ref VARCHAR(300),
        actor VARCHAR(200),
        why_now TEXT,
        refs JSONB NOT NULL DEFAULT '[]'::jsonb,
        roles JSONB NOT NULL DEFAULT '[]'::jsonb,
        death_types JSONB NOT NULL DEFAULT '[]'::jsonb,
        school_types JSONB NOT NULL DEFAULT '[]'::jsonb,
        deadline_days INTEGER,
        lookback_days INTEGER,
        sort_order INTEGER NOT NULL DEFAULT 0,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        origin VARCHAR(10) NOT NULL DEFAULT 'seed',
        updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS martyrdom_evidence_catalog_section_idx ON martyrdom_evidence_catalog (section, active)`);

    step = "case_evidence";
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS martyrdom_case_evidence (
        id SERIAL PRIMARY KEY,
        case_id INTEGER NOT NULL REFERENCES martyrdom_cases(id) ON DELETE CASCADE,
        section VARCHAR(10) NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        catalog_code VARCHAR(40),
        origin VARCHAR(10) NOT NULL DEFAULT 'catalog',
        title VARCHAR(300) NOT NULL,
        detail TEXT,
        channel VARCHAR(8),
        urgency VARCHAR(8),
        importance VARCHAR(10),
        proves TEXT,
        how_to TEXT,
        legal_ref VARCHAR(300),
        actor VARCHAR(200),
        why_now TEXT,
        case_note TEXT,
        refs JSONB NOT NULL DEFAULT '[]'::jsonb,
        applicable BOOLEAN NOT NULL DEFAULT TRUE,
        applicable_manual BOOLEAN NOT NULL DEFAULT FALSE,
        status VARCHAR(12) NOT NULL DEFAULT 'none',
        requested_at DATE,
        due_date DATE,
        answer TEXT,
        memo TEXT,
        doc_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        edited_at TIMESTAMPTZ,
        updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS martyrdom_case_evidence_case_idx ON martyrdom_case_evidence (case_id, section, seq)`);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS martyrdom_case_evidence_code_uq ON martyrdom_case_evidence (case_id, catalog_code) WHERE catalog_code IS NOT NULL`);

    step = "case_columns";
    await db.execute(sql`ALTER TABLE martyrdom_cases ADD COLUMN IF NOT EXISTS school_type VARCHAR(10)`);
    await db.execute(sql`ALTER TABLE martyrdom_cases ADD COLUMN IF NOT EXISTS death_type VARCHAR(12)`);

    step = "seed";
    const seeded = await seedCatalog();

    step = "verify";
    const s = await state();
    const ready = s.tables.martyrdom_evidence_catalog && s.tables.martyrdom_case_evidence && s.columns.school_type && s.columns.death_type && s.catalogRows > 0;
    return new Response(JSON.stringify({
      ok: true, mode: "run", ...s, seededNow: seeded.inserted, ready,
      message: ready
        ? `필요 자료 표 준비 완료 — 기준표 ${s.catalogRows}개. 이제 딥릴리프 사건 화면의 «① 필요 자료» 탭에서 [필요 자료 분석]을 누르세요.`
        : "일부가 만들어지지 않았습니다. 이 화면을 개발 담당에게 보내 주세요.",
    }), { headers: H });
  } catch (err: any) {
    return new Response(JSON.stringify({
      ok: false, step, error: "필요 자료 표 만들기 실패",
      detail: String(err?.message || err).slice(0, 500), stack: String(err?.stack || "").slice(0, 1000),
    }), { status: 500, headers: H });
  }
}
