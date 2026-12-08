// lib/mandate-terms.ts
// 유가족 대리 위임 계약 — 문구·동의 항목·치환·문자·토큰 (단일 출처)
//
// 2026-12-08 Swain 결정: 딥릴리프 사건 화면에서 위임 계약을 만들고, 유족은 문자로 받은 주소에서
// 휴대전화 인증번호로 본인을 확인한 뒤 로그인 없이 서명한다(A안). 서명이 끝나면 계약서·위임장 PDF를 고정 보관.
//
// 양식 본문은 martyrdom_mandate_templates 표에서 운영자가 고칠 수 있고(새 판으로 저장),
// 표에 아직 아무 판이 없으면 아래 기본 문구를 쓴다. 발송할 때 본문을 계약에 고정(body_snapshot)하므로
// 나중에 양식을 고쳐도 이미 보낸 계약서는 바뀌지 않는다.
//
// 동의 항목(별지 2)은 서명 화면의 체크 상자와 직접 연결되므로 코드에 둔다(필수 여부가 서명 검증 규칙).

import { createHash, randomBytes, randomInt } from "node:crypto";

export const ORG = {
  name: "사단법인 교사유가족협의회",
  shortName: "교사유가족협의회",
  regNo: "381-82-00754",
  address: "서울특별시 강서구 공항대로 426, 618호",
  representative: "박두용",
};

export const SITE_URL = "https://tbfa.co.kr";
export const SIGN_PAGE_PATH = "/mandate.html";

export const DEFAULT_CONTRACT_TITLE = "유가족 대리 위임 계약서";
export const DEFAULT_POA_TITLE = "위임장";

export const MAX_SIGNERS = 5;
export const LINK_VALID_DAYS = 14;          // 서명 요청 주소 유효 기간
export const DONE_LINK_VALID_DAYS = 90;     // 완료 뒤 내려받기 주소 유효 기간
export const OTP_VALID_SECONDS = 300;       // 인증번호 5분
export const OTP_MAX_ATTEMPTS = 5;          // 인증번호 1개당 틀릴 수 있는 횟수
export const OTP_RESEND_SECONDS = 60;       // 다시 받기 간격
export const OTP_MAX_SENDS = 10;            // 주소 1개당 인증번호 문자 상한
export const SESSION_VALID_SECONDS = 1800;  // 본인 확인 뒤 30분

/* ── 계약서 기본 문구 ─────────────────────────────────────────────────────────
   {{키}} = 치환 자리. {{유족목록}}·{{계약일}}은 서명 정보로 그릴 때 채운다(발송 때는 그대로 둠). */
