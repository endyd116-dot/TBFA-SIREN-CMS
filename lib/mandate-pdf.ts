// lib/mandate-pdf.ts
// 유가족 대리 위임 계약서 PDF(본문 + 서명 + 별지 1 위임장 + 별지 2 동의서)와 기관 제출용 위임장 PDF.
//
// 근로계약 PDF(lib/contract-pdf.ts)의 한글 렌더 노하우를 그대로 따른다(검증된 그 파일은 건드리지 않고 필요한 것만 복제):
//  - 한글 폰트 subset:false (부분 추출하면 글자가 사라짐)
//  - drawRun: 글자를 하나씩 실측 폭만큼 전진시켜 그린다
// ⚠️ 이 모듈을 쓰는 netlify 함수는 netlify.toml included_files에 assets/fonts/** 등록 필수.

import { PDFDocument, rgb, PDFPage, PDFFont, RGB } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConsentItem } from "./mandate-terms";
import { CONSENT_INTRO, CONSENT_FOOTER, fmtKDate, fmtKDateTime, roleLabel, ORG } from "./mandate-terms";

let _fontCache: ArrayBuffer | null = null;
function loadKoreanFont(): Uint8Array {
  if (!_fontCache) {
    const buf = readFileSync(join(process.cwd(), "assets", "fonts", "NotoSansKR-Regular.ttf"));
    _fontCache = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  return new Uint8Array((_fontCache as ArrayBuffer).slice(0));
}

const A4_W = 595, A4_H = 842, MARGIN = 54, BOTTOM = 64;
const INK = rgb(0.13, 0.13, 0.13);
const DARK = rgb(0.06, 0.06, 0.06);
const GRAY = rgb(0.45, 0.45, 0.45);
const LINE = rgb(0.75, 0.75, 0.75);

interface Ctx { doc: PDFDocument; page: PDFPage; font: PDFFont; y: number; }

function drawRun(ctx: Ctx, str: string, x: number, y: number, size: number, color: RGB) {
  let cx = x;
  for (const ch of Array.from(String(str ?? ""))) {
    const w = ctx.font.widthOfTextAtSize(ch, size);
    if (ch.trim()) ctx.page.drawText(ch, { x: cx, y, size, font: ctx.font, color });
    cx += w;
  }
}
function measure(ctx: Ctx, s: string, size: number): number {
  return ctx.font.widthOfTextAtSize(String(s ?? ""), size);
}
function newPage(ctx: Ctx) {
  ctx.page = ctx.doc.addPage([A4_W, A4_H]);
  ctx.y = A4_H - MARGIN;
}
function ensure(ctx: Ctx, needed: number) {
  if (ctx.y - needed < BOTTOM) newPage(ctx);
}
function wrap(ctx: Ctx, str: string, size: number, maxW: number): string[] {
  const words = String(str ?? "").split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (ctx.font.widthOfTextAtSize(next, size) <= maxW) { cur = next; continue; }
    if (cur) lines.push(cur);
    let chunk = w;
    while (ctx.font.widthOfTextAtSize(chunk, size) > maxW && chunk.length > 1) {
      let cut = chunk.length;
      while (cut > 1 && ctx.font.widthOfTextAtSize(chunk.slice(0, cut), size) > maxW) cut--;
      lines.push(chunk.slice(0, cut));
      chunk = chunk.slice(cut);
    }
    cur = chunk;
  }
  if (cur) lines.push(cur);
  return lines;
}
function para(ctx: Ctx, text: string, opt: { size?: number; indent?: number; hang?: number; color?: RGB; gap?: number } = {}) {
  const size = opt.size ?? 9.8;
  const indent = opt.indent ?? 0;
  const hang = opt.hang ?? 0;
  const contentW = A4_W - MARGIN * 2;
  const lines = wrap(ctx, text, size, contentW - indent - hang);
  lines.forEach((ln, i) => {
    ensure(ctx, size + 6);
    drawRun(ctx, ln, MARGIN + indent + (i > 0 ? hang : 0), ctx.y, size, opt.color ?? INK);
    ctx.y -= size + 5;
  });
  if (opt.gap) ctx.y -= opt.gap;
}
function title(ctx: Ctx, t: string, size = 18) {
  const w = measure(ctx, t, size);
  drawRun(ctx, t, (A4_W - w) / 2, ctx.y - 6, size, DARK);
  ctx.y -= 34;
  ctx.page.drawLine({ start: { x: MARGIN, y: ctx.y }, end: { x: A4_W - MARGIN, y: ctx.y }, thickness: 1.1, color: rgb(0.2, 0.2, 0.2) });
  ctx.y -= 18;
}
function rule(ctx: Ctx) {
  ensure(ctx, 20);
  ctx.y -= 6;
  ctx.page.drawLine({ start: { x: MARGIN, y: ctx.y }, end: { x: A4_W - MARGIN, y: ctx.y }, thickness: 0.6, color: LINE });
  ctx.y -= 16;
}

