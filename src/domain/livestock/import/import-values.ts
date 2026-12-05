/**
 * Cómo se lee cada celda: categoría, raza, lote, fecha, número, caravana.
 * Todo determinístico y sin base de datos.
 */
import type { Cell } from '../../../utils/spreadsheet.js';
import { excelSerialToISO } from '../../../utils/spreadsheet.js';
import { LivestockService } from '../livestock.service.js';
import { LIVESTOCK_CATEGORIES, type LivestockCategory } from '../livestock.types.js';
import { normalizeBreed, breedKey } from '../../../utils/livestock-breeds.js';
import { compactEntityName, entityNameKey, uniqueNearName } from '../../../utils/entity-matcher.js';
import { parseNumberAR } from '../../../utils/number-ar.js';
import { normalizeAnimalId, parseAnimalId } from '../../../utils/animal-id.js';
import {
  LIVESTOCK_CATEGORY_ABBREVIATIONS, AMBIGUOUS_CALF_RE, BREED_SPREADSHEET_ALIASES,
} from '../../../utils/lexicon.js';

export const foldText = (s: string): string =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\.+$/g, '').replace(/\s+/g, ' ').trim();

/** "-", "s/c", "n/a": el productor quiso decir que no hay dato. */
export const isBlank = (s: string): boolean => /^(|-+|s\/?[cd]|n\/?a|sin dato|sin caravana|ninguna?)$/i.test(s.trim());

// ── Categoría ──

export type CategoryReading = LivestockCategory | 'by_sex' | null;

export function readCategory(raw: string): CategoryReading {
  const key = foldText(raw).replace(/\./g, '');
  if (AMBIGUOUS_CALF_RE.test(key)) return 'by_sex';
  const direct = LivestockService.normalizeCategory(key);
  if (direct) return direct;
  const abbr = LIVESTOCK_CATEGORY_ABBREVIATIONS[key];
  return abbr && LIVESTOCK_CATEGORIES.includes(abbr as LivestockCategory) ? (abbr as LivestockCategory) : null;
}

// ── Raza ──

export function readBreed(raw: string): { name: string; known: boolean } {
  const alias = BREED_SPREADSHEET_ALIASES[breedKey(raw)];
  if (alias) return { name: alias, known: true };
  const def = normalizeBreed(raw);
  if (def) return { name: def.name, known: true };
  return { name: raw.trim().replace(/\s+/g, ' '), known: false };
}

// ── Ubicación ──

export interface ImportLocation {
  /** "plot:12" | "corral:3" */
  ref: string;
  type: 'plot' | 'corral';
  id: number;
  fieldId: number;
  fieldName: string;
  name: string;
  feedlotName?: string;
  /** Capacidad del corral (se advierte, nunca bloquea). */
  capacity?: number | null;
  label: string;
}

export interface LocationReading {
  location: ImportLocation | null;
  /** Varias coinciden: hay que elegir. */
  ambiguous: ImportLocation[];
  suggestion: ImportLocation | null;
}

export function readLocation(raw: string, fieldRaw: string, all: ImportLocation[]): LocationReading {
  const none = { location: null, ambiguous: [], suggestion: null };
  const whole = compactEntityName(raw);
  // "Norte · La Esperanza" (como se muestra en pantalla).
  const labelled = all.filter((l) => compactEntityName(l.label) === whole);
  if (labelled.length === 1) return { location: labelled[0], ambiguous: [], suggestion: null };

  let pool = all;
  if (fieldRaw.trim()) {
    const field = compactEntityName(fieldRaw);
    pool = all.filter((l) => compactEntityName(l.fieldName) === field || entityNameKey(l.fieldName) === entityNameKey(fieldRaw));
    if (pool.length === 0) return none;
  }

  const prefix = foldText(raw).match(/^(corral|lote|potrero)\s+(.+)$/);
  const scoped = prefix ? pool.filter((l) => (prefix[1] === 'corral' ? l.type === 'corral' : l.type === 'plot')) : pool;
  const names = prefix ? [raw, raw.trim().slice(prefix[1].length).trim()] : [raw];

  for (const name of names) {
    const key = compactEntityName(name);
    const exact = scoped.filter((l) => compactEntityName(l.name) === key);
    if (exact.length === 1) return { location: exact[0], ambiguous: [], suggestion: null };
    if (exact.length > 1) return { location: null, ambiguous: exact, suggestion: null };
  }
  const loose = entityNameKey(names[names.length - 1]);
  if (loose) {
    const equivalent = scoped.filter((l) => entityNameKey(l.name) === loose);
    if (equivalent.length === 1) return { location: equivalent[0], ambiguous: [], suggestion: null };
    if (equivalent.length > 1) return { location: null, ambiguous: equivalent, suggestion: null };
  }
  const near = uniqueNearName(names[names.length - 1], scoped.map((l) => l.name));
  const suggestion = near ? scoped.find((l) => compactEntityName(l.name) === near) ?? null : null;
  return { location: null, ambiguous: [], suggestion };
}