export const DEFAULT_CONTRACT_TEMPLATE = `이 계약은 아래 유족(이하 «유족»)이 사단법인 교사유가족협의회(이하 «협의회»)에 고인의 사건과 관련된 일을 맡기는 계약입니다.

[고인]
성명: 고(故) {{고인성명}} 선생님
소속과 직위: {{학교명}} {{직위}}
사망일: {{사망일}}

[유족 (맡기는 사람)]
{{유족목록}}

[협의회 (맡는 사람)]
명칭: 사단법인 교사유가족협의회
고유번호: 381-82-00754
소재지: 서울특별시 강서구 공항대로 426, 618호
대표자: 박두용
담당자: {{담당자}}

제1조 (목적)
유족은 고인의 죽음에 관한 사실을 밝히고, 고인의 명예를 지키며, 같은 일이 다시 일어나지 않게 하는 데 필요한 일 가운데 제2조의 일을 협의회에 맡깁니다. 협의회는 대가 없이 이 일을 맡아 성실히 처리합니다.

제2조 (맡기는 일)
① 교육청({{교육청명}})에 대한 일
1. 고인의 사망 경위에 대한 조사와 감사를 요청하는 일
2. 조사 진행 상황과 결과의 설명을 요청하는 일
3. 관련 자료의 열람과 사본 교부를 요청하고 정보공개를 청구하는 일
4. 순직 인정 청구에 필요한 기관 확인과 자료 협조를 요청하는 일
5. 진상 규명, 고인의 명예 회복, 재발 방지 대책을 협의하고 협상하는 일
6. 위 일을 위한 면담에 참석하여 유족의 뜻을 전하는 일
② 학교({{학교명}}, 학교법인이 있으면 학교법인 포함)에 대한 일
1. 사실 확인과 관련 자료의 보존·제공을 요청하는 일
2. 추모, 고인의 명예 회복, 유품 인계를 협의하고 협상하는 일
3. 위 일을 위한 면담에 참석하여 유족의 뜻을 전하는 일
③ 제1항과 제2항의 일을 위하여 공문·요청서·의견서를 작성해 내고 회신을 받는 일
④ 구체적인 진행(요청서 내용, 면담 일정 등)은 유족과 협의회가 상의하여 정합니다.

제3조 (맡기지 않는 일)
① 협의회는 다음 일은 하지 않습니다.
1. 법원·수사기관·행정심판위원회에서 유족을 대리하는 일(소송, 고소·고발, 행정심판 등)
2. 손해배상금·위로금 등 돈에 관한 합의나 권리 포기를 유족 대신 확정하는 일
3. 순직 인정 청구 등 다른 기관에 내는 청구를 유족의 이름으로 하는 일
② 제1항의 일이 필요하면 유족이 직접 하거나 변호사·공인노무사 등 자격을 갖춘 전문가를 선임합니다. 협의회는 전문가를 소개하고, 유족이 원하면 준비를 함께 돕습니다.

제4조 (유족의 결정권)
① 다음 사항은 유족이 정합니다.
1. 교육청·학교에 내는 요청서와 의견서의 내용. 협의회는 내기 전에 유족의 확인을 받습니다.
2. 협의와 협상에서 내놓을 요구 사항과 받아들일 수 있는 범위
3. 협의와 협상 결과를 받아들일지 여부
② 협의회는 유족이 미리 정한 범위 안에서만 유족의 뜻을 전합니다. 그 밖의 사항은 유족과 상의한 뒤 답합니다.
③ 협의·협상 결과를 적은 합의서나 확인서에는 유족이 직접 서명합니다. 협의회는 유족의 이름으로 서명하지 않습니다.
④ 함께 맡기는 유족이 있으면 유족 대표가 그 뜻을 모아 결정합니다. 유족들의 뜻이 다르면 협의회는 그 사항의 진행을 멈추고 유족들과 상의합니다.

제5조 (대가 없음)
① 협의회는 이 계약에 따른 일에 대하여 유족에게서 보수, 성공 사례금, 후원금, 회비, 그 밖의 어떤 대가도 받지 않으며 받기로 약속하지 않습니다.
② 협의회 회원 가입이나 회비·후원금 납부는 이 계약의 조건이 아닙니다.
③ 협의회가 이 일을 하며 쓰는 교통비·인쇄비·우편료 등은 협의회가 부담합니다.

제6조 (협의회의 의무)
① 협의회는 맡은 일을 성실하고 신중하게 처리합니다.
② 협의회는 진행 상황을 유족에게 알리고, 교육청·학교에 낸 문서와 받은 회신의 사본을 유족에게 줍니다.
③ 협의회는 유족의 뜻에 어긋나는 의견을 유족의 이름으로 내지 않습니다.
④ 협의회는 이 일로 알게 된 사실과 자료를 이 계약의 목적 밖에 쓰지 않습니다.
⑤ 협의회는 담당자를 정해 유족에게 알리고, 담당자가 바뀌면 바로 알립니다.
⑥ 협의회는 성실히 일하지만, 교육청·학교의 조사 결과나 협의·협상 결과를 보장하지는 않습니다.

제7조 (유족의 협조)
① 유족은 일에 필요한 사실과 자료를 협의회에 알려 주거나 건넵니다.
② 유족이 변호사 등 다른 대리인을 선임하면 협의회에 알립니다. 협의회는 그 대리인과 일이 겹치거나 어긋나지 않게 협력합니다.
③ 고인의 배우자·자녀·부모 가운데 이 계약에 서명하지 않은 유족이 있으면, 유족 대표는 그 사실과 그 유족의 뜻을 협의회에 알립니다.

제8조 (외부 공개)
① 언론 대응, 기자회견, 성명 발표, 누리소통망(SNS) 게시, 캠페인, 추모관 게시 등 외부에 알리는 일은 그때마다 유족의 사전 동의를 받아서만 합니다.
② 고인과 유족의 이름·사진·사연을 어디까지 공개할지는 유족이 정합니다.
③ 협의회는 유족의 서면 동의 없이 고인의 사건을 모금 홍보에 쓰지 않습니다.

제9조 (개인정보)
① 협의회는 이 일에 필요한 범위에서만 유족과 고인의 정보를 받고 씁니다. 받는 정보, 쓰는 목적, 건네는 곳, 보관 기간은 별지 2의 동의서에 따릅니다.
② 협의회는 주민등록번호를 받지 않습니다. 신분증 사본이 필요하면 주민등록번호 뒷자리를 가린 사본을 받습니다.
③ 협의회는 고인에 관한 정보도 유족의 정보와 같은 수준으로 보호합니다.
④ 계약이 끝나면 협의회는 유족이 건넨 원본 자료를 돌려줍니다. 협의회가 만든 기록과 사본은 별지 2에서 정한 기간 동안 보관한 뒤 파기하고, 유족이 요청하면 그 전에라도 파기합니다. 법령상 보관해야 하는 자료는 예외로 합니다.

제10조 (기간과 해지)
① 이 계약은 양쪽이 모두 서명한 날부터 {{계약기간}} 동안 효력이 있습니다. 양쪽이 합의하면 연장할 수 있습니다.
② 유족은 언제든지 이 계약을 해지할 수 있습니다. 해지는 협의회에 알린 때부터 효력이 있습니다.
③ 협의회도 이 계약을 해지할 수 있습니다. 다만 부득이한 사유가 없으면 30일 전에 알리고, 유족에게 불리한 시기를 피하며, 진행 중인 일을 유족이나 유족이 정한 사람에게 넘깁니다.
④ 계약이 끝나면 협의회는 교육청과 학교에 대리가 끝났음을 알립니다.

제11조 (위임장)
① 협의회는 교육청과 학교에 별지 1의 위임장을 냅니다. 위임장에는 맡긴 일의 범위만 적고, 이 계약의 다른 내용은 적지 않습니다.
② 상대 기관이 유족임을 확인하는 서류(가족관계증명서 등)를 요구하면 유족이 협의회에 건넵니다. 협의회는 그 서류를 확인 용도로만 씁니다.

제12조 (전자서명)
① 이 계약은 전자문서로 작성하고 전자서명으로 맺습니다. 양쪽은 이 계약의 전자서명이 서명이나 기명날인과 같은 효력을 가진다는 데 동의합니다. 유족의 본인 확인은 유족의 휴대전화로 보낸 인증번호로 합니다.
② 서명이 끝난 계약서는 고칠 수 없는 PDF로 보관하며, 양쪽이 각각 내려받아 보관합니다. 서명 시각과 접속 기록(IP 주소·기기 정보)을 함께 남깁니다.
③ 유족이 원하면 종이 계약서로도 맺을 수 있습니다.

제13조 (분쟁 해결)
이 계약에 관하여 의견이 다르면 양쪽은 먼저 성실히 협의합니다. 협의가 되지 않으면 민사소송법에 따른 관할 법원에서 해결합니다.

위 내용을 확인하고 이 계약을 맺습니다. 계약서는 양쪽이 한 부씩 보관합니다.`;