/** 본문 텍스트를 줄 단위로 흘린다 — 조·소제목·항(①)·호(1.)·점(·)을 구분해 들여쓴다. 채워지지 않은 {{자리}}는 밑줄. */
function flowBody(ctx: Ctx, text: string) {
  for (const raw of String(text || "").split("\n")) {
    const line = raw.replace(/\{\{[^}]+\}\}/g, "__________").replace(/\s+$/g, "");
    const t = line.trim();
    if (!t) { ctx.y -= 6; continue; }
    if (/^제\s*\d+\s*조/.test(t)) {
      ensure(ctx, 30);
      ctx.y -= 7;
      para(ctx, t, { size: 11.2, color: DARK });
      ctx.y -= 1;
    } else if (/^\[.+\]$/.test(t)) {
      ensure(ctx, 24);
      ctx.y -= 3;
      para(ctx, t, { size: 10.4, color: DARK });
    } else if (/^[①-⑳]/.test(t)) {
      para(ctx, t, { indent: 4, hang: 12 });
    } else if (/^\d+\.\s/.test(t)) {
      para(ctx, t, { indent: 18, hang: 12 });
    } else if (/^[·•-]\s?/.test(t)) {
      para(ctx, t, { indent: 10, hang: 9 });
    } else {
      para(ctx, t, {});
    }
  }
}

async function embedPngSafe(doc: PDFDocument, bytes?: Uint8Array | null) {
  if (!bytes || !bytes.length) return null;
  try { return await doc.embedPng(bytes); } catch { return null; }
}

export interface MandatePdfSigner {
  role: string;
  name: string;
  relationship?: string | null;
  birthDate?: string | null;
  phone?: string | null;
  address?: string | null;
  signedAt?: any;
  signIp?: string | null;
  signDevice?: string | null;
  signedName?: string | null;
  signature?: Uint8Array | null;
  consents?: Record<string, boolean> | null;
}

export interface MandatePdfInput {
  mandateId: number | string;
  title: string;
  bodyText: string;            // 치환 완료 계약 본문(유족 칸 포함)
  poaText: string;             // 치환 완료 위임장 본문
  contractDate?: any;          // 계약일 = 모두 서명한 시각
  companySignedAt?: any;
  seal?: Uint8Array | null;
  signers: MandatePdfSigner[];
  consents: ConsentItem[];
  draft?: boolean;
}

/** 서명 줄 — [역할] 성명 (서명 이미지)  + 아래 작은 글씨로 서명 시각·IP */
async function signerRow(ctx: Ctx, label: string, s: MandatePdfSigner) {
  ensure(ctx, 62);
  const top = ctx.y;
  drawRun(ctx, label, MARGIN, top, 9.6, GRAY);
  const nameX = MARGIN + 110;
  drawRun(ctx, s.name || "", nameX, top, 11, DARK);
  const nw = measure(ctx, s.name || "", 11);
  const img = await embedPngSafe(ctx.doc, s.signature);
  if (img) {
    const h = 34, w = Math.min(110, (img.width / img.height) * h || 100);
    ctx.page.drawImage(img, { x: nameX + nw + 14, y: top - 14, width: w, height: h });
  } else if (s.signedName && s.signedAt) {
    drawRun(ctx, `(서명) ${s.signedName}`, nameX + nw + 14, top, 10, INK);
  } else {
    drawRun(ctx, "(서명)", nameX + nw + 14, top, 10, GRAY);
  }
  ctx.y -= 22;
  if (s.signedAt) {
    const meta = [`서명 ${fmtKDateTime(s.signedAt)}`, s.signIp ? `IP ${s.signIp}` : ""].filter(Boolean).join(" · ");
    drawRun(ctx, meta, nameX, ctx.y, 7.6, GRAY);
    ctx.y -= 11;
    if (s.signDevice) {
      const dev = wrap(ctx, `기기 ${String(s.signDevice).slice(0, 160)}`, 6.8, A4_W - MARGIN - nameX)[0];
      drawRun(ctx, dev, nameX, ctx.y, 6.8, GRAY);
      ctx.y -= 10;
    }
  }
  ctx.y -= 10;
}

async function orgRow(ctx: Ctx, input: MandatePdfInput) {
  ensure(ctx, 60);
  const top = ctx.y;
  drawRun(ctx, "협의회", MARGIN, top, 9.6, GRAY);
  const nameX = MARGIN + 110;
  const text = `${ORG.name}  대표자 ${ORG.representative}`;
  drawRun(ctx, text, nameX, top, 11, DARK);
  const tw = measure(ctx, text, 11);
  const seal = await embedPngSafe(ctx.doc, input.seal);
  if (seal) {
    const sz = 46;
    ctx.page.drawImage(seal, { x: nameX + tw + 8, y: top - sz / 2 + 3, width: sz, height: sz });
  } else {
    drawRun(ctx, "(인)", nameX + tw + 10, top, 10, INK);
  }
  ctx.y -= 22;
  if (input.companySignedAt) {
    drawRun(ctx, `날인 ${fmtKDateTime(input.companySignedAt)}`, nameX, ctx.y, 7.6, GRAY);
    ctx.y -= 11;
  }
  ctx.y -= 8;
}

