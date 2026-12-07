/**
 * Segunda validación contra producción (7 dic 2026). Lo que seguía mal:
 *  - "me equivoqué, las vaquillonas eran 45" se cargaba como un alta nueva;
 *  - "a todos" a la pregunta de lugar mostraba un solo lote y sin cantidad;
 *  - "norte" con dos lotes homónimos mostraba la ficha de otro lote;
 *  - "sacame un turno" se anotaba como recordatorio sin decir que eso no lo hace;
 *  - un gasto en «Otros» se tomaba por el pago de una deuda de «Otros»;
 *  - en un mensaje compuesto, la confirmación de una venta se perdía.
 * Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { extractHeadCountCorrection, asksExternalFavor } from '../../../utils/lexicon.js';
import { extractSlots } from '../../../middleware/slot-extractor.js';
import { getTodayISO } from '../../../utils/date.js';

const dbAvailable = !!process.env.DATABASE_URL;

describe('reglas de texto', () => {
  it('corrección de cantidad con el animal adelante', () => {
    expect(extractHeadCountCorrection('me equivoqué, las vaquillonas eran 45')).toBe(45);
    expect(extractHeadCountCorrection('perdón, eran 20')).toBe(20);
    expect(extractHeadCountCorrection('las vaquillonas eran 45')).toBeNull();
    expect(extractHeadCountCorrection('compré 45 vaquillonas')).toBeNull();
  });
  it('pedido de gestión externa', () => {
    expect(asksExternalFavor('sacame un turno con el veterinario')).toBe(true);
    expect(asksExternalFavor('pagale al contratista')).toBe(true);
    expect(asksExternalFavor('acordame de sacar un turno')).toBe(false);
    expect(asksExternalFavor('mañana tengo que llamar al contratista')).toBe(false);
  });
  it('una dosis "por hectárea" conserva la unidad', () => {
    expect(extractSlots('2 litros por hectárea')).toMatchObject({ quantity: 2, unit: 'lt/ha' });
    expect(extractSlots('150 kilos la hectárea')).toMatchObject({ quantity: 150, unit: 'kg/ha' });
    expect(extractSlots('200 litros')).toMatchObject({ quantity: 200, unit: 'lt' });
  });
});

describe.skipIf(!dbAvailable)('estabilidad, segunda tanda', () => {
  let h: PipelineHarness;
  let tala: number;
  let esperanza: number;
  let bajo: number;
  let monte: number;

  const heads = async () => (await h.q(
    `SELECT g.category::text AS c, g.count FROM livestock_groups g WHERE g.user_id = $1 AND g.deleted_at IS NULL AND g.count > 0 ORDER BY 1`, [h.userId]))
    .map(r => `${r.c}:${r.count}`);
  const group = (category: string, plot: number, count: number) => h.q(
    `INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, $4, $5)`, [h.userId, tala, plot, category, count]);

  beforeAll(async () => {
    h = await createPipelineHarness('stabdec2');
    tala = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Tala') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    esperanza = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    bajo = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 80) RETURNING id`, [tala]))[0] as { id: number }).id;
    monte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Monte', 150) RETURNING id`, [tala]))[0] as { id: number }).id;
    await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 40), ($2, 'Norte', 120)`, [tala, esperanza]);
  });
  afterAll(async () => { await h?.cleanup(); });
  beforeEach(async () => {
    h.fakeAgent.reset();
    await h.send('cancelar');
    await h.q(`DELETE FROM stock_items WHERE warehouse_id IN (SELECT w.id FROM warehouses w JOIN fields f ON f.id = w.field_id WHERE f.user_id = $1)`, [h.userId]).catch(() => {});
    for (const t of ['expenses', 'incomes', 'domain_events', 'livestock_movements', 'livestock_groups', 'task_reminders']) {
      await h.q(`DELETE FROM ${t} WHERE user_id = $1`, [h.userId]);
    }
    await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
  });

  it('«me equivoqué, las vaquillonas eran 45» corrige el alta reciente, no suma otra', async () => {
    h.fakeAgent.enqueueTool('add_livestock', { category: 'vaquillona', count: 50, plot: 'Monte' });
    await h.send('tengo 50 vaquillonas en el monte');
    expect(await heads()).toEqual(['vaquillona:50']);
    h.fakeAgent.enqueueTool('add_livestock', { category: 'vaquillona', count: 45, plot: 'Monte' });
    const text = h.allText(await h.send('me equivoqué, las vaquillonas eran 45'));
    expect(text).toMatch(/50 → 45/);
    expect(await heads()).toEqual(['vaquillona:45']);
  });

  it('una corrección sin alta reciente no se carga como alta', async () => {
    await group('vaquillona', monte, 50);
    h.fakeAgent.enqueueTool('add_livestock', { category: 'vaquillona', count: 45, plot: 'Monte' });
    const text = h.allText(await h.send('me equivoqué, las vaquillonas eran 45'));
    expect(text).toMatch(/No cambié nada/);
    expect(await heads()).toEqual(['vaquillona:50']);
  });

  it('«a todos» a la pregunta de lugar: un evento por lote, con su cantidad, y se ven los dos', async () => {
    await group('vaca', monte, 90);
    await group('ternero', bajo, 78);
    h.fakeAgent.enqueueTool('log_health_event', { health_type: 'vacunacion', disease_or_vaccine: 'aftosa' });
    await h.send('vacuné contra aftosa');
    const text = h.allText(await h.send('a todos'));
    expect(text).toMatch(/Bajo/);
    expect(text).toMatch(/Monte/);
    const ev = await h.q(`SELECT p.name, de.animals_affected::float AS q FROM domain_events de JOIN plots p ON p.id = de.plot_id WHERE de.user_id = $1 ORDER BY 1`, [h.userId]);
    expect(ev).toEqual([{ name: 'Bajo', q: 78 }, { name: 'Monte', q: 90 }]);
  });

  it('dos lotes con el mismo nombre: la ficha pregunta de qué campo', async () => {
    h.fakeAgent.enqueueTool('field_info', { fieldName: 'Norte', entityKeyword: 'lote' });
    const ask = await h.send('cómo está el lote norte');
    expect(h.allText(ask)).toMatch(/Tenés 2 lotes llamados \*Norte\*\. ¿De qué campo\?/);
    const sheet = h.allText(await h.tap(h.allButtons(ask).find(b => /Esperanza/.test(b.title))!.id));
    expect(sheet).toMatch(/Norte[\s\S]*La Esperanza/);
    expect(sheet).not.toMatch(/Monte/);
  });

  it('«sacame un turno» no se anota solo: se aclara y el recordatorio se ofrece', async () => {
    h.fakeAgent.enqueueTool('create_reminder', { description: 'Sacar turno con el veterinario', due_date: getTodayISO() });
    const ask = await h.send('sacame un turno con el veterinario');
    expect(h.allText(ask)).toMatch(/Eso todavía no lo hago/);
    expect(await h.q(`SELECT 1 FROM task_reminders WHERE user_id = $1`, [h.userId])).toEqual([]);
    const yes = h.allButtons(ask).find(b => /recordámelo/i.test(b.title))!;
    expect(h.allText(await h.tap(yes.id))).toMatch(/Recordatorio/);
  });

  it('un gasto en «Otros» no se toma por el pago de una deuda de «Otros»', async () => {
    await h.q(
      `INSERT INTO expenses (user_id, field_id, amount, category, description, currency, expense_date, payment_status, paid_amount)
       VALUES ($1, $2, 2000000, 'Otros', 'Deuda con la cooperativa', 'ARS', $3::date, 'credit', 0)`, [h.userId, esperanza, getTodayISO()]);
    h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Otros', description: 'alambre', plot: 'Bajo' });
    const text = h.allText(await h.send('gasté 50 mil en alambre en el bajo'));
    expect(text).not.toMatch(/compra a pagar/);
    expect(await h.q(`SELECT 1 FROM expenses WHERE user_id = $1 AND amount = 50000 AND deleted_at IS NULL`, [h.userId])).toHaveLength(1);
  });

  it('compuesto: la venta de hacienda se confirma aunque después se pregunte el lote de un gasto', async () => {
    await group('vaca', bajo, 90);
    h.fakeAgent.enqueue([
      { toolName: 'log_expense', toolInput: { amount: 60000, category: 'Combustible', description: 'gasoil' } },
      { toolName: 'remove_livestock', toolInput: { category: 'vaca', count: 5, unit_price_ars: 900000 } },
    ]);
    const text = h.allText(await h.send('gasté 60 mil en gasoil y vendí 5 vacas a 900 mil'));
    expect(text).toMatch(/Hacienda descontada/);
    expect(text).toMatch(/quedó sin campo ni lote/);
    expect(await heads()).toEqual(['vaca:85']);
  });

  it('corrección que el modelo arma como "saco 50 y cargo 45": no se da de baja nada y se ofrece el ajuste', async () => {
    await group('vaquillona', monte, 50);
    h.fakeAgent.enqueue([
      { toolName: 'remove_livestock', toolInput: { category: 'vaquillona', count: 50 } },
      { toolName: 'add_livestock', toolInput: { category: 'vaquillona', count: 45 } },
    ]);
    const ask = await h.send('me equivoqué, las vaquillonas eran 45');
    expect(await heads()).toEqual(['vaquillona:50']);
    expect(h.allText(ask)).toMatch(/No cambié nada[\s\S]*¿Dejo el total de vaquillonas en \*45\*\?/);
    await h.tap(h.allButtons(ask).find(b => /dejar en 45/i.test(b.title))!.id);
    expect(await heads()).toEqual(['vaquillona:45']);
  });

  it('«compré gasoil» → «200 litros a 1500»: carga el stock y el gasto de $300.000', async () => {
    h.fakeAgent.enqueueTool('add_stock', { product: 'gasoil', quantity: 1, unit: 'lt' });
    expect(h.allText(await h.send('compré gasoil'))).toMatch(/cantidad/i);
    await h.send('200 litros a 1500');
    const stock = await h.q(`SELECT si.current_quantity::float AS q FROM stock_items si JOIN warehouses w ON w.id = si.warehouse_id JOIN fields f ON f.id = w.field_id WHERE f.user_id = $1`, [h.userId]);
    expect(stock.map(r => r.q)).toEqual([200]);
    const spent = await h.q(`SELECT amount::float AS a FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
    expect(spent.map(r => r.a)).toEqual([300000]);
  });

  it('«le debo 2 millones a la cooperativa» queda como compra a pagar aunque el modelo conteste otra cosa', async () => {
    h.fakeAgent.enqueue([], 'Eso no lo puedo registrar como gasto todavía.');
    const text = h.allText(await h.send('le debo 2 millones a la cooperativa'));
    expect(text).not.toMatch(/no lo puedo registrar/);
    expect(text).toMatch(/2\.000\.000/);
  });

  it('fumigación de a pedazos: tras el producto, la pregunta del lote viene con los lotes y la dosis queda por hectárea', async () => {
    h.fakeAgent.enqueueTool('log_spraying', {});
    await h.send('fumigué');
    const ask = await h.send('con glifosato');
    expect(h.allText(ask)).toMatch(/glifosato/i);
    expect(h.allButtons(ask).length).toBeGreaterThan(0);
    await h.send('2 litros por hectárea');
    await h.send('el bajo');
    const ev = await h.q(`SELECT de.quantity::float AS q, de.unit, p.name FROM domain_events de JOIN plots p ON p.id = de.plot_id WHERE de.user_id = $1`, [h.userId]);
    expect(ev).toEqual([{ q: 2, unit: 'lt/ha', name: 'Bajo' }]);
  });
});
