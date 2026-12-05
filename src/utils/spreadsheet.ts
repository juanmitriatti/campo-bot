/**
 * Lectura de planillas subidas por el usuario (CSV y .xlsx) y escritura de
 * .xlsx simples (plantillas y filas con error). Sin dependencias nuevas: un
 * .xlsx es un zip de XML y alcanza con zlib.
 *
 * El archivo es de un tercero: todo tiene tope (tamaño, descompresión, filas,
 * columnas). Las fórmulas no se evalúan: se usa el valor que guardó Excel.
 */
import { inflateRawSync, deflateRawSync, crc32 } from 'node:zlib';
import iconv from 'iconv-lite';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_DATA_ROWS = 5000;
export const MAX_COLUMNS = 60;
/** Ningún dato de hacienda es más largo: una celda gigante no llega a las validaciones. */
const MAX_CELL_CHARS = 1000;
const MAX_ENTRY_BYTES = 60 * 1024 * 1024;
const MAX_TOTAL_BYTES = 120 * 1024 * 1024;
/** Filas físicas que se leen: datos + encabezados y títulos de arriba. */
const MAX_SHEET_ROWS = MAX_DATA_ROWS + 50;

export interface Cell {
  /** Cómo se muestra. Un número entero largo nunca va en notación científica. */
  text: string;
  /** Presente solo si la celda guarda un número (xlsx). */
  num?: number;
  /** Fecha ISO si la celda tiene formato de fecha (xlsx). */
  date?: string;
  /** Problema de la celda en sí (#N/A, fórmula sin valor). */
  error?: string;
}

export interface Sheet {
  name: string;
  /** Fila i = fila i+1 de la planilla (las vacías se conservan). */
  rows: Cell[][];
  /** Se cortó por exceso de filas. */
  truncated?: boolean;
}

export class SpreadsheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpreadsheetError';
  }
}

const EMPTY: Cell = { text: '' };
/** Errores de fórmula tal como quedan en un CSV (Excel en castellano o inglés). */
const EXCEL_ERROR_RE = /^#(¡?DIV\/0!|N\/A|¿?NOMBRE\?|NAME\?|¡?VALOR!|VALUE!|¡?REF!|¡?NUM!|¡?NULO!|NULL!)$/i;

export function readSpreadsheet(buffer: Buffer, fileName: string): Sheet[] {
  if (buffer.length === 0) throw new SpreadsheetError('El archivo está vacío.');
  if (buffer.length > MAX_FILE_BYTES) throw new SpreadsheetError('El archivo pesa más de 10 MB. Dividilo en partes.');

  // OLE2: .xls anterior a 2007 (o un .xlsx con contraseña).
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0xd0cf11e0) {
    throw new SpreadsheetError(
      'Es un Excel en formato antiguo (.xls) o con contraseña. Abrilo y usá «Guardar como» → Libro de Excel (.xlsx) o CSV.',
    );
  }
  const isZip = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
  if (isZip) return readXlsx(buffer);
  if (/\.(xlsx|xlsm)$/i.test(fileName)) throw new SpreadsheetError('El archivo no es un Excel válido (puede estar dañado).');
  if (/\.(pdf|jpe?g|png|docx?|zip|ods)$/i.test(fileName) || buffer.subarray(0, 4000).includes(0) && !hasUtf16Bom(buffer)) {
    throw new SpreadsheetError('No es una planilla. Subí un Excel (.xlsx) o un CSV.');
  }
  return [readCsv(buffer)];
}

// ───────────────────────── CSV ─────────────────────────

function hasUtf16Bom(b: Buffer): boolean {
  return b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff));
}

function decodeText(buffer: Buffer): string {
  if (hasUtf16Bom(buffer)) return iconv.decode(buffer, buffer[0] === 0xff ? 'utf16-le' : 'utf16-be').replace(/^﻿/, '');
  const utf8 = buffer.toString('utf8');
  // Excel en Windows exporta en la codificación ANSI: los acentos salen como U+FFFD en UTF-8.
  if (utf8.includes('�')) return iconv.decode(buffer, 'windows-1252');
  return utf8.replace(/^﻿/, '');
}

/**
 * Separador: el que aparece la MISMA cantidad de veces en más líneas. Contar
 * apariciones sueltas elegía ";" por una sola observación en un CSV con comas.
 */
