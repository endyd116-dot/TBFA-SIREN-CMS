// mandate-verify.mjs — 유가족 대리 위임 계약 라이브 눈검증 (문자는 보내지 않는다 · 스크린샷 ./shots/md-*.png)
// 사용: ADMIN_ID=... ADMIN_PW=... node scripts/e2e/mandate-verify.mjs [사건 id]
//   사건 id가 없으면 진행 중 사건 목록의 첫 사건을 쓴다.
// 흐름: ① 공개 쪽 — 서명 화면이 열리고, 엉터리 주소는 «주소 오류»(표 준비 안내가 아님 = 표가 있음)
//       ② 관리자 로그인 → 사건의 위임 계약 목록·기본값(고인·학교·사망일이 사건에서 채워짐)·양식 2종
//       ③ [점검용] 작성 중 계약 만들기 → 계약서·위임장 PDF 미리보기(서버가 한글 글꼴로 만드는지)
//          → 고치기(유족 2명·2년) → 같은 휴대전화 두 번은 막힘
//       ④ 관리자 화면(헤드리스 크롬) «위임 계약» 탭에 카드가 보이는지 · [고치기]·[+ 새 위임 계약] 창
//       ⑤ 삭제 → 목록에서 사라짐
// 남는 것: 없음 — 작성 중 계약은 삭제할 때 유족 칸·기록까지 함께 지운다. [보내기](문자 발송)는 하지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BASE = 'https://tbfa.co.kr';
const ID = process.env.ADMIN_ID, PW = process.env.ADMIN_PW;
if (!ID || !PW) { console.error('ADMIN_ID / ADMIN_PW 환경변수 필요'); process.exit(2); }
const ARG_CASE = Number(process.argv[2] || 0);
const OUT = path.join(process.cwd(), 'shots'); fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const results = [];
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail: detail == null ? '' : String(detail) }); log(ok ? '✅' : '❌', name, detail == null ? '' : detail); }
const unwrap = (j) => (j && j.data && j.data.data) || (j && j.data) || j || {};

const RUN = Date.now().toString(36);
const MARK = `[점검용 ${RUN}]`;
const state = { run: RUN, startedAt: new Date().toISOString(), caseId: 0, mandateId: 0, deleted: false };

/* ───────── API (쿠키 보관) ───────── */
const jar = new Map();
const cookieHeader = () => [...jar.entries()].map(([k, v]) => k + '=' + v).join('; ');
function absorb(res) { const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []; for (const c of sc) { const kv = c.split(';')[0]; const i = kv.indexOf('='); if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); } }
async function api(method, p, body) {
  const res = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookieHeader() }, body: body ? JSON.stringify(body) : undefined });
  absorb(res); const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && data.ok !== false, data };
}
async function getPdf(id, kind) {
  const res = await fetch(`${BASE}/api/admin-martyrdom-mandates?id=${id}&pdf=${kind}`, { headers: { Cookie: cookieHeader() } });
  return { status: res.status, type: res.headers.get('content-type') || '', disp: res.headers.get('content-disposition') || '', buf: Buffer.from(await res.arrayBuffer()) };
}