/* ── 위임장(별지 1·기관 제출용) 기본 문구 ── */
export const DEFAULT_POA_TEMPLATE = `[위임하는 사람]
{{위임인목록}}

[위임받는 자]
명칭: 사단법인 교사유가족협의회 (대표자 박두용)
소재지: 서울특별시 강서구 공항대로 426, 618호
담당자: {{담당자}}

[위임하는 일]
고(故) {{고인성명}} 선생님({{학교명}})의 사망 사건과 관련하여 다음 일을 위임합니다.
1. {{교육청명}}에 대한 조사·감사 요청, 진행 상황과 결과 설명 요청, 자료 열람·사본 교부 요청과 정보공개 청구, 협의와 협상, 면담 참석
2. {{학교명}}(학교법인 포함)에 대한 사실 확인과 자료 보존·제공 요청, 협의와 협상, 면담 참석
3. 위 일에 관한 문서의 제출과 수령

[위임하지 않는 일]
· 위임인의 이름으로 하는 합의서 서명, 돈에 관한 합의, 권리 포기
· 소송, 고소·고발, 행정심판 등 법적 절차

[위임 기간]
{{위임기간}}. 위임인이 철회하면 그때 끝납니다.

위 사람에게 위 일을 위임합니다.

첨부: 위임인 신분증 사본(주민등록번호 뒷자리 가림), 고인과의 관계를 확인하는 서류(가족관계증명서 등, 기관이 요구하는 경우)`;

