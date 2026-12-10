import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { pool } from '../../../config/db.js';
import { createPipelineHarness, type PipelineHarness } from '../../../testing/integration/pipeline-harness.js';
import { buildReport, REPORTS, resolvePeriod } from '../index.js';
import { pdfText } from '../layout.js';
import { qty, usd, num } from '../format.js';
import { seasonAsked } from '../../../utils/campaign-range.js';
import { CampaignStatsService } from '../../../domain/agronomy/campaign-stats.service.js';

/**
 * Los reportes en PDF. Cada caso es algo que salía mal en los anteriores:
 * dosis redondeada a 0, pesos y dólares sumados, totales que ignoraban los
 * dólares, y que no se supiera qué reportes existen.
 */
describe('formato de los PDFs', () => {
  it('una dosis chica no se redondea a 0 y no existe "-0"', () => {
    expect(qty(0.25)).toBe('0,25');
    expect(num(-0.3)).toBe('0');
    expect(usd(-0.3)).toBe('USD 0');
  });

  it('lo que la tipografía no tiene se traduce o se saca', () => {
    expect(pdfText('Trigo → Soja −5 🌧️ ok')).toBe('Trigo › Soja -5 ok');
  });

  it('el catálogo entra en los límites de WhatsApp', () => {
    for (const r of REPORTS) {
      expect(r.title.length).toBeLessThanOrEqual(20);
      expect(r.summary.length).toBeLessThanOrEqual(72);
    }
  });

  it('la campaña nombrada: "la pasada" no es la actual y lo que no se entiende se elige por datos', () => {
    const now = new Date('2026-12-08T12:00:00Z');
    expect(seasonAsked('la pasada', now)).toBe(2025);
    expect(seasonAsked('campaña 25/26', now)).toBe(2025);
    expect(seasonAsked('la de la soja', now)).toBeNull();
    expect(seasonAsked(null, now)).toBeNull();
  });

  it('períodos: un mes entero se llama por su nombre; sin pedido, el mes en curso', () => {
    expect(resolvePeriod({ desde: '2026-11-01', hasta: '2026-11-30' }).label).toBe('Noviembre 2026');
    expect(resolvePeriod({}, '2026-12-08')).toEqual({ from: '2026-12-01', to: '2026-12-08', label: 'Diciembre 2026' });
    expect(resolvePeriod({ period: 'last_month' }, '2026-01-15')).toEqual({ from: '2025-12-01', to: '2025-12-31', label: 'Diciembre 2025' });
  });
});

let dbAvailable = true;
try { await pool.query('SELECT 1'); } catch { dbAvailable = false; }

describe.skipIf(!dbAvailable)('reportes — datos y chat', () => {
  let h: PipelineHarness;
  let other: PipelineHarness;
  let fieldId: number;
  let plot: number;

  beforeAll(async () => {
    h = await createPipelineHarness('reports');
    other = await createPipelineHarness('reports-otro');
    fieldId = (await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Muestra') RETURNING id`, [h.userId]))[0].id as number;
    plot = (await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 40) RETURNING id`, [fieldId]))[0].id as number;
    await h.q(
      `INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date, harvested_at, yield_kg)
       VALUES ($1, 'Soja', 2025, 'gruesa', '2025-11-10', '2026-04-10', 120000)`, [plot]);
    await h.q(
      `INSERT INTO expenses (user_id, category, description, amount, currency, field_id, plot_id, expense_date) VALUES
        ($1, 'Arrendamiento', 'alquiler', 8500, 'USD', $2, $3, '2026-03-01'),
        ($1, 'Combustible', 'gasoil', 85000, 'ARS', $2, $3, '2026-03-02')`, [h.userId, fieldId, plot]);
    await h.q(
      `INSERT INTO incomes (user_id, category, description, amount, currency, field_id, plot_id, income_date)
       VALUES ($1, 'Soja', 'venta', 31900, 'USD', $2, $3, '2026-05-01')`, [h.userId, fieldId, plot]);
    await h.q(
      `INSERT INTO domain_events (user_id, plot_id, event_type, product, quantity, unit, event_date)
       VALUES ($1, $2, 'spraying', 'Cipermetrina', 0.25, 'lt/ha', '2026-01-20')`, [h.userId, plot]);
  });

  afterAll(async () => { await h?.cleanup(); await other?.cleanup(); });

  it('gastos e ingresos: los dólares están en los totales', async () => {
    const r = await buildReport('money', { userId: h.userId as number, season: 2025 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.summary).toContain('Ingresos: USD 31.900');
    expect(r.summary).toContain('Gastos: $85.000 + USD 8.500');
  });

  it('resultado de campaña: el margen cuenta los dólares', async () => {
    const r = await buildReport('campaign', { userId: h.userId as number, season: 2025 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.summary).toMatch(/Margen: \*USD 23\./);
    expect(r.buffer.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('la ficha de campaña no suma dólares en las categorías en pesos', async () => {
    const stats = await new CampaignStatsService().getCampaignStats(h.userId, 'Norte', 'La Muestra', 'Soja');
    if (typeof stats === 'string') throw new Error(stats);
    expect(stats.expenses.byCategory).toEqual({ Combustible: 85000 });
    expect(stats.expenses.byCategoryUSD).toEqual({ Arrendamiento: 8500 });
  });

  it('gastos de un lote: solo los de ese lote', async () => {
    const other = (await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 10) RETURNING id`, [fieldId]))[0].id as number;
    await h.q(
      `INSERT INTO expenses (user_id, category, description, amount, currency, field_id, plot_id, expense_date)
       VALUES ($1, 'Semillas', 'semilla', 1000, 'ARS', $2, $3, '2026-03-05')`, [h.userId, fieldId, other]);
    const r = await buildReport('money', { userId: h.userId as number, season: 2025, plotId: other });
    expect(r.ok && r.summary).toContain('Gastos: $1.000');
    expect(r.ok && r.summary).toContain('Lote Sur');
  });

  it('"resultado de la soja" cae en la campaña que tiene soja', async () => {
    const r = await buildReport('campaign', { userId: h.userId as number, crop: 'soja' });
    expect(r.ok && r.summary).toContain('Campaña 2025/26 · soja');
  });

  it('el cuaderno de otro usuario no trae nada de este campo', async () => {
    const mine = await buildReport('notebook', { userId: h.userId as number, season: 2025 });
    expect(mine.ok).toBe(true);
    const theirs = await buildReport('notebook', { userId: other.userId as number, fieldId, season: 2025 });
    expect(theirs.ok).toBe(false);
  });

  it('"reportes" presenta los tres PDF con lo que trae cada uno, sin llamar al agente', async () => {
    const items = await h.send('mandame un reporte');
    const text = h.allText(items);
    for (const r of REPORTS) expect(text).toContain(r.summary);
    expect(h.fakeAgent.calls.length).toBe(0);
  });

  it('el botón de cada reporte manda el PDF', async () => {
    for (const r of REPORTS) {
      const items = await h.tap(r.buttonId);
      expect(h.allText(items)).toContain('.pdf]');
    }
  });
});
