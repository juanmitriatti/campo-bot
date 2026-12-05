/**
 * Planilla + mapeo + decisiones del usuario → qué se va a cargar. Pura: no toca
 * la base. La usan la vista previa y el guardado (que la vuelve a correr), así
 * lo que se confirma es exactamente lo que se mostró.
 *
 * Reglas: una fila con error no entra (nunca a medias); una fila con aviso entra
 * como se ve; nada se descarta sin decir por qué.
 */
import { createHash } from 'node:crypto';
import type { Cell, Sheet } from '../../../utils/spreadsheet.js';
import { MAX_DATA_ROWS } from '../../../utils/spreadsheet.js';
import { normalizeAnimalId, parseAnimalId } from '../../../utils/animal-id.js';
import { CATEGORY_SEX } from '../animal.types.js';
import { LIVESTOCK_CATEGORY_LABEL, LIVESTOCK_CATEGORIES, headsLabel, type LivestockCategory } from '../livestock.types.js';
import {
  TARGETS, TARGET_LABEL, suggestMapping, detectHeaderRow, detectKind,
  type ImportKind, type TargetKey, type ColumnInfo, type TargetDef,
} from './import-fields.js';
import {
  foldText, isBlank, readCategory, readBreed, readLocation, readDate, readNumber, readSex, readAnimalId,
  type ImportLocation,
} from './import-values.js';

export type CountedMode = 'existing' | 'new';

export interface ImportOptions {
  sheet?: string;
  headerRow?: number;
  kind?: ImportKind;
  /** índice de columna → dato ('' = no importar). */
  mapping?: Record<string, TargetKey | ''>;
  defaultLocation?: string;
  valueMap?: {
    category?: Record<string, string>;
    location?: Record<string, string>;
    breed?: Record<string, string>;
  };
  /** número de fila → dato → texto corregido. */
  edits?: Record<string, Partial<Record<TargetKey, string>>>;
  excluded?: number[];
  /** Filas "ya importadas" que el usuario quiere cargar igual. */
  includeDuplicates?: number[];
  /** Animales con caravana: ¿ya estaban contados en el rodeo? */
  countedMode?: CountedMode;
}

export interface ExistingAnimal {
  id: string;
  category: LivestockCategory;
  status: string;
  locationRef: string | null;
  locationLabel: string;
  rfid: string | null;
  visual: string | null;
  hasBreed: boolean;
  hasBirth: boolean;
  hasNotes: boolean;
  hasMother: boolean;
  /** Pesajes cargados, como "AAAA-MM-DD|kg". */
  weighings: string[];
  /** Lo cargó otro miembro del campo: no se toca ni se duplica. */
  ownedByOther: boolean;
}

export interface GroupStock {
  locationRef: string;
  category: LivestockCategory;
  breed: string | null;
  count: number;
  individualized: number;
}

export interface ImportContext {
  today: string;
  locations: ImportLocation[];
  /** valor normalizado de caravana → animal. */
  existing: Map<string, ExistingAnimal>;
  groups: GroupStock[];
  /** huella de fila de grupo → cuántas veces ya se importó. */
  imported: Map<string, number>;
}

export type RowStatus = 'ok' | 'warn' | 'error' | 'duplicate' | 'excluded';

export interface Issue { field: TargetKey | ''; level: 'error' | 'warn'; message: string }

export interface RowData {
  category?: LivestockCategory;
  location?: ImportLocation;
  breed?: string | null;
  count?: number;
  rfid?: string | null;
  rfidNormalized?: string;
  visual?: string | null;
  visualNormalized?: string;
  /** Raza del grupo al que se cuelga (puede ser el grupo sin raza que ya tenía). */
  groupBreed?: string | null;
  sex?: 'M' | 'H';
  birth?: string | null;
  entry?: string | null;
  weight?: number | null;
  mother?: string | null;
  origin?: string | null;
  notes?: string | null;
}

export interface AnalyzedRow {
  row: number;
  status: RowStatus;
  issues: Issue[];
  /** Lo que se muestra en la tabla, por dato. */
  display: Partial<Record<TargetKey, string>>;
  /** Celdas originales, para el archivo de errores. */
  original: string[];
  data: RowData;
  /** Animal existente que se completa. */
  updates?: string;
  fingerprint?: string;
}

export interface ValueItem {
  field: 'category' | 'location' | 'breed';
  key: string;
  raw: string;
  rows: number;
  /** Cómo se lee hoy ('' = falta decidir). */
  resolved: string;
  how: string;
  options: Array<{ value: string; label: string }>;
}

