import { useEffect, useState, useCallback } from 'react';
import { apiRequest } from '../api/client';
import { onMutation } from '../api/mutations';
import type { SeasonSelection } from './useSelectedCampaign';

export interface MoneySide {
  income: number;
  expense: number;
  result: number;
  incomeCount: number;
  expenseCount: number;
}

export interface CategoryRow {
  category: string;
  total: number;
}

export interface IncomeProductRow {
  name: string;
  total: number;
  count: number;
  kg: number | null;
  pricePerTn: number | null;
}

export interface OverviewPlot {
  id: number;
  name: string;
  fieldId: number;
  fieldName: string;
  areaHectares: number | null;
  crop: string | null;
  cropState: string | null;
  spendARS: number;
  spendUSD: number;
  incomeARS: number;
  incomeUSD: number;
  harvestKg: number | null;
  yieldKgPerHa: number | null;
  lastActivity: string | null;
}

/** Todo pasado a dólares, cada peso al dólar de SU fecha. */
export interface MoneyUSDEq {
  income: number;
  expense: number;
  result: number;
  /** Movimientos en pesos sin cotización para su fecha (no entran). */
  missing: number;
  /** Qué dólar se usó: "dólar mayorista (A3500)". */
  source: string;
}

export interface CropMarginRow {
  /** "Soja", "Soja 2da", "Trigo"; null = plata del lote sin campaña. */
  crop: string | null;
  hectares: number;
  plots: number;
  income: number;
  expense: number;
  result: number;
}

export interface BudgetRow {
  category: string;
  limit: number;
  spent: number;
  currency?: 'ARS' | 'USD';
}

export interface ReminderRow {
  id: number;
  description: string;
  dueDate: string;
  where: string | null;
  overdue: boolean;
}

export interface LivestockSummary {
  total: number;
  byCategory: Array<{ category: string; count: number }>;
  lastWeighing: { date: string; category: string | null; kg: number } | null;
}

export interface OverviewFeedItem {
  type: 'expense' | 'income' | 'activity';
  id: number;
  date: string;
  kind: string;
  detail: string;
  where: string | null;
}

export interface CampaignRef {
  seasonYear: number;
  label: string;
  from?: string;
  to?: string;
}

export interface OverviewCounts {
  plots: number;
  activities: number;
  scoutings: number;
  harvests: number;
  expenses: number;
  incomes: number;
  stock: number;
  stockAlerts: number;
  livestock: number;
  documents: number;
  reminders: number;
}

export interface RainfallMonth {
  month: string;
  label: string;
  mm: number;
}

export interface CampaignHistoryRow {
  seasonYear: number;
  label: string;
  crops: string[];
  resultARS: number;
  resultUSD: number;
  resultUSDEq: number | null;
  movements: number;
}

export interface OverviewData {
  /** Solo con "Todas las campañas". */
  history?: CampaignHistoryRow[];
  campaign: CampaignRef & { from: string; to: string };
  counts: OverviewCounts;
  campaigns: CampaignRef[];
  observed: { from: string | null; to: string | null };
  money: { ARS: MoneySide; USD: MoneySide };
  categories: { ARS: CategoryRow[]; USD: CategoryRow[] };
  incomeProducts: { ARS: IncomeProductRow[]; USD: IncomeProductRow[] };
  cropMargins: { ARS: CropMarginRow[]; USD: CropMarginRow[] };
  /** Opcional: un backend viejo no lo manda. */
  moneyUSDEq?: MoneyUSDEq;
  cropMarginsUSDEq?: CropMarginRow[];
  budgets: { month: string; rows: BudgetRow[] };
  reminders: { overdue: number; upcoming: number; rows: ReminderRow[] };
  livestock: LivestockSummary;
  rainfall: {
    total: number;
    count: number;
    months: RainfallMonth[];
    prevTotal: number;
    prevMonths: RainfallMonth[];
    prevLabel: string;
  };
  activities: { count: number };
  plots: OverviewPlot[];
  feed: OverviewFeedItem[];
}

