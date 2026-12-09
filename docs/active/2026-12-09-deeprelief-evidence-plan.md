# 딥릴리프 «① 필요 자료» — 기준표 + AI 맞춤 + 사건별 진행표 (2026-12-09)

> 단독 세션 라운드(메인). 옛 «① 골든타임»(고정 목록 8~12개 + AI 순서 바꾸기)과 «③ 분석»의 «부족 자료»(AI 한 줄 나열)를
> 대체한다. 계기: Swain이 다른 AI로 정리한 구글 시트(먼저 할 일·학교·교육청·유족·확인할 쟁점·안내 / 온·오프라인 / 긴급도)와
> 비교해 «필요한 서류·중요 서류가 생략된다»고 지적. 시트 범례 기준 딥릴리프가 낸 건 63개 중 12개(그대로 2 + 범위 넓힘 10).

## §0 결정 (Swain, 2026-12-09)

| 질문 | 결정 |
|---|---|
| 만드는 방식 | **기준표 + AI 맞춤 + 진행표** — 협의회 기준표에서 조건 맞는 항목을 빠짐없이 뽑고, AI는 구체화·추가만. 새 표 2개 + 사건 칸 2개 |
| 화면 위치 | **① 골든타임 자리에 통합** — 탭 이름 «① 필요 자료», 안을 먼저 할 일·학교·교육청·유족·확인할 쟁점·안내 6칸. ③ 분석의 부족 자료는 [→ 필요 자료로] |
| 내보내기 | **엑셀 + 자료 요청서 초안** — 전체(내부용)·학교용·교육청용(입증 취지·이 사건에서·메모 빠짐) + «자료 보존 및 제공 요청서»(위임장 첨부용, 새 창에서 고쳐 인쇄·PDF) |

Claude 판단(설계도는 참고): 시트의 사건 고유 내용(녹음·날짜·특정 갈등)은 기준표에 넣지 않고 AI 맞춤이 사건별로 채운다. 학교에 보낼 «범위·기간»(중립 문구)과 내부용 «이 사건에서»를 칸으로 나눴다(학교·관리자가 이해 상충일 수 있음). 기준표 제목도 학교로 그대로 나가도 되는 표현만 쓴다.

## §1 DB (마이그 `migrate-martyrdom-evidence` — 표 2개 + 칸 2개 + 기준표 기본 항목 160개)

- `martyrdom_evidence_catalog` 기준표: code(고유)·section(first|school|office|family|issue|guide)·title·detail·channel(online|offline|both)·urgency(now|weeks2|claim)·importance(required|key|support)·proves·how_to·legal_ref·actor·why_now·refs(jsonb, 쟁점→자료 코드)·roles/death_types/school_types(jsonb, 비면 전체)·deadline_days·lookback_days·sort_order·active·origin(seed|admin)
- `martyrdom_case_evidence` 사건별 행: case_id(FK cascade)·section·seq(구역 안 번호, 한 번 정하면 유지)·catalog_code·origin(catalog|ai|manual)·위 글 칸 + case_note(내부용)·refs(행 id)·applicable(+applicable_manual)·status·requested_at·due_date·answer·memo·doc_ids·edited_at. 고유: (case_id, catalog_code) where not null
- `martyrdom_cases.school_type`(public|national|private)·`death_type`(suicide|disease|accident|other)
- 직무는 칸을 만들지 않고 직위 글자에서 짐작(detectRoles) → 분석 창에서 고친 값은 분석 기록(ai_outputs evidence_plan)의 profile에 남김
- 모듈은 raw SQL 접근. schema.ts 정의는 마이그 적용 확인 뒤 기록(§6.7)

## §2 API `/api/admin-martyrdom-evidence` (PATH_FEATURE martyrdom_external_review)

