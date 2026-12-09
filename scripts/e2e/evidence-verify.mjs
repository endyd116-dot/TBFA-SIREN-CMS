// evidence-verify.mjs — 딥릴리프 «① 필요 자료» 라이브 눈검증 (AI 분석은 돌리지 않음 · 스크린샷 ./shots/ev-*.png)
// 사용: ADMIN_ID=... ADMIN_PW=... node scripts/e2e/evidence-verify.mjs
// 흐름: ① 로그인(최고 관리자여야 함 — 점검용 사건을 지울 수 있어야 하므로) → 기준표(150개 이상·핵심 코드·조건)
//       ② [점검용] 사건 만들기(직위 «특수학급 담임») → 필요 자료: 분석 전·직무 짐작(담임·특수, 교과 아님)·안내 칸
//       ③ 직접 추가(학교·먼저 할 일) → 상태 «요청함»+요청일 → 메모 → 제목 고침(«고침» 표시) → 기한 → ⑤ 기한 등록(두 번째는 «이미 있음»)
//          → 잘못된 상태 거절 → 분석 조건 빠짐 거절 → 직접 추가 행 지우기
//       ④ 관리자 화면(헤드리스 크롬) «① 필요 자료» 탭·칸·행·고치기 창·조건 창·기준표 창
//       ⑤ 사건 삭제(필요 자료 행·기한까지 함께 지워짐) → 404
// 남는 것: 없음 — AI 분석·문자 발송 없음, 사건을 지우면 행·기한도 같이 지워진다(외래키 CASCADE).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BASE = 'https://tbfa.co.kr';
const ID = process.env.ADMIN_ID, PW = process.env.ADMIN_PW;
if (!ID || !PW) { console.error('ADMIN_ID / ADMIN_PW 환경변수 필요'); process.exit(2); }
const OUT = path.join(process.cwd(), 'shots'); fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const results = [];
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail: detail == null ? '' : String(detail) }); log(ok ? '✅' : '❌', name, detail == null ? '' : detail); }
const unwrap = (j) => (j && j.data && j.data.data) || (j && j.data) || j || {};

const RUN = Date.now().toString(36);
const MARK = `[점검용 ${RUN}]`;
const state = { run: RUN, startedAt: new Date().toISOString(), caseId: 0, deleted: false };

/* ───────── API (쿠키 보관) ───────── */
const jar = new Map();
const cookieHeader = () => [...jar.entries()].map(([k, v]) => k + '=' + v).join('; ');
function absorb(res) { const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []; for (const c of sc) { const kv = c.split(';')[0]; const i = kv.indexOf('='); if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); } }
async function api(method, p, body) {
  const res = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookieHeader() }, body: body ? JSON.stringify(body) : undefined });
  absorb(res); const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && data.ok !== false, data };
}
const ev = (body) => api('POST', '/api/admin-martyrdom-evidence', body);

