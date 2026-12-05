/** Importación de hacienda contra la base: consistencia de stock, duplicados y deshacer. */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { pool } from '../../../config/db.js';
import { createPipelineHarness, type PipelineHarness } from '../../../testing/integration/pipeline-harness.js';
import { LivestockImportService } from '../import/import.service.js';
import { FeedlotRepository } from '../../feedlot/feedlot.repository.js';
import { readSpreadsheet } from '../../../utils/spreadsheet.js';

const dbAvailable = await pool.query('SELECT 1 FROM livestock_imports LIMIT 1').then(() => true).catch(() => false);
const csv = (...lines: string[]) => Buffer.from(lines.join('\n'), 'utf8');
const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `0320100777${String(from + i).padStart(5, '0')}`);

describe.skipIf(!dbAvailable)('importación de hacienda', () => {
  let h: PipelineHarness;
  let other: PipelineHarness;
  let uid: number;
  let fieldId: number;
  let norte: number;
  const service = new LivestockImportService();
  let n = 0;
  const request = () => `req-${Date.now()}-${n++}`;

  const stock = async () => (await h.q(
    `SELECT COALESCE(p.name, c.name) AS lugar, g.category, g.breed, g.count, g.individualized_count AS ind
       FROM livestock_groups g LEFT JOIN plots p ON p.id = g.plot_id LEFT JOIN corrals c ON c.id = g.corral_id
      WHERE g.field_id = $1 AND g.deleted_at IS NULL AND g.count > 0 ORDER BY 1, 2, 3`, [fieldId],
  )).map((r) => `${r.lugar} ${r.category}${r.breed ? ` ${r.breed}` : ''}: ${r.count}/${r.ind}`);
  const animals = async () => Number((await h.q(`SELECT COUNT(*) AS n FROM animals WHERE user_id = $1 AND deleted_at IS NULL`, [uid]))[0].n);

  beforeAll(async () => {
    h = await createPipelineHarness('import-hacienda');
    other = await createPipelineHarness('import-hacienda-otro');
    uid = Number(h.userId);
    fieldId = (await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [uid]))[0].id as number;
    const plots = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1,'Norte',50), ($1,'Sur',40) RETURNING id`, [fieldId]);
    norte = plots[0].id as number;
    const repo = new FeedlotRepository();
    const feedlot = await repo.createFeedlot(uid, fieldId, 'Feedlot Sur');
    await repo.createCorral((feedlot as { id: number }).id, 'Corral 2', {});
  });

  beforeEach(async () => {
    await h.q(`DELETE FROM livestock_import_rows WHERE user_id = $1`, [uid]);
    await h.q(`DELETE FROM livestock_imports WHERE user_id = $1`, [uid]);
    await h.q(`DELETE FROM animals WHERE user_id = $1`, [uid]);
    await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [uid]);
    await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [uid]);
  });

  afterAll(async () => { await h?.cleanup(); await other?.cleanup(); });

  const groupsFile = csv('Categoria;Cantidad;Lote;Raza', 'Vacas;120;Norte;AA', 'Terneros;64;Sur;', 'Toros;3;corral 2;Brangus', 'Caballos;4;Norte;', 'Vacas;10,5;Sur;');

  it('por grupo: carga las filas buenas, deja afuera las malas y no genera gastos ni precio pendiente', async () => {
    const preview = await service.preview(uid, groupsFile, 'g.csv', {});
    expect(preview.kind).toBe('group');
    expect(preview.totals).toMatchObject({ rows: 5, importable: 3, error: 2 });
    expect(await stock()).toEqual([]); // la vista previa no escribe

    const done = await service.commit(uid, groupsFile, 'g.csv', {}, { requestId: request() });
    expect(done).toMatchObject({ imported: 3, notImported: 2, heads: 187 });
    expect(await stock()).toEqual(['Corral 2 toro Brangus: 3/0', 'Norte vaca Angus: 120/0', 'Sur ternero: 64/0']);
    expect(Number((await h.q(`SELECT COUNT(*) AS n FROM expenses WHERE user_id = $1`, [uid]))[0].n)).toBe(0);
    const pending = await h.q(`SELECT COUNT(*) AS n FROM livestock_movements WHERE user_id = $1 AND price_pending IS DISTINCT FROM FALSE`, [uid]);
    expect(Number(pending[0].n)).toBe(0);
  });

  it('volver a subir la planilla corregida no suma dos veces; el mismo pedido tampoco', async () => {
    const requestId = request();
    await service.commit(uid, groupsFile, 'g.csv', {}, { requestId });
    const repeated = await service.commit(uid, groupsFile, 'g.csv', {}, { requestId });
    expect(repeated.alreadyApplied).toBe(true);

    const fixed = csv('Categoria;Cantidad;Lote;Raza', 'Vacas;120;Norte;AA', 'Terneros;64;Sur;', 'Toros;3;corral 2;Brangus', 'Novillos;4;Norte;');
    const preview = await service.preview(uid, fixed, 'g.csv', {});
    expect(preview.totals).toMatchObject({ duplicate: 3, importable: 1 });
    await service.commit(uid, fixed, 'g.csv', {}, { requestId: request() });
    expect(await stock()).toContain('Norte vaca Angus: 120/0');
    expect(await stock()).toContain('Norte novillo: 4/0');
    // Con "importar igual" el usuario puede forzar una fila repetida.
    await service.commit(uid, fixed, 'g.csv', { includeDuplicates: [2], excluded: [5] }, { requestId: request() });
    expect(await stock()).toContain('Norte vaca Angus: 240/0');
  });

  it('dos importaciones simultáneas del mismo pedido cargan una sola vez', async () => {
    const requestId = request();
    const results = await Promise.all([
      service.commit(uid, groupsFile, 'g.csv', {}, { requestId }),
      service.commit(uid, groupsFile, 'g.csv', {}, { requestId }),
    ]);
    expect(results.filter((r) => r.alreadyApplied)).toHaveLength(1);
    expect(await stock()).toContain('Norte vaca Angus: 120/0');
  });

  it('deshacer deja el rodeo como estaba y permite volver a importar', async () => {
    const done = await service.commit(uid, groupsFile, 'g.csv', {}, { requestId: request() });
    expect((await service.list(uid))[0].canUndo).toBe(true);
    await expect(service.undo(Number(other.userId), done.importId)).rejects.toThrow(/No encontré/);
    const undone = await service.undo(uid, done.importId);
    expect(undone.movements).toBe(3);
    expect(await stock()).toEqual([]);
    await expect(service.undo(uid, done.importId)).rejects.toThrow(/ya se deshizo/);
    const again = await service.preview(uid, groupsFile, 'g.csv', {});
    expect(again.totals).toMatchObject({ duplicate: 0, importable: 3 });
  });

  const animalFile = (tags: string[], extra = '') => csv(
    'Caravana electronica;Categoria;Lote;Raza;Peso;Fecha de nacimiento',
    ...tags.map((t) => `${t};Vaca;Norte;Angus;400;01/09/2022${extra}`),
  );
  const seedGroup = async (count: number) => {
    await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, breed, count) VALUES ($1,$2,$3,'vaca','Angus',$4)`, [uid, fieldId, norte, count]);
  };

  it('animales que ya estaban contados reciben caravana sin duplicar el stock', async () => {
    await seedGroup(48);
    const preview = await service.preview(uid, animalFile(ids(10)), 'a.csv', {});
    expect(preview.changes.groups[0]).toMatchObject({ before: 48, after: 48, tagged: 10, animals: 10 });
    await service.commit(uid, animalFile(ids(10)), 'a.csv', {}, { requestId: request() });
    expect(await stock()).toEqual(['Norte vaca Angus: 48/10']);
    expect(await animals()).toBe(10);
  });

  it('si hay más caravanas que cabezas libres, solo se suma la diferencia', async () => {
    await seedGroup(4);
    await service.commit(uid, animalFile(ids(6)), 'a.csv', {}, { requestId: request() });
    expect(await stock()).toEqual(['Norte vaca Angus: 6/6']);
  });

  it('"son nuevos" suma todos, y deshacer revierte stock, fichas y caravanas', async () => {
    await seedGroup(48);
    const done = await service.commit(uid, animalFile(ids(5)), 'a.csv', { countedMode: 'new' }, { requestId: request() });
    expect(await stock()).toEqual(['Norte vaca Angus: 53/5']);
    await service.undo(uid, done.importId);
    expect(await stock()).toEqual(['Norte vaca Angus: 48/0']);
    expect(await animals()).toBe(0);
    // Las caravanas quedaron libres: se pueden volver a cargar.
    await service.commit(uid, animalFile(ids(5)), 'a.csv', {}, { requestId: request() });
    expect(await animals()).toBe(5);
  });

  it('una caravana ya cargada no crea otro animal: completa lo que falta y deshacer lo restaura', async () => {
    const [tag] = ids(1, 50);
    await service.commit(uid, csv('Caravana electronica;Categoria;Lote', `${tag};Vaca;Norte`), 'a.csv', {}, { requestId: request() });
    const full = csv('Caravana electronica;Categoria;Lote;Raza;Observaciones', `${tag};Vaca;Sur;Hereford;marca nueva`);
    const preview = await service.preview(uid, full, 'a.csv', {});
    expect(preview.changes).toMatchObject({ newAnimals: 0, updatedAnimals: 1 });
    expect(preview.rows[0].issues.map((i) => i.message).join(' ')).toMatch(/no se mueve/);
    const done = await service.commit(uid, full, 'a.csv', {}, { requestId: request() });
    expect(await animals()).toBe(1);
    const row = (await h.q(`SELECT breed_text, notes, plot_id FROM animals WHERE user_id = $1`, [uid]))[0];
    expect(row).toMatchObject({ breed_text: 'Hereford', notes: 'marca nueva', plot_id: norte });
    // Subirla otra vez ya no suma nada.
    expect((await service.preview(uid, full, 'a.csv', {})).rows[0].status).toBe('duplicate');
    await service.undo(uid, done.importId);
    expect((await h.q(`SELECT breed_text, notes FROM animals WHERE user_id = $1`, [uid]))[0]).toMatchObject({ breed_text: null, notes: null });
  });

  it('no deshace si un animal importado ya tuvo cambios, y no toca nada', async () => {
    const done = await service.commit(uid, animalFile(ids(3, 60)), 'a.csv', {}, { requestId: request() });
    await h.q(`UPDATE animals SET status = 'vendido' WHERE id = (SELECT id FROM animals WHERE user_id = $1 LIMIT 1)`, [uid]);
    await expect(service.undo(uid, done.importId)).rejects.toThrow(/No se puede deshacer/);
    expect(await animals()).toBe(3);
  });

  it('mapeo, lote por defecto, valores elegidos y celdas corregidas', async () => {
    const odd = csv('id;que es;donde', '032010077700090;TERN;Bajo', '3,2E+14;Vaca;Bajo');
    const first = await service.preview(uid, odd, 'x.csv', { kind: 'animal', mapping: { 0: 'rfid', 1: 'category' } });
    expect(first.missingRequired).toEqual(['Lote o corral']);

    const mapping = { 0: 'rfid', 1: 'category', 2: 'location' } as const;
    const pending = await service.preview(uid, odd, 'x.csv', { kind: 'animal', mapping });
    expect(pending.totals.importable).toBe(0);
    expect(pending.values.filter((v) => !v.resolved).map((v) => v.field).sort()).toEqual(['category', 'location']);

    const decided = {
      kind: 'animal' as const, mapping,
      valueMap: { category: { tern: 'ternera' }, location: { '|bajo': `plot:${norte}` } },
      edits: { '3': { rfid: '032010077700091' } },
    };
    const ready = await service.preview(uid, odd, 'x.csv', decided);
    // Lo ya decidido sigue en la lista, para poder cambiarlo.
    expect(ready.values.find((v) => v.field === 'category')).toMatchObject({ resolved: 'ternera' });
    expect(ready.totals).toMatchObject({ importable: 2, error: 0 });
    await service.commit(uid, odd, 'x.csv', decided, { requestId: request() });
    expect(await stock()).toEqual(['Norte vaca: 1/1', 'Norte ternera: 1/1']);
  });

  it('si casi todo falla en el mismo dato, pide confirmación antes de importar', async () => {
    const file = csv('Categoria;Cantidad;Lote', 'Vacas;a;Norte', 'Vacas;b;Norte', 'Vacas;c;Norte', 'Vacas;5;Norte');
    const preview = await service.preview(uid, file, 'm.csv', {});
    expect(preview.massError).toMatchObject({ count: 3, field: 'Cantidad de cabezas' });
    await expect(service.commit(uid, file, 'm.csv', {}, { requestId: request() })).rejects.toMatchObject({ code: 'MASS_ERROR' });
    expect(await stock()).toEqual([]);
    await service.commit(uid, file, 'm.csv', {}, { requestId: request(), confirmPartial: true });
    expect(await stock()).toEqual(['Norte vaca: 5/0']);
  });

  it('no ve ni escribe en lotes de otro usuario', async () => {
    const preview = await service.preview(Number(other.userId), groupsFile, 'g.csv', {});
    expect(preview.totals.importable).toBe(0);
    expect(preview.locations).toEqual([]);
    const forced = await service.preview(Number(other.userId), groupsFile, 'g.csv', { defaultLocation: `plot:${norte}`, valueMap: { location: { '|norte': `plot:${norte}` } } });
    expect(forced.totals.importable).toBe(0);
    await expect(service.commit(Number(other.userId), groupsFile, 'g.csv', {}, { requestId: request() })).rejects.toThrow(/No hay ninguna fila/);
  });

  it('el archivo de errores trae solo lo que no entró, con el motivo, y se puede volver a subir', async () => {
    const out = await service.errorsFile(uid, groupsFile, 'g.csv', {});
    const [sheet] = readSpreadsheet(out, 'e.xlsx');
    expect(sheet.rows[0].map((c) => c.text)).toEqual(['Categoria', 'Cantidad', 'Lote', 'Raza', 'Fila original', 'Motivo']);
    expect(sheet.rows).toHaveLength(3);
    expect(sheet.rows[1][5].text).toMatch(/No reconozco la categoría/);
    // Bajado después de importar, no trae las que ya entraron.
    await service.commit(uid, groupsFile, 'g.csv', {}, { requestId: request() });
    expect(readSpreadsheet(await service.errorsFile(uid, groupsFile, 'g.csv', {}), 'e.xlsx')[0].rows).toHaveLength(3);
    const again = await service.preview(uid, out, 'e.xlsx', {});
    expect(again.kind).toBe('group');
    expect(Object.values(again.mapping)).not.toContain('notes');
  });

  it('la plantilla vacía se reconoce sola y explica que no hay filas', async () => {
    await expect(service.preview(uid, service.template('animal'), 'p.xlsx', {})).rejects.toThrow(/no hay filas/);
  });

  it('"ya contados" con raza: usa las cabezas sin raza que ya tenía, no duplica', async () => {
    await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1,$2,$3,'vaca',100)`, [uid, fieldId, norte]);
    const preview = await service.preview(uid, animalFile(ids(10, 70)), 'a.csv', {});
    expect(preview.changes).toMatchObject({ heads: 0 });
    await service.commit(uid, animalFile(ids(10, 70)), 'a.csv', {}, { requestId: request() });
    expect(await stock()).toEqual(['Norte vaca: 100/10']);
  });

  it('deshacer respeta lo que se corrigió después de importar', async () => {
    const [tag] = ids(1, 75);
    await service.commit(uid, csv('Caravana electronica;Categoria;Lote', `${tag};Vaca;Norte`), 'a.csv', {}, { requestId: request() });
    const done = await service.commit(uid, csv('Caravana electronica;Categoria;Lote;Raza;Observaciones', `${tag};Vaca;Norte;Hereford;de la planilla`), 'b.csv', {}, { requestId: request() });
    await h.q(`UPDATE animals SET notes = 'corregida a mano' WHERE user_id = $1`, [uid]);
    await service.undo(uid, done.importId);
    expect((await h.q(`SELECT breed_text, notes FROM animals WHERE user_id = $1`, [uid]))[0])
      .toMatchObject({ breed_text: null, notes: 'corregida a mano' });
  });

  it('volver a subir la misma planilla con peso no "completa" nada', async () => {
    const [tag] = ids(1, 76);
    const file = csv('Caravana electronica;Categoria;Lote;Peso', `${tag};Vaca;Norte;400`);
    await service.commit(uid, file, 'a.csv', {}, { requestId: request() });
    expect((await service.preview(uid, file, 'a.csv', {})).totals).toMatchObject({ duplicate: 1, importable: 0 });
  });

  it('un miembro del campo no duplica los animales del dueño', async () => {
    await service.commit(uid, animalFile(ids(2, 90)), 'a.csv', {}, { requestId: request() });
    await other.q(`INSERT INTO field_members (field_id, user_id, role) VALUES ($1,$2,'member')`, [fieldId, other.userId]);
    try {
      const preview = await service.preview(Number(other.userId), animalFile(ids(2, 90)), 'a.csv', {});
      expect(preview.totals).toMatchObject({ error: 2, importable: 0 });
      expect(preview.rows[0].issues[0].message).toMatch(/otro miembro/);
    } finally {
      await other.q(`DELETE FROM field_members WHERE field_id = $1 AND user_id = $2`, [fieldId, other.userId]);
    }
  });

  it('si algo cambió desde la vista previa, no guarda', async () => {
    const preview = await service.preview(uid, groupsFile, 'g.csv', {});
    await seedGroup(5);
    await expect(service.commit(uid, groupsFile, 'g.csv', {}, { requestId: request(), signature: preview.signature }))
      .rejects.toMatchObject({ code: 'CHANGED' });
    expect(await stock()).toEqual(['Norte vaca Angus: 5/0']);
  });

  it('el peso de una fila no pisa el promedio de un grupo que ya existía', async () => {
    await seedGroup(30);
    await h.q(`UPDATE livestock_groups SET avg_weight_kg = 300 WHERE field_id = $1`, [fieldId]);
    await service.commit(uid, csv('Categoria;Cantidad;Lote;Raza;Peso promedio', 'Vacas;2;Norte;Angus;450'), 'g.csv', {}, { requestId: request() });
    expect(Number((await h.q(`SELECT avg_weight_kg FROM livestock_groups WHERE field_id = $1`, [fieldId]))[0].avg_weight_kg)).toBe(300);
  });

  it('un error a mitad del guardado no deja nada a medias', async () => {
    const file = animalFile(ids(3, 80));
    const original = service['addWeight' as keyof LivestockImportService];
    let calls = 0;
    (service as unknown as Record<string, unknown>).addWeight = async () => { if (++calls === 2) throw new Error('corte a la mitad'); };
    await expect(service.commit(uid, file, 'a.csv', {}, { requestId: request() })).rejects.toThrow('corte a la mitad');
    (service as unknown as Record<string, unknown>).addWeight = original;
    expect(await animals()).toBe(0);
    expect(await stock()).toEqual([]);
    expect(await service.list(uid)).toEqual([]);
  });
});
