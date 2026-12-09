/**
 * 딥릴리프 «① 필요 자료» — 관리자 API (기준표 + AI 맞춤 + 사건별 진행표)
 *
 *   GET  ?caseId=N                         : 사건의 필요 자료 전체(구역별 행·안내·조건·분석 상태·요청서 정보·라벨)
 *   GET  ?catalog=1                        : 기준표 전체(관리 화면) + 고칠 수 있는지(canEdit = 최고 관리자)
 *   POST {action:'generate', caseId, profile:{roles, deathType, schoolType}} — 분석 시작(백그라운드)
 *   POST {action:'updateRow', id, patch}    — 상태·요청일·메모·확인 결과·해당 없음·글 고치기
 *   POST {action:'addRow', caseId, row}     — 직접 추가
 *   POST {action:'deleteRow', id}           — AI 추가·직접 추가만(기준표 항목은 «해당 없음»으로)
 *   POST {action:'toDeadline', id}          — ⑤ 기한 탭에 등록
 *   POST {action:'catalogSave', item}       — 기준표 추가·고치기(최고 관리자)
 *   POST {action:'catalogActive', id, active} — 기준표 항목 끄기·켜기(최고 관리자)
 *   POST {action:'catalogSeed'}             — 빠진 기본 항목만 다시 넣기(최고 관리자)
 *
 * 권한: requireAdmin + PATH_FEATURE(딥릴리프 = martyrdom_external_review, 통합 CMS 메뉴와 같은 키)
 * 단일 출처: lib/martyrdom-evidence.ts · lib/martyrdom-evidence-catalog.ts
 */
import type { Context } from "@netlify/functions";
import { jsonKST } from "../../lib/kst";
import { db } from "../../db";
import { sql } from "drizzle-orm";
import { requireAdmin, guardFailed } from "../../lib/admin-guard";
import { logAdminAction } from "../../lib/audit";
import * as E from "../../lib/martyrdom-evidence";

export const config = { path: "/api/admin-martyrdom-evidence" };

const H = { "Content-Type": "application/json; charset=utf-8" };
const ok = (data: any, message?: string) => new Response(jsonKST({ ok: true, message, data }), { status: 200, headers: H });
const bad = (msg: string, status = 400, extra: any = {}) => new Response(jsonKST({ ok: false, error: msg, ...extra }), { status, headers: H });
function jsonError(step: string, err: any) {
  if (E.isMissingEvidenceTable(err)) return bad(E.NEEDS_MIGRATION_MSG, 200, { needsMigration: true, step });
  return new Response(jsonKST({
    ok: false, error: "필요 자료 처리 실패", step,
    detail: String(err?.message || err).slice(0, 500),
    stack: String(err?.stack || "").slice(0, 1000),
  }), { status: 500, headers: H });
}

/** 행이 속한 사건이 있는지(지운 사건의 행을 건드리지 않게) */
async function rowCaseId(id: number): Promise<number | null> {
  const r = E.rowsOf(await db.execute(sql`SELECT case_id FROM martyrdom_case_evidence WHERE id = ${id} LIMIT 1`))[0];
  return r ? Number(r.case_id) : null;
}