/* ── 별지 2 개인정보 동의 항목 — 서명 화면 체크 상자와 1:1 ── */
export interface ConsentItem {
  key: "collect" | "sensitive" | "provide" | "expert";
  no: number;
  title: string;
  required: boolean;
  items: string;
  purpose: string;
  to: string;
  period: string;
}

export const CONSENT_INTRO =
  "사단법인 교사유가족협의회는 「개인정보 보호법」에 따라 아래 내용으로 동의를 받습니다. 동의하지 않을 수 있으며, 동의하지 않으면 그 정보가 필요한 일은 진행하기 어렵습니다.";
export const CONSENT_FOOTER =
  "고인에 관한 자료(근무 기록, 민원 기록, 메모와 메시지 등)는 이 일에만 쓰며, 유족의 정보와 같은 방법으로 보호합니다.";

export function consentItems(vars: Record<string, string>): ConsentItem[] {
  const edu = vars["교육청명"] || "교육청";
  const school = vars["학교명"] || "학교";
  return [
    {
      key: "collect", no: 1, title: "수집·이용", required: true,
      items: "유족 대표와 함께 맡기는 유족의 성명, 고인과의 관계, 생년월일, 휴대전화, 주소, 서명, 서명 시각·접속 IP·기기 정보",
      purpose: "계약 체결과 이행, 진행 상황 안내",
      to: "협의회",
      period: "계약이 끝난 날부터 3년",
    },
    {
      key: "sensitive", no: 2, title: "민감정보 수집·이용", required: false,
      items: "고인의 건강 관련 기록(진료·상담 기록 등)과 유족이 건네는 건강 관련 정보 가운데 이 일에 필요한 것",
      purpose: "사망 경위 조사 요청과 협의",
      to: "협의회",
      period: "1과 같음",
    },
    {
      key: "provide", no: 3, title: "제3자 제공", required: true,
      items: "위임인(유족)의 성명, 고인과의 관계, 생년월일, 휴대전화, 위임장, 유족이 확인한 요청서·의견서의 내용",
      purpose: "조사·자료 요청, 협의와 협상",
      to: `${edu}, ${school}(학교법인 포함)`,
      period: "받는 기관의 법령과 기록물 관리 기준에 따름",
    },
    {
      key: "expert", no: 4, title: "제3자 제공", required: false,
      items: "1과 2의 정보 가운데 상담에 필요한 것",
      purpose: "법률·노무 상담과 절차 준비",
      to: "유족이 그때마다 정하는 변호사·공인노무사",
      period: "상담과 절차가 끝날 때까지",
    },
  ];
}

