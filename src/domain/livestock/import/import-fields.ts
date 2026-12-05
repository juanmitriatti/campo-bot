/**
 * Qué datos acepta la importación y cómo se reconocen las columnas de la
 * planilla (encabezado + contenido). El usuario siempre puede cambiarlo.
 */
import type { Sheet } from '../../../utils/spreadsheet.js';

export type ImportKind = 'animal' | 'group';

export type TargetKey =
  | 'rfid' | 'visual' | 'category' | 'count' | 'location' | 'field' | 'breed'
  | 'sex' | 'birth' | 'entry' | 'weight' | 'mother' | 'origin' | 'notes';

export interface TargetDef {
  key: TargetKey;
  label: string;
  required?: boolean;
  /** Una de las dos caravanas es obligatoria. */
  identifier?: boolean;
  hint?: string;
}

const COMMON_OPTIONAL: TargetDef[] = [
  { key: 'field', label: 'Campo', hint: 'si hay lotes con el mismo nombre' },
  { key: 'breed', label: 'Raza' },
];

export const TARGETS: Record<ImportKind, TargetDef[]> = {
  animal: [
    { key: 'rfid', label: 'Caravana electrónica (RFID)', identifier: true, hint: '15 dígitos (032…)' },
    { key: 'visual', label: 'Caravana visual / número', identifier: true },
    { key: 'category', label: 'Categoría', required: true },
    { key: 'location', label: 'Lote o corral', required: true },
    ...COMMON_OPTIONAL,
    { key: 'sex', label: 'Sexo', hint: 'si no, sale de la categoría' },
    { key: 'birth', label: 'Fecha de nacimiento' },
    { key: 'entry', label: 'Fecha de ingreso' },
    { key: 'weight', label: 'Peso (kg)' },
    { key: 'mother', label: 'Caravana de la madre' },
    { key: 'origin', label: 'Origen / RENSPA' },
    { key: 'notes', label: 'Observaciones' },
  ],
  group: [
    { key: 'category', label: 'Categoría', required: true },
    { key: 'count', label: 'Cantidad de cabezas', required: true },
    { key: 'location', label: 'Lote o corral', required: true },
    ...COMMON_OPTIONAL,
    { key: 'weight', label: 'Peso promedio (kg)' },
    { key: 'entry', label: 'Fecha de ingreso' },
    { key: 'notes', label: 'Observaciones' },
  ],
};

export const TARGET_LABEL = (kind: ImportKind, key: TargetKey): string =>
  TARGETS[kind].find((t) => t.key === key)?.label ?? key;

const HEADER_SYNONYMS: Record<TargetKey, string[]> = {
  rfid: ['caravana electronica', 'caravana rfid', 'rfid', 'eid', 'cii', 'dispositivo', 'chip', 'electronica', 'nro rfid'],
  visual: ['caravana visual', 'visual', 'nro', 'numero', 'n', 'rp', 'manejo', 'nro interno', 'numero interno', 'id interno'],
  category: ['categoria', 'cat', 'tipo', 'clase', 'categ'],
  count: ['cantidad', 'cabezas', 'cant', 'total', 'stock', 'cantidad de cabezas', 'cab'],
  location: ['lote', 'potrero', 'corral', 'ubicacion', 'lote o corral', 'lote corral', 'cuadro'],
  field: ['campo', 'establecimiento', 'estancia'],
  breed: ['raza', 'biotipo'],
  sex: ['sexo'],
  birth: ['fecha de nacimiento', 'fecha nacimiento', 'nacimiento', 'f nac', 'fec nac', 'fecha nac', 'nac'],
  entry: ['fecha de ingreso', 'fecha ingreso', 'ingreso', 'f ingreso', 'fecha de entrada', 'fecha entrada', 'entrada', 'fecha'],
  weight: ['peso', 'kg', 'kilos', 'peso promedio', 'kg promedio', 'kg prom', 'peso kg', 'peso prom'],
  mother: ['madre', 'caravana madre', 'caravana de la madre', 'caravana de madre'],
  origin: ['origen', 'renspa', 'procedencia', 'origen renspa'],
  notes: ['observaciones', 'observacion', 'obs', 'comentario', 'comentarios', 'notas', 'detalle'],
};

/** Columnas que agrega nuestro propio archivo de errores. */
const IGNORED_HEADERS = new Set(['motivo', 'fila original']);