export interface GroupChange {
  locationRef: string;
  locationLabel: string;
  category: LivestockCategory;
  breed: string | null;
  before: number;
  after: number;
  /** Animales: cuántos completan cabezas ya contadas. */
  tagged?: number;
  animals?: number;
}

export interface Analysis {
  sheets: string[];
  sheet: string;
  headerRow: number;
  kind: ImportKind;
  columns: ColumnInfo[];
  /** Datos que se pueden asignar a una columna, para este tipo de planilla. */
  targets: TargetDef[];
  mapping: Record<string, TargetKey | ''>;
  missingRequired: string[];
  values: ValueItem[];
  rows: AnalyzedRow[];
  totals: { rows: number; ok: number; warn: number; error: number; duplicate: number; excluded: number; importable: number };
  changes: { newAnimals: number; updatedAnimals: number; heads: number; groups: GroupChange[]; notes: string[] };
  /** Más de la mitad con error: casi siempre es una columna mal asignada. */
  massError: { count: number; field: string } | null;
}

export class ImportError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

export interface Prepared {
  sheet: Sheet;
  sheets: string[];
  headerRow: number;
  kind: ImportKind;
  columns: ColumnInfo[];
  mapping: Record<string, TargetKey | ''>;
  dataRows: Array<{ row: number; cells: Cell[] }>;
}

/** Hoja, encabezado, tipo y mapeo (lo que se sabe antes de mirar la base). */
export function prepare(sheets: Sheet[], options: ImportOptions): Prepared {
  const withData = sheets.filter((s) => s.rows.some((r) => r?.some((c) => c?.text)));
  if (withData.length === 0) throw new ImportError('La planilla no tiene datos.');
  const sheet = withData.find((s) => s.name === options.sheet) ?? withData[0];
  const requested = Number(options.headerRow);
  const headerRow = Number.isInteger(requested) && requested >= 1 && requested <= sheet.rows.length ? requested : detectHeaderRow(sheet);
  const kind: ImportKind = options.kind === 'animal' || options.kind === 'group' ? options.kind : detectKind(sheet, headerRow);
  const columns = suggestMapping(sheet, headerRow, kind);

  const allowed = new Set(TARGETS[kind].map((t) => t.key));
  const mapping: Record<string, TargetKey | ''> = {};
  const used = new Set<string>();
  for (const col of columns) {
    const chosen = options.mapping ? options.mapping[String(col.index)] ?? '' : col.suggested;
    const value = chosen && allowed.has(chosen) && !used.has(chosen) ? chosen : '';
    mapping[String(col.index)] = value;
    if (value) used.add(value);
  }

  const dataRows: Prepared['dataRows'] = [];
  for (let i = headerRow; i < sheet.rows.length; i++) {
    const cells = sheet.rows[i] ?? [];
    if (!cells.some((c) => c && (c.text !== '' || c.error))) continue;
    dataRows.push({ row: i + 1, cells });
  }
  if (dataRows.length === 0) throw new ImportError('Debajo de los encabezados no hay filas para importar.');
  if (dataRows.length > MAX_DATA_ROWS || sheet.truncated) {
    throw new ImportError(`La planilla tiene más de ${MAX_DATA_ROWS.toLocaleString('es-AR')} filas. Dividila en partes.`);
  }
  return { sheet, sheets: withData.map((s) => s.name), headerRow, kind, columns, mapping, dataRows };
}

const EMPTY_CELL: Cell = { text: '' };

function cellsByTarget(p: Prepared, row: { row: number; cells: Cell[] }, options: ImportOptions): Partial<Record<TargetKey, Cell>> {
  const out: Partial<Record<TargetKey, Cell>> = {};
  for (const [index, key] of Object.entries(p.mapping)) {
    if (key) out[key] = row.cells[Number(index)] ?? EMPTY_CELL;
  }
  for (const [key, value] of Object.entries(options.edits?.[String(row.row)] ?? {})) {
    if (TARGETS[p.kind].some((t) => t.key === key)) out[key as TargetKey] = { text: String(value).trim().slice(0, 500) };
  }
  return out;
}

