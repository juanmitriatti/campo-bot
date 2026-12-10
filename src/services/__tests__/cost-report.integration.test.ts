/**
 * Agregados de gasto del panel /admin (cost-report.service) contra la base local.
 * Como la base trae datos de desarrollo, los períodos se comparan por DIFERENCIA:
 * lo que había antes de insertar vs lo que hay después.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { pool } from '../../config/db.js';
import { getUserCostSummary, getCostOverview, parseGranularity, clampPeriods } from '../cost-report.service.js';
import { resetCostCapCache } from '../cost-cap.service.js';

let dbAvailable = true;
try {
  await pool.query('SELECT 1 FROM usage_costs LIMIT 1');
} catch {
  dbAvailable = false;
}

describe('parámetros del endpoint de costos', () => {
  it('granularidad por whitelist y períodos acotados', () => {
    expect(parseGranularity('month')).toBe('month');
    expect(parseGranularity('year')).toBe('year');
    expect(parseGranularity("day'; DROP TABLE users;--")).toBe('day');
    expect(parseGranularity(undefined)).toBe('day');
    expect(clampPeriods('day', undefined)).toBe(30);
    expect(clampPeriods('day', '99999')).toBe(366);
    expect(clampPeriods('month', '-3')).toBe(12);
    expect(clampPeriods('year', 'x')).toBe(3);
  });
});

describe.skipIf(!dbAvailable)('agregados de gasto por día, mes y año', () => {
  let u1: number;
  let u2: number;

  const at = async (sql: string) => (await pool.query(`SELECT (${sql})::timestamp AS t`)).rows[0].t as Date;
  const insAi = (userId: number, cost: number | null, when: Date, source: string | null = null, tokens = 0) => pool.query(
    `INSERT INTO ai_usage (user_id, input_tokens, output_tokens, total_tokens, cost_usd, model, source, created_at)
     VALUES ($1, $5, 0, $5, $2, 'claude-test', $3, $4)`, [userId, cost, source, when, tokens]);
  const insAudio = (userId: number, cost: number, when: Date) => pool.query(
    `INSERT INTO audio_transcription_logs (user_id, audio_duration_seconds, provider, model, cost_usd, created_at)
     VALUES ($1, 120, 'test', 'whisper-1', $2, $3)`, [userId, cost, when]);
  const key = async (g: string, d: Date) => (await pool.query(
    `SELECT date_trunc('${g}', $1::timestamp)::date::text AS k`, [d])).rows[0].k as string;
  const pointOf = (series: Array<{ period: string; total: number; ai: number; audio: number; document: number }>, k: string) =>
    series.find((p) => p.period === k) ?? { total: 0, ai: 0, audio: 0, document: 0 };

  beforeAll(async () => {
    const mk = async (t: string) => (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [`Rep ${t}`, `zz-rep-${t}-${Date.now()}@test.local`])).rows[0].id as number;
    u1 = await mk('a');
    u2 = await mk('b');
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM ai_usage WHERE user_id = ANY($1)`, [[u1, u2]]);
    await pool.query(`DELETE FROM audio_transcription_logs WHERE user_id = ANY($1)`, [[u1, u2]]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [[u1, u2]]);
    resetCostCapCache();
  });

  it('resumen de un usuario: hoy / mes / año / total, con IA, audio y documentos desglosados', async () => {
    const today = await at(`CURRENT_DATE + interval '10 hours'`);
    const earlierThisMonth = await at(`date_trunc('month', CURRENT_DATE) + interval '30 minutes'`);
    const lastYear = await at(`date_trunc('year', CURRENT_DATE) - interval '100 days'`);
    await insAi(u1, 0.5, today);                       // hoy
    await insAi(u1, 0.25, today, 'document');          // hoy, documento
    await insAudio(u1, 0.125, today);                  // hoy, audio (120 s)
    await insAi(u1, 1, earlierThisMonth);              // este mes (puede ser hoy si es día 1: se acota abajo)
    await insAi(u1, 2, lastYear);                      // año pasado: solo cuenta en el total

    const s = await getUserCostSummary(u1);
    expect(s.today.byKind.ai.cost).toBeGreaterThanOrEqual(0.5);
    expect(s.today.byKind.document.cost).toBeCloseTo(0.25, 6);
    expect(s.today.byKind.audio.cost).toBeCloseTo(0.125, 6);
    expect(s.today.byKind.audio.audioSeconds).toBe(120);
    expect(s.today.total).toBeCloseTo(
      s.today.byKind.ai.cost + s.today.byKind.audio.cost + s.today.byKind.document.cost, 6);
    // mes ⊇ hoy; año ⊇ mes; total ⊇ año
    expect(s.month.total).toBeGreaterThanOrEqual(s.today.total);
    expect(s.year.total).toBeGreaterThanOrEqual(s.month.total);
    expect(s.allTime.total).toBeCloseTo(0.5 + 0.25 + 0.125 + 1 + 2, 6);
    expect(s.allTime.total - s.year.total).toBeCloseTo(2, 6); // el del año pasado queda fuera del año
    expect(s.allTime.calls).toBe(5);
    expect(s.userDailyCap).toBeGreaterThanOrEqual(0);
  });

  it('serie diaria, mensual y anual: cada gasto cae en su período y se desglosa por tipo', async () => {
    const d3 = await at(`CURRENT_DATE - 3 + interval '12 hours'`);
    const dKey = await key('day', d3);
    const m = await at(`date_trunc('month', CURRENT_DATE) - interval '2 month' + interval '5 days 12 hours'`);
    const mKey = await key('month', m);
    const y = await at(`date_trunc('year', CURRENT_DATE) - interval '1 year' + interval '40 days'`);
    const yKey = await key('year', y);

    const before = {
      day: (await getCostOverview('day', 30)).series,
      month: (await getCostOverview('month', 12)).series,
      year: (await getCostOverview('year', 3)).series,
    };
    await insAi(u2, 0.4, d3);
    await insAudio(u2, 0.1, d3);
    await insAi(u2, 0.3, d3, 'document');
    await insAi(u2, 3, m);
    await insAi(u2, 7, y);

    const after = {
      day: await getCostOverview('day', 30),
      month: await getCostOverview('month', 12),
      year: await getCostOverview('year', 3),
    };
    const dd = (g: 'day' | 'month' | 'year', k: string) => {
      const a = pointOf(after[g].series, k); const b = pointOf(before[g], k);
      return { total: a.total - b.total, ai: a.ai - b.ai, audio: a.audio - b.audio, document: a.document - b.document };
    };
    const day = dd('day', dKey);
    expect(day.ai).toBeCloseTo(0.4, 6);
    expect(day.audio).toBeCloseTo(0.1, 6);
    expect(day.document).toBeCloseTo(0.3, 6);
    expect(day.total).toBeCloseTo(0.8, 6);
    expect(dd('month', mKey).ai).toBeCloseTo(3, 6);
    expect(dd('month', mKey).total).toBeCloseTo(3, 6);
    expect(dd('year', yKey).ai).toBeCloseTo(7, 6);

    // el total del período = suma de la serie, y la ventana respeta la cantidad de períodos
    expect(after.day.totals.total).toBeCloseTo(after.day.series.reduce((a, p) => a + p.total, 0), 4);
    expect(after.month.periods).toBe(12);
    expect(after.year.granularity).toBe('year');
    expect(after.day.caps.map((c) => c.scope).sort()).toEqual(['global_daily', 'global_monthly', 'user_daily']);
  });

  it('top de usuarios del día con % del tope diario, y los que más gastaron en el período', async () => {
    const today = await at(`CURRENT_DATE + interval '9 hours'`);
    await insAi(u1, 987654, today);          // gasto absurdo: queda primero seguro
    await insAudio(u1, 12, today);
    const o = await getCostOverview('day', 30);
    expect(o.topUsersToday[0]).toMatchObject({ userId: u1 });
    expect(o.topUsersToday[0].total).toBeGreaterThan(987654);
    expect(o.topUsersToday[0].ai).toBeGreaterThan(987654 - 1);
    expect(o.topUsersToday[0].audio).toBeGreaterThanOrEqual(12);
    if (o.caps.find((c) => c.scope === 'user_daily')!.enabled) {
      expect(o.topUsersToday[0].pctOfDailyCap).toBeGreaterThan(100);
    }
    expect(o.topUsers[0].userId).toBe(u1);
  });

  it('las filas viejas sin cost_usd se estiman con la tarifa de Haiku 4.5, como hacía el panel', async () => {
    const today = await at(`CURRENT_DATE + interval '8 hours'`);
    const before = (await getUserCostSummary(u2)).allTime.byKind.ai.cost;
    await insAi(u2, null, today, null, 1_000_000); // 1M tokens de entrada, sin costo guardado
    const after = (await getUserCostSummary(u2)).allTime.byKind.ai.cost;
    expect(after - before).toBeCloseTo(1.0, 6);
  });
});
