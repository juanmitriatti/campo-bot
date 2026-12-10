/**
 * cost-report.service.ts — agregados de gasto para el panel /admin (dic 2026).
 *
 * Todo sale de la vista `usage_costs` (migración 150: ai_usage +
 * audio_transcription_logs), así que IA del bot, documentos y audio suman en la
 * misma cuenta y se desglosan por `kind`. Costos en USD.
 */

import { pool } from '../config/db.js';
import { getCapLimits, getCapStatuses, type CapStatus } from './cost-cap.service.js';

export type Granularity = 'day' | 'month' | 'year';
export const KINDS = ['ai', 'audio', 'document'] as const;
export type Kind = (typeof KINDS)[number];

export interface KindCost { cost: number; calls: number; audioSeconds: number }
export interface PeriodCost {
  total: number;
  calls: number;
  byKind: Record<Kind, KindCost>;
}
export interface UserCostSummary {
  today: PeriodCost;
  month: PeriodCost;
  year: PeriodCost;
  allTime: PeriodCost;
  /** Gasto de hoy contra el tope diario por usuario (0 = apagado). */
  userDailyCap: number;
}

const emptyKind = (): KindCost => ({ cost: 0, calls: 0, audioSeconds: 0 });
const emptyPeriod = (): PeriodCost => ({ total: 0, calls: 0, byKind: { ai: emptyKind(), audio: emptyKind(), document: emptyKind() } });

function addTo(p: PeriodCost, kind: Kind, cost: number, calls: number, seconds: number): void {
  const k = p.byKind[kind];
  k.cost += cost; k.calls += calls; k.audioSeconds += seconds;
  p.total += cost; p.calls += calls;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
function roundPeriod(p: PeriodCost): PeriodCost {
  p.total = round(p.total);
  for (const k of KINDS) p.byKind[k].cost = round(p.byKind[k].cost);
  return p;
}

/** Gasto de un usuario: hoy / mes / año / total, de IA + audio + documentos, desglosado. */
export async function getUserCostSummary(userId: number): Promise<UserCostSummary> {
  const { rows } = await pool.query(
    `SELECT kind,
            COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= CURRENT_DATE), 0)                          AS c_today,
            COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)                                            AS n_today,
            COALESCE(SUM(audio_seconds) FILTER (WHERE created_at >= CURRENT_DATE), 0)                     AS s_today,
            COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= date_trunc('month', CURRENT_DATE)), 0)     AS c_month,
            COUNT(*) FILTER (WHERE created_at >= date_trunc('month', CURRENT_DATE))                       AS n_month,
            COALESCE(SUM(audio_seconds) FILTER (WHERE created_at >= date_trunc('month', CURRENT_DATE)), 0) AS s_month,
            COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= date_trunc('year', CURRENT_DATE)), 0)      AS c_year,
            COUNT(*) FILTER (WHERE created_at >= date_trunc('year', CURRENT_DATE))                        AS n_year,
            COALESCE(SUM(audio_seconds) FILTER (WHERE created_at >= date_trunc('year', CURRENT_DATE)), 0) AS s_year,
            COALESCE(SUM(cost_usd), 0)                                                                    AS c_all,
            COUNT(*)                                                                                      AS n_all,
            COALESCE(SUM(audio_seconds), 0)                                                               AS s_all
       FROM usage_costs WHERE user_id = $1 GROUP BY kind`,
    [userId],
  );
  const out = { today: emptyPeriod(), month: emptyPeriod(), year: emptyPeriod(), allTime: emptyPeriod() };
  for (const r of rows) {
    const kind = r.kind as Kind;
    addTo(out.today, kind, Number(r.c_today), Number(r.n_today), Number(r.s_today));
    addTo(out.month, kind, Number(r.c_month), Number(r.n_month), Number(r.s_month));
    addTo(out.year, kind, Number(r.c_year), Number(r.n_year), Number(r.s_year));
    addTo(out.allTime, kind, Number(r.c_all), Number(r.n_all), Number(r.s_all));
  }
  const limits = await getCapLimits();
  return {
    today: roundPeriod(out.today),
    month: roundPeriod(out.month),
    year: roundPeriod(out.year),
    allTime: roundPeriod(out.allTime),
    userDailyCap: limits.userDaily,
  };
}

export interface SeriesPoint {
  period: string; // YYYY-MM-DD (primer día del período)
  total: number;
  ai: number;
  audio: number;
  document: number;
  calls: number;
}
export interface TopUser {
  userId: number;
  name: string | null;
  email: string | null;
  total: number;
  ai: number;
  audio: number;
  document: number;
  calls: number;
  /** % del tope diario por usuario gastado HOY (solo en topUsersToday). */
  pctOfDailyCap?: number | null;
}
export interface CostOverview {
  granularity: Granularity;
  periods: number;
  from: string;
  series: SeriesPoint[];
  totals: PeriodCost;
  topUsers: TopUser[];
  topUsersToday: TopUser[];
  caps: CapStatus[];
}

const DEFAULT_PERIODS: Record<Granularity, number> = { day: 30, month: 12, year: 3 };
const MAX_PERIODS: Record<Granularity, number> = { day: 366, month: 60, year: 10 };

export function parseGranularity(v: unknown): Granularity {
  return v === 'month' || v === 'year' ? v : 'day';
}

export function clampPeriods(g: Granularity, v: unknown): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PERIODS[g];
  return Math.min(n, MAX_PERIODS[g]);
}

