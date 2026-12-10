/**
 * Recomendaciones del artifact de conversaciones (8 dic 2026):
 *  - "ayer también pasé el rolo" continúa en el lote de la actividad anterior;
 *  - un gasto contado de a pedazos es UN registro: lo que sigue lo completa;
 *  - un formulario de revisión nuevo reemplaza al anterior sin enviar;
 *  - interpretar → preparar → persistir para cualquier mensaje con varias
 *    acciones (no solo plata);
 *  - "¿va a llover mañana?" contesta solo mañana.
 * Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { setSetting } from '../../../services/settings.service.js';
import { setFormFirstForTests } from '../../../forms/form-first.js';
import { setPreparedScopeForTests, isPreparableBatch } from '../../../domain/financial/money-batch.js';
import { expandContinuation } from '../../../utils/pronoun-expander.js';
import { describeAction } from '../../../domain/action-label.js';
import { moneyDirection } from '../../../utils/lexicon.js';
import { looksLikeComplement } from '../../../domain/financial/money-continuation.js';
import { formatForecastDay } from '../../../services/weather.js';
import type { ParseResult } from '../../../types/index.js';

const dbAvailable = !!process.env.DATABASE_URL;
const cmd = (data: Record<string, unknown>) => ({ intent: { type: 'command', data } } as unknown as ParseResult);
const money = (type: string) => ({ intent: { type, data: { amount: 1 } } } as unknown as ParseResult);

describe('reglas', () => {
  const mentions = (t: string, n: string) => t.toLowerCase().includes(n.toLowerCase());
  it('"también" continúa en el lote anterior solo si no se nombra otro lugar', () => {
    expect(expandContinuation('ayer también pasé el rolo', 'Loma', ['Loma', 'Bajo'], mentions))
      .toEqual({ expanded: 'ayer también pasé el rolo en lote Loma', applied: true });
    expect(expandContinuation('también fumigué el bajo', 'Loma', ['Loma', 'Bajo'], mentions).applied).toBe(false);
    expect(expandContinuation('también fumigué otro lote', 'Loma', ['Loma'], mentions).applied).toBe(false);
    expect(expandContinuation('pasé el rolo', 'Loma', ['Loma'], mentions).applied).toBe(false);
    expect(expandContinuation('también llovió', 'Loma', ['Loma'], mentions).applied).toBe(false);
  });
  it('un complemento no trae números ni verbos de compra', () => {
    expect(looksLikeComplement('en gasoil')).toBe(true);
    expect(looksLikeComplement('en el norte')).toBe(true);
    expect(looksLikeComplement('gasté otros 80 mil en gasoil')).toBe(false);
    expect(looksLikeComplement('compré gasoil')).toBe(false);
    expect(looksLikeComplement('80 mil')).toBe(false);
  });
  it('qué mensajes se preparan antes de guardar', () => {
    const sow = cmd({ command: 'sow_crop', crop: 'maíz' });
    const spray = cmd({ command: 'log_spraying', product: 'glifosato' });
    const field = cmd({ command: 'add_field', fieldName: 'X' });
    expect(isPreparableBatch([sow, spray], 'all')).toBe(true);
    expect(isPreparableBatch([sow, money('expense')], 'all')).toBe(true);
    expect(isPreparableBatch([sow, spray], 'money')).toBe(false);
    expect(isPreparableBatch([money('expense'), money('income')], 'money')).toBe(true);
    // Con una acción que no se puede mostrar (crear un campo), no se prepara a medias.
    expect(isPreparableBatch([field, sow], 'all')).toBe(false);
    expect(isPreparableBatch([sow], 'all')).toBe(false);
    expect(isPreparableBatch([sow, spray], 'off')).toBe(false);
  });
  it('el rótulo de una acción de hacienda dice cuántas cabezas', () => {
    expect(describeAction('add_livestock', { category: 'vaca', count: 100 })).toBe('Alta de hacienda (100 vacas)');
    expect(describeAction('remove_livestock', { category: 'ternero', count: 1 })).toBe('Baja de hacienda (1 ternero)');
    expect(describeAction('add_livestock', {})).toBe('Alta de hacienda');
    // Sin producto no se rotula con el cultivo ("Fertilización con maíz").
    expect(describeAction('log_fertilization', { crop: 'maíz' })).toBe('Fertilización');
    expect(describeAction('log_spraying', { product: 'glifosato', crop: 'soja' })).toBe('Fumigación con glifosato');
  });
  it('el sentido de la plata sale de los verbos en primera persona', () => {
    expect(moneyDirection('le pagué 1 millón al de la semilla')).toBe('out');
    expect(moneyDirection('gasté 80 mil en gasoil')).toBe('out');
    expect(moneyDirection('cobré 2 palos del alquiler')).toBe('in');
    expect(moneyDirection('me pagaron la soja')).toBe('in');
    expect(moneyDirection('vendí 30 toneladas de soja')).toBe('in');
    expect(moneyDirection('el contratista me cobró 300 mil')).toBeNull();
    expect(moneyDirection('pagué el flete de la soja que vendí')).toBeNull();
    expect(moneyDirection('300 mil de gasoil')).toBeNull();
  });
  it('el pronóstico de UN día dice primero si llueve', () => {
    const data = { city: 'Pergamino', forecast: [
      { date: '2026-12-09', dayName: 'miércoles', minTemp: 16, maxTemp: 23, rain: 19.4, wind: 14, icon: '🌧️' },
      { date: '2026-12-10', dayName: 'jueves', minTemp: 14, maxTemp: 25, rain: 0, wind: 10, icon: '⛅' },
    ] };
    expect(formatForecastDay(data, '2026-12-09')).toMatch(/miércoles en Pergamino\*: sí, se esperan \*19,4 mm\*/);
    expect(formatForecastDay(data, '2026-12-10')).toMatch(/no se espera lluvia/);
    expect(formatForecastDay(data, '2026-12-20')).toBeNull();
  });
});