export default async (req: Request, _ctx: Context) => {
  let step = "auth";
  try {
    const auth = await requireAdmin(req);
    if (guardFailed(auth)) return auth.res;
    const { admin, member } = auth.ctx;
    const memberId = Number(member.id) || null;
    const isSuper = member.role === "super_admin";
    const url = new URL(req.url);

    if (req.method === "GET") {
      if (url.searchParams.get("catalog") === "1") {
        step = "catalog_list";
        const items = await E.loadCatalog(false);
        return ok({ items: items.map(E.catalogOut), canEdit: isSuper, labels: E.labelsOut() });
      }
      step = "plan";
      const caseId = Number(url.searchParams.get("caseId") || 0);
      if (!caseId) return bad("caseId가 필요합니다");
      const plan = await E.getEvidencePlan(caseId);
      if (!plan) return bad("사건을 찾을 수 없습니다", 404);
      return ok({ ...plan, canEditCatalog: isSuper });
    }

    if (req.method !== "POST") return bad("GET·POST만 허용", 405);
    step = "body";
    let body: any = {};
    try { body = await req.json(); } catch { return bad("요청 본문을 읽지 못했습니다"); }
    const action = String(body?.action || "");
    const actor = member.name || String(admin.uid);

    if (action === "generate") {
      step = "generate";
      const caseId = Number(body.caseId || 0);
      if (!caseId) return bad("caseId가 필요합니다");
      const exists = E.rowsOf(await db.execute(sql`SELECT id FROM martyrdom_cases WHERE id = ${caseId} LIMIT 1`))[0];
      if (!exists) return bad("사건을 찾을 수 없습니다", 404);
      const profile = E.normalizeProfile(body.profile || {});
      if (!profile.deathType) return bad("사망 유형을 골라 주세요");
      if (!profile.schoolType) return bad("학교 구분을 골라 주세요");
      const { outputId, reused } = await E.startEvidenceGeneration(caseId, profile);
      const bg = reused ? { bgStatus: 0 } : await E.triggerEvidenceBackground(caseId, outputId);
      void logAdminAction(req, admin.uid, actor, "martyrdom_evidence_generate", { target: String(caseId), detail: { profile, outputId, reused } });
      return ok({ queued: true, outputId, reused, bgStatus: bg.bgStatus, bgError: (bg as any).bgError || undefined },
        reused ? "이미 분석 중입니다 — 잠시 뒤 표시됩니다" : "필요 자료 분석을 시작했습니다");
    }

    if (action === "updateRow") {
      step = "update_row";
      const id = Number(body.id || 0);
      if (!id) return bad("id가 필요합니다");
      if (!(await rowCaseId(id))) return bad("항목을 찾을 수 없습니다", 404);
      const r = await E.updateRow(id, body.patch || {}, memberId);
      if (!r.ok) return bad(r.error || "저장하지 못했습니다");
      const row = await E.loadRow(id);
      return ok({ id, status: row?.status, applicable: row?.applicable !== false, edited: !!row?.edited_at });
    }

    if (action === "addRow") {
      step = "add_row";
      const caseId = Number(body.caseId || 0);
      if (!caseId) return bad("caseId가 필요합니다");
      const exists = E.rowsOf(await db.execute(sql`SELECT id FROM martyrdom_cases WHERE id = ${caseId} LIMIT 1`))[0];
      if (!exists) return bad("사건을 찾을 수 없습니다", 404);
      const r = await E.addRow(caseId, body.row || {}, memberId);
      if (!r.ok) return bad(r.error || "추가하지 못했습니다");
      void logAdminAction(req, admin.uid, actor, "martyrdom_evidence_add", { target: String(caseId), detail: { id: r.id } });
      return ok({ id: r.id }, "항목을 추가했습니다");
    }

    if (action === "deleteRow") {
      step = "delete_row";
      const id = Number(body.id || 0);
      if (!id) return bad("id가 필요합니다");
      const r = await E.deleteRow(id);
      if (!r.ok) return bad(r.error || "지우지 못했습니다");
      return ok({ id }, "항목을 지웠습니다");
    }

    if (action === "toDeadline") {
      step = "to_deadline";
      const id = Number(body.id || 0);
      if (!id) return bad("id가 필요합니다");
      const r = await E.rowToDeadline(id, memberId);
      if (!r.ok) return bad(r.error || "기한에 등록하지 못했습니다");
      return ok({ deadlineId: r.id, existed: !!r.existed }, r.existed ? "이미 ⑤ 기한에 있습니다" : "⑤ 기한에 등록했습니다");
    }

    if (action === "catalogSave" || action === "catalogActive" || action === "catalogSeed") {
      /* 403이면 화면이 로그인 페이지로 보내 버리므로(apiFetch) 400으로 거절 사유만 알린다 */
      if (!isSuper) return bad("기준표는 최고 관리자만 고칠 수 있습니다", 400);
      if (action === "catalogSave") {
        step = "catalog_save";
        const r = await E.saveCatalogItem(body.item || {}, memberId);
        if (!r.ok) return bad(r.error || "저장하지 못했습니다");
        void logAdminAction(req, admin.uid, actor, "martyrdom_evidence_catalog_save", { target: String(r.id), detail: { code: body?.item?.code || "" } });
        return ok({ id: r.id }, "기준표를 저장했습니다");
      }
      if (action === "catalogActive") {
        step = "catalog_active";
        const id = Number(body.id || 0);
        if (!id) return bad("id가 필요합니다");
        await E.setCatalogActive(id, !!body.active, memberId);
        return ok({ id, active: !!body.active }, body.active ? "다시 켰습니다" : "껐습니다(다음 분석부터 빠집니다)");
      }
      step = "catalog_seed";
      const r = await E.seedCatalog();
      void logAdminAction(req, admin.uid, actor, "martyrdom_evidence_catalog_seed", { detail: r });
      return ok(r, r.inserted ? `기본 항목 ${r.inserted}개를 넣었습니다` : "빠진 기본 항목이 없습니다");
    }

    return bad("알 수 없는 요청입니다");
  } catch (err: any) {
    return jsonError(step, err);
  }
};