export function headerKey(raw: string): string {
  return raw.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

const ID_LIKE = /^\s*0?\d{9,15}\s*$|^\d([.,]\d+)?e\+?\d+$/i;

export type Confidence = 'alta' | 'media' | 'baja';

export interface ColumnInfo {
  index: number;
  header: string;
  samples: string[];
  suggested: TargetKey | '';
  confidence: Confidence | '';
}

export function detectHeaderRow(sheet: Sheet): number {
  let best = 0;
  let bestScore = -1;
  const all = new Set(Object.values(HEADER_SYNONYMS).flat());
  for (let i = 0; i < Math.min(sheet.rows.length, 15); i++) {
    const cells = (sheet.rows[i] ?? []).filter((c) => c && c.text !== '');
    if (cells.length === 0) continue;
    const known = cells.filter((c) => all.has(headerKey(c.text))).length;
    const words = cells.filter((c) => c.num === undefined && /[a-záéíóúñ]/i.test(c.text)).length;
    const score = known * 10 + words + (cells.length > 1 ? 1 : 0);
    if (score > bestScore) { best = i; bestScore = score; }
  }
  return best + 1;
}

export function columnInfos(sheet: Sheet, headerRow: number): Array<Omit<ColumnInfo, 'suggested' | 'confidence'> & { values: string[] }> {
  const header = sheet.rows[headerRow - 1] ?? [];
  const data = sheet.rows.slice(headerRow).filter((r) => r?.some((c) => c && c.text !== ''));
  const width = Math.max(header.length, ...data.slice(0, 200).map((r) => r.length), 0);
  const out: Array<{ index: number; header: string; samples: string[]; values: string[] }> = [];
  for (let i = 0; i < width; i++) {
    const values = data.slice(0, 200).map((r) => r[i]?.text ?? '').filter((v) => v !== '');
    const name = header[i]?.text ?? '';
    if (!name && values.length === 0) continue;
    out.push({ index: i, header: name || `Columna ${i + 1}`, samples: [...new Set(values)].slice(0, 3), values });
  }
  return out;
}

export function detectKind(sheet: Sheet, headerRow: number): ImportKind {
  const cols = columnInfos(sheet, headerRow);
  const hasCount = cols.some((c) => HEADER_SYNONYMS.count.includes(headerKey(c.header)));
  const hasIds = cols.some((c) => {
    const k = headerKey(c.header);
    if (HEADER_SYNONYMS.rfid.includes(k) || k.includes('caravana')) return true;
    return c.values.length > 0 && c.values.filter((v) => ID_LIKE.test(v)).length / c.values.length > 0.6;
  });
  if (hasIds) return 'animal';
  return hasCount ? 'group' : 'animal';
}

export function suggestMapping(sheet: Sheet, headerRow: number, kind: ImportKind): ColumnInfo[] {
  const cols = columnInfos(sheet, headerRow);
  const allowed = new Set(TARGETS[kind].map((t) => t.key));
  const candidates: Array<{ index: number; key: TargetKey; score: number }> = [];

  for (const c of cols) {
    const h = headerKey(c.header);
    if (IGNORED_HEADERS.has(h)) continue;
    const idShare = c.values.length ? c.values.filter((v) => ID_LIKE.test(v)).length / c.values.length : 0;

    for (const key of Object.keys(HEADER_SYNONYMS) as TargetKey[]) {
      if (!allowed.has(key)) continue;
      const list = HEADER_SYNONYMS[key];
      const exact = list.includes(h);
      const partial = !exact && list.some((s) => s.length >= 4 && (` ${h} `).includes(` ${s} `));
      if (exact) candidates.push({ index: c.index, key, score: 3 });
      else if (partial) candidates.push({ index: c.index, key, score: 2 });
    }
    if (allowed.has('rfid')) {
      // "Caravana" a secas: el contenido dice cuál es.
      if (h === 'caravana' || h === 'caravanas' || h === 'identificacion' || h === 'id') {
        candidates.push({ index: c.index, key: idShare > 0.5 ? 'rfid' : 'visual', score: 2.5 });
      } else if (idShare > 0.8 && c.values.length >= 2) {
        candidates.push({ index: c.index, key: 'rfid', score: 1 });
      }
    }
  }

  // Cada columna y cada dato una sola vez; gana la coincidencia más fuerte.
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  const byColumn = new Map<number, { key: TargetKey; score: number }>();
  const used = new Set<TargetKey>();
  for (const c of candidates) {
    if (byColumn.has(c.index) || used.has(c.key)) continue;
    byColumn.set(c.index, { key: c.key, score: c.score });
    used.add(c.key);
  }

  return cols.map((c) => {
    const hit = byColumn.get(c.index);
    return {
      index: c.index,
      header: c.header,
      samples: c.samples,
      suggested: hit?.key ?? '',
      confidence: hit ? (hit.score >= 3 ? 'alta' : hit.score >= 2 ? 'media' : 'baja') : '',
    };
  });
}

/** Plantillas: solo encabezados. Con filas de ejemplo se terminarían importando. */
export const TEMPLATE_HEADERS: Record<ImportKind, string[]> = {
  animal: ['Caravana electronica', 'Caravana visual', 'Categoria', 'Lote', 'Campo', 'Raza', 'Sexo', 'Fecha de nacimiento', 'Fecha de ingreso', 'Peso', 'Caravana madre', 'Origen', 'Observaciones'],
  group: ['Categoria', 'Cantidad', 'Lote', 'Campo', 'Raza', 'Peso promedio', 'Fecha de ingreso', 'Observaciones'],
};