describe.skipIf(!dbAvailable)('continuaciones y registros preparados', () => {
  let h: PipelineHarness;
  let fieldId: number;
  let bajo: number;

  const expenses = async () => (await h.q(
    `SELECT e.category, e.amount::float AS a, p.name FROM expenses e LEFT JOIN plots p ON p.id = e.plot_id
      WHERE e.user_id = $1 AND e.deleted_at IS NULL ORDER BY e.id`, [h.userId])).map(r => `${r.category}:${r.a}:${r.name ?? '-'}`);
  const events = async () => (await h.q(
    `SELECT de.event_type, p.name FROM domain_events de JOIN plots p ON p.id = de.plot_id
      WHERE de.user_id = $1 AND de.deleted_at IS NULL ORDER BY de.id`, [h.userId])).map(r => `${r.event_type}@${r.name}`);

  beforeAll(async () => {
    await setSetting('PUBLIC_URL', 'https://campo.test');
    h = await createPipelineHarness('prepcont');
    fieldId = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Tala') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    bajo = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 80) RETURNING id`, [fieldId]))[0] as { id: number }).id;
    await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Loma', 60), ($1, 'Monte', 150)`, [fieldId]);
  });
  afterAll(async () => {
    setFormFirstForTests(null);
    setPreparedScopeForTests(null);
    await h?.cleanup();
    await setSetting('PUBLIC_URL', '');
  });
  beforeEach(async () => {
    setFormFirstForTests([]);
    setPreparedScopeForTests(null);
    h.fakeAgent.reset();
    await h.send('cancelar');
    for (const t of ['expenses', 'domain_events', 'form_sessions']) await h.q(`DELETE FROM ${t} WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM plot_crops WHERE plot_id IN (SELECT id FROM plots WHERE field_id = $1)`, [fieldId]);
    await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
  });

  it('«ayer también pasé el rolo» le llega al modelo con el lote de la labor anterior y se guarda ahí', async () => {
    h.fakeAgent.enqueueTool('log_tillage', { product: 'rastra', plot: 'Loma' });
    await h.send('pasé la rastra en la loma');
    // El contexto del lote se escribe en segundo plano: en el chat real pasan segundos.
    await new Promise(r => setTimeout(r, 300));
    h.fakeAgent.enqueueTool('log_tillage', { product: 'rolo', plot: 'Loma' });
    await h.send('ayer también pasé el rolo');
    expect(h.fakeAgent.calls[h.fakeAgent.calls.length - 1].text).toMatch(/en lote Loma/);
    expect(await events()).toEqual(['tillage@Loma', 'tillage@Loma']);
  });

  it('un pago que el modelo manda como ingreso se registra como gasto', async () => {
    h.fakeAgent.enqueueTool('log_income', { amount: 1000000, category: 'Otros', description: 'pago semilla' });
    await h.send('le pagué 1 millón al de la semilla');
    const incomes = await h.q(`SELECT id FROM incomes WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
    expect(incomes).toEqual([]);
  });

  describe('gasto contado de a pedazos', () => {
    // El primer pedazo se dice de verdad: el monto de los siguientes sale de ese turno.
    const seed = async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 80000, category: 'Otros' });
      const r = await h.send('gasté 80 mil');
      const skip = h.allButtons(r).find(b => /campo|sin lote|nivel/i.test(b.title));
      if (skip) await h.tap(skip.id);
    };

    it('«en gasoil» y «en el bajo» completan el gasto recién guardado: sigue siendo uno', async () => {
      await seed();
      h.fakeAgent.enqueue([{ toolName: 'log_expense', toolInput: { amount: 80000, category: 'Combustible', description: 'gasoil' } }], null, 'gasté 80 mil');
      expect(h.allText(await h.send('en gasoil'))).toMatch(/corregido/i);
      expect(await expenses()).toEqual(['Combustible:80000:-']);
      h.fakeAgent.enqueue([{ toolName: 'log_expense', toolInput: { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Bajo' } }], null, 'gasté 80 mil en gasoil');
      await h.send('en el bajo');
      expect(await expenses()).toEqual(['Combustible:80000:Bajo']);
    });

    it('un gasto nuevo del mismo monto sigue siendo otro gasto', async () => {
      await seed();
      h.fakeAgent.enqueueTool('log_expense', { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Bajo' });
      await h.send('gasté otros 80 mil en gasoil en el bajo');
      expect(await expenses()).toEqual(['Otros:80000:-', 'Combustible:80000:Bajo']);
    });

    it('un formulario de revisión nuevo reemplaza al anterior sin enviar', async () => {
      setFormFirstForTests(['log_expense']);
      h.fakeAgent.enqueueTool('log_expense', { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Bajo' });
      await h.send('gasté 80 mil en gasoil en el bajo');
      h.fakeAgent.enqueueTool('log_expense', { amount: 90000, category: 'Combustible', description: 'gasoil', plot: 'Bajo' });
      await h.send('gasté 90 mil en gasoil en el bajo');
      const sessions = await h.q(`SELECT status FROM form_sessions WHERE user_id = $1 ORDER BY created_at`, [h.userId]);
      expect(sessions.map(s => s.status ?? 'viva')).toEqual(['cancelled', 'viva']);
    });
  });

  it('el formulario sin enviar es el borrador: «no, a 420 mil la tonelada» lo corrige y se vuelve a mostrar', async () => {
    setFormFirstForTests(['log_income']);
    h.fakeAgent.enqueueTool('log_income', { category: 'Soja', quantity: 30, unit: 'tn', unit_price: 400000 });
    expect(h.allText(await h.send('vendí 30 toneladas de soja a 400 mil la tonelada'))).toMatch(/Todavía no guardé nada/);
    h.fakeAgent.enqueueTool('edit_last_income', { new_unit_price: 420000, price_status: 'fijado' });
    const again = await h.send('no, a 420 mil la tonelada');
    expect(h.allText(again)).toMatch(/Todavía no guardé nada/);
    const sessions = await h.q(`SELECT status, prefill->>'amount' AS amount FROM form_sessions WHERE user_id = $1 ORDER BY created_at`, [h.userId]);
    expect(sessions.map(x => `${x.status ?? 'viva'}:${x.amount ?? '-'}`)).toEqual(['cancelled:12000000', 'viva:12600000']);
  });

  describe('hacienda que ya existe, con solo el campo nombrado', () => {
    let otro: number;
    beforeAll(async () => {
      otro = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]))[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100), ($1, 'Sur', 100)`, [otro]);
    });
    beforeEach(async () => {
      await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM incomes WHERE user_id = $1`, [h.userId]);
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 90, plot: 'Monte' });
      await h.send('tengo 90 vacas en el monte');
    });
    const vacas = async () => Number((await h.q(`SELECT COALESCE(SUM(count), 0) AS n FROM livestock_groups WHERE user_id = $1 AND category = 'vaca'`, [h.userId]))[0].n);

    it('un campo sin esas vacas no descuenta de otro lado: dice dónde están', async () => {
      h.fakeAgent.enqueueTool('remove_livestock', { category: 'vaca', count: 5, field: 'La Esperanza', unit_price_ars: 900000 });
      const r = h.allText(await h.send('vendí 5 vacas de la esperanza a 900 mil'));
      expect(r).toMatch(/No hay vacas en el campo La Esperanza. Tenés en: Monte/);
      expect(r).not.toMatch(/En qué lote los pongo/);
      expect(await vacas()).toBe(90);
    });

    it('el campo donde están en un solo lote alcanza para ubicarlas', async () => {
      h.fakeAgent.enqueueTool('remove_livestock', { category: 'vaca', count: 5, field: 'El Tala', unit_price_ars: 900000 });
      await h.send('vendí 5 vacas del tala a 900 mil');
      expect(await vacas()).toBe(85);
    });
  });

  describe('varias acciones en un mensaje: se preparan y se confirman', () => {
    const two = () => h.fakeAgent.enqueue([
      { toolName: 'sow_crop', toolInput: { crop: 'maíz', plot: 'Bajo' } },
      { toolName: 'log_spraying', toolInput: { product: 'glifosato', plot: 'Monte' } },
    ]);
    const say = 'sembré maíz en el bajo y fumigué el monte con glifosato';
    beforeEach(async () => {
      setPreparedScopeForTests('all');
      await h.q(`UPDATE user_settings SET confirm_before_save = true WHERE user_id = $1`, [h.userId]);
    });

    it('muestra las dos y no guarda nada hasta «Confirmar todo»', async () => {
      two();
      const card = await h.send(say);
      expect(h.allText(card)).toMatch(/¿Confirmo estos 2 registros\?[\s\S]*Siembra de maíz[\s\S]*Bajo[\s\S]*Fumigación con glifosato[\s\S]*Monte[\s\S]*Todavía no guardé nada/);
      expect(await events()).toEqual([]);
      const ok = h.allButtons(card).find(b => b.title === 'Confirmar todo')!;
      await h.tap(ok.id);
      expect((await events()).sort()).toEqual(['planting@Bajo', 'spraying@Monte']);
      await h.tap(ok.id);
      expect(await events()).toHaveLength(2);
    });

    it('«Corregir uno» saca esa acción sin guardarla y el resto se confirma aparte', async () => {
      two();
      const card = await h.send(say);
      const picker = await h.tap(h.allButtons(card).find(b => b.title === 'Corregir uno')!.id);
      const split = await h.tap(h.allButtons(picker).find(b => /Fumigaci/.test(b.title))!.id);
      expect(h.allText(split)).toMatch(/Saqué \*Fumigación con glifosato\* de la lista y no lo guardé/);
      expect(await events()).toEqual([]);
      await h.tap(h.allButtons(split).find(b => b.title === 'Confirmar')!.id);
      expect(await events()).toEqual(['planting@Bajo']);
    });

    it('con el alcance en «solo plata» el mismo mensaje se registra directo, como antes', async () => {
      setPreparedScopeForTests('money');
      two();
      await h.send(say);
      expect((await events()).sort()).toEqual(['planting@Bajo', 'spraying@Monte']);
    });

    it('sin la confirmación activada también se registra directo', async () => {
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      two();
      await h.send(say);
      expect(await events()).toHaveLength(2);
    });
  });
});
