/**
 * Plantilla común de los PDFs: encabezado con marca, tarjetas de totales,
 * tablas que continúan de hoja en hoja repitiendo el encabezado, barras, avisos
 * y pie numerado. Todo con coordenadas explícitas: el cursor de PDFKit
 * arrastraba la sangría de un bloque al siguiente.
 */
import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import { getSetting, getSettingBool } from '../settings.service.js';
import { brandSettingOrAppName } from '../../utils/brand.js';
import { getTodayISO, formatDateAR } from '../../utils/date.js';

const C = {
  ink: '#1f2937', gray: '#6b7280', light: '#9ca3af', line: '#e5e7eb', band: '#f9fafb',
  green: '#15803d', greenBar: '#16a34a', greenBg: '#f0fdf4', greenLine: '#86efac',
  amberBg: '#fffbeb', amberLine: '#fde68a', amberInk: '#92400e',
};
const LEFT = 42;
const WIDTH = 511; // A4 (595) menos los márgenes
const BOTTOM = 782;

/**
 * Las tipografías de PDFKit solo traen el juego de Windows (cp1252): una flecha
 * o un emoji de una observación salen como basura. Se traduce o se saca.
 */
export function pdfText(value: string): string {
  return value
    .replace(/→/g, '›')
    .replace(/−/g, '-')
    .replace(/[^\n\x20-\x7e\xa0-\xff€‚„…†‡‰Š‹ŒŽ‘’“”•–—™š›œžŸ]/gu, '')
    .replace(/ {2,}/g, ' ');
}

export interface Column {
  label: string;
  /** Peso relativo del ancho. */
  w: number;
  align?: 'left' | 'right';
}

export interface Kpi { label: string; value: string; hint?: string; main?: boolean }

export class ReportDoc {
  private doc: PDFKit.PDFDocument;
  private chunks: Buffer[] = [];
  private y = 42;
  private done: Promise<Buffer>;

  private constructor() {
    this.doc = new PDFDocument({ size: 'A4', margin: 42, bufferPages: true });
    this.doc.on('data', (c: Buffer) => this.chunks.push(c));
    this.done = new Promise(resolve => this.doc.on('end', () => resolve(Buffer.concat(this.chunks))));
  }

  static async create(title: string, subtitle: string, owner?: string | null): Promise<ReportDoc> {
    const r = new ReportDoc();
    await r.header(pdfText(title), pdfText(subtitle), owner ? pdfText(owner) : null);
    return r;
  }

  private async header(title: string, subtitle: string, owner: string | null) {
    const brand = await brandSettingOrAppName('AGRO_REPORT_BRAND_NAME');
    const showLogo = (await getSettingBool('AGRO_REPORT_SHOW_LOGO')) === true;
    const logo = showLogo ? String((await getSetting('AGRO_REPORT_LOGO_PATH')) || '') : '';
    let hasLogo = false;
    if (logo && fs.existsSync(logo)) {
      try { this.doc.image(logo, LEFT + WIDTH - 90, 36, { fit: [90, 30], align: 'right' }); hasLogo = true; } catch { /* logo ilegible */ }
    }
    this.doc.font('Helvetica-Bold').fontSize(18).fillColor(C.ink).text(title, LEFT, 42, { width: WIDTH - 130 });
    const afterTitle = this.doc.y;
    this.doc.font('Helvetica').fontSize(9.5).fillColor(C.gray).text(subtitle, LEFT, afterTitle + 2, { width: WIDTH - 130 });
    const bottom = this.doc.y;
    const brandY = hasLogo ? 68 : 44;
    this.doc.font('Helvetica-Bold').fontSize(13).fillColor(C.green).text(brand, LEFT + WIDTH - 125, brandY, { width: 125, align: 'right' });
    if (owner) this.doc.font('Helvetica').fontSize(9).fillColor(C.gray).text(owner, LEFT + WIDTH - 125, brandY + 17, { width: 125, align: 'right', lineBreak: false });
    this.y = Math.max(bottom, brandY + (owner ? 28 : 16)) + 8;
    this.doc.moveTo(LEFT, this.y).lineTo(LEFT + WIDTH, this.y).lineWidth(2.5).strokeColor(C.greenBar).stroke();
    this.y += 14;
  }

  /** Hoja nueva si no entran `need` puntos. */
  private room(need: number): boolean {
    if (this.y + need <= BOTTOM) return false;
    this.doc.addPage();
    this.y = 42;
    return true;
  }

  kpis(raw: Kpi[]) {
    const items = raw.map(k => ({ ...k, label: pdfText(k.label), value: pdfText(k.value), hint: k.hint ? pdfText(k.hint) : undefined }));
    const gap = 8;
    const weights = items.map(k => (k.main ? 1.3 : 1));
    const total = weights.reduce((a, b) => a + b, 0);
    this.room(64);
    let x = LEFT;
    items.forEach((k, i) => {
      const w = ((WIDTH - gap * (items.length - 1)) * weights[i]) / total;
      this.doc.roundedRect(x, this.y, w, 58, 5).lineWidth(0.8)
        .fillAndStroke(k.main ? C.greenBg : '#ffffff', k.main ? C.greenLine : C.line);
      this.doc.font('Helvetica').fontSize(8).fillColor(C.gray).text(k.label, x + 9, this.y + 8, { width: w - 18, lineBreak: false });
      let size = 16;
      this.doc.font('Helvetica-Bold');
      while (size > 9 && this.doc.fontSize(size).widthOfString(k.value) > w - 18) size -= 0.5;
      this.doc.fillColor(C.ink).text(k.value, x + 9, this.y + 21, { width: w - 18, lineBreak: false });
      if (k.hint) this.doc.font('Helvetica').fontSize(8).fillColor(C.gray).text(k.hint, x + 9, this.y + 43, { width: w - 18, lineBreak: false, ellipsis: true });
      x += w + gap;
    });
    this.y += 68;
  }

