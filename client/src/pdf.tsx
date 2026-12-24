import { useEffect, useRef, useState } from "react";

// ---------------------------------------------------------------------------
// PDF 導出：瀏覽器端把報告內容以系統字型（繁體中文）排版到 canvas，再組裝成
// A4 PDF 下載。不依賴外部套件或伺服器，離線可用；來源連結保留為 PDF 連結
// 註解可點選。版面為固定淺色列印樣式，與畫面深淺模式無關。
// ---------------------------------------------------------------------------

export type PdfTone = "plain" | "teal" | "down" | "amber";

export type PdfBlock =
  | { kind: "h2"; text: string }
  | { kind: "h3"; text: string }
  | { kind: "p"; text: string; tone?: PdfTone; bold?: boolean }
  | { kind: "bullets"; items: string[] }
  | { kind: "kv"; rows: [string, string][]; cols?: 1 | 2 }
  | {
      kind: "table";
      head: string[];
      rows: string[][];
      /** Column width fractions; defaults to equal widths. */
      widths?: number[];
    }
  | { kind: "chips"; items: { label: string; tone: PdfTone }[] }
  | { kind: "scoreBars"; items: { label: string; value: number | null }[] }
  | { kind: "callout"; text: string; tone?: PdfTone }
  | { kind: "link"; title: string; url: string; date?: string }
  | { kind: "note"; text: string }
  | { kind: "divider" }
  | { kind: "pagebreak" };

export interface PdfDocumentSpec {
  /** Big title on the first page; also the PDF metadata title. */
  title: string;
  subtitle?: string;
  /** Small line under the subtitle (dates, status). */
  meta?: string;
  /** Running header on pages after the first. */
  headerTitle: string;
  headerRight?: string;
  /**
   * Footer text on every page (page number right-aligned on the same
   * line). A second footer line with the project footprint + export
   * date is appended automatically to every report （分析／追蹤／調研）.
   */
  footer: string;
  filename: string;
  blocks: PdfBlock[];
}

/** Local YYYY-MM-DD, for 導出日期 lines. */
export function pdfTodayLabel(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Local YYYYMMDD, for filenames. */
export function pdfDateStamp(d = new Date()): string {
  return pdfTodayLabel(d).replace(/-/g, "");
}

/**
 * Project footprint printed as the second footer line of every exported
 * PDF （深度分析／追蹤／調研三種一致，2026-12-24）: repo path
 * (clickable in the PDF) + export date. Small footer text, not a
 * full-page watermark.
 */
export const PDF_FOOTPRINT_REPO = "github.com/BiL-muse/Stock-screening-muse";
export const PDF_FOOTPRINT_URL = `https://${PDF_FOOTPRINT_REPO}`;
export function pdfFootprintLabel(d = new Date()): string {
  return `${PDF_FOOTPRINT_REPO}｜導出日期 ${pdfTodayLabel(d)}`;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
}

// A4 in PostScript points; canvas rendered at SCALE for crisp text.
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 48;
const CONTENT_W = PAGE_W - MARGIN * 2;
const TOP = 58;
// Two footer lines (report footer + project footprint) sit below BOTTOM.
const BOTTOM = PAGE_H - 68;
const SCALE = 2.2;

const COLOR = {
  text: "#14181f",
  dim: "#5b6472",
  border: "#dde1e8",
  alt: "#eef0f3",
  teal: "#0e7490",
  tealBg: "#e8f4f8",
  down: "#b42318",
  downBg: "#fdf0ee",
  amber: "#b45309",
  amberBg: "#fdf3e3",
};

const TONE_FG: Record<PdfTone, string> = {
  plain: COLOR.dim,
  teal: COLOR.teal,
  down: COLOR.down,
  amber: COLOR.amber,
};
const TONE_BG: Record<PdfTone, string> = {
  plain: COLOR.alt,
  teal: COLOR.tealBg,
  down: COLOR.downBg,
  amber: COLOR.amberBg,
};

const font = (weight: number, size: number) =>
  `${weight} ${size}px "Noto Sans TC","PingFang TC","Microsoft JhengHei","Noto Sans CJK TC",system-ui,sans-serif`;

interface LinkRect {
  page: number;
  x: number;
  y: number; // top, in points
  w: number;
  h: number;
  url: string;
}

interface PageCanvas {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

function isBreakAfter(ch: string): boolean {
  // Break opportunities: spaces, CJK characters, and CJK punctuation.
  return /[\s\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff，。、；：！？）」』】…—·／]/.test(
    ch,
  );
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (!paragraph.trim()) {
      lines.push("");
      continue;
    }
    let line = "";
    let lastBreak = -1; // index in `line` after which a break is allowed
    const recomputeBreak = () => {
      lastBreak = -1;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i] ?? "";
        if (isBreakAfter(ch)) lastBreak = i + 1;
      }
    };
    for (const ch of paragraph) {
      if (line === "" && ch === " ") continue;
      const test = line + ch;
      if (ctx.measureText(test).width <= maxWidth || line === "") {
        line = test;
        if (isBreakAfter(ch)) lastBreak = line.length;
        continue;
      }
      // Overflow: break at the last opportunity, else hard-break (long URL).
      if (lastBreak > 0 && lastBreak < line.length) {
        lines.push(line.slice(0, lastBreak).trimEnd());
        line = line.slice(lastBreak).replace(/^ +/, "") + ch;
      } else {
        lines.push(line.trimEnd());
        line = ch === " " ? "" : ch;
      }
      recomputeBreak();
    }
    if (line.trim()) lines.push(line.trimEnd());
  }
  // Drop leading/trailing blank lines from explicit newlines.
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.length ? lines : [""];
}

