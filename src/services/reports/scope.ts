/** Qué campos y qué campaña cubre un reporte. */
import { pool } from '../../config/db.js';
import { earliestDataDate, getOverview, resolveFieldIds, type OverviewPayload } from '../overview.service.js';
import { campaignRange, campaignsSince, currentSeasonYear, type CampaignRange } from '../../utils/campaign-range.js';

export interface ReportScope {
  userId: number;
  fieldIds: number[];
  /** Sin campo elegido: entra también lo que no tiene ubicación. */
  includeUnassigned: boolean;
  /** "La Esperanza" o "Todos los campos". */
  label: string;
  fieldNames: string[];
  owner: string | null;
}

export async function reportScope(userId: number, fieldId: number | null): Promise<ReportScope> {
  const fieldIds = await resolveFieldIds(userId, fieldId);
  const [fields, user] = await Promise.all([
    pool.query(`SELECT name FROM fields WHERE id = ANY($1::int[]) AND deleted_at IS NULL ORDER BY name`, [fieldIds]),
    pool.query(`SELECT name FROM users WHERE id = $1`, [userId]),
  ]);
  const fieldNames = fields.rows.map(r => String(r.name));
  return {
    userId,
    fieldIds,
    includeUnassigned: fieldId == null,
    label: fieldNames.length === 1 ? fieldNames[0] : 'Todos los campos',
    fieldNames,
    owner: user.rows[0]?.name ? String(user.rows[0].name) : null,
  };
}

/** "2025/26". */
export const campaignName = (range: CampaignRange) => range.label;

export interface PickedCampaign {
  range: CampaignRange;
  data: OverviewPayload;
  /** Se pidió "la campaña" y la que está en curso todavía no tiene qué mostrar. */
  skippedCurrent: boolean;
}

const hasResults = (d: OverviewPayload) =>
  d.money.ARS.incomeCount + d.money.USD.incomeCount > 0 || d.plots.some(p => p.harvestKg != null);
const hasAnything = (d: OverviewPayload) =>
  hasResults(d) || d.money.ARS.expenseCount + d.money.USD.expenseCount > 0 || d.activities.count > 0;

/**
 * La campaña pedida; si no se pidió ninguna, la en curso cuando ya tiene
 * ventas o cosecha, y si no la última que las tenga.
 */
export async function pickCampaign(
  scope: ReportScope,
  season: number | null,
  /** Con un lote o cultivo pedido: solo valen las campañas que lo tienen. */
  has?: (data: OverviewPayload) => boolean,
): Promise<PickedCampaign> {
  const load = (range: CampaignRange) =>
    getOverview(scope.userId, scope.fieldIds, range, { includeUnassigned: scope.includeUnassigned });
  if (season != null) {
    const range = campaignRange(season);
    return { range, data: await load(range), skippedCurrent: false };
  }
  const list = campaignsSince(await earliestDataDate(scope.userId));
  let fallback: PickedCampaign | null = null;
  for (const range of list.slice(0, 4)) {
    const data = await load(range);
    const skippedCurrent = range.seasonYear !== currentSeasonYear();
    if (has && !has(data)) continue;
    if (hasResults(data)) return { range, data, skippedCurrent };
    if (!fallback && hasAnything(data)) fallback = { range, data, skippedCurrent };
  }
  return fallback ?? { range: list[0], data: await load(list[0]), skippedCurrent: false };
}