function detectDelimiter(text: string): string {
  const candidates = ['\t', ';', '|', ',']; // a igual consistencia, en este orden
  const lines: Array<Record<string, number>> = [];
  let counts: Record<string, number> = { '\t': 0, ';': 0, '|': 0, ',': 0 };
  let quoted = false;
  let content = false;
  for (let i = 0; i < Math.min(text.length, 40_000) && lines.length < 30; i++) {
    const ch = text[i];
    if (ch === '"') { quoted = !quoted; content = true; }
    else if (!quoted && ch === '\n') {
      if (content) lines.push(counts);
      counts = { '\t': 0, ';': 0, '|': 0, ',': 0 };
      content = false;
    } else if (!quoted && ch in counts) { counts[ch]++; content = true; }
    else if (ch !== '\r') content = true;
  }
  if (content && lines.length < 30) lines.push(counts);

  let best = ',';
  let bestScore = 0;
  for (const d of candidates) {
    const frequency = new Map<number, number>();
    for (const line of lines) if (line[d] > 0) frequency.set(line[d], (frequency.get(line[d]) ?? 0) + 1);
    const score = Math.max(0, ...frequency.values());
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

function readCsv(buffer: Buffer): Sheet {
  let text = decodeText(buffer);
  let delimiter: string | null = null;
  const sep = text.match(/^sep=(.)\r?\n/i);
  if (sep) { delimiter = sep[1]; text = text.slice(sep[0].length); }
  const d = delimiter ?? detectDelimiter(text);

  const rows: Cell[][] = [];
  let row: Cell[] = [];
  let field = '';
  let quoted = false;
  let truncated = false;

  const pushField = () => {
    if (row.length < MAX_COLUMNS) {
      let value = field.trim().slice(0, MAX_CELL_CHARS);
      // ="032..." es la forma de Excel de forzar texto.
      const forced = value.match(/^="(.*)"$/);
      if (forced) value = forced[1];
      row.push(EXCEL_ERROR_RE.test(value)
        ? { text: value, error: `La celda tiene un error de Excel (${value}).` }
        : { text: value });
    }
    field = '';
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field.trim() === '') { quoted = true; field = ''; }
    else if (ch === d) pushField();
    else if (ch === '\n') {
      pushRow();
      if (rows.length >= MAX_SHEET_ROWS) { truncated = i < text.length - 1; break; }
    } else if (ch !== '\r') field += ch;
  }
  if (quoted) throw new SpreadsheetError('El CSV tiene una comilla sin cerrar. Revisalo o exportalo de nuevo.');
  if (!truncated && (field !== '' || row.length > 0)) pushRow();
  return { name: 'CSV', rows, truncated };
}

// ───────────────────────── XLSX ─────────────────────────

function readZip(buffer: Buffer): Map<string, () => Buffer> {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66_000); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new SpreadsheetError('El Excel está dañado o incompleto.');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map<string, () => Buffer>();
  let total = 0;

  for (let n = 0; n < count && n < 5000; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    entries.set(name, () => {
      if (local + 30 > buffer.length) throw new SpreadsheetError('El Excel está dañado.');
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + compressed);
      let out: Buffer;
      try {
        out = method === 0 ? data : inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch {
        throw new SpreadsheetError('El Excel está dañado o es demasiado grande por dentro.');
      }
      total += out.length;
      if (total > MAX_TOTAL_BYTES) throw new SpreadsheetError('El Excel es demasiado grande por dentro. Dividilo en partes.');
      return out;
    });
  }
  return entries;
}

