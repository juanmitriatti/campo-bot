/**
 * Importación de hacienda: vista previa, guardado y deshacer.
 *
 * El guardado NO confía en lo que manda el navegador: vuelve a leer el archivo y
 * a correr el análisis dentro de la transacción, con los datos del momento. Todo
 * o nada. Las cantidades por grupo cambian solo por movimientos del ledger
 * (invariante 16): la capa individual nunca toca `count`.
 */
import { createHash } from 'node:crypto';
import { pool, withTransaction } from '../../../config/db.js';
import { accessibleFieldsSql } from '../../shared/accessible-fields.js';
import { readSpreadsheet, writeXlsx, type Sheet } from '../../../utils/spreadsheet.js';
import { getTodayISO } from '../../../utils/date.js';
import { normalizeBreed } from '../../../utils/livestock-breeds.js';
import { normalizeAnimalId, parseAnimalId } from '../../../utils/animal-id.js';
import { LivestockService, type ResolvedLocation } from '../livestock.service.js';
import { AnimalService } from '../animal.service.js';
import { AnimalRepository } from '../animal.repository.js';
import type { AnimalRow } from '../animal.types.js';
import type { LivestockCategory } from '../livestock.types.js';
import { asUserId } from '../../../types/index.js';
import {
  analyze, prepare, collectIdentifiers, ImportError,
  type Analysis, type AnalyzedRow, type ImportContext, type ImportOptions, type ExistingAnimal, type GroupStock,
} from './import-analyze.js';
import type { ImportLocation } from './import-values.js';
import { TEMPLATE_HEADERS, type ImportKind } from './import-fields.js';

export const UNDO_DAYS = 7;

export class ImportConflictError extends Error {
  readonly status = 409;
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'ImportConflictError';
  }
}

export interface ImportSummary {
  importId: string;
  kind: ImportKind;
  fileName: string;
  imported: number;
  newAnimals: number;
  updatedAnimals: number;
  heads: number;
  groups: Analysis['changes']['groups'];
  notImported: number;
  alreadyApplied?: boolean;
}