function dateLine(ctx: Ctx, label: string, d: any, draft?: boolean) {
  ensure(ctx, 24);
  const txt = d ? `${label} ${fmtKDate(d)}` : `${label} ${draft ? "(모두 서명한 날)" : ""}`;
  const w = measure(ctx, txt, 10.5);
  drawRun(ctx, txt, (A4_W - w) / 2, ctx.y, 10.5, DARK);
  ctx.y -= 26;
}

async function poaSection(ctx: Ctx, input: MandatePdfInput) {
  /* 마지막 줄이 «첨부: …»이면 서류 관례대로 서명 아래에 둔다 */
  const lines = String(input.poaText || "").split("\n");
  let tail = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (!t) continue;
    if (/^첨부/.test(t)) { tail = t; lines.splice(i, 1); }
    break;
  }
  flowBody(ctx, lines.join("\n"));
  ctx.y -= 10;
  dateLine(ctx, "작성일", input.contractDate, input.draft);
  for (const s of input.signers) await signerRow(ctx, "위임인", s);
  if (tail) { ctx.y -= 4; para(ctx, tail, { size: 9, color: GRAY }); }
}

function consentSection(ctx: Ctx, input: MandatePdfInput) {
  para(ctx, CONSENT_INTRO, { gap: 6 });
  for (const it of input.consents) {
    ensure(ctx, 90);
    ctx.y -= 4;
    para(ctx, `${it.no}. ${it.title} (${it.required ? "필수" : "선택"})`, { size: 10.6, color: DARK });
    para(ctx, `항목: ${it.items}`, { indent: 12, hang: 10 });
    para(ctx, `목적: ${it.purpose}`, { indent: 12, hang: 10 });
    para(ctx, `받는 곳: ${it.to}`, { indent: 12, hang: 10 });
    para(ctx, `보관 기간: ${it.period}`, { indent: 12, hang: 10 });
    const res = input.signers.map((s) => {
      const v = s.consents ? s.consents[it.key] : undefined;
      const word = v === true ? "동의" : v === false ? "동의하지 않음" : "서명 전";
      return `${s.name} ${word}`;
    }).join(" · ");
    para(ctx, `동의 결과: ${res}`, { indent: 12, hang: 10, color: DARK, gap: 4 });
  }
  ctx.y -= 4;
  para(ctx, CONSENT_FOOTER, {});
}

function finishPages(doc: PDFDocument, font: PDFFont, input: MandatePdfInput, label: string) {
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const txt = `${label} #${input.mandateId} · ${i + 1}/${pages.length}`;
    const w = font.widthOfTextAtSize(txt, 7.4);
    let cx = (A4_W - w) / 2;
    for (const ch of Array.from(txt)) {
      const cw = font.widthOfTextAtSize(ch, 7.4);
      if (ch.trim()) p.drawText(ch, { x: cx, y: 30, size: 7.4, font, color: GRAY });
      cx += cw;
    }
    if (input.draft) {
      const wm = "미완료 · 미리보기";
      const ww = font.widthOfTextAtSize(wm, 44);
      p.drawText(wm, { x: (A4_W - ww) / 2, y: A4_H / 2, size: 44, font, color: rgb(0.9, 0.9, 0.9), rotate: { type: "degrees", angle: 30 } as any });
    }
  });
}

async function newDoc(): Promise<Ctx> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(loadKoreanFont(), { subset: false });
  const page = doc.addPage([A4_W, A4_H]);
  return { doc, page, font, y: A4_H - MARGIN };
}

/** 위임 계약서 전체 — 본문·서명 → 별지 1 위임장 → 별지 2 동의서 */
export async function generateMandateContractPdf(input: MandatePdfInput): Promise<Uint8Array> {
  const ctx = await newDoc();
  title(ctx, input.title || "유가족 대리 위임 계약서");
  flowBody(ctx, input.bodyText);

  rule(ctx);
  dateLine(ctx, "계약일", input.contractDate, input.draft);
  for (const s of input.signers) await signerRow(ctx, roleLabel(s.role), s);
  await orgRow(ctx, input);

  newPage(ctx);
  title(ctx, "별지 1. 위임장", 15);
  await poaSection(ctx, input);

  newPage(ctx);
  title(ctx, "별지 2. 개인정보 수집·이용·제공 동의서", 15);
  consentSection(ctx, input);

  finishPages(ctx.doc, ctx.font, input, "위임 계약");
  return await ctx.doc.save();
}

/** 교육청·학교 제출용 위임장 한 장 */
export async function generateMandatePoaPdf(input: MandatePdfInput): Promise<Uint8Array> {
  const ctx = await newDoc();
  title(ctx, "위임장");
  await poaSection(ctx, input);
  finishPages(ctx.doc, ctx.font, input, "위임장");
  return await ctx.doc.save();
}

export function mandateFilename(kind: "contract" | "poa", mandateId: number | string, deceasedName: string): string {
  const safe = String(deceasedName || "").replace(/[^\w가-힣]/g, "");
  const base = kind === "poa" ? "위임장" : "위임계약서";
  return `${base}_${safe ? "고" + safe + "_" : ""}${mandateId}.pdf`;
}