function decodeXml(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (m, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return m ? decodeXml(m[1]) : null;
};

/** Los prefijos de namespace ("x:row") se sacan una vez, al leer. */
const stripPrefixes = (xml: string) => xml.replace(/<(\/?)[A-Za-z][A-Za-z0-9]{0,15}:/g, '<$1');

interface XmlElement { attrs: string; body: string; start: number; end: number }

/**
 * Recorre <name>…</name> avanzando SIEMPRE hacia adelante (indexOf). Con
 * expresiones regulares, una planilla armada con miles de etiquetas sin cerrar
 * costaba el cuadrado de su tamaño y colgaba el servidor.
 */
function* elements(xml: string, name: string): Generator<XmlElement> {
  const open = `<${name}`;
  const close = `</${name}>`;
  let from = 0;
  for (;;) {
    const start = xml.indexOf(open, from);
    if (start < 0) return;
    const after = xml[start + open.length];
    if (after !== '>' && after !== '/' && after !== ' ' && after !== '\n' && after !== '\r' && after !== '\t') {
      from = start + open.length;
      continue;
    }
    const tagEnd = xml.indexOf('>', start + open.length);
    if (tagEnd < 0) return;
    if (xml[tagEnd - 1] === '/') {
      yield { attrs: xml.slice(start + open.length, tagEnd - 1), body: '', start, end: tagEnd + 1 };
      from = tagEnd + 1;
      continue;
    }
    const closeAt = xml.indexOf(close, tagEnd + 1);
    if (closeAt < 0) throw new SpreadsheetError('El Excel está dañado (etiquetas sin cerrar).');
    yield { attrs: xml.slice(start + open.length, tagEnd), body: xml.slice(tagEnd + 1, closeAt), start, end: closeAt + close.length };
    from = closeAt + close.length;
  }
}

const first = (xml: string, name: string): XmlElement | null => elements(xml, name).next().value ?? null;

/** Texto de los <t> de un bloque (rich text incluido), sin los de fonética. */
function textRuns(xml: string): string {
  let clean = '';
  let from = 0;
  for (const r of elements(xml, 'rPh')) { clean += xml.slice(from, r.start); from = r.end; }
  clean += xml.slice(from);
  let out = '';
  for (const t of elements(clean, 't')) {
    out += decodeXml(t.body);
    if (out.length > MAX_CELL_CHARS) break;
  }
  return out.slice(0, MAX_CELL_CHARS);
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 36, 50, 57]);

function dateStyles(stylesXml: string): Set<number> {
  const custom = new Set<number>();
  for (const m of elements(stylesXml, 'numFmt')) {
    const id = Number(attr(m.attrs, 'numFmtId'));
    // Se sacan literales, colores y secciones entre corchetes antes de buscar d/y.
    const code = (attr(m.attrs, 'formatCode') ?? '').slice(0, 200).replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    if (/[dy]/i.test(code)) custom.add(id);
  }
  const result = new Set<number>();
  let index = 0;
  for (const m of elements(first(stylesXml, 'cellXfs')?.body ?? '', 'xf')) {
    const fmt = Number(attr(m.attrs, 'numFmtId') ?? 0);
    if (BUILTIN_DATE_FORMATS.has(fmt) || custom.has(fmt)) result.add(index);
    index++;
  }
  return result;
}

/** Número de serie de Excel → fecha ISO. */
export function excelSerialToISO(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 80_000) return null;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return new Date(epoch + Math.floor(serial) * 86_400_000).toISOString().slice(0, 10);
}