/* ── 치환 ── */
/** {{키}} 채우기 — 값이 비어 있으면 자리를 그대로 둔다(나중 단계에서 채우거나 밑줄로 그림). */
export function fillVars(body: string, vars: Record<string, string>): string {
  return String(body || "").replace(/\{\{(\s*[^}]+?\s*)\}\}/g, (m, key) => {
    const k = String(key).trim();
    const v = vars[k];
    return v !== undefined && v !== null && String(v) !== "" ? String(v) : m;
  });
}

/** DB 시각 값 → Date. Date 객체·ISO·«YYYY-MM-DD HH:MM:SS(+00)» 글자 모두 받는다(시간대 없으면 UTC로 본다). */
export function toDate(d: any): Date | null {
  if (!d) return null;
  if (d instanceof Date) return isNaN(d.getTime()) ? null : d;
  let s = String(d).trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)) {
    s = s.replace(" ", "T");
    if (/[+-]\d{2}$/.test(s)) s += ":00";
    else if (!/([Zz]|[+-]\d{2}:?\d{2})$/.test(s)) s += "Z";
  }
  const t = new Date(s);
  return isNaN(t.getTime()) ? null : t;
}

export function fmtKDate(d: any): string {
  if (!d) return "";
  const s = d instanceof Date ? "" : String(d);
  // 'YYYY-MM-DD' 날짜는 그대로(시간대 변환 금지)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일`;
  const t = toDate(d);
  if (!t) return s;
  const k = new Date(t.getTime() + 9 * 3600 * 1000);
  return `${k.getUTCFullYear()}년 ${k.getUTCMonth() + 1}월 ${k.getUTCDate()}일`;
}