/* ───────── 헤드리스 크롬 (CDP) ───────── */
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = [];
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } else if (m.method) { for (const h of this.handlers) h(m); } };
  }
  send(method, params = {}) { const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  on(fn) { this.handlers.push(fn); }
}
let cdp = null, chrome = null;
const pageErrors = [];
async function launch() {
  const port = 9345; const profile = path.join(process.cwd(), 'chrome-profile-md');
  chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch { /* 대기 */ } await sleep(250); }
  let r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }); if (!r.ok) r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`);
  const ws = new WebSocket((await r.json()).webSocketDebuggerUrl); await new Promise((res) => { ws.onopen = res; });
  cdp = new CDP(ws);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Network.enable');
  await cdp.send('Network.clearBrowserCookies');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
  cdp.on((m) => {
    if (m.method === 'Page.javascriptDialogOpening') cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails || {}; pageErrors.push(((d.exception && d.exception.description) || d.text || '').split('\n')[0].slice(0, 160)); }
  });
  for (const [name, value] of jar) await cdp.send('Network.setCookie', { name, value, domain: 'tbfa.co.kr', path: '/', secure: true, httpOnly: true });
}
async function evalJs(expr) { const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; }
async function waitFor(expr, ms = 20000, label = expr) { const t0 = Date.now(); while (Date.now() - t0 < ms) { let v = null; try { v = await evalJs(expr); } catch { /* 재시도 */ } if (v) return v; await sleep(300); } throw new Error('대기 시간 초과: ' + label); }
async function shot(name) { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, name); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); log('  📷', name); return f; }

function draftBody(extra = {}) {
  return {
    caseId: state.caseId,
    fields: { deceasedName: '점검용', schoolName: `${MARK} 학교`, position: '교사', deceasedAt: '2026-12-01', eduOffice: `${MARK} 대구광역시교육청`, staffName: '점검용', staffPhone: '010-0000-0000', periodMonths: 12 },
    signers: [{ name: '점검용', relationship: '배우자', phone: '010-0000-0000' }],
    ...extra,
  };
}

async function main() {
  /* ① 공개 쪽 */
  const page = await fetch(`${BASE}/mandate.html?_cb=${RUN}`);
  const html = await page.text();
  check('서명 화면 열림', page.status === 200 && /\/js\/mandate\.js\?v=/.test(html), `HTTP ${page.status}`);
  const bogus = 'x'.repeat(32);
  const pr = await fetch(`${BASE}/api/mandate?t=${bogus}`);
  const pj = await pr.json().catch(() => ({}));
  check('엉터리 주소 → 주소 오류 안내(표 준비됨)', pj.ok === false && !String(pj.error || '').includes('준비'), `HTTP ${pr.status} · ${pj.error || ''}`);

  /* ② 관리자 로그인 · 사건 */
  const login = await api('POST', '/api/admin/login', { id: ID, password: PW });
  check('관리자 로그인', login.ok, login.ok ? '' : ((login.data && login.data.error) || login.status));
  if (!login.ok) return;
  if (ARG_CASE) state.caseId = ARG_CASE;
  else {
    const cs = await api('GET', '/api/admin-martyrdom-cases?kind=active');
    const list = unwrap(cs).cases || cs.data.cases || [];
    state.caseId = Number(list[0] && list[0].id) || 0;
  }
  check('점검할 사건 고름', state.caseId > 0, `사건 #${state.caseId}`);
  if (!state.caseId) return;

  const l0 = await api('GET', `/api/admin-martyrdom-mandates?caseId=${state.caseId}`);
  const d0 = unwrap(l0);
  check('위임 계약 목록 불러옴', l0.ok && Array.isArray(d0.mandates), l0.ok ? `기존 ${d0.mandates.length}건` : (l0.data.error || l0.status));
  const df = d0.defaults || {};
  check('기본값이 사건에서 채워짐(고인·학교·사망일)', !!df.deceasedName && !!df.schoolName && /^\d{4}-\d{2}-\d{2}$/.test(df.deceasedAt || ''),
    `고인 ${df.deceasedName ? '있음' : '없음'} · 학교 ${df.schoolName || '없음'} · 사망일 ${df.deceasedAt ? '있음' : '없음'} · 담당자 ${df.staffName ? '있음' : '없음'}`);

  const tp = await api('GET', '/api/admin-martyrdom-mandates?templates=1');
  const td = unwrap(tp);
  const c = td.contract || {}, p = td.poa || {};
  check('양식 2종(계약서·위임장) 준비', tp.ok && String(c.body || '').includes('{{유족목록}}') && String(p.body || '').includes('{{위임인목록}}'),
    `계약서 ${c.version || '?'}판 ${String(c.body || '').length}자 · 위임장 ${p.version || '?'}판 ${String(p.body || '').length}자`);
  check('양식에 «변호사 검토» 문구 없음', !/변호사\s*검토|검토\s*예정|초안/.test(String(c.body || '') + String(p.body || '')));

  /* ③ 작성 중 계약 만들기 → PDF → 고치기 */
  const cr = await api('POST', '/api/admin-martyrdom-mandates', { action: 'create', ...draftBody() });
  const m1 = unwrap(cr);
  state.mandateId = Number(m1.id) || 0;
  check('[점검용] 작성 중 계약 만들기', cr.ok && state.mandateId > 0 && m1.status === 'draft', cr.ok ? `#${state.mandateId} · ${m1.statusLabel}` : (cr.data.error || cr.status));
  if (!state.mandateId) return;

  for (const kind of ['contract', 'poa']) {
    const t0 = Date.now();
    const pdf = await getPdf(state.mandateId, kind);
    const isPdf = pdf.buf.slice(0, 5).toString() === '%PDF-';
    const f = path.join(OUT, `md-${kind}.pdf`); fs.writeFileSync(f, pdf.buf);
    check(`${kind === 'poa' ? '위임장' : '계약서'} PDF 미리보기`, pdf.status === 200 && /application\/pdf/.test(pdf.type) && isPdf && pdf.buf.length > 20000,
      `HTTP ${pdf.status} · ${Math.round(pdf.buf.length / 1024)}KB · ${Date.now() - t0}ms · ${isPdf ? 'PDF' : pdf.buf.slice(0, 120).toString()}`);
  }

  const upd = await api('POST', '/api/admin-martyrdom-mandates', {
    action: 'update', id: state.mandateId,
    ...draftBody({ signers: [{ name: '점검용', relationship: '배우자', phone: '010-0000-0000' }, { name: '점검용둘', relationship: '자녀', phone: '010-0000-0001' }] }),
    fields: { ...draftBody().fields, periodMonths: 24 },
  });
  const m2 = unwrap(upd);
  check('고치기(유족 2명·기간 2년)', upd.ok && (m2.signers || []).length === 2 && m2.signers[1].role === 'co' && Number(m2.fields && m2.fields.periodMonths) === 24,
    upd.ok ? `${(m2.signers || []).map((s) => s.roleLabel).join(' / ')}` : (upd.data.error || upd.status));
  const dup = await api('POST', '/api/admin-martyrdom-mandates', {
    action: 'update', id: state.mandateId,
    ...draftBody({ signers: [{ name: '점검용', relationship: '배우자', phone: '010-0000-0000' }, { name: '점검용둘', relationship: '자녀', phone: '010-0000-0000' }] }),
  });
  check('같은 휴대전화 두 번은 막힘', !dup.ok && /다른 휴대전화/.test(String(dup.data.error || '')), dup.data.error || dup.status);

  /* ④ 관리자 화면 */
  try {
    await launch();
    await cdp.send('Page.navigate', { url: `${BASE}/admin-martyrdom.html?_cb=${RUN}` });
    await waitFor(`document.readyState === 'complete' && typeof selectCase === 'function' && typeof switchTab === 'function'`, 30000, '관리자 화면 준비');
    await sleep(1500);
    // 목록에서 사건을 누른 것과 같은 길(selectCase = 현재 사건 번호 기록 + 상세 열기). loadDetail만 부르면 위임 계약 탭이 사건을 모른다.
    await evalJs(`selectCase(${state.caseId}).then(() => true)`);
    await waitFor(`!!document.getElementById('tab-mandate')`, 20000, '위임 계약 탭 버튼');
    check('사건 상세에 «위임 계약» 탭', true);
    await evalJs(`switchTab('tab-mandate'); true`);
    const cardText = await waitFor(`(() => { const a = document.getElementById('mandateArea'); return a && a.textContent.includes('위임 계약 #${state.mandateId}') ? a.textContent.replace(/\\s+/g, ' ') : ''; })()`, 20000, '계약 카드');
    check('탭에 [점검용] 계약 카드(작성 중·유족 2명·2년)', cardText.includes(MARK) && cardText.includes('작성 중') && cardText.includes('점검용둘') && cardText.includes('기간 2년'),
      cardText.slice(cardText.indexOf('위임 계약 #'), cardText.indexOf('위임 계약 #') + 120));
    await evalJs(`(() => { const c = [...document.querySelectorAll('.mandate-card')].find(x => x.textContent.includes('위임 계약 #${state.mandateId}')); (c || document.getElementById('mandateArea')).scrollIntoView({ block: 'center' }); return true; })()`);
    await sleep(500); await shot('md-tab.png');

    await evalJs(`openMandateForm(${state.mandateId}); true`);
    const form = await waitFor(`(() => { const o = document.getElementById('mandateOverlay'); if (!o || o.style.display === 'none') return ''; const g = (id) => (document.getElementById(id) || {}).value || ''; return JSON.stringify({ edu: g('mf_eduOffice'), period: g('mf_period'), rows: document.querySelectorAll('#mf_signers .mf-signer').length }); })()`, 10000, '고치기 창');
    const fo = JSON.parse(form);
    check('[고치기] 창이 저장값으로 열림', fo.edu.includes(MARK) && fo.period === '24' && fo.rows === 2, form);
    await sleep(300); await shot('md-edit.png');
    await evalJs(`closeMandateModal(); true`);

    await evalJs(`openMandateForm(); true`);
    const nf = await waitFor(`(() => { const o = document.getElementById('mandateOverlay'); if (!o || o.style.display === 'none') return ''; const g = (id) => (document.getElementById(id) || {}).value || ''; return JSON.stringify({ name: g('mf_deceasedName').length > 0, school: g('mf_schoolName'), date: /^\\d{4}-\\d{2}-\\d{2}$/.test(g('mf_deceasedAt')), staff: g('mf_staffName').length > 0 }); })()`, 10000, '새 계약 창');
    const no = JSON.parse(nf);
    check('[+ 새 위임 계약] 창에 사건 정보 미리 채움', no.name && !!no.school && no.date && no.staff, `학교 ${no.school} · 고인 ${no.name ? '채움' : '빈칸'} · 사망일 ${no.date ? '채움' : '빈칸'} · 담당자 ${no.staff ? '채움' : '빈칸'}`);
    await evalJs(`closeMandateModal(); true`);
    check('관리자 화면 스크립트 오류 없음', pageErrors.length === 0, pageErrors.join(' | '));
  } catch (e) {
    check('관리자 화면 점검', false, e.message);
  }
}