function plainNumber(n: number): string {
  if (Number.isInteger(n)) return Math.abs(n) < 1e21 ? n.toFixed(0) : String(n);
  // 398.49999999999994 → 398.5
  return String(Number(n.toPrecision(12)));
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

function readXlsx(buffer: Buffer): Sheet[] {
  const zip = readZip(buffer);
  const read = (name: string): string => {
    const entry = zip.get(name);
    return entry ? stripPrefixes(entry().toString('utf8')) : '';
  };
  const workbook = read('xl/workbook.xml');
  if (!workbook) throw new SpreadsheetError('No es un libro de Excel. Subí un .xlsx o un CSV.');

  const rels = new Map<string, string>();
  for (const m of elements(read('xl/_rels/workbook.xml.rels'), 'Relationship')) {
    const id = attr(m.attrs, 'Id');
    let target = attr(m.attrs, 'Target');
    if (!id || !target) continue;
    target = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    rels.set(id, target);
  }

  const shared: string[] = [];
  for (const m of elements(read('xl/sharedStrings.xml'), 'si')) shared.push(textRuns(m.body));
  const dates = dateStyles(read('xl/styles.xml'));
  const date1904 = /date1904="(?:1|true)"/.test(first(workbook, 'workbookPr')?.attrs ?? '');

  const sheets: Sheet[] = [];
  for (const m of elements(workbook, 'sheet')) {
    const state = attr(m.attrs, 'state');
    if (state === 'hidden' || state === 'veryHidden') continue;
    const name = attr(m.attrs, 'name') ?? `Hoja${sheets.length + 1}`;
    const rid = attr(m.attrs, 'r:id') ?? attr(m.attrs, 'id');
    const target = rid ? rels.get(rid) : null;
    if (!target || !zip.has(target)) continue;
    if (sheets.length >= 20) break;
    sheets.push(readSheet(name, read(target), shared, dates, date1904));
  }
  if (sheets.length === 0) throw new SpreadsheetError('El Excel no tiene hojas con datos.');
  return sheets;
}

function readSheet(name: string, xml: string, shared: string[], dates: Set<number>, date1904: boolean): Sheet {
  const rows: Cell[][] = [];
  let truncated = false;
  let nextRow = 1;

  for (const rowElement of elements(xml, 'row')) {
    const rowNumber = Number(attr(rowElement.attrs, 'r') ?? nextRow);
    nextRow = rowNumber + 1;
    if (!rowElement.body) continue;
    const cells: Cell[] = [];
    let nextCol = 0;
    for (const c of elements(rowElement.body, 'c')) {
      const ref = attr(c.attrs, 'r');
      const col = ref ? columnIndex(ref) : nextCol;
      nextCol = col + 1;
      if (col < 0 || col >= MAX_COLUMNS) continue;
      const inner = c.body;
      const type = attr(c.attrs, 't');
      const v = first(inner, 'v')?.body.slice(0, MAX_CELL_CHARS);
      const hasFormula = first(inner, 'f') !== null;
      let cell: Cell = EMPTY;

      if (type === 'inlineStr') cell = { text: textRuns(inner).trim() };
      else if (v === undefined) {
        if (hasFormula) cell = { text: '', error: 'La celda tiene una fórmula sin resultado guardado. Abrí el Excel, guardalo y subilo de nuevo.' };
      } else if (type === 's') cell = { text: (shared[Number(v)] ?? '').trim() };
      else if (type === 'str') cell = { text: decodeXml(v).trim() };
      else if (type === 'b') cell = { text: v === '1' ? 'SI' : 'NO' };
      else if (type === 'e') cell = { text: decodeXml(v), error: `La celda tiene un error de Excel (${decodeXml(v)}).` };
      else if (type === 'd') cell = { text: decodeXml(v).slice(0, 10), date: decodeXml(v).slice(0, 10) };
      else {
        const num = Number(v);
        if (!Number.isFinite(num)) cell = { text: decodeXml(v).trim() };
        else {
          const style = Number(attr(c.attrs, 's') ?? 0);
          const iso = dates.has(style) ? excelSerialToISO(num, date1904) : null;
          cell = iso ? { text: iso.split('-').reverse().join('/'), num, date: iso } : { text: plainNumber(num), num };
        }
      }
      while (cells.length < col) cells.push(EMPTY);
      cells[col] = cell;
    }
    if (!cells.some((x) => x.text !== '' || x.error)) continue;
    if (rowNumber > MAX_SHEET_ROWS) { truncated = true; break; }
    while (rows.length < rowNumber - 1) rows.push([]);
    rows[rowNumber - 1] = cells;
  }
  return { name, rows, truncated };
}

// ─────────────────────── Escritura ───────────────────────

function zipFiles(files: Array<{ name: string; data: string }>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.data, 'utf8');
    const data = deflateRawSync(raw);
    const crc = crc32(raw) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(0x21, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, name, data);
    central.push(dir, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const escapeXml = (s: string) =>
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function columnName(i: number): string {
  let n = i + 1;
  let out = '';
  while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

/**
 * Un .xlsx de una hoja con TODO como texto (formato "@"): así Excel no
 * convierte una caravana de 15 dígitos en 3,2E+14 al abrirlo ni al guardarlo,
 * y nada se interpreta como fórmula.
 */
export function writeXlsx(sheetName: string, rows: string[][]): Buffer {
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) =>
    Math.min(60, Math.max(10, ...rows.slice(0, 200).map((r) => (r[i] ?? '').length + 2))));
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" style="1" customWidth="1"/>`).join('')}</cols>
<sheetData>${rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) =>
    `<c r="${columnName(ci)}${ri + 1}" s="${ri === 0 ? 2 : 1}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(v ?? '')}</t></is></c>`).join('')}</row>`).join('')}</sheetData>
</worksheet>`;

  return zipFiles([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXml(sheetName.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf xfId="0"/><xf xfId="0" numFmtId="49" applyNumberFormat="1"/><xf xfId="0" numFmtId="49" fontId="1" applyNumberFormat="1" applyFont="1"/></cellXfs></styleSheet>` },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}