/** Caravanas de toda la planilla, para traer de la base solo esos animales. */
export function collectIdentifiers(p: Prepared, options: ImportOptions): string[] {
  if (p.kind !== 'animal') return [];
  const out = new Set<string>();
  for (const row of p.dataRows) {
    const cells = cellsByTarget(p, row, options);
    for (const [key, kind] of [['rfid', 'rfid'], ['visual', 'visual'], ['mother', 'rfid']] as const) {
      const text = cells[key]?.text ?? '';
      if (isBlank(text)) continue;
      const read = readAnimalId(text, kind);
      if (read.normalized) out.add(read.normalized);
    }
  }
  return [...out];
}

const MAX_WEIGHT: Record<LivestockCategory, number> = {
  ternero: 350, ternera: 350, vaquillona: 600, vaca: 900, novillito: 450, novillo: 800, torito: 600, toro: 1400, buey: 1400,
};

const fingerprint = (parts: Array<string | number | null | undefined>) =>
  createHash('sha1').update(parts.map((x) => x ?? '').join('|')).digest('hex');

const groupKey = (loc: string, category: string, breed: string | null) => `${loc}|${category}|${breed ?? ''}`;

const catLabel = (c: LivestockCategory) => LIVESTOCK_CATEGORY_LABEL[c];

