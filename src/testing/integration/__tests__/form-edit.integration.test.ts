/**
 * Corregir una siembra, una cosecha o un alta de hacienda con su formulario
 * (dic 2026): «corregir siembra» lo abre cargado con lo guardado y al enviarlo
 * se modifica ESE registro, no se crea otro. Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { submitForm } from '../../../forms/form-submit.service.js';
import { setSetting } from '../../../services/settings.service.js';
import { getTodayISO } from '../../../utils/date.js';
import { parseEditRecord } from '../../../utils/lexicon.js';
import type { BotResponseItem } from '../../../services/message-pipeline.js';

const dbAvailable = !!process.env.DATABASE_URL;

describe('«corregir …» (regex)', () => {
  it('reconoce el tipo y el lote; con el dato nuevo no matchea (eso va al agente)', () => {
    expect(parseEditRecord('corregir siembra')).toEqual({ kind: 'sow', plotName: null });
    expect(parseEditRecord('corregí la cosecha del Norte')).toEqual({ kind: 'harvest', plotName: 'Norte' });
    expect(parseEditRecord('editar la última siembra en el lote Monte')).toEqual({ kind: 'sow', plotName: 'Monte' });
    expect(parseEditRecord('quiero corregir el alta de hacienda')).toEqual({ kind: 'livestock', plotName: null });
    expect(parseEditRecord('corregir hacienda')).toEqual({ kind: 'livestock', plotName: null });
    expect(parseEditRecord('corregí la siembra, eran 60 ha')).toBeNull();
    expect(parseEditRecord('corregí la siembra del norte a 60 ha')).toBeNull();
    expect(parseEditRecord('corregí la lluvia')).toBeNull();
  });
});

describe.skipIf(!dbAvailable)('corregir con el formulario', () => {
  let h: PipelineHarness;
  let monte: number;
  let norte: number;
  const today = getTodayISO();
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

  const formToken = (items: BotResponseItem[]): string | null => {
    for (const i of items) for (const b of i.interactive?.buttons ?? []) {
      const url = (b as { webAppUrl?: string }).webAppUrl;
      if (url?.includes('/form/')) return url.split('/form/')[1];
    }
    return null;
  };
  const prefillOf = async (token: string) =>
    ((await h.q(`SELECT prefill FROM form_sessions WHERE token = $1`, [token]))[0] as { prefill: Record<string, unknown> }).prefill;
  const campaigns = async () => (await h.q(
    `SELECT pc.crop, p.name, pc.sowed_hectares::float AS ha, pc.start_date::text AS start, pc.declared_yield_kg::float AS kg
       FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id WHERE pc.plot_id IN ($1, $2) ORDER BY pc.id`, [monte, norte]));
  const events = async (type: string) => (await h.q(
    `SELECT event_date::text AS d FROM domain_events WHERE user_id = $1 AND event_type = $2 AND deleted_at IS NULL`, [h.userId, type]));

  beforeAll(async () => {
    await setSetting('PUBLIC_URL', 'https://campo.test');
    h = await createPipelineHarness('formedit');
    const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Tala') RETURNING id`, [h.userId]);
    const fid = (f[0] as { id: number }).id;
    monte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Monte', 150) RETURNING id`, [fid]))[0] as { id: number }).id;
    norte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [fid]))[0] as { id: number }).id;
  });
  afterAll(async () => {
    await h?.cleanup();
    await setSetting('PUBLIC_URL', '');
  });
  beforeEach(async () => {
    await h.send('cancelar');
    await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM plot_crops WHERE plot_id IN ($1, $2)`, [monte, norte]);
    await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
  });

  it('siembra: abre el formulario con lo guardado y al enviar corrige esa siembra (no crea otra)', async () => {
    h.fakeAgent.enqueueTool('sow_crop', { crop: 'trigo', plot: 'Monte', hectares: 50 });
    await h.send('sembramos 50 hectáreas de trigo en el monte');

    const calls = h.fakeAgent.calls.length;
    const items = await h.send('corregir siembra');
    expect(h.fakeAgent.calls.length).toBe(calls); // sin IA
    expect(h.allText(items)).toMatch(/Corregir siembra[\s\S]*No se crea otro registro/);
    const token = formToken(items)!;
    expect(await prefillOf(token)).toMatchObject({ plotName: 'Monte', crop: 'trigo', hectares: 50, _edit: { kind: 'sow' } });

    const done = await submitForm(token, { plot_id: String(monte), crop: 'trigo', event_date: yesterday, hectares: '80', variety: 'Baguette 620' });
    expect(done.ok).toBe(true);
    expect(done.ok && done.message).toMatch(/Siembra corregida[\s\S]*50 → \*80 ha\*[\s\S]*Baguette 620/);
    const rows = await campaigns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ crop: 'trigo', name: 'Monte', ha: 80, start: yesterday });
    expect(await events('planting')).toEqual([{ d: yesterday }]);
    // El formulario ya se usó: no se puede enviar dos veces.
    expect((await submitForm(token, { plot_id: String(monte), crop: 'trigo', event_date: today, hectares: '90' })).ok).toBe(false);
    expect((await campaigns())[0]).toMatchObject({ ha: 80 });
  });

  it('cambiar el lote o el cultivo se rechaza con el motivo y no toca nada', async () => {
    h.fakeAgent.enqueueTool('sow_crop', { crop: 'trigo', plot: 'Monte', hectares: 50 });
    await h.send('sembramos 50 hectáreas de trigo en el monte');
    const token = formToken(await h.send('corregir siembra del monte'))!;

    const otherPlot = await submitForm(token, { plot_id: String(norte), crop: 'trigo', event_date: today, hectares: '50' });
    expect(otherPlot).toMatchObject({ ok: false, status: 422 });
    expect(!otherPlot.ok && otherPlot.error).toMatch(/El lote de una siembra no se cambia desde acá/);
    const otherCrop = await submitForm(token, { plot_id: String(monte), crop: 'soja', event_date: today, hectares: '50' });
    expect(!otherCrop.ok && otherCrop.error).toMatch(/El cultivo de una siembra no se cambia/);
    expect(await campaigns()).toMatchObject([{ crop: 'trigo', name: 'Monte', ha: 50 }]);
    // El token sigue vivo: se puede corregir bien después del rechazo.
    expect((await submitForm(token, { plot_id: String(monte), crop: 'trigo', event_date: today, hectares: '60' })).ok).toBe(true);
    expect((await campaigns())[0]).toMatchObject({ ha: 60 });
  });

  it('cosecha: corrige el rinde de esa cosecha', async () => {
    await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'soja', 2026, 'gruesa', CURRENT_DATE - 120)`, [norte]);
    h.fakeAgent.enqueueTool('harvest_crop', { plot: 'Norte', crop: 'soja', yield_kg_per_ha: 3800 });
    await h.send('coseché el norte, rindió 38 quintales');
    expect((await campaigns())[0]).toMatchObject({ kg: 380000 });

    const items = await h.send('corregí la cosecha del norte');
    expect(h.allText(items)).toMatch(/Corregir cosecha/);
    const token = formToken(items)!;
    expect(await prefillOf(token)).toMatchObject({ plotName: 'Norte', yield_kg: 380000, _edit: { kind: 'harvest' } });

    const done = await submitForm(token, { plot_id: String(norte), event_date: today, yield_kg: '400000' });
    expect(done.ok && done.message).toMatch(/Cosecha corregida[\s\S]*380\.000 kg → \*400\.000 kg\*/);
    expect((await campaigns())[0]).toMatchObject({ kg: 400000 });
    expect(await events('harvest')).toHaveLength(1);
  });

  it('hacienda: corregir las cabezas recalcula el gasto de la compra; después, el precio', async () => {
    h.fakeAgent.enqueueTool('add_livestock', { category: 'vaquillona', count: 50, plot: 'Monte', unit_price_ars: 700000 });
    await h.send('compré 50 vaquillonas a 700 mil en el monte');
    const state = async () => ({
      heads: Number((await h.q(`SELECT count FROM livestock_groups WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]))[0].count),
      spent: (await h.q(`SELECT amount::float AS a FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId])).map(r => r.a),
      moves: (await h.q(`SELECT 1 FROM livestock_movements WHERE user_id = $1`, [h.userId])).length,
    });
    expect(await state()).toEqual({ heads: 50, spent: [35_000_000], moves: 1 });

    const items = await h.send('corregir hacienda');
    expect(h.allText(items)).toMatch(/Corregir/);
    const token = formToken(items)!;
    expect(await prefillOf(token)).toMatchObject({ category: 'vaquillona', count: 50, plotName: 'Monte', unit_price: 700000, _edit: { kind: 'livestock' } });
    const done = await submitForm(token, { category: 'vaquillona', count: '45', location: `p:${monte}`, event_date: today, unit_price: '700000', currency: 'ARS' });
    expect(done.ok && done.message).toMatch(/Alta de hacienda corregida[\s\S]*50 → \*45\*/);
    expect(await state()).toEqual({ heads: 45, spent: [31_500_000], moves: 1 });

    const token2 = formToken(await h.send('corregir hacienda'))!;
    const priced = await submitForm(token2, { category: 'vaquillona', count: '45', location: `p:${monte}`, event_date: today, unit_price: '800000', currency: 'ARS' });
    expect(priced.ok && priced.message).toMatch(/Precio por cabeza: \*\$800\.000\*/);
    expect(await state()).toEqual({ heads: 45, spent: [36_000_000], moves: 1 });

    // Otro lugar u otra categoría: se rechaza y no cambia nada.
    const token3 = formToken(await h.send('corregir hacienda'))!;
    const moved = await submitForm(token3, { category: 'vaquillona', count: '45', location: `p:${norte}`, event_date: today });
    expect(!moved.ok && moved.error).toMatch(/El lugar no se cambia desde acá/);
    expect(await state()).toEqual({ heads: 45, spent: [36_000_000], moves: 1 });
  });

  it('sin nada reciente para corregir, lo dice', async () => {
    expect(h.allText(await h.send('corregir cosecha'))).toMatch(/No encontré una cosecha de los últimos 30 días/);
    expect(h.allText(await h.send('corregir siembra del Sur'))).toMatch(/No encontré una siembra[\s\S]*«Sur»/);
  });
});