/* ───────── 헤드리스 크롬 (CDP) ───────── */
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = [];
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } else if (m.method) { for (const h of this.handlers) h(m); } };
  }
  send(method, params = {}) { const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  on(fn) { this.handlers.push(fn); }
}
let cdp = null, chrome = null;
const pageErrors = [];
async function launch() {
  const port = 9347; const profile = path.join(process.cwd(), 'chrome-profile-ev');
  chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch { /* 대기 */ } await sleep(250); }
  let r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }); if (!r.ok) r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`);
  const ws = new WebSocket((await r.json()).webSocketDebuggerUrl); await new Promise((res) => { ws.onopen = res; });
  cdp = new CDP(ws);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Network.enable');
  await cdp.send('Network.clearBrowserCookies');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  cdp.on((m) => {
    if (m.method === 'Page.javascriptDialogOpening') cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; pageErrors.push(((d.exception && d.exception.description) || d.text || '').split('\n')[0].slice(0, 160)); }
  });
  for (const [name, value] of jar) await cdp.send('Network.setCookie', { name, value, domain: 'tbfa.co.kr', path: '/', secure: true, httpOnly: true });
}
async function evalJs(expr) { const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; }
async function waitFor(expr, ms = 20000, label = expr) { const t0 = Date.now(); while (Date.now() - t0 < ms) { let v = null; try { v = await evalJs(expr); } catch { /* 재시도 */ } if (v) return v; await sleep(300); } throw new Error('대기 시간 초과: ' + label); }
async function shot(name) { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, name); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); log('  📷', name); return f; }

async function main() {
  /* ① 로그인·기준표 */
  const login = await api('POST', '/api/admin/login', { id: ID, password: PW });
  check('관리자 로그인', login.ok, login.ok ? '' : ((login.data && login.data.error) || login.status));
  if (!login.ok) return;
  const me = await api('GET', '/api/admin/me');
  const meData = unwrap(me.data); const role = (meData.admin && meData.admin.role) || meData.role;
  check('최고 관리자 계정(점검용 사건을 지울 수 있음)', role === 'super_admin', role);
  if (role !== 'super_admin') return;

  const cat = await api('GET', '/api/admin-martyrdom-evidence?catalog=1');
  const items = unwrap(cat.data).items || [];
  check('기준표 불러오기 — 150개 이상', cat.ok && items.length >= 150, `${items.length}개${cat.ok ? '' : ' · ' + (cat.data.error || cat.status)}`);
  if (!cat.ok) return;
  const codes = new Set(items.map((i) => i.code));
  const must = ['F-PRESERVE', 'S-CCTV', 'S-NEIS-ATTEND', 'S-DEATH-INQUIRY-FORM', 'O-SHARE-DOCS', 'Y-CLAIM-FORM', 'Y-FAMILY-PROOF', 'Q-LEAVE-TYPE', 'G-SUICIDE-RULE'];
  check('기준표 핵심 코드(보존 요청·CCTV·복무·사망 경위조사서·청구서·쟁점·자해 기준)', must.every((c) => codes.has(c)), must.filter((c) => !codes.has(c)).join(',') || '모두 있음');
  const health = items.filter((i) => (i.roles || []).includes('health')).length;
  const special = items.filter((i) => (i.roles || []).includes('special')).length;
  check('직무별 항목(보건·특수)이 따로 있음', health >= 4 && special >= 4, `보건 ${health} · 특수 ${special}`);
  check('기준표 고치기 권한(최고 관리자)', unwrap(cat.data).canEdit === true);

  /* ② 점검용 사건 */
  const mk = await api('POST', '/api/admin-martyrdom-cases', { title: `${MARK} 필요 자료 점검`, deceasedName: '점검용', schoolName: `${MARK} 학교`, position: '특수학급 담임', deceasedAt: '2026-11-20', caseKind: 'active' });
  state.caseId = Number(unwrap(mk.data).id || (mk.data && mk.data.id) || 0);
  check('[점검용] 사건 만들기', mk.ok && state.caseId > 0, state.caseId || (mk.data.error || mk.status));
  if (!state.caseId) return;

  let plan = await api('GET', `/api/admin-martyrdom-evidence?caseId=${state.caseId}`);
  let pd = unwrap(plan.data);
  check('필요 자료 불러오기(표 준비됨)', plan.ok && !plan.data.needsMigration, plan.ok ? '' : (plan.data.error || plan.status));
  if (!plan.ok) return;
  check('분석 전 상태 — 행 0개 · 분석 기록 없음', (pd.rows || []).length === 0 && pd.plan && pd.plan.status === 'none', `${(pd.rows || []).length}개 · ${pd.plan && pd.plan.status}`);
  const dr = pd.detectedRoles || [];
  check('직무 짐작 «특수학급 담임» → 담임·특수(교과 아님)', dr.includes('homeroom') && dr.includes('special') && !dr.includes('subject'), dr.join(','));
  check('안내 칸이 조건에 맞게 채워짐(5개 이상)', (pd.guide || []).length >= 5, (pd.guide || []).map((g) => g.title).join(' / '));
  check('라벨(구역 6칸)이 서버에서 옴', pd.labels && Object.keys(pd.labels.sections || {}).length === 6);

  /* ③ 직접 추가·고치기·기한 */
  const add1 = await ev({ action: 'addRow', caseId: state.caseId, row: { section: 'school', title: `${MARK} 학교 자료`, detail: '2026년 3월~11월', channel: 'online', urgency: 'now', importance: 'required', proves: '점검', howTo: '점검' } });
  const rowId = Number(unwrap(add1.data).id || 0);
  check('직접 추가(학교)', add1.ok && rowId > 0, rowId || (add1.data.error || add1.status));
  const add2 = await ev({ action: 'addRow', caseId: state.caseId, row: { section: 'first', title: `${MARK} 먼저 할 일`, actor: '협의회 → 학교', howTo: '점검', whyNow: '점검' } });
  const firstId = Number(unwrap(add2.data).id || 0);
  check('직접 추가(먼저 할 일)', add2.ok && firstId > 0, firstId || (add2.data.error || add2.status));
  if (!rowId) return;

  const u1 = await ev({ action: 'updateRow', id: rowId, patch: { status: 'requested', requestedAt: '2026-12-09' } });
  check('상태 «요청함» + 요청일', u1.ok && unwrap(u1.data).status === 'requested', u1.ok ? '' : (u1.data.error || u1.status));
  const u2 = await ev({ action: 'updateRow', id: rowId, patch: { memo: '점검 메모' } });
  check('메모 저장', u2.ok, u2.ok ? '' : (u2.data.error || u2.status));
  const u3 = await ev({ action: 'updateRow', id: rowId, patch: { title: `${MARK} 학교 자료(고침)`, dueDate: '2026-12-31' } });
  check('제목·기한 고치기', u3.ok, u3.ok ? '' : (u3.data.error || u3.status));
  const bad = await ev({ action: 'updateRow', id: rowId, patch: { status: 'todo' } });
  check('학교 칸에 맞지 않는 상태는 거절', !bad.ok && bad.status === 400, bad.data.error || bad.status);
  const dl1 = await ev({ action: 'toDeadline', id: rowId });
  check('⑤ 기한 등록', dl1.ok && unwrap(dl1.data).deadlineId > 0, dl1.ok ? dl1.data.message : (dl1.data.error || dl1.status));
  const dl2 = await ev({ action: 'toDeadline', id: rowId });
  check('같은 기한 두 번 등록은 «이미 있음»', dl2.ok && unwrap(dl2.data).existed === true, dl2.data.message || '');
  const dls = await api('GET', `/api/admin-martyrdom-deadlines?caseId=${state.caseId}`);
  const dlList = (dls.data && (dls.data.deadlines || (dls.data.data && dls.data.data.deadlines) || dls.data.items)) || [];
  check('⑤ 기한 탭에 들어감(1개)', dlList.filter((d) => String(d.label || '').includes(MARK)).length === 1, `${dlList.length}개`);
  const gen = await ev({ action: 'generate', caseId: state.caseId, profile: { roles: ['special'], schoolType: 'public' } });
  check('분석 조건(사망 유형) 빠지면 거절 — 분석 안 함', !gen.ok && gen.status === 400, gen.data.error || gen.status);

  plan = await api('GET', `/api/admin-martyrdom-evidence?caseId=${state.caseId}`);
  pd = unwrap(plan.data);
  const r1 = (pd.rows || []).find((r) => r.id === rowId) || {};
  check('다시 불러오면 저장값 그대로', r1.status === 'requested' && r1.requestedAt === '2026-12-09' && r1.memo === '점검 메모' && r1.dueDate === '2026-12-31' && /고침/.test(r1.title), JSON.stringify({ s: r1.status, req: r1.requestedAt, due: r1.dueDate, memo: r1.memo }));
  check('먼저 할 일 행의 기본 상태 «시작 전»(todo)', ((pd.rows || []).find((r) => r.id === firstId) || {}).status === 'todo');

  /* ④ 화면 */
  await launch();
  await cdp.send('Page.navigate', { url: `${BASE}/admin-martyrdom.html` });
  await waitFor('typeof selectCase === "function" && typeof loadEvidence === "function"', 30000, '딥릴리프 화면 준비');
  /* 처음 화면(사건 목록·현황 대시보드)이 다 그려진 뒤에 사건을 고른다 — 사람이 누르는 순서와 같게 */
  await waitFor('!!document.querySelector(".case-item") && !document.querySelector("#detailPane .list-loading")', 30000, '처음 화면(목록·현황)');
  await evalJs(`selectCase(${state.caseId})`);
  await waitFor('!!document.getElementById("tab-evidence")', 20000, '사건 화면');
  const tabLabel = await evalJs('document.getElementById("tab-evidence").textContent.trim()');
  check('탭 이름 «① 필요 자료»(골든타임 자리)', tabLabel === '① 필요 자료', tabLabel);
  await evalJs('switchTab("tab-evidence")');
  await waitFor('!!(evData && evData.rows) && document.querySelectorAll(".ev-subtab").length === 6', 20000, '필요 자료 탭');
  await evalJs('evSetSub("school")');
  await sleep(300);
  const rowShown = await evalJs(`!!document.getElementById("evrow-${rowId}") && document.getElementById("evrow-${rowId}").textContent.includes("고침")`);
  check('학교 칸에 행·«요청함»·메모가 보임', rowShown && await evalJs(`document.querySelector("#evrow-${rowId} select").value === "requested" && document.querySelector("#evrow-${rowId} .ev-memo").textContent.includes("점검 메모")`));
  await shot('ev-1-school.png');
  await evalJs(`evToggle(${rowId})`);
  await sleep(200);
  check('[자세히] 펼치면 입증·방법·고치기·기한 등록 단추', await evalJs(`(() => { const t = document.getElementById("evrow-${rowId}").textContent; return t.includes("무엇을 입증하나") && t.includes("고치기") && t.includes("기한에 등록"); })()`));
  await evalJs(`evOpenRowForm(${rowId})`);
  await waitFor('document.getElementById("evOverlay") && document.getElementById("evOverlay").style.display === "flex" && !!document.getElementById("evf_title")', 5000, '고치기 창');
  check('고치기 창에 저장값', await evalJs(`document.getElementById("evf_title").value.includes("고침") && document.getElementById("evf_detail").value === "2026년 3월~11월"`));
  await shot('ev-2-edit.png');
  await evalJs('evCloseModal()');
  await evalJs('evOpenProfile()');
  await waitFor('!!document.getElementById("evp_death")', 5000, '조건 창');
  const checkedRoles = await evalJs('Array.from(document.querySelectorAll(".evp_role:checked")).map(x => x.value).join(",")');
  check('조건 창 — 짐작한 직무가 미리 골라짐', checkedRoles.includes('homeroom') && checkedRoles.includes('special'), checkedRoles);
  await shot('ev-3-profile.png');
  await evalJs('evCloseModal()');
  await evalJs('evOpenCatalog()');
  await waitFor('document.querySelectorAll("#evCatBody tr").length > 100', 15000, '기준표 창');
  check('기준표 창 — 150개 이상 줄', (await evalJs('document.querySelectorAll("#evCatBody tr").length')) >= 150);
  await evalJs('evCatFilter.q = "CCTV"; evRenderCatalogRows()');
  await sleep(200);
  const cctv = await evalJs('document.querySelectorAll("#evCatBody tr").length');
  check('기준표 찾기 «CCTV»', cctv >= 1 && cctv <= 10, `${cctv}줄`);
  await shot('ev-4-catalog.png');
  await evalJs('evCatFilter.q = ""; evCloseModal()');
  await evalJs('evSetSub("guide")');
  await sleep(200);
  check('안내 칸 카드', (await evalJs('document.querySelectorAll(".ev-guide-card").length')) >= 5);
  check('화면 오류 없음', pageErrors.length === 0, pageErrors.join(' | '));

  /* 직접 추가 행 지우기 */
  const del = await ev({ action: 'deleteRow', id: firstId });
  check('직접 추가 행 지우기', del.ok, del.ok ? '' : (del.data.error || del.status));
}

try {
  await main();
} catch (e) {
  check('점검 진행', false, e.stack || e.message);
} finally {
  /* ⑤ 정리 — 점검용 사건 삭제(필요 자료 행·기한은 함께 지워짐) */
  if (state.caseId) {
    const del = await api('DELETE', `/api/admin-martyrdom-cases?id=${state.caseId}`).catch((e) => ({ ok: false, data: { error: e.message } }));
    const after = await api('GET', `/api/admin-martyrdom-evidence?caseId=${state.caseId}`).catch(() => ({ status: 0 }));
    state.deleted = del.ok && after.status === 404;
    check('[점검용] 사건 삭제 → 필요 자료도 사라짐(404)', state.deleted, del.ok ? `조회 ${after.status}` : (del.data.error || del.status));
  }
  try { if (chrome) chrome.kill(); } catch { /* 이미 닫힘 */ }
  const pass = results.filter((r) => r.ok).length;
  fs.writeFileSync(path.join(OUT, 'ev-result.json'), JSON.stringify({ ...state, finishedAt: new Date().toISOString(), pass, total: results.length, results }, null, 2));
  log(`결과: ${pass}/${results.length} 통과${state.caseId && !state.deleted ? ` · ⚠️ 점검용 사건 #${state.caseId} 남음 — 딥릴리프에서 지우세요` : ''}`);
  process.exit(pass === results.length ? 0 : 1);
}