class PdfRenderer {
  private pages: PageCanvas[] = [];
  private links: LinkRect[] = [];
  private y = TOP;

  constructor(private spec: PdfDocumentSpec) {
    this.newPage();
  }

  private get page(): PageCanvas {
    const p = this.pages[this.pages.length - 1];
    if (!p) throw new Error("PDF 排版失敗：無頁面");
    return p;
  }

  private get ctx(): CanvasRenderingContext2D {
    return this.page.ctx;
  }

  private newPage() {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(PAGE_W * SCALE);
    canvas.height = Math.round(PAGE_H * SCALE);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("PDF 排版失敗：無法建立畫布");
    ctx.scale(SCALE, SCALE);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);
    ctx.textBaseline = "alphabetic";
    this.pages.push({ canvas, ctx });
    this.y = TOP;
  }

  private ensure(height: number) {
    if (this.y + height > BOTTOM && this.y > TOP) this.newPage();
  }

  private space(n: number) {
    if (this.y > TOP) this.y += n;
  }

  /** Draw wrapped text lines; returns after advancing the cursor. */
  private text(
    text: string,
    opts: {
      size?: number;
      weight?: number;
      color?: string;
      lineHeight?: number;
      x?: number;
      width?: number;
      linkUrl?: string;
    } = {},
  ) {
    const size = opts.size ?? 10.5;
    const lh = opts.lineHeight ?? size * 1.55;
    const x = opts.x ?? MARGIN;
    const width = opts.width ?? CONTENT_W;
    this.ctx.font = font(opts.weight ?? 400, size);
    const lines = wrapText(this.ctx, text, width);
    for (const line of lines) {
      if (line === "") {
        this.y += lh * 0.55;
        continue;
      }
      this.ensure(lh);
      this.ctx.font = font(opts.weight ?? 400, size);
      this.ctx.fillStyle = opts.color ?? COLOR.text;
      this.ctx.fillText(line, x, this.y + size);
      if (opts.linkUrl) {
        this.links.push({
          page: this.pages.length - 1,
          x,
          y: this.y,
          w: Math.min(width, this.ctx.measureText(line).width),
          h: lh,
          url: opts.linkUrl,
        });
      }
      this.y += lh;
    }
  }

  private rule(color = COLOR.border) {
    this.ensure(6);
    this.ctx.strokeStyle = color;
    this.ctx.lineWidth = 0.7;
    this.ctx.beginPath();
    this.ctx.moveTo(MARGIN, this.y + 2);
    this.ctx.lineTo(MARGIN + CONTENT_W, this.y + 2);
    this.ctx.stroke();
    this.y += 6;
  }

  private drawTitle() {
    const startY = this.y;
    // Accent bar beside the title block; height fixed after measuring text
    // by drawing it last over the reserved gutter.
    const x = MARGIN + 14;
    const width = CONTENT_W - 14;
    this.text(this.spec.title, { size: 19, weight: 700, lineHeight: 26, x, width });
    if (this.spec.subtitle) {
      this.y += 2;
      this.text(this.spec.subtitle, {
        size: 11,
        color: COLOR.dim,
        lineHeight: 16,
        x,
        width,
      });
    }
    if (this.spec.meta) {
      this.y += 2;
      this.text(this.spec.meta, {
        size: 9,
        color: COLOR.dim,
        lineHeight: 13.5,
        x,
        width,
      });
    }
    this.ctx.fillStyle = COLOR.teal;
    this.ctx.fillRect(MARGIN, startY + 2, 4, this.y - startY - 2);
    this.y += 10;
    this.rule();
    this.y += 4;
  }

  private block(b: PdfBlock) {
    switch (b.kind) {
      case "pagebreak":
        if (this.y > TOP) this.newPage();
        return;
      case "divider":
        this.space(8);
        this.rule();
        return;
      case "h2": {
        this.space(18);
        this.ensure(72);
        this.text(b.text, { size: 13.5, weight: 700, lineHeight: 19 });
        this.y += 2;
        this.rule();
        this.y += 4;
        return;
      }
      case "h3": {
        this.space(13);
        this.ensure(48);
        this.text(b.text, { size: 11.5, weight: 700, lineHeight: 17 });
        this.y += 2;
        return;
      }
      case "p":
        this.space(4);
        this.text(b.text, {
          weight: b.bold ? 600 : 400,
          color: b.tone ? TONE_FG[b.tone] : COLOR.text,
        });
        return;
      case "note":
        this.space(4);
        this.text(b.text, { size: 8.5, color: COLOR.dim, lineHeight: 13 });
        return;
      case "bullets": {
        this.space(4);
        for (const item of b.items) {
          this.ctx.font = font(400, 10.5);
          const lines = wrapText(this.ctx, item, CONTENT_W - 16);
          lines.forEach((line, i) => {
            this.ensure(16.5);
            this.ctx.font = font(400, 10.5);
            this.ctx.fillStyle = COLOR.text;
            if (i === 0) this.ctx.fillText("•", MARGIN + 2, this.y + 10.5);
            this.ctx.fillText(line, MARGIN + 16, this.y + 10.5);
            this.y += 16.5;
          });
          this.y += 2;
        }
        return;
      }
      case "kv": {
        this.space(6);
        const cols = b.cols ?? 2;
        const cellW = CONTENT_W / cols;
        for (let i = 0; i < b.rows.length; i += cols) {
          const rowCells = b.rows.slice(i, i + cols);
          const wrapped = rowCells.map(([, value]) => {
            this.ctx.font = font(600, 10.5);
            return wrapText(this.ctx, value, cellW - 14);
          });
          const rowH =
            13 + Math.max(...wrapped.map((w) => w.length)) * 15 + 7;
          this.ensure(rowH);
          rowCells.forEach(([label], j) => {
            const x = MARGIN + j * cellW;
            this.ctx.font = font(400, 8.5);
            this.ctx.fillStyle = COLOR.dim;
            this.ctx.fillText(label, x, this.y + 9);
            this.ctx.font = font(600, 10.5);
            this.ctx.fillStyle = COLOR.text;
            (wrapped[j] ?? []).forEach((line, k) => {
              this.ctx.fillText(line, x, this.y + 13 + (k + 1) * 15 - 4);
            });
          });
          this.y += rowH;
          this.ctx.strokeStyle = COLOR.border;
          this.ctx.lineWidth = 0.5;
          this.ctx.beginPath();
          this.ctx.moveTo(MARGIN, this.y);
          this.ctx.lineTo(MARGIN + CONTENT_W, this.y);
          this.ctx.stroke();
          this.y += 5;
        }
        return;
      }
      case "table": {
        this.space(6);
        const fractions =
          b.widths && b.widths.length === b.head.length
            ? b.widths
            : b.head.map(() => 1 / b.head.length);
        const colW = fractions.map((f) => f * CONTENT_W);
        const cellX: number[] = [];
        let acc = MARGIN;
        for (const w of colW) {
          cellX.push(acc);
          acc += w;
        }
        const drawHead = () => {
          this.ctx.font = font(700, 8.5);
          const headLines = b.head.map((h, j) =>
            wrapText(this.ctx, h, (colW[j] ?? 0) - 10),
          );
          const headH = Math.max(...headLines.map((l) => l.length)) * 12 + 8;
          this.ensure(headH + 20);
          this.ctx.fillStyle = COLOR.alt;
          this.ctx.fillRect(MARGIN, this.y, CONTENT_W, headH);
          this.ctx.fillStyle = COLOR.text;
          this.ctx.font = font(700, 8.5);
          headLines.forEach((lines, j) => {
            lines.forEach((line, k) => {
              this.ctx.fillText(line, (cellX[j] ?? MARGIN) + 5, this.y + 13 + k * 12);
            });
          });
          this.y += headH;
        };
        drawHead();
        b.rows.forEach((row, rowIdx) => {
          this.ctx.font = font(400, 8.5);
          const cellLines = row.map((cell, j) =>
            wrapText(this.ctx, cell, (colW[j] ?? 0) - 10),
          );
          let offset = 0;
          const totalLines = Math.max(...cellLines.map((l) => l.length));
          while (offset < totalLines) {
            const avail = BOTTOM - this.y;
            const fitLines = Math.max(1, Math.floor((avail - 8) / 12));
            if (fitLines < 1 || (avail < 20 && offset === 0)) {
              this.newPage();
              drawHead();
              continue;
            }
            const take = Math.min(fitLines, totalLines - offset);
            const chunkH = take * 12 + 8;
            if (rowIdx % 2 === 1) {
              this.ctx.fillStyle = "#f7f8fa";
              this.ctx.fillRect(MARGIN, this.y, CONTENT_W, chunkH);
            }
            this.ctx.font = font(400, 8.5);
            this.ctx.fillStyle = COLOR.text;
            cellLines.forEach((lines, j) => {
              for (let k = 0; k < take; k++) {
                const line = lines[offset + k];
                if (line) {
                  this.ctx.fillText(
                    line,
                    (cellX[j] ?? MARGIN) + 5,
                    this.y + 13 + k * 12,
                  );
                }
              }
            });
            this.y += chunkH;
            this.ctx.strokeStyle = COLOR.border;
            this.ctx.lineWidth = 0.5;
            this.ctx.beginPath();
            this.ctx.moveTo(MARGIN, this.y);
            this.ctx.lineTo(MARGIN + CONTENT_W, this.y);
            this.ctx.stroke();
            offset += take;
            if (offset < totalLines) {
              this.newPage();
              drawHead();
            }
          }
        });
        return;
      }
      case "chips": {
        this.space(6);
        let x = MARGIN;
        this.ensure(22);
        for (const chip of b.items) {
          this.ctx.font = font(600, 9.5);
          const w = this.ctx.measureText(chip.label).width + 16;
          if (x + w > MARGIN + CONTENT_W && x > MARGIN) {
            x = MARGIN;
            this.y += 23;
            this.ensure(22);
          }
          this.ctx.fillStyle = TONE_BG[chip.tone];
          this.ctx.beginPath();
          this.ctx.roundRect(x, this.y, w, 18, 5);
          this.ctx.fill();
          this.ctx.fillStyle = TONE_FG[chip.tone];
          this.ctx.font = font(600, 9.5);
          this.ctx.fillText(chip.label, x + 8, this.y + 13);
          x += w + 6;
        }
        this.y += 22;
        return;
      }
      case "scoreBars": {
        this.space(6);
        const labelW = 150;
        const valueW = 48;
        const trackW = CONTENT_W - labelW - valueW;
        for (const item of b.items) {
          this.ensure(20);
          this.ctx.font = font(400, 10);
          this.ctx.fillStyle = COLOR.text;
          this.ctx.fillText(item.label, MARGIN, this.y + 12);
          const trackX = MARGIN + labelW;
          this.ctx.fillStyle = COLOR.alt;
          this.ctx.beginPath();
          this.ctx.roundRect(trackX, this.y + 4, trackW, 8, 4);
          this.ctx.fill();
          if (item.value !== null) {
            const fillW = Math.max(
              0,
              Math.min(100, item.value),
            ) / 100 * trackW;
            if (fillW > 0) {
              this.ctx.fillStyle = COLOR.teal;
              this.ctx.beginPath();
              this.ctx.roundRect(trackX, this.y + 4, fillW, 8, 4);
              this.ctx.fill();
            }
          }
          this.ctx.font = font(600, 10);
          this.ctx.fillStyle = COLOR.text;
          const valueText =
            item.value !== null ? item.value.toFixed(1) : "缺";
          const vw = this.ctx.measureText(valueText).width;
          this.ctx.fillText(valueText, MARGIN + CONTENT_W - vw, this.y + 12);
          this.y += 20;
        }
        return;
      }
      case "callout": {
        this.space(6);
        const tone = b.tone ?? "amber";
        this.ctx.font = font(400, 10);
        const lines = wrapText(this.ctx, b.text, CONTENT_W - 20);
        let offset = 0;
        while (offset < lines.length) {
          const avail = BOTTOM - this.y;
          const fit = Math.max(1, Math.floor((avail - 16) / 16));
          if (avail < 32 && offset === 0) {
            this.newPage();
            continue;
          }
          const take = Math.min(fit, lines.length - offset);
          const boxH = take * 16 + 16;
          this.ctx.fillStyle = TONE_BG[tone];
          this.ctx.beginPath();
          this.ctx.roundRect(MARGIN, this.y, CONTENT_W, boxH, 7);
          this.ctx.fill();
          this.ctx.font = font(400, 10);
          this.ctx.fillStyle = COLOR.text;
          for (let k = 0; k < take; k++) {
            const line = lines[offset + k];
            if (line) this.ctx.fillText(line, MARGIN + 10, this.y + 18 + k * 16);
          }
          this.y += boxH + 4;
          offset += take;
          if (offset < lines.length) this.newPage();
        }
        return;
      }
      case "link": {
        this.space(5);
        this.ensure(30);
        const titleText = b.date ? `${b.title}（${b.date}）` : b.title;
        this.text(titleText, {
          size: 10,
          weight: 600,
          color: COLOR.teal,
          lineHeight: 15,
          linkUrl: b.url,
        });
        this.text(b.url, {
          size: 8.5,
          color: COLOR.dim,
          lineHeight: 12.5,
          linkUrl: b.url,
        });
        return;
      }
    }
  }

  private drawChrome() {
    const total = this.pages.length;
    this.pages.forEach(({ ctx }, i) => {
      if (i > 0) {
        ctx.font = font(400, 8.5);
        ctx.fillStyle = COLOR.dim;
        ctx.fillText(this.spec.headerTitle, MARGIN, 38);
        if (this.spec.headerRight) {
          const w = ctx.measureText(this.spec.headerRight).width;
          ctx.fillText(this.spec.headerRight, MARGIN + CONTENT_W - w, 38);
        }
        ctx.strokeStyle = COLOR.border;
        ctx.lineWidth = 0.6;
        ctx.beginPath();
        ctx.moveTo(MARGIN, 45);
        ctx.lineTo(MARGIN + CONTENT_W, 45);
        ctx.stroke();
      }
      ctx.strokeStyle = COLOR.border;
      ctx.lineWidth = 0.6;
      ctx.beginPath();
      ctx.moveTo(MARGIN, PAGE_H - 56);
      ctx.lineTo(MARGIN + CONTENT_W, PAGE_H - 56);
      ctx.stroke();
      ctx.font = font(400, 8.5);
      ctx.fillStyle = COLOR.dim;
      ctx.fillText(this.spec.footer, MARGIN, PAGE_H - 43);
      const pageText = `第 ${i + 1} / ${total} 頁`;
      const w = ctx.measureText(pageText).width;
      ctx.fillText(pageText, MARGIN + CONTENT_W - w, PAGE_H - 43);
      // Project footprint + export date, second footer line on every
      // page of every report type; the repo path is a clickable link.
      const footprint = pdfFootprintLabel();
      ctx.fillText(footprint, MARGIN, PAGE_H - 29);
      this.links.push({
        page: i,
        x: MARGIN,
        y: PAGE_H - 38,
        w: ctx.measureText(PDF_FOOTPRINT_REPO).width,
        h: 12,
        url: PDF_FOOTPRINT_URL,
      });
    });
  }

  async render(
    onProgress?: (page: number, total: number) => void,
  ): Promise<{ blob: Blob; pages: number }> {
    this.drawTitle();
    for (const b of this.spec.blocks) this.block(b);
    this.drawChrome();

    const jpegs: Uint8Array[] = [];
    for (let i = 0; i < this.pages.length; i++) {
      const { canvas } = this.pages[i] as PageCanvas;
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.83),
      );
      if (!blob) throw new Error("PDF 產生失敗：頁面影像編碼錯誤");
      jpegs.push(new Uint8Array(await blob.arrayBuffer()));
      onProgress?.(i + 1, this.pages.length);
      // Yield so the generating state can paint between pages.
      await new Promise((r) => setTimeout(r, 0));
    }
    return {
      blob: assemblePdf(this.spec, jpegs, this.links),
      pages: this.pages.length,
    };
  }
}