try {
  await main();
} catch (e) {
  check('점검 진행', false, e.stack || e.message);
} finally {
  /* ⑤ 정리 — 작성 중 계약 삭제(유족 칸·기록 포함) */
  if (state.mandateId) {
    const del = await api('POST', '/api/admin-martyrdom-mandates', { action: 'delete', id: state.mandateId }).catch((e) => ({ ok: false, data: { error: e.message } }));
    const l1 = await api('GET', `/api/admin-martyrdom-mandates?caseId=${state.caseId}`).catch(() => ({ ok: false, data: {} }));
    const gone = l1.ok && !(unwrap(l1).mandates || []).some((m) => Number(m.id) === state.mandateId);
    state.deleted = del.ok && gone;
    check('[점검용] 계약 삭제 → 목록에서 사라짐', state.deleted, del.ok ? '' : (del.data.error || del.status));
  }
  try { if (chrome) chrome.kill(); } catch { /* 이미 닫힘 */ }
  const pass = results.filter((r) => r.ok).length;
  fs.writeFileSync(path.join(OUT, 'md-result.json'), JSON.stringify({ ...state, finishedAt: new Date().toISOString(), pass, total: results.length, results }, null, 2));
  log(`결과: ${pass}/${results.length} 통과${state.mandateId && !state.deleted ? ` · ⚠️ 계약 #${state.mandateId} 남음 — 관리자 화면에서 지우세요` : ''}`);
  process.exit(pass === results.length ? 0 : 1);
}