// El inicio de la ventana: N períodos hacia atrás INCLUYENDO el actual.
const FROM_SQL: Record<Granularity, string> = {
  day: `CURRENT_DATE - ($1::int - 1)`,
  month: `date_trunc('month', CURRENT_DATE) - (($1::int - 1) * INTERVAL '1 month')`,
  year: `date_trunc('year', CURRENT_DATE) - (($1::int - 1) * INTERVAL '1 year')`,
};

/** Serie de gasto (día/mes/año) + top de usuarios + estado de cada tope. */
export async function getCostOverview(granularity: Granularity, periods?: number): Promise<CostOverview> {
  const n = periods ?? DEFAULT_PERIODS[granularity];
  const fromSql = FROM_SQL[granularity];

  const [seriesR, topR, todayR, fromR, caps, limits] = await Promise.all([
    pool.query(
      // granularity viene de una whitelist (parseGranularity), nunca del cliente tal cual.
      `SELECT date_trunc('${granularity}', created_at)::date AS period, kind,
              COALESCE(SUM(cost_usd), 0) AS cost, COUNT(*) AS calls, COALESCE(SUM(audio_seconds), 0) AS seconds
         FROM usage_costs
        WHERE created_at >= ${fromSql}
        GROUP BY 1, 2 ORDER BY 1`,
      [n],
    ),
    pool.query(
      `SELECT c.user_id, u.name, u.email,
              COALESCE(SUM(c.cost_usd), 0) AS total,
              COALESCE(SUM(c.cost_usd) FILTER (WHERE c.kind = 'ai'), 0) AS ai,
              COALESCE(SUM(c.cost_usd) FILTER (WHERE c.kind = 'audio'), 0) AS audio,
              COALESCE(SUM(c.cost_usd) FILTER (WHERE c.kind = 'document'), 0) AS document,
              COUNT(*) AS calls
         FROM usage_costs c LEFT JOIN users u ON u.id = c.user_id
        WHERE c.created_at >= ${fromSql} AND c.user_id IS NOT NULL
        GROUP BY c.user_id, u.name, u.email
        ORDER BY total DESC LIMIT 10`,
      [n],
    ),
    pool.query(
      `SELECT c.user_id, u.name, u.email,
              COALESCE(SUM(c.cost_usd), 0) AS total,
              COALESCE(SUM(c.cost_usd) FILTER (WHERE c.kind = 'ai'), 0) AS ai,
              COALESCE(SUM(c.cost_usd) FILTER (WHERE c.kind = 'audio'), 0) AS audio,
              COALESCE(SUM(c.cost_usd) FILTER (WHERE c.kind = 'document'), 0) AS document,
              COUNT(*) AS calls
         FROM usage_costs c LEFT JOIN users u ON u.id = c.user_id
        WHERE c.created_at >= CURRENT_DATE AND c.user_id IS NOT NULL
        GROUP BY c.user_id, u.name, u.email
        ORDER BY total DESC LIMIT 10`,
    ),
    pool.query(`SELECT (${fromSql})::date AS from_date`, [n]),
    getCapStatuses(),
    getCapLimits(),
  ]);

  const byPeriod = new Map<string, SeriesPoint>();
  const totals = emptyPeriod();
  for (const r of seriesR.rows) {
    const key = r.period instanceof Date ? isoDay(r.period) : String(r.period).slice(0, 10);
    const p = byPeriod.get(key) ?? { period: key, total: 0, ai: 0, audio: 0, document: 0, calls: 0 };
    const cost = Number(r.cost);
    const kind = r.kind as Kind;
    p[kind] += cost; p.total += cost; p.calls += Number(r.calls);
    byPeriod.set(key, p);
    addTo(totals, kind, cost, Number(r.calls), Number(r.seconds));
  }
  const series = [...byPeriod.values()].map((p) => ({
    ...p, total: round(p.total), ai: round(p.ai), audio: round(p.audio), document: round(p.document),
  }));

  const toTop = (r: Record<string, unknown>, withPct = false): TopUser => {
    const total = Number(r.total);
    return {
      userId: Number(r.user_id), name: (r.name as string) ?? null, email: (r.email as string) ?? null,
      total: round(total), ai: round(Number(r.ai)), audio: round(Number(r.audio)), document: round(Number(r.document)),
      calls: Number(r.calls),
      ...(withPct ? { pctOfDailyCap: limits.userDaily > 0 ? Math.round((total / limits.userDaily) * 1000) / 10 : null } : {}),
    };
  };

  const fromVal = fromR.rows[0].from_date;
  return {
    granularity,
    periods: n,
    from: fromVal instanceof Date ? isoDay(fromVal) : String(fromVal).slice(0, 10),
    series,
    totals: roundPeriod(totals),
    topUsers: topR.rows.map((r) => toTop(r)),
    topUsersToday: todayR.rows.map((r) => toTop(r, true)),
    caps,
  };
}

// `date` de pg llega como Date a medianoche LOCAL del proceso: se arma el ISO con
// los componentes locales (toISOString lo correría un día en UTC-3).
function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