// ── Fechas ──

const MONTHS: Record<string, number> = {
  ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12,
};

function buildDate(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

export interface DateReading { iso: string | null; error?: string }

export function readDate(cell: Cell, today: string): DateReading {
  const raw = cell.text.trim();
  if (cell.date) return { iso: cell.date };
  if (cell.num !== undefined || /^\d{5}$/.test(raw)) {
    const iso = excelSerialToISO(cell.num ?? Number(raw));
    // Entre 1990 y hoy+1 año: si no, no era una fecha.
    if (iso && iso >= '1990-01-01' && iso <= `${Number(today.slice(0, 4)) + 1}-12-31`) return { iso };
    return { iso: null, error: `«${raw}» no es una fecha.` };
  }
  const fullYear = (y: string) => (y.length === 4 ? Number(y) : Number(y) <= Number(today.slice(2, 4)) ? 2000 + Number(y) : 1900 + Number(y));

  let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/);
  if (m) {
    const iso = buildDate(Number(m[1]), Number(m[2]), Number(m[3]));
    return iso ? { iso } : { iso: null, error: `La fecha ${raw} no existe.` };
  }
  m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?: .*)?$/);
  if (m) {
    const [d, mo] = [Number(m[1]), Number(m[2])];
    const iso = buildDate(fullYear(m[3]), mo, d);
    if (iso) return { iso };
    if (mo > 12 && d <= 12) return { iso: null, error: `${raw} parece tener el mes antes que el día. Usá día/mes/año.` };
    return { iso: null, error: `La fecha ${raw} no existe.` };
  }
  m = foldText(raw).match(/^(\d{1,2})[- /](?:de )?([a-z]{3,10})\.?[- /](?:de )?(\d{2}|\d{4})$/);
  if (m && MONTHS[m[2].slice(0, 3)]) {
    const iso = buildDate(fullYear(m[3]), MONTHS[m[2].slice(0, 3)], Number(m[1]));
    if (iso) return { iso };
  }
  return { iso: null, error: `No entiendo la fecha «${raw}». Usá día/mes/año, por ejemplo 15/03/2024.` };
}

// ── Números ──

export function readNumber(cell: Cell, unit?: RegExp): number | null {
  if (cell.num !== undefined) return cell.num;
  let raw = cell.text.trim();
  if (unit) raw = raw.replace(unit, '').trim();
  return parseNumberAR(raw);
}

// ── Sexo ──

export function readSex(raw: string): 'M' | 'H' | null {
  const key = foldText(raw);
  if (/^(m|macho|machos)$/.test(key)) return 'M';
  if (/^(h|f|hembra|hembras|femenino)$/.test(key)) return 'H';
  return null;
}

// ── Caravanas ──

export interface IdReading {
  /** Valor a guardar (con el cero repuesto si Excel lo sacó). */
  value: string | null;
  normalized: string;
  error?: string;
  warning?: string;
}

export function readAnimalId(raw: string, kind: 'rfid' | 'visual', fromNumberCell = false): IdReading {
  const text = raw.trim();
  const fail = (error: string): IdReading => ({ value: null, normalized: '', error });
  if (/^\d([.,]\d+)?e\+?\d+$/i.test(text)) {
    return fail('Excel convirtió la caravana en notación científica y se perdieron dígitos. Poné la columna como Texto y volvé a cargar el número, o corregilo acá.');
  }
  let normalized = normalizeAnimalId(text);
  if (!normalized || !/\d/.test(normalized)) return fail(`«${text}» no es una caravana.`);
  if (normalized.length > 24) return fail('La caravana es demasiado larga.');
  let warning: string | undefined;
  let value = text;

  if (kind === 'rfid') {
    // Como número, Excel saca los ceros de adelante: solo se repone cuando no hay dudas.
    if (fromNumberCell && normalized.length !== 15 && normalized.length !== 10 && !/^32\d{12}$/.test(normalized)) {
      return fail(`Excel guardó «${text}» como número y puede haber perdido ceros de adelante. Poné la columna como Texto y volvé a escribir la caravana.`);
    }
    if (/^32\d{12}$/.test(normalized)) {
      normalized = `0${normalized}`;
      value = normalized;
      warning = 'Tenía 14 dígitos (Excel saca el 0 de adelante): lo repuse.';
    } else {
      const parsed = parseAnimalId(text);
      if (parsed.warning) warning = parsed.warning;
    }
  }
  if (value.length > 40) value = normalized;
  return { value, normalized, warning };
}