export function analyze(p: Prepared, options: ImportOptions, ctx: ImportContext): Analysis {
  const { kind } = p;
  const mapped = new Set(Object.values(p.mapping).filter(Boolean) as TargetKey[]);
  const defaultLocation = ctx.locations.find((l) => l.ref === options.defaultLocation) ?? null;

  const missingRequired: string[] = [];
  if (kind === 'animal' && !mapped.has('rfid') && !mapped.has('visual')) missingRequired.push('Una caravana (electrónica o visual)');
  for (const t of TARGETS[kind].filter((x) => x.required)) {
    if (!mapped.has(t.key) && !(t.key === 'location' && defaultLocation)) missingRequired.push(t.label);
  }

  const base = {
    sheets: p.sheets, sheet: p.sheet.name, headerRow: p.headerRow, kind, columns: p.columns, targets: TARGETS[kind], mapping: p.mapping, missingRequired,
  };
  if (missingRequired.length > 0) {
    return {
      ...base, values: [], rows: [],
      totals: { rows: p.dataRows.length, ok: 0, warn: 0, error: 0, duplicate: 0, excluded: 0, importable: 0 },
      changes: { newAnimals: 0, updatedAnimals: 0, heads: 0, groups: [], notes: [] }, massError: null,
    };
  }

  const values = new Map<string, ValueItem>();
  const note = (item: Omit<ValueItem, 'rows'>) => {
    const id = `${item.field}:${item.key}`;
    const found = values.get(id);
    if (found) found.rows++;
    else values.set(id, { ...item, rows: 1 });
  };

  const categoryOptions = [
    ...LIVESTOCK_CATEGORIES.map((c) => ({ value: c as string, label: catLabel(c) })),
    { value: 'skip', label: 'No importar esas filas' },
  ];
  const locationOptions = [
    ...ctx.locations.map((l) => ({ value: l.ref, label: l.label })),
    { value: 'skip', label: 'No importar esas filas' },
  ];

  const excluded = new Set((options.excluded ?? []).map(Number));
  const includeDuplicates = new Set((options.includeDuplicates ?? []).map(Number));
  const seenIds = new Map<string, number>();
  const seenGroupRows = new Map<string, number>();
  const rows: AnalyzedRow[] = [];

  for (const source of p.dataRows) {
    const cells = cellsByTarget(p, source, options);
    const issues: Issue[] = [];
    const data: RowData = {};
    const display: AnalyzedRow['display'] = {};
    let skipped = false;
    let duplicate = false;
    let updates: string | undefined;
    let print: string | undefined;

    const error = (field: TargetKey | '', message: string) => issues.push({ field, level: 'error', message });
    const warn = (field: TargetKey | '', message: string) => issues.push({ field, level: 'warn', message });

    for (const [key, cell] of Object.entries(cells) as Array<[TargetKey, Cell]>) {
      display[key] = cell.text;
      if (cell.error) error(key, cell.error);
    }
    const text = (key: TargetKey) => {
      const cell = cells[key];
      if (!cell || cell.error || isBlank(cell.text)) return '';
      return cell.text.trim();
    };

    // ── Categoría ──
    const rawSex = text('sex');
    const sex = rawSex ? readSex(rawSex) : null;
    if (rawSex && !sex) warn('sex', `No entiendo el sexo «${rawSex}»: se toma de la categoría.`);

    const rawCategory = text('category');
    if (!rawCategory) {
      if (!cells.category?.error) error('category', 'Falta la categoría.');
    } else {
      const key = foldText(rawCategory);
      const chosen = options.valueMap?.category?.[key];
      let reading = chosen ?? readCategory(rawCategory);
      if (chosen === 'skip') skipped = true;
      else if (readCategory(rawCategory) === 'by_sex') {
        // Se lista SIEMPRE (también ya elegido), para poder cambiar de idea.
        if (chosen === 'by_sex') {
          if (sex) reading = sex === 'M' ? 'ternero' : 'ternera';
          else { error('category', `«${rawCategory}»: la fila no dice el sexo, así que no sé si es ternero o ternera.`); reading = null; }
        } else if (!chosen) {
          error('category', `«${rawCategory}»: ¿ternero o ternera?`);
          reading = null;
        }
        note({
          field: 'category', key, raw: rawCategory, resolved: chosen ?? '', how: '¿ternero o ternera?',
          options: [
            { value: 'ternero', label: 'Ternero' }, { value: 'ternera', label: 'Ternera' },
            ...(mapped.has('sex') ? [{ value: 'by_sex', label: 'Según el sexo de cada fila' }] : []),
            { value: 'skip', label: 'No importar esas filas' },
          ],
        });
      }
      if (!skipped && reading && LIVESTOCK_CATEGORIES.includes(reading as LivestockCategory)) {
        data.category = reading as LivestockCategory;
        display.category = catLabel(data.category);
        if (!chosen && foldText(catLabel(data.category)) !== key && `${data.category}s` !== key && readCategory(rawCategory) !== 'by_sex') {
          note({ field: 'category', key, raw: rawCategory, resolved: data.category, how: 'abreviatura o sinónimo', options: categoryOptions });
        } else if (chosen && readCategory(rawCategory) !== 'by_sex') {
          note({ field: 'category', key, raw: rawCategory, resolved: chosen, how: 'elegida por vos', options: categoryOptions });
        }
      } else if (!skipped && !issues.some((i) => i.field === 'category')) {
        error('category', `No reconozco la categoría «${rawCategory}».`);
        note({ field: 'category', key, raw: rawCategory, resolved: '', how: 'no la reconozco', options: categoryOptions });
      }
    }

    // ── Ubicación ──
    const rawLocation = text('location');
    const rawField = text('field');
    if (!rawLocation) {
      if (defaultLocation) data.location = defaultLocation;
      else if (!cells.location?.error) error('location', 'Falta el lote o corral.');
    } else {
      const key = `${foldText(rawField)}|${foldText(rawLocation)}`;
      const chosen = options.valueMap?.location?.[key];
      const shownRaw = rawField ? `${rawLocation} (${rawField})` : rawLocation;
      if (chosen === 'skip') skipped = true;
      else if (chosen) {
        data.location = ctx.locations.find((l) => l.ref === chosen);
        if (!data.location) error('location', 'El lote elegido ya no existe.');
        note({ field: 'location', key, raw: shownRaw, resolved: chosen, how: 'elegido por vos', options: locationOptions });
      } else {
        const reading = readLocation(rawLocation, rawField, ctx.locations);
        if (reading.location) {
          data.location = reading.location;
          if (foldText(reading.location.name) !== foldText(rawLocation)) {
            note({ field: 'location', key, raw: shownRaw, resolved: reading.location.ref, how: 'nombre equivalente', options: locationOptions });
          }
        } else if (reading.ambiguous.length > 0) {
          error('location', `Hay varios «${rawLocation}»: ${reading.ambiguous.map((l) => l.label).join(' / ')}. Elegí cuál.`);
          note({ field: 'location', key, raw: shownRaw, resolved: '', how: 'hay varios', options: locationOptions });
        } else {
          const hint = reading.suggestion ? ` ¿Es «${reading.suggestion.label}»?` : '';
          error('location', `No tenés un lote ni corral «${shownRaw}».${hint} Crealo en Campos y lotes o elegí otro.`);
          note({
            field: 'location', key, raw: shownRaw, resolved: '', how: reading.suggestion ? `¿${reading.suggestion.name}?` : 'no existe',
            options: reading.suggestion
              ? [{ value: reading.suggestion.ref, label: reading.suggestion.label }, ...locationOptions.filter((o) => o.value !== reading.suggestion!.ref)]
              : locationOptions,
          });
        }
      }
    }
    if (data.location) display.location = data.location.label;

    // ── Raza ──
    const rawBreed = text('breed');
    data.breed = null;
    if (rawBreed) {
      const key = foldText(rawBreed);
      const chosen = options.valueMap?.breed?.[key];
      const reading = chosen ? { name: chosen.slice(0, 80), known: true } : readBreed(rawBreed);
      data.breed = reading.name.slice(0, 80);
      display.breed = data.breed;
      if (!reading.known) warn('breed', `Raza no reconocida: se guarda como «${data.breed}».`);
      if (!reading.known || chosen || foldText(reading.name) !== key) {
        note({
          field: 'breed', key, raw: rawBreed, resolved: data.breed,
          how: !reading.known ? 'se guarda como está' : chosen ? 'elegida por vos' : 'sigla o sinónimo',
          options: [...new Set([data.breed, 'Angus', 'Hereford', 'Braford', 'Brangus', 'Holando Argentino', 'Cruza', 'Desconocida'])]
            .map((v) => ({ value: v, label: v })),
        });
      }
    }

    // ── Fechas, peso, notas ──
    for (const key of ['birth', 'entry'] as const) {
      const cell = cells[key];
      if (!cell || cell.error || isBlank(cell.text)) { if (cell) data[key] = null; continue; }
      const reading = readDate(cell, ctx.today);
      if (!reading.iso) { error(key, reading.error ?? 'Fecha inválida.'); continue; }
      display[key] = reading.iso.split('-').reverse().join('/');
      if (reading.iso > ctx.today) error(key, `La fecha ${display[key]} todavía no llegó.`);
      else if (reading.iso < (key === 'birth' ? `${Number(ctx.today.slice(0, 4)) - 30}-01-01` : '1990-01-01')) {
        error(key, `La fecha ${display[key]} es demasiado vieja. ¿Está bien el año?`);
      }
      data[key] = reading.iso;
    }
    if (data.birth && data.birth > (data.entry ?? ctx.today)) error('birth', 'El nacimiento es posterior al ingreso.');

    const rawWeight = text('weight');
    if (rawWeight) {
      const weight = readNumber(cells.weight!, /\s*(kg|kgs|kilos?)\.?$/i);
      if (weight === null) error('weight', `«${rawWeight}» no es un número de kilos.`);
      else if (weight <= 0 || weight > 1500) error('weight', `${weight.toLocaleString('es-AR')} kg está fuera de rango (1 a 1.500).`);
      else {
        data.weight = Math.round(weight * 100) / 100;
        display.weight = data.weight.toLocaleString('es-AR');
        if (data.category && weight > MAX_WEIGHT[data.category]) {
          warn('weight', `${display.weight} kg es mucho para ${catLabel(data.category).toLowerCase()}. Revisalo.`);
        } else if (weight < 20) warn('weight', `${display.weight} kg es muy poco. Revisalo.`);
      }
    }
    const rawNotes = text('notes');
    if (rawNotes) {
      data.notes = rawNotes.slice(0, 500);
      if (rawNotes.length > 500) warn('notes', 'La observación se corta a 500 caracteres.');
    }

    if (kind === 'group') {
      // ── Cantidad ──
      const rawCount = text('count');
      if (!rawCount) { if (!cells.count?.error) error('count', 'Falta la cantidad de cabezas.'); }
      else {
        const count = readNumber(cells.count!, /\s*(cab(ezas)?|animales)\.?$/i);
        if (count === null) error('count', `«${rawCount}» no es una cantidad.`);
        else {
          const shown = count.toLocaleString('es-AR');
          display.count = shown;
          if (!Number.isInteger(count)) error('count', `${shown}: la cantidad tiene que ser un número entero.`);
          else if (count < 1 || count > 100_000) error('count', `${shown}: la cantidad tiene que ser entre 1 y 100.000.`);
          else {
            data.count = count;
            if (count > 5000) warn('count', `${shown} cabezas en una fila es mucho. Revisalo.`);
          }
        }
      }
      if (data.count && data.category && data.location) {
        print = fingerprint(['group', data.location.ref, data.category, data.breed, data.count, data.entry, data.weight, data.notes]);
        const occurrence = (seenGroupRows.get(print) ?? 0) + 1;
        seenGroupRows.set(print, occurrence);
        if (occurrence <= (ctx.imported.get(print) ?? 0) && !includeDuplicates.has(source.row)) duplicate = true;
        else if (occurrence > 1) warn('', 'Hay otra fila igual en la planilla: se suman las dos.');
        if (!duplicate) {
          const current = ctx.groups.find((g) => g.locationRef === data.location!.ref && g.category === data.category
            && (g.breed ?? null) === (data.breed ?? null));
          if (current && current.count > 0) {
            warn('count', `Ya tenés ${headsLabel(current.count, data.category)} en ${data.location.name}: esta fila SUMA.`);
          }
        }
      }
    } else {
      // ── Caravanas ──
      const found: ExistingAnimal[] = [];
      for (const key of ['rfid', 'visual'] as const) {
        const raw = text(key);
        if (!raw) continue;
        const reading = readAnimalId(raw, key, cells[key]!.num !== undefined);
        if (reading.error) { error(key, reading.error); continue; }
        if (reading.warning) warn(key, reading.warning);
        display[key] = reading.value!;
        if (key === 'rfid') { data.rfid = reading.value; data.rfidNormalized = reading.normalized; }
        else { data.visual = reading.value; data.visualNormalized = reading.normalized; }
        // La misma caravana puede venir como CII de 15 y como NII de 10.
        const nii = key === 'rfid' ? parseAnimalId(reading.normalized).nii : null;
        const seen = `${key}:${nii ?? reading.normalized}`;
        const previous = seenIds.get(seen);
        if (previous !== undefined) error(key, `Repetida: también está en la fila ${previous}. Una caravana es de un solo animal.`);
        else if (!excluded.has(source.row) && !skipped) seenIds.set(seen, source.row);
        const animal = ctx.existing.get(reading.normalized);
        if (animal) found.push(animal);
      }
      if (!text('rfid') && !text('visual') && !cells.rfid?.error && !cells.visual?.error) {
        error(mapped.has('rfid') ? 'rfid' : 'visual', 'La fila no tiene caravana. Cargala en una planilla por grupo.');
      }

      if (rawSex && sex && data.category && sex !== CATEGORY_SEX[data.category]) {
        warn('sex', `Dice sexo ${sex === 'M' ? 'macho' : 'hembra'} pero la categoría es ${catLabel(data.category).toLowerCase()}: se guarda el de la categoría.`);
      }
      if (data.category) data.sex = CATEGORY_SEX[data.category];

      const rawMother = text('mother');
      if (rawMother) {
        const reading = readAnimalId(rawMother, 'rfid');
        if (reading.error) warn('mother', 'No se pudo leer la caravana de la madre: no se enlaza.');
        else { data.mother = reading.normalized; display.mother = reading.value!; }
      }
      const rawOrigin = text('origin');
      if (rawOrigin) data.origin = rawOrigin.slice(0, 120);

      if (found.length === 2 && found[0].id !== found[1].id) {
        error('visual', 'La caravana electrónica y la visual son de dos animales distintos.');
      } else if (found.length > 0 && found[0].ownedByOther) {
        error(mapped.has('rfid') ? 'rfid' : 'visual', `Esa caravana ya la cargó otro miembro del campo (${found[0].locationLabel}): no se crea otra.`);
      } else if (found.length > 0) {
        const animal = found[0];
        const sameRfid = !data.rfidNormalized || !animal.rfid || sameId(animal.rfid, data.rfidNormalized);
        const sameVisual = !data.visualNormalized || !animal.visual || normalizeAnimalId(animal.visual) === data.visualNormalized;
        if (!sameRfid) error('visual', `La caravana visual ${data.visual} ya es de otro animal (${animal.rfid}).`);
        else if (!sameVisual) error('visual', `Ese animal ya tiene la caravana visual ${animal.visual}.`);
        else if (animal.status !== 'activo') error('rfid', `Ese animal figura como ${animal.status}: no se actualiza.`);
        else {
          updates = animal.id;
          if (data.mother && animal.hasMother) {
            warn('mother', 'Ya tiene una madre cargada: no se cambia.');
            data.mother = null;
          }
          const newWeight = Boolean(data.weight) && !animal.weighings.some((w) =>
            data.entry ? w === `${data.entry}|${data.weight}` : w.endsWith(`|${data.weight}`));
          const fills = (data.breed && !animal.hasBreed) || (data.birth && !animal.hasBirth) || (data.notes && !animal.hasNotes)
            || (data.rfid && !animal.rfid) || (data.visual && !animal.visual) || Boolean(data.mother) || newWeight;
          if (!fills) duplicate = true;
          else warn(mapped.has('rfid') ? 'rfid' : 'visual',
            `Ya la tenés cargada (${catLabel(animal.category).toLowerCase()}, ${animal.locationLabel}): se completan los datos que faltan, no se crea otra.`);
          if (data.category && data.category !== animal.category) {
            warn('category', `Hoy figura como ${catLabel(animal.category).toLowerCase()}: la categoría no se cambia desde la planilla.`);
          }
          if (data.location && animal.locationRef && animal.locationRef !== data.location.ref) {
            warn('location', `Hoy está en ${animal.locationLabel}: no se mueve desde la planilla.`);
          }
        }
      }
      // Sin raza en la planilla, el animal va al único grupo vivo de su categoría en ese lugar.
      if (!data.breed && !updates && data.category && data.location) {
        const here = ctx.groups.filter((g) => g.locationRef === data.location!.ref && g.category === data.category && g.count > 0);
        if (here.length === 1 && here[0].breed) data.breed = here[0].breed;
      }
    }

    if (cells.mother?.text && data.mother === (data.rfidNormalized ?? data.visualNormalized)) {
      warn('mother', 'La madre es el mismo animal: no se enlaza.');
      data.mother = null;
    }

    const status: RowStatus = excluded.has(source.row) || skipped ? 'excluded'
      : issues.some((i) => i.level === 'error') ? 'error'
      : duplicate ? 'duplicate'
      : issues.length > 0 ? 'warn' : 'ok';
    if (status === 'duplicate') {
      issues.push({ field: '', level: 'warn', message: kind === 'group' ? 'Esta fila ya se importó antes: no se carga otra vez.' : 'Ya está cargada y la planilla no suma datos.' });
    }

    rows.push({
      row: source.row, status, issues, display, data, updates, fingerprint: print,
      original: Array.from({ length: Math.max(source.cells.length, p.columns.length) }, (_, i) => source.cells[i]?.text ?? ''),
    });
  }

  // La madre tiene que existir (en la cuenta o en esta misma planilla).
  if (kind === 'animal') {
    const incoming = new Set<string>();
    for (const r of rows) {
      if (r.status !== 'ok' && r.status !== 'warn') continue;
      if (r.data.rfidNormalized) incoming.add(r.data.rfidNormalized);
      if (r.data.visualNormalized) incoming.add(r.data.visualNormalized);
    }
    for (const r of rows) {
      if (!r.data.mother || (r.status !== 'ok' && r.status !== 'warn')) continue;
      if (incoming.has(r.data.mother) || ctx.existing.has(r.data.mother)) continue;
      r.issues.push({ field: 'mother', level: 'warn', message: 'No encuentro la caravana de la madre: el animal se carga sin madre.' });
      r.data.mother = null;
      r.status = 'warn';
    }
  }

  const count = (s: RowStatus) => rows.filter((r) => r.status === s).length;
  const totals = {
    rows: rows.length, ok: count('ok'), warn: count('warn'), error: count('error'),
    duplicate: count('duplicate'), excluded: count('excluded'), importable: count('ok') + count('warn'),
  };

  let massError: Analysis['massError'] = null;
  // Solo si UN MISMO dato falla en más de la mitad: eso delata una columna mal
  // asignada. Errores repartidos entre columnas no frenan la importación parcial.
  if (rows.length >= 4 && totals.error > rows.length / 2) {
    const byField = new Map<TargetKey | '', number>();
    for (const r of rows) {
      for (const f of new Set(r.issues.filter((i) => i.level === 'error').map((i) => i.field))) byField.set(f, (byField.get(f) ?? 0) + 1);
    }
    const [field, n] = [...byField.entries()].sort((a, b) => b[1] - a[1])[0];
    if (n > rows.length / 2) massError = { count: n, field: field ? TARGET_LABEL(kind, field) : 'la fila' };
  }

  return {
    ...base,
    values: [...values.values()].sort((a, b) => a.field.localeCompare(b.field) || Number(Boolean(a.resolved)) - Number(Boolean(b.resolved)) || b.rows - a.rows),
    rows, totals, massError,
    changes: summarizeChanges(kind, rows, ctx, options.countedMode ?? 'existing'),
  };
}