function utf16beHex(text: string): string {
  let hex = "FEFF";
  for (let i = 0; i < text.length; i++) {
    hex += text.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  }
  return `<${hex}>`;
}

function escapePdfUri(url: string): string {
  return encodeURI(url)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function assemblePdf(
  spec: PdfDocumentSpec,
  jpegs: Uint8Array[],
  links: LinkRect[],
): Blob {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (data: string | Uint8Array) => {
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    parts.push(bytes);
    length += bytes.length;
  };
  const obj = (id: number, body: string) => {
    offsets[id] = length;
    push(`${id} 0 obj\n${body}\nendobj\n`);
  };
  const streamObj = (id: number, dict: string, stream: Uint8Array) => {
    offsets[id] = length;
    push(`${id} 0 obj\n${dict}\nstream\n`);
    push(stream);
    push("\nendstream\nendobj\n");
  };

  // Object ids: 1 catalog, 2 pages, 3 info, then per page:
  // page, content, image, followed by that page's link annotations.
  const linksByPage = new Map<number, LinkRect[]>();
  for (const link of links) {
    const list = linksByPage.get(link.page) ?? [];
    list.push(link);
    linksByPage.set(link.page, list);
  }
  let nextId = 4;
  const pageIds: number[] = [];
  const pageObjs: {
    page: number;
    content: number;
    image: number;
    annots: number[];
  }[] = [];
  for (let i = 0; i < jpegs.length; i++) {
    const page = nextId++;
    const content = nextId++;
    const image = nextId++;
    const annots = (linksByPage.get(i) ?? []).map(() => nextId++);
    pageIds.push(page);
    pageObjs.push({ page, content, image, annots });
  }
  const totalObjects = nextId;

  push("%PDF-1.4\n");
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  obj(1, `<< /Type /Catalog /Pages 2 0 R >>`);
  obj(
    2,
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${jpegs.length} >>`,
  );
  obj(
    3,
    `<< /Title ${utf16beHex(spec.title)} /Creator (Muse) /Producer (Muse PDF export) >>`,
  );

  const imgW = Math.round(PAGE_W * SCALE);
  const imgH = Math.round(PAGE_H * SCALE);
  pageObjs.forEach((ids, i) => {
    const annotsPart = ids.annots.length
      ? ` /Annots [${ids.annots.map((id) => `${id} 0 R`).join(" ")}]`
      : "";
    obj(
      ids.page,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
        `/Resources << /XObject << /Im${i} ${ids.image} 0 R >> >> ` +
        `/Contents ${ids.content} 0 R${annotsPart} >>`,
    );
    const content = `q ${PAGE_W} 0 0 ${PAGE_H} 0 0 cm /Im${i} Do Q`;
    streamObj(
      ids.content,
      `<< /Length ${encoder.encode(content).length} >>`,
      encoder.encode(content),
    );
    const jpeg = jpegs[i] as Uint8Array;
    streamObj(
      ids.image,
      `<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`,
      jpeg,
    );
    (linksByPage.get(i) ?? []).forEach((link, j) => {
      const x1 = link.x.toFixed(2);
      const y1 = (PAGE_H - (link.y + link.h)).toFixed(2);
      const x2 = (link.x + link.w).toFixed(2);
      const y2 = (PAGE_H - link.y).toFixed(2);
      obj(
        ids.annots[j] as number,
        `<< /Type /Annot /Subtype /Link /Rect [${x1} ${y1} ${x2} ${y2}] /Border [0 0 0] ` +
          `/A << /Type /Action /S /URI /URI (${escapePdfUri(link.url)}) >> >>`,
      );
    });
  });

  const xrefStart = length;
  let xref = `xref\n0 ${totalObjects}\n0000000000 65535 f \n`;
  for (let id = 1; id < totalObjects; id++) {
    xref += `${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n \n`;
  }
  push(xref);
  push(
    `trailer\n<< /Size ${totalObjects} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  );
  return new Blob(parts as BlobPart[], { type: "application/pdf" });
}

export async function generatePdf(
  spec: PdfDocumentSpec,
  onProgress?: (page: number, total: number) => void,
): Promise<{ blob: Blob; pages: number }> {
  return new PdfRenderer(spec).render(onProgress);
}

interface ExportResult {
  url: string;
  filename: string;
  pages: number;
  sizeKb: number;
  file: File;
}

/**
 * 「導出 PDF」按鈕：產生後自動下載，並保留下載連結（自動下載被攔截時可
 * 手動點選）；裝置支援檔案分享時另提供分享按鈕（存到檔案／傳送）。
 */
export function ExportPdfButton(props: {
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  build: () => PdfDocumentSpec;
}) {
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState("");
  const urlRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );

  const canShareFile =
    result !== null &&
    typeof navigator !== "undefined" &&
    typeof navigator.canShare === "function" &&
    navigator.canShare({ files: [result.file] });

  const run = async () => {
    setWorking(true);
    setError("");
    setProgress("排版中…");
    try {
      // Let the working state paint before the synchronous layout pass.
      await new Promise((r) => setTimeout(r, 30));
      const spec = props.build();
      const filename = sanitizeFilename(spec.filename);
      const { blob, pages } = await generatePdf(spec, (page, total) =>
        setProgress(`產生 PDF 中…第 ${page}/${total} 頁`),
      );
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      const file = new File([blob], filename, { type: "application/pdf" });
      setResult({
        url,
        filename,
        pages,
        sizeKb: Math.max(1, Math.round(blob.size / 1024)),
        file,
      });
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      setError(
        e instanceof Error ? `導出失敗：${e.message}` : "導出失敗，請再試一次。",
      );
    } finally {
      setWorking(false);
      setProgress("");
    }
  };

  const share = async () => {
    if (!result) return;
    try {
      await navigator.share({ files: [result.file], title: result.filename });
    } catch {
      // User dismissed the share sheet; the download link remains available.
    }
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        aria-label={props.ariaLabel ?? props.label}
        onClick={run}
        disabled={working || props.disabled}
        className={
          props.className ??
          "rounded-md border border-[var(--teal)] px-3 py-1.5 text-sm font-semibold text-[var(--teal)] disabled:cursor-not-allowed disabled:opacity-50"
        }
      >
        {working ? progress || "產生 PDF 中…" : props.label}
      </button>
      {result && !working && (
        <span className="inline-flex flex-wrap items-center gap-2 text-xs text-[var(--dim)]">
          <span role="status">
            已產生 {result.pages} 頁・{result.sizeKb} KB
          </span>
          <a
            href={result.url}
            download={result.filename}
            aria-label={`下載 PDF ${result.filename}`}
            className="font-semibold text-[var(--teal)] underline"
          >
            下載 PDF
          </a>
          {canShareFile && (
            <button
              type="button"
              onClick={share}
              aria-label={`分享 PDF ${result.filename}`}
              className="font-semibold text-[var(--teal)] underline"
            >
              分享／存檔
            </button>
          )}
        </span>
      )}
      {error && (
        <span role="alert" className="text-xs text-[var(--down)]">
          {error}
        </span>
      )}
    </span>
  );
}