/** Lo que el usuario vio: si al guardar da otra cosa, no se guarda. */
export function signatureOf(a: Analysis): string {
  const parts = [a.totals, a.changes.groups.map((g) => [g.locationRef, g.category, g.breed, g.before, g.after]), a.changes.updatedAnimals];
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

export interface PreviewResult extends Omit<Analysis, 'rows'> {
  signature: string;
  rows: Array<Pick<AnalyzedRow, 'row' | 'status' | 'issues' | 'display'>>;
}

/** Columnas que una importación puede completar, y su tipo (para deshacer). */
const RESTORABLE: Record<string, string> = {
  breed_id: 'int', breed_text: 'text', birth_date: 'date', notes: 'text', mother_animal_id: 'uuid',
};

interface PreviousValues {
  fields: Record<string, { old: unknown; new: unknown }>;
  identificationIds: string[];
}

export class LivestockImportService {
  constructor(
    private readonly livestock: LivestockService = new LivestockService(),
    private readonly animals: AnimalService = new AnimalService(),
    private readonly animalRepo: AnimalRepository = new AnimalRepository(),
  ) {}

  // ───────────────────────── Contexto ─────────────────────────

  async locations(userId: number): Promise<ImportLocation[]> {
    const acc = accessibleFieldsSql(1);
    const { rows: plots } = await pool.query(
      `SELECT p.id, p.name, f.id AS field_id, f.name AS field_name
         FROM plots p JOIN fields f ON f.id = p.field_id
        WHERE f.id IN (${acc}) AND p.deleted_at IS NULL AND f.deleted_at IS NULL
        ORDER BY f.name, p.name`,
      [userId],
    );
    const { rows: corrals } = await pool.query(
      `SELECT c.id, c.name, c.capacity, fl.name AS feedlot_name, f.id AS field_id, f.name AS field_name
         FROM corrals c
         JOIN feedlots fl ON fl.id = c.feedlot_id
         JOIN fields f ON f.id = fl.field_id
        WHERE f.id IN (${acc}) AND c.deleted_at IS NULL AND fl.deleted_at IS NULL AND f.deleted_at IS NULL
        ORDER BY f.name, c.name`,
      [userId],
    );
    return [
      ...plots.map((p): ImportLocation => ({
        ref: `plot:${p.id}`, type: 'plot', id: p.id, fieldId: p.field_id, fieldName: p.field_name, name: p.name,
        label: `${p.name} · ${p.field_name}`,
      })),
      ...corrals.map((c): ImportLocation => ({
        ref: `corral:${c.id}`, type: 'corral', id: c.id, fieldId: c.field_id, fieldName: c.field_name, name: c.name,
        feedlotName: c.feedlot_name, capacity: c.capacity == null ? null : Number(c.capacity),
        label: `${/^corral/i.test(c.name) ? c.name : `Corral ${c.name}`} · ${c.feedlot_name}`,
      })),
    ];
  }

  private async context(userId: number, identifiers: string[]): Promise<ImportContext> {
    const locations = await this.locations(userId);
    const { rows: groups } = await pool.query(
      `SELECT plot_id, corral_id, category, breed, count, individualized_count
         FROM livestock_groups
        WHERE field_id IN (${accessibleFieldsSql(1)}) AND deleted_at IS NULL`,
      [userId],
    );
    const { rows: printed } = await pool.query(
      `SELECT r.fingerprint, COUNT(*)::int AS n
         FROM livestock_import_rows r
         JOIN livestock_imports i ON i.id = r.import_id AND i.status = 'applied'
        WHERE r.user_id = $1 AND r.fingerprint IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM livestock_movements rv WHERE rv.reverses_movement_id = r.movement_id)
        GROUP BY r.fingerprint`,
      [userId],
    );

    const labels = new Map(locations.map((l) => [l.ref, l.label]));
    const existing = new Map<string, ExistingAnimal>();
    // Incluye los animales de campos compartidos: si no, un miembro los duplicaba.
    const found = await this.animalRepo.resolveIdentifiers(userId, identifiers, { includeShared: true });
    const foundIds = [...new Set([...(found as Map<string, AnimalRow>).values()].map((a) => a.id))];
    const { rows: weighed } = await pool.query(
      `SELECT animal_id, event_date::text AS date, numeric_value::float AS kg FROM animal_events
        WHERE animal_id = ANY($1::uuid[]) AND event_type = 'pesaje' AND numeric_value IS NOT NULL`,
      [foundIds],
    );
    for (const [requested, a] of found as Map<string, AnimalRow>) {
      const ref = a.plot_id ? `plot:${a.plot_id}` : a.corral_id ? `corral:${a.corral_id}` : null;
      existing.set(requested, {
        id: a.id, category: a.category, status: a.status, locationRef: ref,
        locationLabel: (ref && labels.get(ref)) || 'sin ubicación',
        rfid: a.current_rfid ?? null, visual: a.current_visual_tag ?? null,
        hasBreed: Boolean(a.breed_id || a.breed_text), hasBirth: Boolean(a.birth_date), hasNotes: Boolean(a.notes),
        hasMother: Boolean(a.mother_animal_id),
        weighings: weighed.filter((w) => w.animal_id === a.id).map((w) => `${w.date}|${w.kg}`),
        ownedByOther: Number(a.user_id) !== userId,
      });
    }

    return {
      today: getTodayISO(),
      locations,
      existing,
      groups: groups.map((g): GroupStock => ({
        locationRef: g.plot_id ? `plot:${g.plot_id}` : `corral:${g.corral_id}`,
        category: g.category, breed: g.breed, count: Number(g.count), individualized: Number(g.individualized_count ?? 0),
      })),
      imported: new Map(printed.map((r) => [r.fingerprint as string, r.n as number])),
    };
  }

  // ───────────────────────── Vista previa ─────────────────────────

  private async run(userId: number, sheets: Sheet[], options: ImportOptions): Promise<{ analysis: Analysis; ctx: ImportContext }> {
    const prepared = prepare(sheets, options);
    const ctx = await this.context(userId, collectIdentifiers(prepared, options));
    return { analysis: analyze(prepared, options, ctx), ctx };
  }

  async preview(userId: number, file: Buffer, fileName: string, options: ImportOptions): Promise<PreviewResult & { locations: Array<{ ref: string; label: string }> }> {
    const { analysis, ctx } = await this.run(userId, readSpreadsheet(file, fileName), options);
    return {
      ...analysis,
      signature: signatureOf(analysis),
      rows: analysis.rows.map(({ row, status, issues, display }) => ({ row, status, issues, display })),
      locations: ctx.locations.map(({ ref, label }) => ({ ref, label })),
    };
  }

  /** Las filas que no entran, con el motivo, listas para corregir y volver a subir. */
  async errorsFile(userId: number, file: Buffer, fileName: string, options: ImportOptions): Promise<Buffer> {
    const sheets = readSpreadsheet(file, fileName);
    const prepared = prepare(sheets, options);
    const { analysis } = await this.run(userId, sheets, options);
    const header = (prepared.sheet.rows[prepared.headerRow - 1] ?? []).map((c) => c?.text ?? '');
    const keep = header.map((h, i) => ({ h, i })).filter(({ h }) => !/^(motivo|fila original)$/i.test(h.trim()));
    const out = [[...keep.map((k) => k.h), 'Fila original', 'Motivo']];
    for (const r of analysis.rows) {
      // Las ya cargadas no van: no hay nada que corregir, y bajarlo DESPUÉS de
      // importar traería las que acaban de entrar.
      if (r.status !== 'error' && r.status !== 'excluded') continue;
      const reasons = r.issues.filter((x) => r.status !== 'error' || x.level === 'error').map((x) => x.message);
      out.push([
        ...keep.map((k) => r.original[k.i] ?? ''),
        String(r.row),
        reasons.join(' · ') || 'La sacaste de la importación.',
      ]);
    }
    return writeXlsx('Filas no importadas', out);
  }

  template(kind: ImportKind): Buffer {
    return writeXlsx(kind === 'animal' ? 'Por animal' : 'Por grupo', [TEMPLATE_HEADERS[kind]]);
  }

  // ───────────────────────── Guardado ─────────────────────────

  private toResolved(l: ImportLocation): ResolvedLocation {
    return l.type === 'plot'
      ? { type: 'plot', fieldId: l.fieldId, fieldName: l.fieldName, plotId: l.id, plotName: l.name }
      : { type: 'corral', fieldId: l.fieldId, fieldName: l.fieldName, feedlotId: 0, feedlotName: l.feedlotName ?? '', corralId: l.id, corralName: l.name };
  }

  async commit(
    userId: number, file: Buffer, fileName: string, options: ImportOptions,
    opts: { requestId: string; confirmPartial?: boolean; signature?: string },
  ): Promise<ImportSummary> {
    const requestId = String(opts.requestId ?? '').slice(0, 64);
    if (requestId.length < 8) throw new ImportError('Falta el identificador del pedido. Recargá la página y probá de nuevo.');
    const sheets = readSpreadsheet(file, fileName);

    return withTransaction(async () => {
      // Una importación por usuario a la vez: dos toques no cargan dos veces.
      await pool.query(`SELECT pg_advisory_xact_lock(hashtext('livestock_import'), $1)`, [userId]);
      const { rows: previous } = await pool.query(
        `SELECT summary, status FROM livestock_imports WHERE user_id = $1 AND request_id = $2`,
        [userId, requestId],
      );
      if (previous.length > 0) {
        console.log(`[IMPORT] user=${userId} pedido repetido ${requestId}: no se carga otra vez`);
        return { ...(previous[0].summary as ImportSummary), alreadyApplied: true };
      }

      // Y una por campo: dueño y socio no pueden absorber las mismas cabezas a la vez.
      const { rows: fields } = await pool.query(`SELECT id FROM (${accessibleFieldsSql(1)}) AS acc(id) ORDER BY id`, [userId]);
      for (const f of fields) await pool.query(`SELECT pg_advisory_xact_lock(hashtext('livestock_import_field'), $1)`, [f.id]);

      const { analysis, ctx } = await this.run(userId, sheets, options);
      if (opts.signature && opts.signature !== signatureOf(analysis)) {
        console.log(`[IMPORT] user=${userId} los datos cambiaron entre la vista previa y el guardado: no se carga`);
        throw new ImportConflictError('Los datos cambiaron desde que revisaste (se cargó o se movió hacienda). No se importó nada: mirá de nuevo y confirmá.', 'CHANGED');
      }
      if (analysis.missingRequired.length > 0) {
        throw new ImportError(`Faltan columnas obligatorias: ${analysis.missingRequired.join(', ')}.`);
      }
      const importable = analysis.rows.filter((r) => r.status === 'ok' || r.status === 'warn');
      if (importable.length === 0) throw new ImportError('No hay ninguna fila para importar. Corregí los errores y probá de nuevo.');
      if (analysis.massError && !opts.confirmPartial) {
        throw new ImportConflictError(
          `${analysis.massError.count} de ${analysis.totals.rows} filas tienen error en ${analysis.massError.field}. Revisá las columnas antes de importar.`,
          'MASS_ERROR',
        );
      }

      const { rows: created } = await pool.query(
        `INSERT INTO livestock_imports (user_id, kind, file_name, request_id) VALUES ($1,$2,$3,$4) RETURNING id`,
        [userId, analysis.kind, fileName.slice(0, 200), requestId],
      );
      const importId = created[0].id as string;
      const record = (row: number, action: string, extra: { fingerprint?: string | null; animalId?: string | null; movementId?: string | null; previous?: unknown } = {}) =>
        pool.query(
          `INSERT INTO livestock_import_rows (user_id, import_id, row_number, action, fingerprint, animal_id, movement_id, previous)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [userId, importId, row, action, extra.fingerprint ?? null, extra.animalId ?? null, extra.movementId ?? null,
            extra.previous ? JSON.stringify(extra.previous) : null],
        );

      if (analysis.kind === 'group') await this.commitGroups(userId, importable, record);
      else await this.commitAnimals(userId, importable, analysis, ctx, record);

      const summary: ImportSummary = {
        importId, kind: analysis.kind, fileName,
        imported: importable.length,
        newAnimals: analysis.changes.newAnimals,
        updatedAnimals: analysis.changes.updatedAnimals,
        heads: analysis.changes.heads,
        groups: analysis.changes.groups,
        notImported: analysis.totals.rows - importable.length,
      };
      await pool.query(`UPDATE livestock_imports SET summary = $2 WHERE id = $1`, [importId, JSON.stringify(summary)]);
      for (const r of analysis.rows) {
        if (r.status !== 'ok' && r.status !== 'warn') {
          console.log(`[IMPORT] ${importId} fila ${r.row} no importada (${r.status}): ${r.issues.map((x) => x.message).join(' | ')}`);
        }
      }
      console.log(`[IMPORT] user=${userId} ${analysis.kind} «${fileName}»: ${summary.imported} filas, ${summary.heads} cabezas, ${summary.newAnimals} animales nuevos, ${summary.updatedAnimals} actualizados, ${summary.notImported} sin importar`);
      return summary;
    });
  }

  private async commitGroups(
    userId: number, rows: AnalyzedRow[],
    record: (row: number, action: string, extra?: { fingerprint?: string | null; movementId?: string | null }) => Promise<unknown>,
  ): Promise<void> {
    for (const r of rows) {
      const { location, category, count, breed, weight, entry, notes } = r.data;
      const result = await this.livestock.importEntry(asUserId(userId), this.toResolved(location!), category!, breed ?? null, count!, {
        date: entry ?? null, weight: weight ?? null, notes: notes ?? null,
      });
      await record(r.row, 'movement', { fingerprint: r.fingerprint, movementId: result.movementId });
    }
  }

  private async commitAnimals(
    userId: number, rows: AnalyzedRow[], analysis: Analysis, ctx: ImportContext,
    record: (row: number, action: string, extra?: { animalId?: string | null; movementId?: string | null; previous?: unknown }) => Promise<unknown>,
  ): Promise<void> {
    const byRef = new Map(ctx.locations.map((l) => [l.ref, l]));
    const fresh = rows.filter((r) => !r.updates);
    const groupIds = new Map<string, string>();

    // Primero las cabezas del grupo (ledger), después las fichas.
    for (const change of analysis.changes.groups) {
      const location = byRef.get(change.locationRef)!;
      const dates = fresh
        .filter((r) => r.data.location!.ref === change.locationRef && r.data.category === change.category && (r.data.groupBreed ?? null) === change.breed)
        .map((r) => r.data.entry).filter((d): d is string => !!d).sort();
      const add = change.after - change.before;
      const result = await this.livestock.importEntry(asUserId(userId), this.toResolved(location), change.category, change.breed, add, {
        date: dates[0] ?? null,
      });
      groupIds.set(`${change.locationRef}|${change.category}|${change.breed ?? ''}`, result.groupId);
      if (result.movementId) await record(0, 'movement', { movementId: result.movementId });
    }

    const idByTag = new Map<string, string>();
    for (const [tag, a] of ctx.existing) idByTag.set(tag, a.id);
    const mothers: Array<{ animalId: string; tag: string }> = [];
    const members = new Map<string, string[]>();

    for (const r of fresh) {
      const d = r.data;
      const location = d.location!;
      const notes = [d.notes, d.origin ? `Origen: ${d.origin}` : null].filter(Boolean).join(' · ') || null;
      const { animal } = await this.animals.registerAnimal({
        userId,
        category: d.category!,
        sex: d.sex,
        rfid: d.rfid ?? null,
        visualTag: d.visual ?? null,
        breed: d.breed ?? null,
        birthDate: d.birth ?? null,
        entryDate: d.entry ?? null,
        fieldId: location.fieldId,
        plotId: location.type === 'plot' ? location.id : null,
        corralId: location.type === 'corral' ? location.id : null,
        // El grupo se asigna al final, de una vez: recontarlo por animal hacía
        // cuadrática una planilla grande.
        origin: 'importacion',
        notes,
        source: 'csv_import',
      });
      if (d.rfidNormalized) idByTag.set(d.rfidNormalized, animal.id);
      if (d.visualNormalized) idByTag.set(d.visualNormalized, animal.id);
      if (d.mother) mothers.push({ animalId: animal.id, tag: d.mother });
      if (d.weight) await this.addWeight(userId, animal.id, d.weight, d.entry ?? null);
      const groupId = groupIds.get(`${location.ref}|${d.category}|${d.groupBreed ?? ''}`) ?? null;
      if (groupId) members.set(groupId, [...(members.get(groupId) ?? []), animal.id]);
      await record(r.row, 'animal_created', { animalId: animal.id, previous: { groupId } });
    }
    for (const [groupId, ids] of members) {
      await pool.query(
        `UPDATE animals SET group_id = $1 WHERE id = ANY($2::uuid[]) AND user_id = $3`,
        [groupId, ids, userId],
      );
    }
    await this.animalRepo.recountGroups([...members.keys()]);

    const updated: Array<{ row: number; animalId: string; previous: PreviousValues }> = [];
    for (const r of rows.filter((x) => x.updates)) {
      const previous = await this.fillExisting(userId, r);
      if (r.data.mother) mothers.push({ animalId: r.updates!, tag: r.data.mother });
      updated.push({ row: r.row, animalId: r.updates!, previous });
    }

    for (const m of mothers) {
      const motherId = idByTag.get(m.tag);
      if (!motherId || motherId === m.animalId) continue;
      const { rowCount } = await pool.query(
        `UPDATE animals SET mother_animal_id = $3, updated_at = NOW()
          WHERE id = $1 AND user_id = $2 AND mother_animal_id IS NULL`,
        [m.animalId, userId, motherId],
      );
      const target = updated.find((u) => u.animalId === m.animalId);
      if (rowCount && target) target.previous.fields.mother_animal_id = { old: null, new: motherId };
    }
    for (const u of updated) await record(u.row, 'animal_updated', { animalId: u.animalId, previous: u.previous });
  }

  private async addWeight(userId: number, animalId: string, kg: number, date: string | null): Promise<void> {
    const { rows } = await pool.query(
      `SELECT 1 FROM animal_events
        WHERE user_id = $1 AND animal_id = $2 AND event_type = 'pesaje' AND numeric_value = $3
          AND ($4::date IS NULL OR event_date = $4::date)`,
      [userId, animalId, kg, date],
    );
    if (rows.length > 0) return;
    await this.animalRepo.insertEvents([{
      userId, animalId, eventType: 'pesaje', eventDate: date, numericValue: kg, unit: 'kg', source: 'csv_import',
    }]);
  }

  /** Completa SOLO lo que falta de un animal ya cargado; anota qué escribió. */
  private async fillExisting(userId: number, r: AnalyzedRow): Promise<PreviousValues> {
    const d = r.data;
    const animal = await this.animalRepo.findById(userId, r.updates!);
    if (!animal) throw new ImportError(`Fila ${r.row}: el animal ya no existe. Volvé a revisar la planilla.`);
    const before: PreviousValues = { fields: {}, identificationIds: [] };

    const patch: Parameters<AnimalRepository['updateAnimalFields']>[2] = {};
    if (d.breed && !animal.breed_id && !animal.breed_text) {
      const def = normalizeBreed(d.breed);
      const { rows } = def ? await pool.query(`SELECT id FROM livestock_breeds WHERE code = $1`, [def.code]) : { rows: [] };
      patch.breedId = rows[0]?.id ?? null;
      patch.breedText = d.breed;
      before.fields.breed_id = { old: null, new: patch.breedId ?? null };
      before.fields.breed_text = { old: null, new: d.breed };
    }
    if (d.birth && !animal.birth_date) { patch.birthDate = d.birth; before.fields.birth_date = { old: null, new: d.birth }; }
    if (d.notes && !animal.notes) { patch.notes = d.notes; before.fields.notes = { old: null, new: d.notes }; }
    await this.animalRepo.updateAnimalFields(userId, animal.id, patch);

    const tags: Array<[string | null | undefined, 'rfid' | 'caravana_visual', string | null | undefined]> = [
      [d.rfid, 'rfid', animal.current_rfid],
      [d.visual, 'caravana_visual', animal.current_visual_tag],
    ];
    for (const [value, idType, current] of tags) {
      if (!value || current) continue;
      const created = await this.animalRepo.insertIdentification({
        userId, animalId: animal.id, idType: idType === 'rfid' ? parseAnimalId(value).idType : idType,
        value, valueNormalized: normalizeAnimalId(value), source: 'csv_import', createdBy: userId,
      });
      before.identificationIds.push(created.id);
    }
    if (d.weight) await this.addWeight(userId, animal.id, d.weight, d.entry ?? null);
    return before;
  }

  // ───────────────────────── Historial y deshacer ─────────────────────────

  async list(userId: number): Promise<Array<{ id: string; fileName: string; kind: ImportKind; status: string; createdAt: string; canUndo: boolean; summary: ImportSummary }>> {
    const { rows } = await pool.query(
      `SELECT id, file_name, kind, status, summary, created_at,
              (status = 'applied' AND created_at > NOW() - INTERVAL '${UNDO_DAYS} days') AS can_undo
         FROM livestock_imports WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`,
      [userId],
    );
    return rows.map((r) => ({
      id: r.id, fileName: r.file_name, kind: r.kind, status: r.status, createdAt: new Date(r.created_at).toISOString(),
      canUndo: r.can_undo, summary: r.summary,
    }));
  }

  async undo(userId: number, importId: string): Promise<{ animalsRemoved: number; animalsRestored: number; movements: number }> {
    if (!/^[0-9a-f-]{36}$/i.test(importId)) throw new ImportError('Importación inválida.');
    return withTransaction(async () => {
      await pool.query(`SELECT pg_advisory_xact_lock(hashtext('livestock_import'), $1)`, [userId]);
      const { rows: imports } = await pool.query(
        `SELECT status, (created_at > NOW() - INTERVAL '${UNDO_DAYS} days') AS recent
           FROM livestock_imports WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [importId, userId],
      );
      if (imports.length === 0) throw new ImportConflictError('No encontré esa importación.', 'NOT_FOUND');
      if (imports[0].status !== 'applied') throw new ImportConflictError('Esa importación ya se deshizo.', 'ALREADY_UNDONE');
      if (!imports[0].recent) throw new ImportConflictError(`Solo se puede deshacer durante ${UNDO_DAYS} días.`, 'TOO_OLD');

      const { rows } = await pool.query(
        `SELECT action, animal_id, movement_id, previous FROM livestock_import_rows
          WHERE import_id = $1 AND user_id = $2 ORDER BY id DESC`,
        [importId, userId],
      );
      const created = rows.filter((r) => r.action === 'animal_created');
      const createdIds = created.map((r) => r.animal_id as string);

      // Un animal que ya tuvo vida propia (venta, muerte, traslado, sanidad…) no se borra.
      if (createdIds.length > 0) {
        const { rows: moved } = await pool.query(
          `SELECT a.id, COALESCE(ai.value, a.id::text) AS tag
             FROM animals a
             LEFT JOIN animal_identifications ai ON ai.animal_id = a.id AND ai.is_current
            WHERE a.id = ANY($1::uuid[])
              AND (a.status <> 'activo' OR a.deleted_at IS NOT NULL
                   OR EXISTS (SELECT 1 FROM animal_events e WHERE e.animal_id = a.id
                                AND e.created_at > (SELECT created_at FROM livestock_imports WHERE id = $2)))`,
          [createdIds, importId],
        );
        const expected = new Map(created.map((r) => [r.animal_id as string, (r.previous as { groupId?: string | null })?.groupId ?? null]));
        const { rows: places } = await pool.query(`SELECT id, group_id FROM animals WHERE id = ANY($1::uuid[])`, [createdIds]);
        const relocated = places.filter((p) => (p.group_id ?? null) !== expected.get(p.id));
        const blocked = [...new Set([...moved.map((m) => m.tag as string), ...relocated.map((p) => p.id as string)])];
        if (blocked.length > 0) {
          throw new ImportConflictError(
            `No se puede deshacer: ${blocked.length} animal${blocked.length === 1 ? '' : 'es'} ya tuvo cambios después de importar (venta, muerte, traslado, sanidad o pesaje). No se tocó nada.`,
            'HAS_LATER_CHANGES',
          );
        }
        const { rows: removed } = await pool.query(
          `UPDATE animals SET deleted_at = NOW(), updated_at = NOW()
            WHERE id = ANY($1::uuid[]) AND user_id = $2 RETURNING group_id`,
          [createdIds, userId],
        );
        // Si quedaran vigentes, esas caravanas no se podrían volver a cargar.
        await pool.query(
          `UPDATE animal_identifications SET is_current = FALSE, removed_date = CURRENT_DATE, removal_reason = 'error_carga'
            WHERE animal_id = ANY($1::uuid[]) AND user_id = $2 AND is_current`,
          [createdIds, userId],
        );
        await this.animalRepo.recountGroups(removed.map((r) => r.group_id));
      }

      const updated = rows.filter((r) => r.action === 'animal_updated');
      for (const r of updated) {
        const p = r.previous as PreviousValues;
        // Solo lo que puso la importación y sigue igual: una corrección posterior se respeta.
        for (const [column, change] of Object.entries(p.fields ?? {})) {
          const type = RESTORABLE[column];
          if (!type) continue;
          await pool.query(
            `UPDATE animals SET ${column} = $3::${type}, updated_at = NOW()
              WHERE id = $1 AND user_id = $2 AND ${column} IS NOT DISTINCT FROM $4::${type}`,
            [r.animal_id, userId, change.old, change.new],
          );
        }
        if (p.identificationIds?.length) {
          await pool.query(
            `UPDATE animal_identifications SET is_current = FALSE, removed_date = CURRENT_DATE, removal_reason = 'error_carga'
              WHERE id = ANY($1::uuid[]) AND user_id = $2`,
            [p.identificationIds, userId],
          );
        }
        await pool.query(
          `DELETE FROM animal_events WHERE animal_id = $1 AND user_id = $2 AND source = 'csv_import'
             AND created_at = (SELECT created_at FROM livestock_imports WHERE id = $3)`,
          [r.animal_id, userId, importId],
        );
      }

      let movements = 0;
      for (const r of rows.filter((x) => x.action === 'movement' && x.movement_id)) {
        const { rows: reversed } = await pool.query(
          `SELECT 1 FROM livestock_movements WHERE reverses_movement_id = $1`, [r.movement_id],
        );
        if (reversed.length > 0) continue; // ya lo deshizo a mano
        try {
          await this.livestock.undoMovement(asUserId(userId), r.movement_id as string);
        } catch (err) {
          throw new ImportConflictError(
            `No se puede deshacer: ya se usó esa hacienda (${err instanceof Error ? err.message : 'movimientos posteriores'}). No se tocó nada.`,
            'HAS_LATER_CHANGES',
          );
        }
        movements++;
      }

      await pool.query(`UPDATE livestock_imports SET status = 'undone', undone_at = NOW() WHERE id = $1`, [importId]);
      console.log(`[IMPORT] user=${userId} deshizo ${importId}: ${createdIds.length} animales fuera, ${updated.length} restaurados, ${movements} movimientos revertidos`);
      return { animalsRemoved: createdIds.length, animalsRestored: updated.length, movements };
    });
  }
}

export type { LivestockCategory };