function sameId(stored: string, normalized: string): boolean {
  const a = normalizeAnimalId(stored);
  if (a === normalized) return true;
  const pa = parseAnimalId(a);
  const pb = parseAnimalId(normalized);
  return Boolean(pa.nii && pb.nii && pa.nii === pb.nii);
}

/**
 * Cuántas cabezas se suman a cada grupo y a cuál se cuelga cada animal. La usan
 * la vista previa y el guardado.
 */
export function summarizeChanges(
  kind: ImportKind, rows: AnalyzedRow[], ctx: ImportContext, mode: CountedMode,
): Analysis['changes'] {
  const groups = new Map<string, GroupChange>();
  const incoming = new Map<string, number>();
  const importable = rows.filter((r) => r.status === 'ok' || r.status === 'warn');
  let newAnimals = 0;
  let updatedAnimals = 0;

  const stockOf = (ref: string, category: LivestockCategory, breed: string | null) =>
    ctx.groups.find((g) => g.locationRef === ref && g.category === category && (g.breed ?? null) === breed);
  /** Cabezas sin caravana que quedan en cada grupo. */
  const free = new Map<string, number>();
  const freeOf = (ref: string, category: LivestockCategory, breed: string | null) => {
    const key = groupKey(ref, category, breed);
    if (!free.has(key)) {
      const g = stockOf(ref, category, breed);
      free.set(key, Math.max(0, (g?.count ?? 0) - (g?.individualized ?? 0)));
    }
    return free.get(key)!;
  };
  const absorbed = new Map<string, number>();

  for (const r of importable) {
    if (r.updates) { updatedAnimals++; continue; }
    const { location, category } = r.data;
    if (!location || !category) continue;
    let breed = r.data.breed ?? null;
    if (kind === 'animal') {
      newAnimals++;
      if (mode === 'existing') {
        // Sin lugar en el grupo de su raza, es una de las "sin raza" que ya tenía contadas.
        if (breed && freeOf(location.ref, category, breed) === 0 && freeOf(location.ref, category, null) > 0) {
          const note = `${location.ref}|${category}|${breed}`;
          absorbed.set(note, (absorbed.get(note) ?? 0) + 1);
          breed = null;
        }
        const key = groupKey(location.ref, category, breed);
        free.set(key, Math.max(0, freeOf(location.ref, category, breed) - 1));
      }
      r.data.groupBreed = breed;
    }
    const key = groupKey(location.ref, category, breed);
    incoming.set(key, (incoming.get(key) ?? 0) + (kind === 'group' ? r.data.count ?? 0 : 1));
    if (!groups.has(key)) {
      const current = stockOf(location.ref, category, breed);
      groups.set(key, {
        locationRef: location.ref, locationLabel: location.label, category, breed,
        before: current?.count ?? 0, after: current?.count ?? 0,
      });
    }
  }

  const notes: string[] = [];
  for (const [key, n] of absorbed) {
    const [ref, category, breed] = key.split('|');
    const location = ctx.locations.find((l) => l.ref === ref)!;
    notes.push(`${headsLabel(n, category)} ${breed} se cuentan dentro de las que ya tenías sin raza en ${location.label}. La raza queda en la ficha de cada animal.`);
  }

  let heads = 0;
  for (const [key, change] of groups) {
    const n = incoming.get(key) ?? 0;
    let add = n;
    if (kind === 'animal') {
      const current = stockOf(change.locationRef, change.category, change.breed);
      const available = Math.max(0, (current?.count ?? 0) - (current?.individualized ?? 0));
      if (mode === 'existing') add = Math.max(0, n - available);
      change.animals = n;
      change.tagged = n - add;
    }
    change.after = change.before + add;
    heads += add;

    // La misma hacienda cargada con y sin raza se contaría dos veces.
    const others = ctx.groups.filter((g) => g.locationRef === change.locationRef && g.category === change.category
      && (g.breed ?? null) !== change.breed && g.count > 0 && (!g.breed || !change.breed));
    if (add > 0 && others.length > 0) {
      const o = others[0];
      notes.push(`En ${change.locationLabel} ya tenés ${headsLabel(o.count, o.category)} ${o.breed ?? 'sin raza'}: las ${change.breed ?? 'sin raza'} se suman aparte. Si son las mismas, revisá la columna de raza.`);
    }
  }

  for (const l of ctx.locations) {
    if (!l.capacity) continue;
    const added = [...groups.values()].filter((g) => g.locationRef === l.ref).reduce((n, g) => n + (g.after - g.before), 0);
    if (added === 0) continue;
    const total = ctx.groups.filter((g) => g.locationRef === l.ref).reduce((n, g) => n + g.count, 0) + added;
    if (total > l.capacity) notes.push(`${l.label} queda con ${total} cabezas y entran ${l.capacity}. Se carga igual.`);
  }

  return {
    newAnimals, updatedAnimals, heads, notes,
    groups: [...groups.values()].sort((a, b) => a.locationLabel.localeCompare(b.locationLabel) || a.category.localeCompare(b.category)),
  };
}
