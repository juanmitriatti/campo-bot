/**
 * Validación contra producción del 7 dic 2026: lo que seguía mal.
 *  - el modelo elige otra herramienta para corregir ("lo de hoy fueron 25" →
 *    corrección de actividad): el registro se identifica igual;
 *  - el modelo no aporta cantidades que nadie escribió;
 *  - "mové las vacas" mueve el grupo entero; los terneros nacen donde están
 *    las madres; "cómo voy con el presupuesto" compara contra el tope;
 *  - con una pregunta del modelo abierta, los comandos directos se resuelven
 *    solos ("cancelar", "exportá a excel");
 *  - una respuesta de producto o dosis no se toma como nombre de lote.
 * Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { getTodayISO } from '../../../utils/date.js';
import { statesAnyNumber } from '../../../utils/lexicon.js';

const dbAvailable = !!process.env.DATABASE_URL;
const today = getTodayISO();
const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

describe('¿el mensaje dice algún número?', () => {
  it('cifras y letras', () => {
    expect(statesAnyNumber('compré gasoil')).toBe(false);
    expect(statesAnyNumber('mové las vacas del bajo al monte')).toBe(false);
    expect(statesAnyNumber('llovió')).toBe(false);
    expect(statesAnyNumber('compré una bolsa de urea')).toBe(true);
    expect(statesAnyNumber('vendí treinta vacas')).toBe(true);
    expect(statesAnyNumber('medio palo en gasoil')).toBe(true);
    expect(statesAnyNumber('200 litros')).toBe(true);
  });
});

describe.skipIf(!dbAvailable)('estabilidad (validación dic 2026)', () => {
  let h: PipelineHarness;
  let fieldId: number;
  let bajo: number;
  let monte: number;

  const rain = async () => (await h.q(
    `SELECT rainfall_date::text AS d, millimeters::float AS mm FROM rainfall WHERE user_id = $1 ORDER BY 1`, [h.userId]))
    .map(r => `${r.d === today ? 'hoy' : 'ayer'}:${r.mm}`);
  const heads = async () => (await h.q(
    `SELECT g.category::text AS c, g.count, p.name FROM livestock_groups g LEFT JOIN plots p ON p.id = g.plot_id
      WHERE g.user_id = $1 AND g.deleted_at IS NULL AND g.count > 0 ORDER BY 1, 3`, [h.userId])).map(r => `${r.c}@${r.name}:${r.count}`);
  const group = (category: string, plot: number, count: number) => h.q(
    `INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, $4, $5)`, [h.userId, fieldId, plot, category, count]);

  beforeAll(async () => {
    h = await createPipelineHarness('stabdec');
    fieldId = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Tala') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    bajo = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 80) RETURNING id`, [fieldId]))[0] as { id: number }).id;
    monte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Monte', 150) RETURNING id`, [fieldId]))[0] as { id: number }).id;
  });
  afterAll(async () => { await h?.cleanup(); });
  beforeEach(async () => {
    h.fakeAgent.reset();
    await h.send('cancelar');
    for (const t of ['expenses', 'rainfall', 'domain_events', 'livestock_movements', 'livestock_groups', 'budgets']) {
      await h.q(`DELETE FROM ${t} WHERE user_id = $1`, [h.userId]);
    }
    await h.q(`DELETE FROM stock_items WHERE warehouse_id IN (SELECT w.id FROM warehouses w JOIN fields f ON f.id = w.field_id WHERE f.user_id = $1)`, [h.userId]).catch(() => {});
    await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
  });

  it('«lo de hoy fueron 25» corrige la lluvia aunque el modelo llame a la corrección de actividades', async () => {
    await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm) VALUES ($1, $2, 15, $3, 15), ($1, $2, 30, $4, 30)`, [h.userId, fieldId, yesterday, today]);
    h.fakeAgent.enqueueTool('edit_last_activity', { new_quantity: 25 });
    const text = h.allText(await h.send('no, lo de hoy fueron 25'));
    expect(text).not.toMatch(/No tengo ninguna actividad/);
    expect(await rain()).toEqual(['ayer:15', 'hoy:25']);
  });

  it('una corrección pelada habla de lo último que se cargó: con gastos de hoy, corrige la lluvia recién cargada', async () => {
    await h.q(`INSERT INTO expenses (user_id, field_id, amount, category, description, currency, expense_date, created_at) VALUES ($1, $2, 60000, 'Combustible', 'gasoil', 'ARS', $3, NOW() - interval '2 hours')`, [h.userId, fieldId, today]);
    await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm) VALUES ($1, $2, 30, $3, 30)`, [h.userId, fieldId, today]);
    h.fakeAgent.enqueueTool('edit_specific_expense', {});
    const text = h.allText(await h.send('no, lo de hoy fueron 25'));
    expect(text).not.toMatch(/Cuál gasto/);
    expect(await rain()).toEqual(['hoy:25']);
    const exp = await h.q(`SELECT amount::float AS a FROM expenses WHERE user_id = $1`, [h.userId]);
    expect(exp.map(e => e.a)).toEqual([60000]);
  });

  it('el modelo no inventa cantidades: «compré gasoil» no carga 1 litro', async () => {
    h.fakeAgent.enqueueTool('add_stock', { product: 'gasoil', quantity: 1, unit: 'lt' });
    await h.send('compré gasoil');
    const rows = await h.q(`SELECT si.current_quantity::float AS q FROM stock_items si JOIN warehouses w ON w.id = si.warehouse_id JOIN fields f ON f.id = w.field_id WHERE f.user_id = $1`, [h.userId]);
    expect(rows).toEqual([]);
  });

  it('«mové las vacas del bajo al monte» mueve el grupo entero, no la cantidad que mandó el modelo', async () => {
    await group('vaca', bajo, 90);
    h.fakeAgent.enqueueTool('transfer_livestock', { category: 'vaca', count: 100, source_plot: 'Bajo', dest_plot: 'Monte' });
    const text = h.allText(await h.send('mové las vacas del bajo al monte'));
    expect(text).not.toMatch(/insuficiente/);
    expect(await heads()).toEqual(['vaca@Monte:90']);
  });

  it('«parieron 12 vacas»: los terneros quedan donde están las vacas', async () => {
    await group('vaca', bajo, 90);
    await group('vaquillona', monte, 50);
    h.fakeAgent.enqueueTool('record_livestock_birth', { category: 'ternero', count: 12 });
    await h.send('parieron 12 vacas');
    expect(await heads()).toContain('ternero@Bajo:12');
  });

  it('«dónde están las vacas» dice el lugar aunque sea uno solo', async () => {
    await group('vaca', bajo, 90);
    h.fakeAgent.enqueueTool('list_livestock', { category: 'vaca' });
    expect(h.allText(await h.send('dónde están las vacas'))).toMatch(/Bajo/);
  });

  it('«cómo voy con el presupuesto» compara lo gastado con el tope, sin llamar al modelo', async () => {
    await h.q(`INSERT INTO budgets (user_id, category, monthly_limit, currency) VALUES ($1, 'Combustible', 500000, 'ARS')`, [h.userId]);
    await h.q(`INSERT INTO expenses (user_id, field_id, amount, category, description, currency, expense_date) VALUES ($1, $2, 160000, 'Combustible', 'gasoil', 'ARS', $3::date)`, [h.userId, fieldId, today]);
    const before = h.fakeAgent.calls.length;
    const text = h.allText(await h.send('cómo voy con el presupuesto'));
    expect(text).toMatch(/Combustible[\s\S]*160\.000[\s\S]*500\.000[\s\S]*32 %[\s\S]*340\.000/);
    expect(h.fakeAgent.calls.length).toBe(before);
  });

  it('con una pregunta del modelo abierta, «cancelar» y «exportá a excel» se resuelven solos', async () => {
    h.fakeAgent.enqueue([], '¿Qué querés registrar en el lote Bajo?');
    await h.send('bajo');
    const before = h.fakeAgent.calls.length;
    const cancel = h.allText(await h.send('cancelar'));
    expect(h.fakeAgent.calls.length).toBe(before);
    expect(cancel).not.toMatch(/Qué querés registrar/);
    h.fakeAgent.enqueue([], '¿De qué lote?');
    await h.send('monte');
    const mid = h.fakeAgent.calls.length;
    await h.send('exportá todo a excel');
    expect(h.fakeAgent.calls.length).toBe(mid);
  });

  it('fumigación de a pedazos: producto y dosis no se toman como lote', async () => {
    h.fakeAgent.enqueueTool('log_spraying', {});
    await h.send('fumigué');
    const before = h.fakeAgent.calls.length;
    const a = h.allText(await h.send('con glifosato'));
    expect(a).not.toMatch(/No encontré el lote/);
    const b = h.allText(await h.send('2 litros por hectárea'));
    expect(b).not.toMatch(/No encontré el lote/);
    await h.send('el bajo');
    expect(h.fakeAgent.calls.length).toBe(before);
    const ev = await h.q(`SELECT de.product, de.quantity::float AS q, p.name FROM domain_events de JOIN plots p ON p.id = de.plot_id WHERE de.user_id = $1`, [h.userId]);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ name: 'Bajo', q: 2 });
    expect(String(ev[0].product).toLowerCase()).toContain('glifosato');
  });
});