interface Entry {
  data: OverviewData | null;
  loading: boolean;
  error: string | null;
}

const EMPTY: Entry = { data: null, loading: true, error: null };

/**
 * Module-level cache keyed by (field, season), shared by every consumer.
 *
 * The Resumen and the sidebar both need this payload — the sidebar only for its
 * per-section counters. Without a shared store they would each fire their own
 * request on every field change; this mirrors what `useSelectedField` already
 * does for the selected field.
 */
const cache = new Map<string, Entry>();
const subscribers = new Map<string, Set<(e: Entry) => void>>();
const inFlight = new Set<string>();

function keyFor(fieldId: number | null, season: SeasonSelection): string {
  return `${fieldId ?? 'all'}|${season ?? 'current'}`;
}

function emit(key: string, entry: Entry) {
  cache.set(key, entry);
  const subs = subscribers.get(key);
  if (subs) for (const fn of subs) fn(entry);
}

async function load(key: string, fieldId: number | null, season: SeasonSelection, force = false) {
  if (inFlight.has(key)) return;
  if (!force && cache.get(key)?.data) return;
  inFlight.add(key);
  emit(key, { data: cache.get(key)?.data ?? null, loading: true, error: null });
  try {
    const qs = new URLSearchParams();
    qs.set('field_id', fieldId == null ? 'all' : String(fieldId));
    if (season != null) qs.set('season', String(season));
    const data = await apiRequest<OverviewData>(`/overview?${qs.toString()}`);
    emit(key, { data, loading: false, error: null });
  } catch (err) {
    emit(key, {
      data: null,
      loading: false,
      error: err instanceof Error ? err.message : 'No se pudo cargar el resumen',
    });
  } finally {
    inFlight.delete(key);
  }
}

/**
 * Drop every cached page. Pages that are on screen keep showing their last
 * data (no flash to a spinner) and re-request on their next render.
 */
export function invalidateOverview() {
  const keys = Array.from(cache.keys());
  const stale = new Map(keys.map(k => [k, cache.get(k)!]));
  cache.clear();
  for (const key of keys) {
    const subs = subscribers.get(key);
    if (!subs || subs.size === 0) continue;
    // Keep the old payload visible while the fresh one loads.
    const prev = stale.get(key);
    const [fieldPart, seasonPart] = key.split('|');
    const fieldId = fieldPart === 'all' ? null : Number(fieldPart);
    const season: SeasonSelection = seasonPart === 'current' ? null : seasonPart === 'all' ? 'all' : Number(seasonPart);
    cache.set(key, { data: prev?.data ?? null, loading: true, error: null });
    void load(key, fieldId, season, true);
  }
}

// Any successful write through the API client changes what the Resumen
// says: refetch instead of showing yesterday's numbers.
onMutation(() => invalidateOverview());

export function useOverviewData(fieldId: number | null, season: SeasonSelection) {
  const key = keyFor(fieldId, season);
  const [state, setState] = useState<{ key: string; entry: Entry }>(() => ({ key, entry: cache.get(key) ?? EMPTY }));
  // Se deriva por clave: en el render del cambio de campaña el estado todavía
  // es el de la selección anterior.
  const entry = state.key === key ? state.entry : cache.get(key) ?? EMPTY;

  useEffect(() => {
    const setEntry = (next: Entry) => setState({ key, entry: next });
    let subs = subscribers.get(key);
    if (!subs) {
      subs = new Set();
      subscribers.set(key, subs);
    }
    subs.add(setEntry);
    setEntry(cache.get(key) ?? EMPTY);
    void load(key, fieldId, season);
    return () => {
      subs!.delete(setEntry);
      if (subs!.size === 0) subscribers.delete(key);
    };
  }, [key, fieldId, season]);

  const refresh = useCallback(() => load(key, fieldId, season, true), [key, fieldId, season]);

  return { data: entry.data, loading: entry.loading, error: entry.error, refresh };
}