- GET `?caseId` → `{ case, profile, detectedRoles, guessedDeathType, plan:{status none|processing|ready|failed|stale, summary, aiOk, counts}, rows[], guide[], docs[], letter:{org, mandate}, labels, canEditCatalog }`
- GET `?catalog=1` → `{ items[], canEdit, labels }`
- POST action: generate(profile 필수: deathType·schoolType) · updateRow · addRow · deleteRow(AI·직접 추가만) · toDeadline(⑤ 기한) · catalogSave/catalogActive/catalogSeed(최고 관리자, 거절은 400 — 403이면 화면이 로그인으로 튕김)
- 분석: ai_outputs(evidence_plan) processing 행 → `admin-martyrdom-generate-background` type `evidence` → `buildEvidencePlan`
  - 다시 분석해도 상태·요청일·메모·확인 결과·«해당 없음»·직접 고친 글은 보존. 손대지 않은 AI 추가분만 새로 만듦. 조건이 바뀌어 빠진 기준 항목은 손대지 않은 것만 지움
  - AI 실패 시에도 기준표 항목은 그대로 채움(aiOk:false 안내)
  - 기한 = 사망일 − lookback + deadline (CCTV: 7일 전부터 30일 → 사망 23일 뒤)

## §3 화면 (`admin-martyrdom.js` 끝 «① 필요 자료» 블록 · `admin-martyrdom.html` CSS · ?v=20261209-evidence)

조건 줄(직무·사망 유형·학교 구분) → 분석 상태·AI 요약 → 도구(엑셀 3종·요청서 2종·항목 추가·기준표 관리) → 6칸 → 표(번호·자료[범위·이 사건에서·올린 자료]·구분·긴급도·상태·요청일·기한(D-day)·메모, [자세히]에 입증·방법·근거·고치기·기한 등록·해당 없음·지우기). 쟁점은 답이 있는 자료를 «학교 7»처럼 눌러 이동.

## §4 검증

- 기준표 자동 점검(구조·코드 중복·쟁점 연결·조건별 개수): 160개 오류 0. 보건·극단적 선택·공립 108개(먼저 12·학교 32·교육청 18·유족 26·쟁점 12·안내 8) — 시트 85개 전부 포함 + 공단 공식 청구 서류(사망 경위조사서·유족 증명서·대표자 선정서·최초 내원 의무기록) 추가
- 라이브: `scripts/e2e/evidence-verify.mjs` (점검용 사건을 만들고 고치기·추가·삭제·기한 등록·화면 확인 뒤 사건째 지움 — AI 분석은 운영자 알림이 남아 돌리지 않음) → **35/35**(2026-12-09)
- 실사건 1건 분석(2026-12-09): 97초·105개(기준표 100·AI 추가 5)·AI 맞춤 88·시트 대조 83/83. 결과를 보고 AI 지시 보강 3가지:
  ① 지워지는 자료(CCTV 등)는 아직 남아 있을 기간을 먼저 적기(옛 사건 날짜로 바꿔 버리던 문제) ② 기준 쟁점은 요지를 유지하고 날짜·사실만 구체화(«일반 질병휴직 vs 공무상 요양» 양자택일이 빠지던 문제) ③ 기준 항목과 같은 자료는 AI 추가로 만들지 않기
- 함께 고침: 딥릴리프 첫 화면에서 현황 대시보드가 늦게 도착하면 방금 고른 사건 화면을 덮어쓰던 경합(예전부터 있던 문제, 점검 중 발견)
- 법령 확인(원문): 공무원 재해보상법 시행령 제5조 제1항 1~3호(자해), 제5조 제2항 별표 2, 공단 순직유족급여 청구 서류(유족·소속기관), 심사청구 180일·90일. 미확인 숫자(과로 근무시간 기준·청구 기한 조문·사학연금·기간제 적용)는 «공단에 확인»으로만 씀

## §5 남은 일

- 기존 ③ 분석 «확보 액션» 패널은 그대로 둠(직접 할 일 관리). 정리 여부는 사용해 보고 결정
- AI 비서 도구(딥릴리프 필요 자료 조회)·메뉴얼 반영은 후속
