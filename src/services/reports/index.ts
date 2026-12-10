/** Punto único para armar un PDF: lo usan el chat, el dashboard y el panel. */
import { campaignRange } from '../../utils/campaign-range.js';
import { getTodayISO, formatDateAR } from '../../utils/date.js';
import { buildCampaignReport } from './campaign-report.js';
import { buildMoneyReport } from './money-report.js';
import { buildNotebookReport } from './notebook-report.js';
import { campaignName, pickCampaign, reportScope, type ReportScope } from './scope.js';
import type { ReportKind } from './catalog.js';
import type { BuiltReport, ReportPeriod } from './types.js';

export * from './catalog.js';
export type { BuiltReport, ReportPeriod } from './types.js';

export interface ReportRequest {
  userId: number;
  fieldId?: number | null;
  /** Acota cualquiera de los tres a un lote. */
  plotId?: number | null;
  /** Solo el resultado de campaña. */
  crop?: string | null;
  /** Año del septiembre de la campaña (2025 = 2025/26). */
  season?: number | null;
  period?: string | null;
  desde?: string | null;
  hasta?: string | null;
}

const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (s: string) => new Date(`${s}T12:00:00Z`);

/** Un período por nombre o por fechas; sin nada, el mes en curso. */
export function resolvePeriod(req: Pick<ReportRequest, 'period' | 'desde' | 'hasta' | 'season'>, today = getTodayISO()): ReportPeriod {
  if (req.desde || req.hasta) {
    const from = req.desde ?? `${(req.hasta ?? today).slice(0, 4)}-01-01`;
    const to = req.hasta ?? today;
    // Un mes entero se llama por su nombre.
    const last = new Date(Date.UTC(utc(from).getUTCFullYear(), utc(from).getUTCMonth() + 1, 0));
    const wholeMonth = from.endsWith('-01') && to === iso(last);
    return { from, to, label: wholeMonth ? `${MONTHS[utc(from).getUTCMonth()]} ${from.slice(0, 4)}` : `${formatDateAR(from)} a ${formatDateAR(to)}` };
  }
  if (req.season != null) {
    const r = campaignRange(req.season);
    return { from: r.from, to: r.to, label: `Campaña ${campaignName(r)}` };
  }
  const now = utc(today);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  if (req.period === 'year') return { from: `${year}-01-01`, to: today, label: `Año ${year}` };
  if (req.period === 'week') {
    const from = new Date(now);
    from.setUTCDate(from.getUTCDate() - 6);
    return { from: iso(from), to: today, label: 'Últimos 7 días' };
  }
  const first = new Date(Date.UTC(year, month - (req.period === 'last_month' ? 1 : 0), 1, 12));
  const end = req.period === 'last_month' ? iso(new Date(Date.UTC(year, month, 0, 12))) : today;
  return { from: iso(first), to: end, label: `${MONTHS[first.getUTCMonth()]} ${first.getUTCFullYear()}` };
}

/** El cuaderno sin fechas ni campaña toma la campaña que tiene datos. */
async function notebookPeriod(scope: ReportScope, req: ReportRequest): Promise<ReportPeriod> {
  if (req.desde || req.hasta || req.period) return resolvePeriod(req);
  const season = req.season ?? (await pickCampaign(scope, null)).range.seasonYear;
  return resolvePeriod({ season });
}

export async function buildReport(kind: ReportKind, req: ReportRequest): Promise<BuiltReport> {
  const scope = await reportScope(req.userId, req.fieldId ?? null);
  if (kind === 'campaign') return buildCampaignReport(scope, req.season ?? null, { plotId: req.plotId ?? null, crop: req.crop ?? null });
  if (kind === 'money') {
    const plotId = req.plotId ?? null;
    const report = await buildMoneyReport(scope, resolvePeriod(req), plotId);
    // Los primeros días del mes no hay nada: sin período pedido, el mes anterior
    // y, si tampoco, lo que va del año. El PDF dice qué período es.
    if (report.ok || req.period || req.desde || req.hasta || req.season != null) return report;
    for (const period of ['last_month', 'year']) {
      const earlier = await buildMoneyReport(scope, resolvePeriod({ period }), plotId);
      if (earlier.ok) return earlier;
    }
    return report;
  }
  return buildNotebookReport(scope, await notebookPeriod(scope, req), req.plotId ?? null);
}