export function fmtKDateTime(d: any): string {
  const t = toDate(d);
  if (!t) return d ? String(d) : "";
  const k = new Date(t.getTime() + 9 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

export function periodLabel(months: number): string {
  const m = Number(months) || 12;
  if (m % 12 === 0) return `${m / 12}년`;
  return `${m}개월`;
}

/** 위임 기간 문구 — 시작(모두 서명한 날)부터 개월 수만큼(마지막 날 = 다음 기간 시작 전날). */
export function poaPeriodText(start: any, months: number): string {
  const t = toDate(start);
  if (!t) return `양쪽이 모두 서명한 날부터 ${periodLabel(months)}`;
  const k = new Date(t.getTime() + 9 * 3600 * 1000);
  const y = k.getUTCFullYear(), mo = k.getUTCMonth(), d = k.getUTCDate();
  const end = new Date(Date.UTC(y, mo + (Number(months) || 12), d));
  end.setUTCDate(end.getUTCDate() - 1);
  return `${y}년 ${mo + 1}월 ${d}일부터 ${end.getUTCFullYear()}년 ${end.getUTCMonth() + 1}월 ${end.getUTCDate()}일까지`;
}

/** 계약에 저장된 fields(JSON) → 양식 치환값 (사건 정보는 계약 만들 때 복사해 둔다 — 사건이 지워져도 계약은 남음) */
export function baseVars(fields: any): Record<string, string> {
  const f = fields || {};
  const staff = [f.staffName, f.staffPhone ? formatPhone(f.staffPhone) : ""].filter(Boolean).join(" ");
  return {
    "고인성명": String(f.deceasedName || "").trim(),
    "학교명": String(f.schoolName || "").trim(),
    "직위": String(f.position || "").trim(),
    "사망일": f.deceasedAt ? fmtKDate(f.deceasedAt) : "",
    "교육청명": String(f.eduOffice || "").trim(),
    "담당자": staff,
    "계약기간": periodLabel(Number(f.periodMonths) || 12),
  };
}

export interface SignerLike {
  role: string;            // representative | co
  name: string;
  relationship?: string | null;
  phone?: string | null;
  birth_date?: string | null;
  address?: string | null;
}

export function roleLabel(role: string): string {
  return role === "representative" ? "유족 대표" : "함께 맡기는 유족";
}

/** 계약서 [유족] 칸 — 서명 전이면 «서명할 때 입력» */
export function familyLines(signers: SignerLike[], opts: { pending?: string } = {}): string {
  const pend = opts.pending ?? "서명할 때 입력";
  return (signers || []).map((s) => {
    const parts: string[] = [];
    parts.push(`${roleLabel(s.role)}: ${s.name}${s.relationship ? ` (고인의 ${s.relationship})` : ""}`);
    parts.push(`생년월일 ${s.birth_date || pend}`);
    if (s.role === "representative") parts.push(`주소 ${s.address || pend}`);
    if (s.phone) parts.push(`휴대전화 ${formatPhone(s.phone)}`);
    return parts.join(" · ");
  }).join("\n");
}

/** 위임장 [위임하는 사람] 칸 */
export function grantorLines(signers: SignerLike[], opts: { pending?: string } = {}): string {
  const pend = opts.pending ?? "서명할 때 입력";
  return (signers || []).map((s) =>
    `성명: ${s.name}${s.relationship ? ` (고인의 ${s.relationship})` : ""} · 생년월일 ${s.birth_date || pend}${s.phone ? ` · 휴대전화 ${formatPhone(s.phone)}` : ""}`
  ).join("\n");
}

/* ── 전화번호 ── */
export function normalizePhone(p: any): string {
  return String(p || "").replace(/[^0-9]/g, "");
}
export function isValidMobile(p: any): boolean {
  return /^01[016789]\d{7,8}$/.test(normalizePhone(p));
}
export function formatPhone(p: any): string {
  const n = normalizePhone(p);
  if (n.length === 11) return `${n.slice(0, 3)}-${n.slice(3, 7)}-${n.slice(7)}`;
  if (n.length === 10) return `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}`;
  return String(p || "");
}
export function maskPhone(p: any): string {
  const n = normalizePhone(p);
  if (n.length < 8) return "***";
  return `${n.slice(0, 3)}-****-${n.slice(-4)}`;
}

/* ── 토큰·인증번호 (원문은 저장하지 않고 해시만 저장) ── */
export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}
export function newToken(): string {
  return randomBytes(24).toString("base64url");
}
export function newOtp(): string {
  return String(randomInt(0, 1000000)).padStart(6, "0");
}
export function hashOtp(signerId: number, code: string): string {
  const pepper = process.env.JWT_SECRET || "mandate-otp";
  return sha256(`${signerId}:${String(code).trim()}:${pepper}`);
}
export function signUrl(token: string): string {
  return `${SITE_URL}${SIGN_PAGE_PATH}?t=${encodeURIComponent(token)}`;
}

/* ── 문자 문구 ── */
export function linkSmsText(o: { signerName: string; deceasedName: string; url: string; staff: string }): string {
  const who = o.deceasedName ? `고(故) ${o.deceasedName} 선생님 사건의 ` : "";
  return `[${ORG.shortName}] ${o.signerName}님, ${who}위임 계약서 서명을 부탁드립니다.\n` +
    `아래 주소에서 휴대전화 인증 뒤 내용을 확인하고 서명해 주세요.\n${o.url}` +
    (o.staff ? `\n문의: ${o.staff}` : "");
}
export function otpSmsText(code: string): string {
  return `[${ORG.shortName}] 위임 계약 본인 확인 번호는 [${code}]입니다. 5분 안에 입력해 주세요.`;
}
export function doneSmsText(o: { url: string }): string {
  return `[${ORG.shortName}] 위임 계약서 서명이 모두 끝났습니다. 아래 주소에서 휴대전화 인증 뒤 계약서와 위임장을 내려받을 수 있습니다.\n${o.url}`;
}

export const STATUS_LABELS: Record<string, string> = {
  draft: "작성 중",
  sent: "서명 대기",
  completed: "서명 완료",
  voided: "무효",
};

export function signerState(s: any): "signed" | "verified" | "sent" | "pending" {
  if (s?.signed_at) return "signed";
  if (s?.verified_at) return "verified";
  if (s?.link_sent_at) return "sent";
  return "pending";
}