  section(title: string) {
    this.room(60); // el título nunca queda solo al pie de la hoja
    this.y += 6;
    this.doc.font('Helvetica-Bold').fontSize(9.5).fillColor(C.green).text(pdfText(title).toUpperCase(), LEFT, this.y, { width: WIDTH, characterSpacing: 0.4 });
    this.y = this.doc.y + 5;
  }

  table(columns: Column[], rawRows: string[][], rawOpts: { total?: string[] } = {}) {
    // Una celda más alta que la hoja desarma la tabla: se recorta.
    const cell = (t: string) => { const clean = pdfText(t); return clean.length > 300 ? `${clean.slice(0, 297)}...` : clean; };
    const rows = rawRows.map(r => r.map(cell));
    const opts = { total: rawOpts.total?.map(pdfText) };
    const weight = columns.reduce((a, c) => a + c.w, 0);
    const widths = columns.map(c => (WIDTH * c.w) / weight);
    const pad = 4;
    const draw = (cells: string[], font: string, size: number, color: string): number => {
      this.doc.font(font).fontSize(size);
      const h = Math.max(...cells.map((t, i) => this.doc.heightOfString(t || ' ', { width: widths[i] - pad * 2 }))) + 7;
      let x = LEFT;
      cells.forEach((t, i) => {
        this.doc.fillColor(color).text(t, x + pad, this.y + 4, { width: widths[i] - pad * 2, align: columns[i].align ?? 'left' });
        x += widths[i];
      });
      return h;
    };
    const rule = (color: string) => this.doc.moveTo(LEFT, this.y).lineTo(LEFT + WIDTH, this.y).lineWidth(0.6).strokeColor(color).stroke();
    const head = () => { this.y += draw(columns.map(c => c.label), 'Helvetica-Bold', 8, C.gray); rule(C.light); };
    const height = (cells: string[]) => {
      this.doc.font('Helvetica').fontSize(8.5);
      return Math.max(...cells.map((t, i) => this.doc.heightOfString(t || ' ', { width: widths[i] - pad * 2 }))) + 7;
    };

    this.room(40);
    head();
    for (const row of rows) {
      if (this.room(height(row))) head();
      this.y += draw(row, 'Helvetica', 8.5, C.ink);
      rule(C.line);
    }
    if (opts.total) {
      if (this.room(20)) head();
      this.doc.rect(LEFT, this.y, WIDTH, height(opts.total)).fill(C.band);
      this.y += draw(opts.total, 'Helvetica-Bold', 8.5, C.ink);
      rule(C.light);
    }
    this.y += 8;
  }

  /** Barras horizontales: la identidad la lleva el nombre, no el color. */
  bars(items: Array<{ label: string; value: number; text: string }>) {
    const max = Math.max(1, ...items.map(i => i.value));
    for (const i of items) {
      this.room(15);
      this.doc.font('Helvetica').fontSize(8.5).fillColor(C.ink).text(pdfText(i.label), LEFT, this.y, { width: 118, lineBreak: false, ellipsis: true });
      this.doc.rect(LEFT + 124, this.y + 0.5, Math.max(2, (270 * i.value) / max), 7.5).fill(C.greenBar);
      this.doc.fillColor(C.ink).text(pdfText(i.text), LEFT + 400, this.y, { width: WIDTH - 400, align: 'right', lineBreak: false });
      this.y += 14;
    }
    this.y += 6;
  }

  text(raw: string, opts: { muted?: boolean; size?: number } = {}) {
    const content = pdfText(raw);
    this.doc.font('Helvetica').fontSize(opts.size ?? 9);
    const h = this.doc.heightOfString(content, { width: WIDTH });
    this.room(h + 4);
    this.doc.fillColor(opts.muted ? C.gray : C.ink).text(content, LEFT, this.y, { width: WIDTH });
    this.y = this.doc.y + 5;
  }

  notice(lines: string[]) {
    if (!lines.length) return;
    const body = pdfText(lines.join('\n'));
    this.doc.font('Helvetica').fontSize(8.5);
    const h = this.doc.heightOfString(body, { width: WIDTH - 20 }) + 16;
    this.room(h + 6);
    this.y += 4;
    this.doc.roundedRect(LEFT, this.y, WIDTH, h, 5).lineWidth(0.8).fillAndStroke(C.amberBg, C.amberLine);
    this.doc.fillColor(C.amberInk).text(body, LEFT + 10, this.y + 8, { width: WIDTH - 20 });
    this.y += h + 8;
  }

  async finish(footnote: string): Promise<{ buffer: Buffer; pages: number }> {
    const range = this.doc.bufferedPageRange();
    const date = formatDateAR(getTodayISO());
    for (let i = 0; i < range.count; i++) {
      this.doc.switchToPage(range.start + i);
      // Sin esto, escribir bajo el margen inferior abre una hoja en blanco.
      this.doc.page.margins.bottom = 0;
      this.doc.font('Helvetica').fontSize(7.5).fillColor(C.light)
        .text(pdfText(footnote), LEFT, 800, { width: WIDTH - 150, lineBreak: false, ellipsis: true })
        .text(`Generado el ${date} · ${i + 1} de ${range.count}`, LEFT + WIDTH - 145, 800, { width: 145, align: 'right', lineBreak: false });
    }
    this.doc.end();
    return { buffer: await this.done, pages: range.count };
  }
}
