import { moneyPrefill } from '../../forms/activity-form-offer.js';
import { reviewInForm } from '../../forms/form-first.js';
import { resolvePeriodRange, resolveDaysRange, resolveNamedDay } from '../../utils/query-period.js';
import { randomBytes, createHash } from 'crypto';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { consumeOnce } from '../../middleware/one-shot-callbacks.js';
import { findInaccessibleLocation } from '../shared/field-access.js';
import { formatDayShortAR } from '../../utils/date.js';
import { FinancialService } from './financial.service.js';
import { formatPlotLocation } from '../../utils/format-location.js';
import { CategoryRepository } from './category.repository.js';
import { CategoryService } from './category.service.js';
import { generateCSV } from '../../utils/csv.js';
import { recordAlert } from '../../services/alert.service.js';
import { getActivityLabel } from '../agronomy/activity.service.js';
import { getSetting } from '../../services/settings.service.js';
import { localidadLookup } from '../../services/localidad-lookup.service.js';
import { formatLocation } from '../../middleware/pending-field-city-handler.js';
import { FieldPeopleHandler } from '../people/field-people.handler.js';
import { queryPlotHistory, updateConversationState, getAllActiveCrops, describeDeletionCargo } from '../../services/expenses.js';
import { computeUnsownPlots } from '../plots/sowing-status.js';
import { PlotDiscoveryService } from '../plots/plot-discovery.service.js';
import { FieldSharingService } from '../sharing/field-sharing.service.js';
import { formatPlotListGrouped } from '../../middleware/flows/field-step-helpers.js';
import { logError } from '../../services/error-logger.js';
import { pool } from '../../config/db.js';
import { formatMoney } from '../../utils/format-money.js';
import {
  DEBT_PREFIX, addPayment, describePayable, findMatchingPayable, listPayables, payablesTotals,
  paymentFollowUp, readPaymentIntent,
} from './payment.service.js';
import { GRAIN_SALE_CATEGORIES } from '../../utils/crops.js';
import type {
  UserId,
  User,
  UserSettings,
  ParsedExpense,
  ParsedIncome,
  ParsedCommand,
  CategoryTotal,
  PendingTransaction,
  HandlerResponse,
  PlotInfoData,
  FlowState,
  Currency,
} from '../../types/index.js';

// --- Formatting helpers ---

import { splitPool, interpolate } from '../../utils/template.js';

// Single canonical confirmation per domain. Previously we randomly picked
// from 4 variants ("Anotado", "Gasto guardado", "Registrado"...) which made
// the bot feel inconsistent — users couldn't grep their chat history for a
// known string and the verb tense varied. The admin setting still wins if
// the user wants to override.
const DEFAULT_EXPENSE_CONFIRMATIONS = ['✅ Gasto registrado'];
const DEFAULT_INCOME_CONFIRMATIONS = ['💰 Ingreso registrado'];

async function getConfirmationPool(type: 'expense' | 'income'): Promise<string[]> {
  const key = type === 'expense' ? 'EXPENSE_CONFIRMATIONS_MESSAGE' : 'INCOME_CONFIRMATIONS_MESSAGE';
  const defaults = type === 'expense' ? DEFAULT_EXPENSE_CONFIRMATIONS : DEFAULT_INCOME_CONFIRMATIONS;
  try {
    const raw = await getSetting(key);
    if (!raw) return defaults;
    const pool = splitPool(raw);
    return pool.length > 0 ? pool : defaults;
  } catch {
    return defaults;
  }
}

function pickRandom(arr: string[]): string {
  return arr[Math.floor(Math.random() * arr.length)];
}

const MESES_ES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];

function currentMonthLabel(): string {
  const now = new Date();
  return `${MESES_ES[now.getMonth()]} ${now.getFullYear()}`;
}

function currentWeekLabel(): string {
  const now = new Date();
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  const weekNum = Math.ceil(((now.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getDay() + 1) / 7);
  return `semana ${weekNum}, ${now.getFullYear()}`;
}

function buildLocationLabel(fieldName: string | null, plotName: string | null): string {
  const plotLabel = plotName
    ? (plotName.toLowerCase().startsWith('lote') ? plotName : `Lote ${plotName}`)
    : null;
  if (plotLabel && fieldName) return `${plotLabel} (${fieldName})`;
  if (plotLabel) return plotLabel;
  if (fieldName) return fieldName;
  return '';
}

function formatEventDate(dateStr: string | null | undefined): string | null {
  if (!dateStr) return null;
  const d = new Date(dateStr + 'T12:00:00');
  if (isNaN(d.getTime())) return null;
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  const dateIso = d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  if (dateIso === todayStr) return null;
  return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Argentina/Buenos_Aires' });
}

async function buildExpenseConfirmation(data: ParsedExpense, fieldName: string | null, plotName: string | null = null): Promise<string> {
  const pool = await getConfirmationPool('expense');
  let msg = `${pickRandom(pool)}\n${data.category}\n${formatMoney(Number(data.amount), data.currency)}`;
  const loc = buildLocationLabel(fieldName, plotName);
  if (loc) msg += `\n\ud83d\udccd ${loc}`;
  const dateLabel = formatEventDate(data.expenseDate);
  if (dateLabel) msg += `\n\ud83d\udcc5 ${dateLabel}`;
  return msg + futureDateNote(data.expenseDate);
}

/**
 * Un registro con fecha FUTURA casi siempre es un error de fecha (un plan va a
 * recordatorio, invariante 12): se guarda igual pero se avisa (FIN-40).
 */
function futureDateNote(dateStr: string | null | undefined): string {
  if (!dateStr) return '';
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  if (String(dateStr).slice(0, 10) <= todayStr) return '';
  console.log(`[INTERCEPT] registro con fecha futura: ${dateStr}`);
  return '\n\n\u26a0\ufe0f Qued\u00f3 con una fecha futura. Si fue otro d\u00eda, decime "era de ayer" o la fecha; si es algo que ten\u00e9s que hacer, pedime un recordatorio.';
}

async function buildIncomeConfirmation(data: ParsedIncome | Record<string, unknown>, fieldName: string | null, plotName: string | null = null): Promise<string> {
  const pool = await getConfirmationPool('income');
  const isAFijarSinMonto = (data as { price_status?: string | null }).price_status === 'a_fijar' && !(Number(data.amount) > 0);
  let msg = `${pickRandom(pool)}\n${data.category}\n${isAFijarSinMonto ? '⏳ Precio a fijar' : formatMoney(Number(data.amount), data.currency as string)}`;
  if (data.quantity && data.unit) {
    msg += `\n${data.quantity} ${data.unit}`;
    if (data.unit_price) msg += ` a ${formatMoney(Number(data.unit_price), data.currency as string)}`;
  }
  // Venta de grano vinculada (migraci\u00f3n 120): comprador y estado del precio.
  const buyer = (data as { buyer?: string | null }).buyer;
  const priceStatus = (data as { price_status?: string | null }).price_status;
  if (buyer) msg += `\n\ud83c\udfe2 ${buyer}${priceStatus === 'a_fijar' ? ' \u00b7 precio a fijar' : ''}`;
  else if (priceStatus === 'a_fijar') msg += `\n\u23f3 Precio a fijar`;
  const loc = buildLocationLabel(fieldName, plotName);
  if (loc) msg += `\n\ud83d\udccd ${loc}`;
  const dateLabel = formatEventDate((data as any).incomeDate);
  if (dateLabel) msg += `\n\ud83d\udcc5 ${dateLabel}`;
  return msg + futureDateNote((data as any).incomeDate);
}

/**
 * Tras una venta de grano con comprador: saldo que queda en ese acopio
 * (entregado neto \u2212 vendido \u2212 retirado). Best-effort, una l\u00ednea.
 */
// Venta de grano (soja/maíz/…) con comprador: el lote es opcional y se deduce
// de la campaña; nunca se pregunta con flow (P1-7, QA sep 2026).
// La lista vive en utils/crops.ts (la comparte el formulario de ingreso).

async function grainBalanceLine(userId: number, data: { category?: string; buyer?: string | null }): Promise<string | null> {
  if (!data.buyer || !data.category) return null;
  try {
    const { getGrainBalance } = await import('../../services/expenses.js');
    const rows = await getGrainBalance(userId, { crop: data.category, destinatario: data.buyer });
    const r = rows[0];
    if (!r) return null;
    const tn = (kg: number) => `${(kg / 1000).toLocaleString('es-AR', { maximumFractionDigits: 1 })} tn`;
    if (r.balanceKg < 0) return `\u26a0\ufe0f En *${r.destinatario}* vendiste ${tn(-r.balanceKg)} m\u00e1s de lo que entregaste (${tn(r.deliveredKg)} netos). Revis\u00e1 las cargas o la venta.`;
    return `\ud83d\udce6 Saldo en *${r.destinatario}*: ${tn(r.balanceKg)} de ${r.crop ?? data.category} (entregado ${tn(r.deliveredKg)} netos, vendido ${tn(r.soldKg)}${r.withdrawnKg > 0 ? `, retirado ${tn(r.withdrawnKg)}` : ''}).`;
  } catch {
    return null;
  }
}

/**
 * Vuelve a mostrar la tarjeta "¿Confirmo gasto/ingreso?" de un pending que
 * sigue esperando. La usa el pipeline cuando el usuario hace una consulta
 * read-only en el medio: se responde la consulta y la tarjeta reaparece, en
 * vez de guardar sin confirmar (QA siembra/cosecha 9 sep 2026).
 */
export function renderPendingCard(pending: PendingTransaction): HandlerResponse {
  return {
    messages: [],
    interactive: {
      type: 'buttons' as const,
      body: `⏳ Sigue pendiente:\n\n${buildPendingMessage(pending.type, pending.data, pending.fieldName, pending.plotName)}`,
      buttons: [
        { id: 'confirm_pending', title: 'Confirmar' },
        { id: 'cancel_pending', title: 'Cancelar' },
      ],
    },
  };
}

function buildPendingMessage(type: 'expense' | 'income', data: ParsedExpense | ParsedIncome, fieldName: string | null, plotName: string | null = null): string {
  const emoji = type === 'income' ? '\ud83d\udcb0' : '\ud83d\udcb8';
  const label = type === 'income' ? 'ingreso' : 'gasto';
  let msg = `${emoji} \u00bfConfirmo ${label}?\n\n`;
  msg += `Categor\u00eda: *${data.category}*\n`;
  const pendingAFijar = type === 'income' && (data as ParsedIncome).price_status === 'a_fijar' && !(Number(data.amount) > 0);
  msg += `Monto: *${pendingAFijar ? '\u23f3 precio a fijar' : formatMoney(Number(data.amount), data.currency)}*\n`;
  if ('quantity' in data && data.quantity && data.unit) {
    msg += `Detalle: ${data.quantity} ${data.unit}`;
    if (data.unit_price) msg += ` a ${formatMoney(Number(data.unit_price), data.currency)}`;
    msg += '\n';
  }
  if (type === 'income' && (data as ParsedIncome).buyer) msg += `Comprador: *${(data as ParsedIncome).buyer}*\n`;
  const loc = buildLocationLabel(fieldName, plotName);
  if (loc) msg += `Ubicación: ${loc}\n`;
  return msg;
}

type ResultByCurrency = Record<string, { ingresos: number; gastos: number }>;

// Render an ingresos/gastos/resultado block per currency, so USD and ARS are
// never summed together (and USD never shows the "$" sign). A single-currency
// dataset reads exactly like the old single-block output.
function formatResultByCurrency(byCurrency: ResultByCurrency, label: string): string {
  const active = Object.entries(byCurrency).filter(([, v]) => v.ingresos !== 0 || v.gastos !== 0);
  let msg = `\ud83d\udcc8 ${label}\n`;
  if (active.length === 0) return `${msg}\nSin movimientos.`;
  const multi = active.length > 1;
  for (const [cur, v] of active) {
    const resultado = v.ingresos - v.gastos;
    const margen = v.ingresos > 0 ? Math.round((resultado / v.ingresos) * 100) : 0;
    msg += multi ? `\n*${cur}*\n` : '\n';
    msg += `Ingresos: ${formatMoney(v.ingresos, cur)}\n`;
    msg += `Gastos: ${formatMoney(v.gastos, cur)}\n`;
    msg += `Resultado: ${formatMoney(resultado, cur)}\n`;
    if (v.ingresos > 0) msg += `Margen: ${margen}%\n`;
  }
  return msg.trimEnd();
}

// Category breakdown, grouped by currency. Returns the rendered lines plus a
// per-currency totals map so callers can print currency-correct "Total" lines.
function formatReportRows(
  rows: Array<CategoryTotal & { currency?: string }>,
): { lines: string; total: number; totalsByCurrency: Record<string, number> } {
  const byCur: Record<string, Array<{ category: string; total: number }>> = {};
  const totalsByCurrency: Record<string, number> = {};
  for (const r of rows) {
    const cur = r.currency || 'ARS';
    const monto = Number(r.total);
    (byCur[cur] ??= []).push({ category: r.category, total: monto });
    totalsByCurrency[cur] = (totalsByCurrency[cur] || 0) + monto;
  }
  const currencies = Object.keys(byCur);
  const multi = currencies.length > 1;
  let lines = '';
  for (const cur of currencies) {
    if (multi) lines += `_(${cur})_\n`;
    for (const r of byCur[cur]) lines += `${r.category}: ${formatMoney(r.total, cur)}\n`;
  }
  const total = Object.values(totalsByCurrency).reduce((a, b) => a + b, 0);
  return { lines, total, totalsByCurrency };
}

// Render "Total: $X" / "Total: USD Y" line(s) honoring each currency.
function formatTotalsLine(label: string, totalsByCurrency: Record<string, number>): string {
  const entries = Object.entries(totalsByCurrency).filter(([, v]) => v !== 0);
  if (entries.length === 0) return `${label}: ${formatMoney(0, 'ARS')}`;
  return entries.map(([cur, v]) => `${label}: ${formatMoney(v, cur)}`).join('\n');
}

// Consistent lote-name casing: an all-lowercase name ("norte", "la loma") gets
// Title-Cased so it matches the agent path; names with any uppercase or digit
// ("Sur", "A1", "1A", "Lote 3") are preserved as the user intended.
function tidyPlotName(name: string): string {
  const n = (name || '').trim();
  if (!n || /[A-ZÁÉÍÓÚÜÑ0-9]/.test(n)) return n;
  // Límite de palabra por Unicode: con \b (ASCII) "único" quedaba «úNico» (prod 9 dic 2026).
  return n.replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (_m, pre: string, first: string) => pre + first.toUpperCase());
}

// Gastos/Ingresos/Resultado lines for a plot/field, one set per currency that
// appears in either side — so USD and ARS are never collapsed under "$".
function renderResultBlock(expByCurrency: Record<string, number>, incomeByCurrency: Record<string, number>): string {
  const currencies = [...new Set([...Object.keys(expByCurrency), ...Object.keys(incomeByCurrency)])];
  let s = '';
  for (const cur of currencies) {
    const g = expByCurrency[cur] || 0;
    const i = incomeByCurrency[cur] || 0;
    if (g) s += `\nGastos: ${formatMoney(g, cur)}`;
    if (i) s += `\nIngresos: ${formatMoney(i, cur)}`;
    if (g || i) s += `\nResultado: ${formatMoney(i - g, cur)}`;
  }
  return s;
}

/**
 * Adjunta la PRIMERA ACCIÓN DIFERIDA al rebote "necesitás un campo/lote": el
 * texto original se stashea y el pipeline lo re-inyecta solo cuando el usuario
 * termina el setup (campo+lote). Antes el gasto inicial se descartaba y había
 * que re-tipearlo de memoria.
 */
function withDeferredFirstAction(resp: HandlerResponse, rawText: string | null | undefined): HandlerResponse {
  const originalText = rawText?.trim();
  if (!originalText) return resp;
  return {
    ...resp,
    sideEffects: { ...resp.sideEffects, setDeferredFirstAction: { originalText } },
    // Una sola burbuja: el aviso va en el cuerpo de la botonera si la hay.
    ...(resp.interactive
      ? { interactive: { ...resp.interactive, body: `${resp.interactive.body}\n\n${RESUME_NOTE}` } as HandlerResponse['interactive'] }
      : { messages: [...(resp.messages ?? []), RESUME_NOTE] }),
  };
}

const RESUME_NOTE = '_Apenas tengas el campo y el lote creados, retomo esto solo._';

function buildNoFieldsBlockResponse(actionLabel: string): HandlerResponse {
  return {
    messages: [],
    interactive: {
      type: 'buttons',
      body: `Necesitás un campo para registrar ${actionLabel}.`,
      buttons: [
        { id: 'cmd_agregar_campo', title: 'Crear Campo' },
      ],
    },
  };
}

/** "¿Cómo se llama el lote?" con la pregunta abierta (pending), nunca texto suelto. */
export function askPlotName(cmd: Record<string, unknown> = {}): HandlerResponse {
  const ask = '🌾 ¿Cómo se llama el lote?\n_Podés sumar la superficie: «Norte 120 ha»._';
  const { plotName: _drop, ...rest } = cmd;
  return {
    messages: [ask],
    sideEffects: {
      setPendingActivity: { command: 'add_plot', data: { ...rest, command: 'add_plot', __askedName: true }, missing: ['plotName'], askPrompt: ask },
    },
  };
}

function buildNoPlotsBlockResponse(actionLabel: string, fieldName?: string): HandlerResponse {
  const fieldHint = fieldName ? ` en campo ${fieldName}` : '';
  return {
    messages: [],
    interactive: {
      type: 'buttons',
      body: `Necesitás un lote${fieldHint} para registrar ${actionLabel}.`,
      buttons: [
        { id: 'cmd_agregar_lote', title: 'Crear Lote' },
      ],
    },
  };
}

// --- Category pending payload helpers ---

export function encodePendingExpensePayload(p: { data: ParsedExpense; fieldId: number | null; plotId: number | null }): string {
  const json = JSON.stringify({
    a: p.data.amount,
    c: p.data.currency,
    d: p.data.description,
    f: p.fieldId,
    p: p.plotId,
    ed: p.data.expenseDate ?? null,
    et: p.data.expenseType ?? null,
    pr: p.data.product ?? null,
    q: p.data.quantity ?? null,
    u: p.data.unit ?? null,
    // Nonce: dos gastos idénticos son dos botones distintos (el payload se
    // consume una sola vez — ver saveFromCategoryButton).
    n: randomBytes(4).toString('base64url'),
  });
  return Buffer.from(json, 'utf8').toString('base64url');
}

// Devuelven NULL cuando el payload no decodifica: pasa cuando el token del
// callbackPayloadStore venció (10 min) o hubo un deploy y el router pasó el
// token crudo como payload. Antes el JSON.parse tiraba sin try → catch mudo
// del controller → el usuario tocaba la categoría y NADA (gasto perdido).
export function decodePendingExpensePayload(b64: string): { data: ParsedExpense; fieldId: number | null; plotId: number | null } | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let o: any;
  try {
    o = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  } catch {
    console.warn(`[INTERCEPT] pending-expense payload no decodifica (token vencido?): "${String(b64).slice(0, 24)}"`);
    return null;
  }
  if (!o || typeof o !== 'object' || o.a == null) return null;
  return {
    fieldId: o.f ?? null,
    plotId: o.p ?? null,
    data: {
      type: 'expense',
      amount: o.a,
      currency: o.c,
      description: o.d,
      category: '',
      expenseDate: o.ed ?? null,
      expenseType: o.et ?? null,
      product: o.pr ?? null,
      quantity: o.q ?? null,
      unit: o.u ?? null,
    },
  };
}

export function encodePendingIncomePayload(p: { data: ParsedIncome; fieldId: number | null; plotId: number | null }): string {
  const json = JSON.stringify({
    a: p.data.amount,
    c: p.data.currency,
    d: p.data.description,
    f: p.fieldId,
    p: p.plotId,
    id: p.data.incomeDate ?? null,
    q: p.data.quantity ?? null,
    u: p.data.unit ?? null,
    up: p.data.unit_price ?? null,
    // Venta de grano: comprador y estado del precio (FIN-11). Sin esto una venta
    // que pasaba por el picker de categoría perdía el acopio.
    b: p.data.buyer ?? null,
    ps: p.data.price_status ?? null,
    n: randomBytes(4).toString('base64url'),
  });
  return Buffer.from(json, 'utf8').toString('base64url');
}

export function decodePendingIncomePayload(b64: string): { data: ParsedIncome; fieldId: number | null; plotId: number | null } | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let o: any;
  try {
    o = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  } catch {
    console.warn(`[INTERCEPT] pending-income payload no decodifica (token vencido?): "${String(b64).slice(0, 24)}"`);
    return null;
  }
  if (!o || typeof o !== 'object' || o.a == null) return null;
  return {
    fieldId: o.f ?? null,
    plotId: o.p ?? null,
    data: {
      type: 'income',
      amount: o.a,
      currency: o.c,
      description: o.d,
      category: '',
      incomeDate: o.id ?? null,
      quantity: o.q ?? null,
      unit: o.u ?? null,
      unit_price: o.up ?? null,
      ...(o.b ? { buyer: o.b } : {}),
      ...(o.ps === 'fijado' || o.ps === 'a_fijar' ? { price_status: o.ps } : {}),
    },
  };
}

// --- Handler ---

/** CAM-18/19: un nombre ya usado se explica, nunca es un error interno. */
function nameTakenReply(err: unknown): { messages: string[] } | null {
  const name = (err as Error)?.name;
  return name === 'NameTakenError' || name === 'RestoreNameTakenError' ? { messages: [(err as Error).message] } : null;
}

/**
 * Lo que se va con un borrado (CAM-7, decisión de producto: se permite borrar,
 * avisando). Antes la confirmación solo contaba gastos/ingresos/lluvias y la
 * hacienda, el cultivo en curso y el stock quedaban "atrapados" sin aviso.
 */
async function deletionCargoNote(where: { fieldId?: number | null; plotId?: number | null }): Promise<string> {
  try {
    const c = await describeDeletionCargo({ fieldId: where.fieldId ?? null, plotId: where.plotId ?? null });
    const parts: string[] = [];
    if (c.livestockHeads > 0) parts.push(`🐄 ${c.livestockHeads} cabeza${c.livestockHeads === 1 ? '' : 's'} de hacienda`);
    if (c.activeCrops.length > 0) parts.push(`🌱 ${c.activeCrops.join(', ')} en curso`);
    if (c.stockItems > 0) parts.push(`📦 ${c.stockItems} insumo${c.stockItems === 1 ? '' : 's'} en depósito`);
    if (c.records > 0) parts.push(`🧾 ${c.records} registro${c.records === 1 ? '' : 's'} (gastos, ingresos, lluvias)`);
    if (parts.length === 0) return '';
    return `\n\nSe va con esto (y vuelve si lo restaurás):\n${parts.map((p) => `• ${p}`).join('\n')}`;
  } catch (err) {
    console.error('[DELETE] no pude armar el detalle de lo que se borra:', (err as Error).message);
    return '';
  }
}

export class FinancialHandler {
  /**
   * Lotes con ese nombre, acotados al campo si el usuario lo nombró (match
   * canónico, invariante 3). Varios resultados = homónimos en distintos campos.
   */
  private async plotsNamedIn(userId: UserId, plotName: string, fieldName?: string | null) {
    const plots = await this.service.findPlotByNameAcrossFields(userId, plotName);
    if (!fieldName) return plots;
    const { normalizeEntityName } = await import('../../utils/entity-matcher.js');
    const want = normalizeEntityName(fieldName);
    return plots.filter((p) => normalizeEntityName(String(p.field_name)) === want);
  }

  /**
   * Ficha de un lote por nombre. Con homónimos en distintos campos pregunta de
   * cuál (botón = la ficha de ese). null si no hay ningún lote con ese nombre
   * (el llamador sigue con su búsqueda aproximada o por contexto).
   */
  private async plotSheet(userId: UserId, plotName: string | undefined, fieldName?: string | null): Promise<HandlerResponse | null> {
    if (!plotName || plotName === '__last__') return null;
    const plots = await this.plotsNamedIn(userId, plotName, fieldName);
    if (plots.length === 0) return null;
    if (plots.length > 1) {
      const body = `Tenés ${plots.length} lotes llamados *${plots[0].name}*. ¿De qué campo?`;
      return {
        messages: [],
        interactive: {
          type: 'buttons',
          body,
          buttons: plots.slice(0, 3).map((p) => ({
            id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ command: 'plot_info', plotName: p.name, plotFieldName: p.field_name }))}`,
            title: String(p.field_name).slice(0, 20),
          })),
        },
      };
    }
    const info = await this.service.getPlotInfo(userId, String(plots[0].name), String(plots[0].field_name));
    return info ? { messages: [this.formatPlotInfo(info)], suggestionKey: 'field_info_shown' } : null;
  }

  private sharingService: FieldSharingService;
  private plotDiscovery = new PlotDiscoveryService();
  private readonly categoryService = new CategoryService(new CategoryRepository());
  // Dueño / apoderado / productor de los campos (solo nombre y rol, nunca el contacto).
  private readonly fieldPeople = new FieldPeopleHandler();

  constructor(private service: FinancialService, sharingService?: FieldSharingService) {
    this.sharingService = sharingService ?? new FieldSharingService();
  }

  private formatPlotInfo(info: PlotInfoData): string {
    // New layout: AGRO first (cultivo + actividades + observaciones + lluvia)
    // → financial summary one-liner → PDF report hint. Empty agro sections
    // render explicit "ninguno/ninguna" so the user can see at a glance that
    // the data isn't there yet (instead of inferring from absence).
    const meta: string[] = [];
    if (info.area_hectares) meta.push(`${info.area_hectares} ha`);
    if (info.soil_type) meta.push(info.soil_type);
    let msg = `📍 *Lote ${info.name}* — campo ${info.field_name}${meta.length ? ` · ${meta.join(' · ')}` : ''}\n`;

    msg += `\n🌱 *Cultivo activo:* ${info.activeCrop ? `${info.activeCrop.crop} (${info.activeCrop.season_year})` : 'ninguno'}\n`;

    msg += `📋 *Actividades recientes:* `;
    if (info.recentActivities && info.recentActivities.length > 0) {
      msg += `\n`;
      for (const a of info.recentActivities) {
        const date = new Date(a.event_date);
        const dateStr = `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}`;
        const { emoji, label } = getActivityLabel(a.event_type);
        const detail = a.product || a.crop || label;
        msg += `  • ${emoji} ${label} — ${detail} (${dateStr})\n`;
      }
    } else {
      msg += `ninguna\n`;
    }

    const obs = (info as any).observations;
    msg += `🔍 *Observaciones recientes:* `;
    if (obs && obs.length > 0) {
      msg += `\n`;
      for (const o of obs) {
        const date = new Date(o.created_at);
        const dateStr = `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}`;
        msg += `  • ${o.observation_text} (${dateStr})\n`;
      }
    } else {
      msg += `ninguna\n`;
    }

    msg += `🌧️ *Lluvia (mes):* ${info.rainfall.count > 0 ? `${info.rainfall.total} mm (${info.rainfall.count} reg.)` : '0 mm'}\n`;

    // Financial — one-liner summary
    const resultado = info.incomes.total - info.expenses.total;
    msg += `\n💰 *Resumen mes:* gastos $${info.expenses.total.toLocaleString('es-AR')} (${info.expenses.count}) · ingresos $${info.incomes.total.toLocaleString('es-AR')} (${info.incomes.count}) · resultado $${resultado.toLocaleString('es-AR')}\n`;

    // PDF report hint — works on every channel without new callback infra
    msg += `\n📊 *Reportes en PDF:* pedí _"reporte agro lote ${info.name}"_ o _"reporte financiero lote ${info.name}"_`;

    return msg.trimEnd();
  }

  // --- Unified financial report dispatcher ---

  private async handleFinancialReport(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    // Lazy import — used only for inherit + saving state
    const { pool } = await import('../../config/db.js');
    const { queryMovements } = await import('../../services/expenses.js');

    // ── 1. Inherit prior filters when the agent flags follow-up refinement ──
    // FQR-2: only inherit when the stored query is fresh (<5min). Stale state
    // poisons cross-topic queries ("cuánto llovió" → "y el mes pasado?" used to
    // pull in financial leftovers).
    if (cmd.inherit) {
      const { rows } = await pool.query(
        `SELECT last_finance_query, updated_at FROM conversation_state WHERE user_id = $1`,
        [userId],
      );
      const prev = rows[0]?.last_finance_query;
      const { isFreshMultiTurnEntry } = await import('../../middleware/multi-turn-state.js');
      if (prev && typeof prev === 'object' && isFreshMultiTurnEntry(rows[0]?.updated_at)) {
        // Merge: prev fills in any missing param, new wins on conflicts.
        for (const [k, v] of Object.entries(prev)) {
          if (cmd[k] == null) cmd[k] = v as never;
        }
      }
    }

    // ── 1.5 Defensive type override (belt-and-suspenders for the agent prompt). ──
    // If the original user message contains an unambiguous income/expense verb
    // and the agent picked the OPPOSITE type (usually via stale inherit), force
    // the correct type. The prompt should catch this 99% of the time but a
    // defensive guard here prevents user-visible "asked about sales, got
    // expenses" failures.
    const rawText = (cmd.originalText as string | undefined) ?? (cmd.text as string | undefined) ?? '';
    if (rawText) {
      const lower = rawText.toLowerCase();
      const hasIncomeVerb = /\b(vend[ií]|cobr[eé]|ingres[eéo]|entr[oó]|factur[eé]|recib[ií]|ventas?|facturaci[oó]n)\b/.test(lower);
      const hasExpenseVerb = /\b(gast[eé]|pagu[eé]|compr[eé]|abon[eé]|gastos?)\b/.test(lower);
      if (hasIncomeVerb && !hasExpenseVerb && cmd.type === 'expenses') {
        console.log(`[financial_report] OVERRIDE: user message "${rawText.slice(0, 60)}" implies incomes but agent set expenses → forcing incomes`);
        cmd.type = 'incomes';
      } else if (hasExpenseVerb && !hasIncomeVerb && cmd.type === 'incomes') {
        console.log(`[financial_report] OVERRIDE: user message "${rawText.slice(0, 60)}" implies expenses but agent set incomes → forcing expenses`);
        cmd.type = 'expenses';
      }
    }

    // ── 2. Legacy shortcuts (preserve existing behavior) ──
    const fieldName = cmd.fieldName as string | null;
    let plotName = cmd.plotName as string | null;
    // "__last__" sentinel from the pronoun parser ("ahí"/"ese lote") on the QUERY
    // path: resolve to the most recent plot from context; if none, treat as no
    // plot (don't error on the literal sentinel — P1-D).
    if (plotName === '__last__') {
      const recentCtx = await this.service.getRecentFinancialContext(userId).catch(() => null);
      plotName = recentCtx?.plotName ?? null;
    }
    // "¿y en total?" después de consultar un lote: el total no es de ese lote.
    // El agente lo arrastraba del turno anterior; si el mensaje pide el total y
    // no nombra el lote, el filtro se saca.
    if (plotName && cmd.originalText) {
      const { statesTotalAmount } = await import('../../utils/lexicon.js');
      const { mentionsEntityName } = await import('../../utils/entity-matcher.js');
      const asked = String(cmd.originalText);
      if (statesTotalAmount(asked) && !mentionsEntityName(asked, plotName)) {
        console.log(`[INTERCEPT] financial_report: "${asked.slice(0, 40)}" pide el total — se saca el lote «${plotName}» heredado`);
        plotName = null;
      }
    }
    const period = cmd.period as string | null;
    const reportType = (cmd.reportType as string) || (cmd.type as string) || 'both';

    if (period === 'week' && !fieldName && !plotName && !cmd.category && !cmd.amount_min && !cmd.amount_max) {
      return this.handleCommand({ command: 'weekly_report' }, userId, {} as any, {} as any);
    }

    // Sanity check: if plotName provided but doesn't exist for this user, surface a helpful
    // message instead of silently returning empty results (avoids hiding typos).
    // When the plot DOES exist, also update conversation_state so subsequent
    // pronouns ("ese lote", "ahí mismo") resolve to this plot — otherwise a
    // query like "cuánto gasté en lote Amarillo" leaves no trace and the next
    // pronoun picks up the previous write's plot, conflating contexts.
    if (plotName) {
      // Lookup canónico via entity-matcher (antes: LOWER=LOWER inline que
      // fallaba con acentos, espacios y artículos — divergía de plotDiscovery).
      const { findPlotByNameAcrossFields } = await import('../../services/expenses.js');
      const { entityNameCandidates } = await import('../../utils/entity-matcher.js');
      let plotRows: Array<{ id: number; name: string; field_id: number; field_name: string }> = [];
      for (const candidate of entityNameCandidates(plotName)) {
        plotRows = await findPlotByNameAcrossFields(userId, candidate);
        if (plotRows.length > 0) break;
      }
      const plotCheck = { rows: plotRows };
      if (plotCheck.rows.length === 0) {
        const all = await pool.query(
          `SELECT p.name FROM plots p JOIN fields f ON p.field_id = f.id
           WHERE f.user_id = $1 OR f.id IN (SELECT field_id FROM field_members WHERE user_id = $1)
           ORDER BY p.name LIMIT 20`,
          [userId],
        );
        const names = all.rows.map(r => r.name).join(', ') || '(no tenés lotes cargados)';
        return { messages: [`No tengo registrado un lote llamado "${plotName}". Tus lotes son: ${names}`], suggestionKey: 'report_shown' };
      }
      // Update conversation_state so pronouns in next message resolve to this plot
      try {
        const { updateConversationState } = await import('../../services/expenses.js');
        await updateConversationState(userId, plotCheck.rows[0].field_id, plotCheck.rows[0].id);
      } catch {
        // Non-fatal: state update failure shouldn't block the query
      }
    }
    if (fieldName) {
      // Lookup canónico via getFieldByName (acentos + artículos, entity-matcher).
      const { getFieldByName } = await import('../../services/expenses.js');
      const fieldRow = await getFieldByName(userId, fieldName);
      const fieldCheck = { rows: fieldRow ? [fieldRow] : [] };
      if (fieldCheck.rows.length === 0) {
        const all = await pool.query(
          `SELECT name FROM fields WHERE user_id = $1 OR id IN (SELECT field_id FROM field_members WHERE user_id = $1) ORDER BY name LIMIT 20`,
          [userId],
        );
        const names = all.rows.map(r => r.name).join(', ') || '(no tenés campos cargados)';
        return { messages: [`No tengo registrado un campo llamado "${fieldName}". Tus campos son: ${names}`], suggestionKey: 'report_shown' };
      }
      // Update conversation_state if only field was specified (no plot)
      if (!plotName) {
        try {
          const { updateConversationState } = await import('../../services/expenses.js');
          await updateConversationState(userId, fieldCheck.rows[0].id, null);
        } catch { /* non-fatal */ }
      }
    }

    // ── 3. Resolve date range ──
    const nowAR = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));
    const todayISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    let desde: string | null = (cmd.desde as string) || null;
    let hasta: string | null = (cmd.hasta as string) || null;
    let rangeLabel = '';
    let isAll = false;
    // Rango vía query-period.ts (fuente única — ver el módulo por qué existe).
    // Suma `today` y `last_year`, que el handler no tenía.
    // Un día nombrado ("cuánto gasté ayer") manda sobre `days` y sobre el default.
    const namedDay = resolveNamedDay(cmd.originalText as string | null);
    if (namedDay && (cmd.days || period)) {
      console.log(`[INTERCEPT] financial_report: el mensaje nombra un día → ${namedDay.desde} (agente: days=${cmd.days ?? '-'} period=${period ?? '-'})`);
    }
    const pr = namedDay ?? resolvePeriodRange(period);
    if (pr) {
      desde = pr.desde;
      hasta = pr.hasta;
      rangeLabel = pr.label;
      isAll = pr.isAll;
    } else if (cmd.days) {
      const dr = resolveDaysRange(Number(cmd.days));
      if (dr) { desde = dr.desde; hasta = dr.hasta; rangeLabel = dr.label; }
    } else if (!desde && !hasta) {
      // Period defaulting policy:
      // - Volume views default to 'all' (no one means "tn este mes" when they just say "total de soja")
      // - Analytical views (max, top_categories, top_locations, balance, last, compare, volume) default to 'all'
      // - Queries with other narrowing filters (plot/field/category/amount/description) default to 'all' too —
      //   defaulting to mes-actual silently truncates the answer (e.g. "ver gastos del lote A1" should be historical)
      // - Pure "mostrame gastos/ingresos" without filters defaults to mes actual (the common "what's happening this month" case)
      const analyticalViews = new Set(['max', 'min', 'avg', 'monthly', 'top_categories', 'top_locations', 'balance', 'volume', 'last', 'compare']);
      const hasNarrowing = !!(fieldName || plotName || cmd.category || (cmd.categories as string[] | undefined)?.length || cmd.amount_min != null || cmd.amount_max != null || cmd.description_search || cmd.currency || (cmd.exclude_categories as string[] | undefined)?.length);
      const shouldDefaultAll = (cmd.view && analyticalViews.has(cmd.view as string)) || hasNarrowing;
      if (shouldDefaultAll) {
        desde = '2000-01-01';
        hasta = todayISO;
        isAll = true;
        rangeLabel = 'Todo el historial';
      } else {
        desde = `${nowAR.getFullYear()}-${String(nowAR.getMonth() + 1).padStart(2, '0')}-01`;
        hasta = todayISO;
        rangeLabel = nowAR.toLocaleDateString('es-AR', { month: 'long', year: 'numeric' });
      }
    } else {
      rangeLabel = `${desde || '...'} — ${hasta || todayISO}`;
    }

    // Date range guard — if user-supplied desde > hasta, fail loudly (the agent should
    // re-ask). Skip when desde defaulted (period absent and no desde provided).
    if (desde && hasta && desde > hasta) {
      return { messages: [`El rango de fechas es inválido: ${desde} es posterior a ${hasta}. Decime qué período querés ver.`], suggestionKey: 'report_shown' };
    }

    // ── 4. Build the unified filter object ──
    const filters = {
      fieldName, plotName,
      desde, hasta,
      category: cmd.category as string | null,
      categories: (cmd.categories as string[]) || [],
      excludeCategories: (cmd.exclude_categories as string[]) || [],
      currency: cmd.currency as string | null,
      amountMin: cmd.amount_min as number | null,
      amountMax: cmd.amount_max as number | null,
      descriptionSearch: cmd.description_search as string | null,
      type: reportType === 'expenses' ? ('expenses' as const) : reportType === 'incomes' ? ('incomes' as const) : ('both' as const),
      sortBy: (cmd.sort_by as 'date' | 'amount') || 'date',
      sortDesc: cmd.sort_desc != null ? !!cmd.sort_desc : true,
      groupBy: (cmd.group_by as 'category' | 'plot' | 'field' | 'month') || 'category',
      limit: REPORT_ROW_CAP,
    };

    // ── 5. Determine view ──
    const hasNarrowingFilter = !!(filters.category || filters.categories.length > 0 || filters.descriptionSearch
      || filters.amountMin != null || filters.amountMax != null
      || filters.currency || filters.excludeCategories.length > 0);
    let view = (cmd.view as string) || (hasNarrowingFilter ? 'detail' : 'aggregate');
    if (cmd.compare_desde || cmd.compare_hasta || cmd.compare_category || cmd.compare_plot || cmd.compare_field) view = 'compare';
    if (cmd.top_n && !cmd.view) view = 'max';

    // ── 6. Compare view: fetch both halves ──
    if (view === 'compare') {
      const a = await queryMovements(userId, filters);
      const filtersB = { ...filters };
      if (cmd.compare_desde) filtersB.desde = cmd.compare_desde as string;
      if (cmd.compare_hasta) filtersB.hasta = cmd.compare_hasta as string;
      if (cmd.compare_category) filtersB.category = cmd.compare_category as string;
      // Pivot to a different plot/field on the B side. If the agent gave a compare_plot/field,
      // override the A-side filter so we're not comparing X to itself.
      if (cmd.compare_plot) filtersB.plotName = cmd.compare_plot as string;
      if (cmd.compare_field) filtersB.fieldName = cmd.compare_field as string;
      const b = await queryMovements(userId, filtersB);
      await this.saveFinanceQuery(userId, cmd);
      const labelA =
        filters.plotName ||
        filters.fieldName ||
        filters.category ||
        rangeLabel;
      const labelB =
        (cmd.compare_plot as string) ||
        (cmd.compare_field as string) ||
        (cmd.compare_category as string) ||
        `${cmd.compare_desde || ''} — ${cmd.compare_hasta || ''}`;
      return renderCompare(a, b, { labelA, labelB, type: filters.type });
    }

    // ── 7. Single fetch ──
    // For balance + top_locations + volume we may need both sides regardless of `type`.
    const fetchFilters = (view === 'balance' || view === 'top_locations')
      ? { ...filters, type: 'both' as const }
      : filters;
    const rows = await queryMovements(userId, fetchFilters);
    await this.saveFinanceQuery(userId, cmd);

    const scope = buildScopeLabel(filters);
    const ctx = { rangeLabel: isAll ? 'Todo el historial' : rangeLabel, scope, isAll, filters };

    switch (view) {
      case 'detail':         return renderDetail(rows, ctx);
      case 'top_categories': return renderTopCategories(rows, ctx);
      case 'top_locations':  return renderTopLocations(rows, ctx);
      case 'max':            return renderMax(rows, ctx, (cmd.top_n as number) || 1);
      case 'min':            return renderMin(rows, ctx, (cmd.top_n as number) || 1);
      case 'avg':            return renderAvg(rows, ctx);
      case 'monthly':        return renderMonthly(rows, ctx);
      case 'balance':        return renderBalance(rows, ctx);
      case 'volume':         return renderVolume(rows, ctx);
      case 'last':           return renderLast(rows, ctx, (cmd.top_n as number) || 5);
      case 'aggregate':
      default:               return renderAggregate(rows, ctx);
    }
  }

  private async saveFinanceQuery(userId: UserId, cmd: ParsedCommand): Promise<void> {
    try {
      const { pool } = await import('../../config/db.js');
      // Strip transient fields (inherit, command) before persisting
      const persistable: Record<string, unknown> = {};
      const KEEP = ['fieldName', 'plotName', 'period', 'desde', 'hasta', 'days',
        'category', 'categories', 'exclude_categories', 'currency', 'amount_min', 'amount_max',
        'description_search', 'type', 'reportType', 'view', 'sort_by', 'sort_desc', 'top_n', 'group_by'];
      for (const k of KEEP) {
        if (cmd[k] !== undefined && cmd[k] !== null) persistable[k] = cmd[k];
      }
      await pool.query(
        `INSERT INTO conversation_state (user_id, last_finance_query, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_finance_query = $2::jsonb, updated_at = NOW()`,
        [userId, JSON.stringify(persistable)],
      );
    } catch { /* non-fatal */ }
  }

  private async buildActivitiesSection(userId: UserId, plotName: string | null, activityFilter: string | null): Promise<string | null> {
    try {
      // Resolve plotName to plotId if provided
      let plotId: number | null = null;
      if (plotName) {
        const plots = await this.service.findPlotByNameAcrossFields(userId, plotName);
        if (plots.length > 0) plotId = plots[0].id;
      }
      const activities = await queryPlotHistory(userId, { plotId, activityFilter, limit: 5 });
      if (!activities || activities.length === 0) return null;

      let section = '📋 *Actividades recientes:*\n';
      for (const a of activities) {
        // queryPlotHistory aliasa en el SELECT: event_date→date, event_type→type,
        // product→detail. Leerlas con el nombre de la tabla daba undefined —
        // la fecha salía "NaN/NaN" y la etiqueta caía siempre al default.
        const date = new Date(a.date);
        const dateStr = `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}`;
        const { emoji, label } = getActivityLabel(a.type);
        const detail = a.detail || a.crop || label;
        section += `• ${emoji} ${label} — ${detail} (${dateStr})\n`;
      }
      return section.trimEnd();
    } catch {
      return null;
    }
  }

  // --- Expense flow ---

  async handleExpense(
    userId: UserId,
    data: ParsedExpense,
    text: string,
    settings: UserSettings,
    user: User,
    fieldName?: string | null,
    plotName?: string | null,
    bulkMode?: boolean,
  ): Promise<HandlerResponse> {
    // Hardening: reject negative/absurd amounts + out-of-range dates BEFORE
    // doing any DB work or starting a flow.
    {
      const { validateAmount, validateDate } = await import('../../utils/value-validator.js');
      // Defensive: agent strips '-' sign before sending. Detect minus prefix in original text.
      // Solo un menos PEGADO al número: "gasoil - 50 mil" o "del 1 - 15" son
      // separadores, no un monto negativo (FIN-26).
      if (/(?:^|[\s$])-\d/.test(text)) {
        return { messages: ['El monto del gasto no puede ser negativo. Si querés deshacer un gasto, decime "borrar último gasto".'] };
      }
      const amtCheck = validateAmount(data.amount, 'monto del gasto');
      if (!amtCheck.ok) return { messages: [amtCheck.reason] };
      const dateCheck = validateDate(data.expenseDate ?? null, 'fecha del gasto');
      if (!dateCheck.ok) return { messages: [dateCheck.reason] };
    }
    // Qué dijo del pago y si es una compra: se lee una vez y viaja con el gasto
    // (tarjeta, flujo, guardado). La regla vive en payment.service.ts.
    if (data.paymentCue === undefined) {
      const intent = readPaymentIntent(text);
      data.paymentCue = intent.cue;
      data.isPurchase = data.isPurchase === true || intent.isPurchase;
    }
    // "pagué 300 mil de la urea" con una compra de eso a pagar: puede ser el
    // pago de ESA deuda y no un gasto nuevo (que la contaría dos veces).
    if (data.paymentCue === 'paid' && !data.isPurchase && !bulkMode && !(data as { notDebtPayment?: boolean }).notDebtPayment) {
      const debt = await findMatchingPayable(userId, data).catch(() => null);
      if (debt) {
        console.log(`[INTERCEPT] gasto "pagado" que coincide con la deuda ${debt.id}: se pregunta si es ese pago`);
        const { callbackPayloadStore } = await import('../../middleware/callback-payload-store.js');
        const payToken = callbackPayloadStore.set(JSON.stringify({ expenseId: debt.id, amount: data.amount }));
        const newToken = callbackPayloadStore.set(JSON.stringify({
          command: 'log_expense', amount: data.amount, category: data.category, description: data.description, currency: data.currency,
          expenseDate: data.expenseDate ?? null, expenseType: data.expenseType, product: data.product ?? null,
          quantity: data.quantity ?? null, unit: data.unit ?? null, unit_price: data.unit_price ?? null,
          fieldName: fieldName ?? null, plotName: plotName ?? null, paymentCue: 'paid', __notDebt: true,
        }));
        return {
          // Desde un formulario la pregunta sale con sus botones (no como error).
          needsConfirmation: true,
          messages: [],
          interactive: {
            type: 'buttons',
            body: `💳 Tenés una compra a pagar: ${describePayable(debt)}.\n\n¿Estos *${formatMoney(data.amount, data.currency)}* son el pago de esa deuda o es otro gasto? Todavía no registré nada.`,
            buttons: [
              { id: `${DEBT_PREFIX}${payToken}`, title: 'Es de esa deuda' },
              { id: `cmdtok_${newToken}`, title: 'Es otro gasto' },
            ],
          },
        };
      }
    }
    // Block if user has no fields
    const userFields = await this.service.getUserFields(userId);
    if (userFields.length === 0) {
      return withDeferredFirstAction(buildNoFieldsBlockResponse('un gasto'), text);
    }

    // Block if user has no plots at all
    const allUserPlots = await this.service.findAllUserPlots(userId);
    if (allUserPlots.length === 0) {
      return buildNoPlotsBlockResponse('un gasto', userFields[0]?.name);
    }
    // Form-first: el gasto se revisa en el formulario antes de guardar (lote,
    // categoría y monto se ven y se corrigen ahí; nada queda escrito).
    {
      const review = reviewInForm(data, this.moneyFormOffer('log_expense', data, fieldName, plotName));
      if (review) return review;
    }

    // Tighter plot auto-resolution (May 28): only fall back to context_stack
    // when the user's text has a continuation signal ("y otros 50k"),
    // explicit "lote/potrero" word, or a plot pronoun. Without a signal,
    // we'd silently save against whatever plot the user last interacted with —
    // see user 30 hitting this on 2026-05-28 with "Gaste 1 peso en girasoles".
    const { hasPlotContextSignal } = await import('../../utils/plot-context-signals.js');
    // En un COMPUESTO el texto es de todas las acciones: "lote" se refiere al que
    // se está creando, no es una señal para este gasto. Sin lote del agente, va a
    // nivel campo + botón de asignación (CONV-12, auditoría oct 2026).
    const allowContextStackFallback = !plotName && !fieldName ? (!bulkMode && hasPlotContextSignal(text)) : true;
    const resolution = await this.service.resolveField(userId, fieldName, plotName, { allowContextStackFallback });
    let { fieldId, fieldName: resFieldName, plotId, plotName: resPlotName } = resolution;

    // Field-level expenses: when the category is a corporate-overhead one
    // (sueldos, arrendamiento, etc.) AND the user didn't explicitly say a
    // plot, drop the auto-resolved plot. Otherwise "sueldos $300k" gets
    // silently assigned to the user's only lote, which is data corruption
    // (the QA "Pedro despistado" persona caught it).
    //
    // BUT: only strip when the user gave NO plot signal at all. If the agent
    // didn't pass plotName but the text contains an explicit plot reference
    // (a name like "lote Verde" OR a pronoun like "ahí mismo" / "ese lote"
    // resolved through context_stack), honor the intent — stripping would
    // silently lose data. See utils/plot-intent.ts.
    // The category set lives in utils/field-level-categories.ts — the "Para
    // revisar" rules need the same list to avoid flagging this deliberate strip
    // as a user mistake (invariante 3).
    const { isFieldLevelCategory } = await import('../../utils/field-level-categories.js');
    const { userExplicitlyReferencedPlot } = await import('../../utils/plot-intent.js');
    const locChoice = data as ParsedExpense & { fieldLevel?: boolean; noLocation?: boolean };
    const explicitFieldLevel = locChoice.fieldLevel === true && !plotName;
    const explicitGeneral = locChoice.noLocation === true && !plotName && !fieldName;
    const isFieldLevelExpense = !plotName
      && (explicitFieldLevel || (isFieldLevelCategory(data.category) && !userExplicitlyReferencedPlot(text)));
    if (isFieldLevelExpense && plotId) {
      plotId = null;
      resPlotName = null;
    }
    if (explicitGeneral) {
      // Gasto general de la empresa: sin campo ni lote, y nada de heredar uno.
      fieldId = null;
      resFieldName = null;
      plotId = null;
      resPlotName = null;
    }

    // Gasto de campo (arrendamiento/sueldos/…) sin campo nombrado: con UN campo
    // se resuelve solo; con VARIOS la pregunta correcta es "¿de qué campo?" —
    // no el picker de LOTES de todos los campos que sigue más abajo (QA prod,
    // 7 sep 2026: arrendamiento ofrecía Bajo/Norte/Sur). Pending
    // machine-readable (invariante 5): la respuesta (texto o tap flow_field_*)
    // llena el slot `field` y el re-ruteo cae en el atajo de nivel campo.
    if (isFieldLevelExpense && !fieldId && !plotId && !bulkMode && !explicitGeneral) {
      try {
        const allFields = await this.service.getUserFields(userId);
        if (allFields.length === 1) {
          fieldId = allFields[0].id;
          resFieldName = allFields[0].name;
        } else if (allFields.length > 1) {
          const names = allFields.map(f => f.name);
          const buttons = allFields.slice(0, 3).map(f => ({ id: `flow_field_${f.name.replace(/\s+/g, '_')}`, title: f.name.slice(0, 20) }));
          const ask = `🏢 *${data.category}* es un gasto de campo. ¿De qué campo? (${names.join(' / ')})`;
          return {
            messages: [],
            interactive: { type: 'buttons' as const, body: ask, buttons },
            sideEffects: {
              setPendingActivity: {
                command: 'log_expense',
                data: { ...(data as unknown as Record<string, unknown>), command: 'log_expense', originalText: text },
                missing: ['field'],
                askPrompt: ask,
              },
            },
          };
        }
      } catch { /* best-effort */ }
    }

    // If the referenced field/plot doesn't exist, redirect to flow for plot selection.
    // EXCEPT bulk mode (compound with 2+ writes): save without flow.
    if (resolution.notFound && !bulkMode) {
      const label = resolution.notFound.type === 'field' ? 'campo' : 'lote';
      const name = resolution.notFound.name;
      const currency = data.currency === 'USD' ? 'USD' : 'ARS';
      return {
        messages: [`\u26a0\ufe0f No encontré el ${label} *${name}*.\n\n\ud83d\udcb8 ${data.category ? `*${data.category}*` : '(sin categor\u00eda a\u00fan)'} \u2014 ${formatMoney(data.amount, data.currency)}\n\n\u00bfEn qu\u00e9 lote lo registramos?`],
        sideEffects: {
          offerForm: this.moneyFormOffer('log_expense', data, fieldName, plotName),
          startFlow: {
            state: 'expense_flow' as FlowState,
            data: {
              amount: { amount: data.amount, currency },
              category: data.category,
              description: data.description || text,
              ...(data.expenseDate ? { expenseDate: data.expenseDate } : {}),
              ...(data.expenseType ? { expenseType: data.expenseType } : {}),
              // El campo nombrado: «Dejar a nivel campo» / el borrador lo conservan.
              ...(fieldName ? { fieldName } : {}),
              ...(data.paymentCue ? { paymentCue: data.paymentCue } : {}),
              ...(data.isPurchase ? { isPurchase: true } : {}),
              ...(data.product ? { product: data.product } : {}),
              ...(data.quantity ? { quantity: data.quantity } : {}),
              ...(data.unit ? { unit: data.unit } : {}),
              ...(data.unit_price ? { unit_price: data.unit_price } : {}),
            },
          },
        },
      };
    }

    // Hybrid plot assignment: try to auto-assign plot
    if (!plotId && !explicitGeneral) {
      // Categoría corporativa (arrendamiento/sueldos/…) sin señal de lote: el
      // picker de lotes NO aplica — nivel campo directo. Este branch corría
      // ANTES del atajo y el usuario igual veía la lista (QA agentes Ago 2026).
      if (isFieldLevelExpense && resolution.needPlotSelection && !fieldId) {
        fieldId = resolution.needPlotSelection.fieldId;
      }
      if (resolution.needPlotSelection && !bulkMode && !(isFieldLevelExpense && fieldId)) {
        // 2+ plots in field → redirect to expense flow at plot step
        const currency = data.currency === 'USD' ? 'USD' : 'ARS';
        // When category was dropped by the crop-name guard (May 28), avoid
        // rendering an empty "** \u2014 $X" header — just ask for the plot.
        const expHeader = data.category
          ? `\ud83d\udcb8 ${data.category ? `*${data.category}*` : '(sin categor\u00eda a\u00fan)'} \u2014 ${formatMoney(data.amount, data.currency)}\n\n`
          : `\ud83d\udcb8 ${formatMoney(data.amount, data.currency)} (sin categor\u00eda a\u00fan)\n\n`;
        return {
          messages: [`${expHeader}\u00bfEn qu\u00e9 lote lo registramos?`],
          sideEffects: {
            offerForm: this.moneyFormOffer('log_expense', data, fieldName, plotName),
            startFlow: {
              state: 'expense_flow' as FlowState,
              data: {
                amount: { amount: data.amount, currency },
                category: data.category,
                description: data.description || text,
                ...(data.expenseDate ? { expenseDate: data.expenseDate } : {}),
                ...(data.expenseType ? { expenseType: data.expenseType } : {}),
                ...(fieldName ? { fieldName } : {}),
              ...(data.paymentCue ? { paymentCue: data.paymentCue } : {}),
              ...(data.isPurchase ? { isPurchase: true } : {}),
                ...(data.product ? { product: data.product } : {}),
                ...(data.quantity ? { quantity: data.quantity } : {}),
                ...(data.unit ? { unit: data.unit } : {}),
                ...(data.unit_price ? { unit_price: data.unit_price } : {}),
              },
            },
          },
        };
      }
      if (resolution.needPlotCreation && !explicitFieldLevel) {
        // Field exists but 0 plots → block, tell user to create a plot
        return buildNoPlotsBlockResponse('un gasto', resFieldName ?? undefined);
      }
      // No field resolved at all — check if user has a single plot globally
      if (!fieldId) {
        if (allUserPlots.length === 1) {
          const singlePlot = allUserPlots[0];
          const field = await this.service.getFieldByName(userId, singlePlot.field_name);
          if (field) {
            fieldId = field.id;
            resFieldName = field.name;
            plotId = singlePlot.id;
            resPlotName = singlePlot.name;
          }
        }
      }
    }

    // Conversational memory: inherit field/plot from recent financial message
    // (nunca dentro de un compuesto — CONV-12).
    if (!fieldId && !plotId && !explicitGeneral && !bulkMode) {
      const recentCtx = await this.service.getRecentFinancialContext(userId);
      if (recentCtx && recentCtx.plotId) {
        fieldId = recentCtx.fieldId;
        resFieldName = recentCtx.fieldName;
        plotId = recentCtx.plotId;
        resPlotName = recentCtx.plotName;
      }
    }

    // Categoría corporativa (arrendamiento/sueldos/…) sin campo nombrado y el
    // usuario tiene UN solo campo → resolverlo para que el atajo de nivel
    // campo aplique. Sin esto, "pagué medio palo de arrendamiento" con un solo
    // campo igual tiraba el picker de lotes (QA agentes Ago 2026).
    if (isFieldLevelExpense && !fieldId && !plotId && !explicitGeneral) {
      try {
        const allFields = await this.service.getUserFields(userId);
        if (allFields.length === 1) fieldId = allFields[0].id;
        // Con varios campos, la pregunta "¿de qué campo?" ya se hizo más arriba.
      } catch { /* best-effort */ }
    }

    // No plot resolved → redirect to expense flow so user picks one. EXCEPT
    // when this is a field-level expense (sueldos/arrendamiento/etc.) and
    // we already have a field — then save at field level (plot_id NULL)
    // without forcing the user through plot selection.
    if (!plotId && !(isFieldLevelExpense && fieldId) && !bulkMode && !explicitGeneral) {
      const currency = data.currency === 'USD' ? 'USD' : 'ARS';
      return {
        messages: [],
        sideEffects: {
          offerForm: this.moneyFormOffer('log_expense', data, fieldName, plotName),
          startFlow: {
            state: 'expense_flow' as FlowState,
            data: {
              amount: { amount: data.amount, currency },
              category: data.category,
              description: data.description || text,
              ...(data.expenseDate ? { expenseDate: data.expenseDate } : {}),
              ...(data.expenseType ? { expenseType: data.expenseType } : {}),
              // El campo nombrado: «Dejar a nivel campo» / el borrador lo conservan.
              ...(fieldName ? { fieldName } : {}),
              ...(data.paymentCue ? { paymentCue: data.paymentCue } : {}),
              ...(data.isPurchase ? { isPurchase: true } : {}),
              ...(data.product ? { product: data.product } : {}),
              ...(data.quantity ? { quantity: data.quantity } : {}),
              ...(data.unit ? { unit: data.unit } : {}),
              ...(data.unit_price ? { unit_price: data.unit_price } : {}),
            },
          },
        },
      };
    }

    // --- Category resolution ---
    let categoryNote: string | null = null;
    let rawExpenseCategory = (data as ParsedExpense & { category_match?: string }).category_match === 'new'
      ? data.category
      : data.category ?? null;
    let expenseCategoryIntent: 'new' | 'exact' | 'unknown' = (data as ParsedExpense & { category_match?: string }).category_match === 'new'
      ? 'new'
      : (data as ParsedExpense & { category_match?: string }).category_match === 'exact'
        ? 'exact'
        : 'unknown';

    // P1-2: a continuation expense with NO category ("y 30 lucas más ahí mismo",
    // "otro gasto de 5 mil") means "same category as the last gasto". Reuse it
    // instead of re-asking — the user already told us when they logged the first.
    if ((!rawExpenseCategory || !String(rawExpenseCategory).trim()) &&
        /\b(m[aá]s|otro|otra|tambi[eé]n|igual|lo\s+mismo|de\s+nuevo|aparte|sum[aá]le?)\b/i.test(text)) {
      const lastExp = await this.service.getLastExpenseRow(userId);
      if (lastExp?.category) {
        rawExpenseCategory = lastExp.category;
        expenseCategoryIntent = 'exact';
      }
    }

    // When the agent claims it's a new category, first check for a similar existing one
    // categoryConfirmedNew: el usuario YA eligió "crear nueva" (formulario) viendo
    // la parecida — no se le vuelve a preguntar.
    if (expenseCategoryIntent === 'new' && rawExpenseCategory && rawExpenseCategory.trim()
        && !(data as ParsedExpense & { categoryConfirmedNew?: boolean }).categoryConfirmedNew) {
      const similar = await this.categoryService.findSimilar(userId as number, 'expense', rawExpenseCategory);
      if (similar) {
        // En un compuesto no se pregunta (invariante 7): el botón de este paso
        // lo pisaba el siguiente y el registro se perdía sin aviso.
        if (bulkMode) {
          console.log(`[INTERCEPT] compound: categoría "${rawExpenseCategory}" → parecida "${similar.name}" (gasto)`);
          categoryNote = `📂 «${rawExpenseCategory.trim()}»: usé tu categoría parecida *${similar.name}*.`;
          rawExpenseCategory = similar.name;
          expenseCategoryIntent = 'exact';
        } else {
        // Token, nunca el payload inline (64 bytes de Telegram, y el token queda
        // atado a este usuario — AIS-1).
        const payload = callbackPayloadStore.set(encodePendingExpensePayload({ data, fieldId: fieldId ?? null, plotId: plotId ?? null }));
        return {
          messages: [],
          interactive: {
            type: 'buttons' as const,
            body: `Ya tenés una categoría parecida: *${similar.name}*.\n¿Usás esa o creás *${rawExpenseCategory.trim()}* como nueva?`,
            buttons: [
              { id: `cat_sim_use_exp_${payload}_${similar.id}`, title: `Usar ${similar.name}` },
              { id: `cat_sim_new_exp_${payload}_${encodeURIComponent(rawExpenseCategory.trim())}`, title: `Crear ${rawExpenseCategory.trim()}` },
              { id: 'cat_sim_cancel', title: 'Cancelar' },
            ],
          },
        };
        }
      }
    }

    let expenseCatMatch = await this.categoryService.match(
      userId as number, 'expense', rawExpenseCategory, expenseCategoryIntent,
    );

    if (expenseCatMatch.kind === 'needs-confirmation' && bulkMode) {
      console.log(`[INTERCEPT] compound: gasto sin categoría clara (${rawExpenseCategory ?? '-'}) → Otros`);
      expenseCatMatch = await this.categoryService.match(userId as number, 'expense', 'Otros', 'new');
      categoryNote = `📂 El gasto de ${formatMoney(Number(data.amount), data.currency)} lo guardé en *Otros*. Si era otra categoría, cambiala desde el panel.`;
    }

    if (expenseCatMatch.kind === 'needs-confirmation') {
      const payload = encodePendingExpensePayload({ data, fieldId: fieldId ?? null, plotId: plotId ?? null });
      // Telegram limits callback_data to 64 bytes; the JSON-then-base64url
      // payload is ~150-200 bytes. Register it server-side and embed a
      // short opaque token (~8 chars) in callback_data instead. The
      // interactive router resolves token → payload on tap.
      const { callbackPayloadStore } = await import('../../middleware/callback-payload-store.js');
      const token = callbackPayloadStore.set(payload);
      const body = `¿En qué categoría va este gasto de ${formatMoney(Number(data.amount), data.currency)}?`;
      // Buttons cap at 3 visible on WhatsApp. When the user has more than 3
      // categories we switch to an interactive list (up to 10 rows) so they
      // see all options, not just the most-used 2 + "+ Otra".
      if (expenseCatMatch.suggestions.length > 3) {
        const rows = expenseCatMatch.suggestions.map(c => ({
          id: `cat_pick_exp_${token}_${c.id}`,
          title: c.name.slice(0, 24),
        }));
        rows.push({ id: `cat_new_exp_${token}`, title: '+ Otra' });
        return {
          messages: [],
          interactive: {
            type: 'list' as const,
            body,
            buttonText: 'Elegir categoría',
            sections: [{ title: 'Tus categorías', rows }],
          },
        };
      }
      const buttons = expenseCatMatch.suggestions.map(c => ({
        id: `cat_pick_exp_${token}_${c.id}`,
        title: c.name,
      }));
      buttons.push({ id: `cat_new_exp_${token}`, title: '+ Otra' });
      return {
        messages: [],
        interactive: {
          type: 'buttons' as const,
          body,
          buttons,
        },
      };
    }

    data.category = expenseCatMatch.category.name;
    const matchedExpenseCategoryId = expenseCatMatch.category.id;

    if (settings.confirm_before_save && !bulkMode) {
      const pendingMsg = buildPendingMessage('expense', data, resFieldName, resPlotName);
      return {
        messages: [],
        interactive: {
          type: 'buttons' as const,
          body: pendingMsg,
          buttons: [
            { id: 'confirm_pending', title: 'Confirmar' },
            { id: 'cancel_pending', title: 'Cancelar' },
          ],
        },
        sideEffects: {
          setPending: { type: 'expense', data, fieldId, fieldName: resFieldName, plotId, plotName: resPlotName, timestamp: Date.now() },
        },
      };
    }

    const saved = await this.service.saveExpense(userId, data, fieldId, plotId);
    this.categoryService.bump(matchedExpenseCategoryId).catch(() => {});
    const messages = [await buildExpenseConfirmation(data, resFieldName, resPlotName)];
    if (categoryNote) messages.push(categoryNote);
    const payment = await paymentFollowUp(userId, saved?.id, data);
    if (payment.line) messages.push(payment.line);

    if (settings.budget_alerts) {
      const alert = await this.service.checkBudgetAlert(userId, data.category, user.name);
      if (alert) {
        messages.push(alert);
        const now = new Date();
        const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const alertType = alert.startsWith('\u{1F534}') ? 'budget_100' : 'budget_80';
        recordAlert(userId, alertType, alert, {
          dedupKey: `${data.category}_${monthKey}`,
          payload: { category: data.category },
        }).catch(() => {});
      }
    }

    // Suggest stock entry for insumo expenses. Ampliado (barrido Ago 2026):
    // "compré 200 lt de ivermectina a 15 mil" llegaba sin expenseType/product
    // y el usuario con feature stock esperaba el alta — ahora la categoría
    // insumo-like + cantidad+unidad alcanzan (product cae a description).
    const stockishCategory = /agroqu|insumo|veterinar|fertiliz|semilla/i.test((data.category || ''));
    const stockProduct = data.product || (stockishCategory ? data.description : null);
    if ((data.expenseType === 'insumo' || stockishCategory) && stockProduct && data.quantity && data.unit && fieldId && !(data as { stockLoaded?: boolean }).stockLoaded) {
      try {
        const { StockPurchaseService } = await import('../stock/stock-purchase.service.js');
        const purchaseService = new StockPurchaseService();
        const suggestion = await purchaseService.suggestStockEntry(
          userId, saved.id, stockProduct, data.quantity, data.unit, fieldId,
        );
        if (suggestion) {
          messages.push(
            `\n📦 ¿Querés cargar *${data.quantity} ${data.unit} de ${suggestion.product}* al stock del Depósito ${suggestion.warehouseName}?`
          );
          return {
            messages,
            interactive: {
              type: 'buttons' as const,
              body: messages.join('\n'),
              buttons: [
                { id: `stock_entry_yes_${saved.id}`, title: 'Sí, cargar' },
                { id: `stock_entry_no_${saved.id}`, title: 'No' },
              ],
            },
            sideEffects: {
              setPendingStockEntry: suggestion,
            },
            suggestionKey: 'expense_saved',
          };
        }
      } catch (stockErr) {
        console.error('[financial] Stock suggestion failed after expense save:', stockErr);
        logError('financial', 'STOCK_SUGGEST_EXPENSE', stockErr as Error, { userId });
      }
    }

    // Sin campo (varios campos y ninguno nombrado) también se pregunta: antes
    // el gasto quedaba sin campo ni lote y nadie lo decía (fieldId 0 = elegir
    // entre los lotes de todos los campos). "Ninguno (general)" elegido no.
    const expenseBulkPlotHint = bulkMode && !plotId && (fieldId || !explicitGeneral)
      ? { savedFinanceWithoutPlot: { kind: 'expense' as const, id: saved.id as number, fieldId: fieldId ?? 0 } }
      : {};
    // Una compra sin condición de pago dicha: se pregunta (salvo en un mensaje con varias acciones).
    if (payment.ask && !bulkMode) return { messages, interactive: payment.ask, ...expenseBulkPlotHint };
    return { messages, suggestionKey: 'expense_saved', ...expenseBulkPlotHint };
  }

  // --- Income flow ---

  async handleIncome(
    userId: UserId,
    data: ParsedIncome,
    text: string,
    settings: UserSettings,
    fieldName?: string | null,
    plotName?: string | null,
    bulkMode?: boolean,
  ): Promise<HandlerResponse> {
    // Hardening: reject negative/absurd amounts + out-of-range dates first.
    {
      const { validateAmount, validateDate } = await import('../../utils/value-validator.js');
      if (/(?:^|[\s$])-\d/.test(text)) {
        return { messages: ['El monto del ingreso no puede ser negativo.'] };
      }
      const amtCheck = validateAmount(data.amount, 'monto del ingreso');
      if (!amtCheck.ok) return { messages: [amtCheck.reason] };
      const dateCheck = validateDate((data as { incomeDate?: string | null }).incomeDate ?? null, 'fecha del ingreso');
      if (!dateCheck.ok) return { messages: [dateCheck.reason] };
    }
    // Block if user has no fields
    const userFields = await this.service.getUserFields(userId);
    if (userFields.length === 0) {
      return withDeferredFirstAction(buildNoFieldsBlockResponse('un ingreso'), text);
    }

    // Block if user has no plots at all
    const allUserPlots = await this.service.findAllUserPlots(userId);
    if (allUserPlots.length === 0) {
      return buildNoPlotsBlockResponse('un ingreso', userFields[0]?.name);
    }
    // Form-first: el ingreso se revisa en el formulario antes de guardar.
    {
      const review = reviewInForm(data, this.moneyFormOffer('log_income', data, fieldName, plotName));
      if (review) return review;
    }

    // See handleExpense — same context-stack gating.
    const { hasPlotContextSignal } = await import('../../utils/plot-context-signals.js');
    const incomeAllowContextStackFallback = !plotName && !fieldName ? hasPlotContextSignal(text) : true;
    const resolution = await this.service.resolveField(userId, fieldName, plotName, { allowContextStackFallback: incomeAllowContextStackFallback });
    let { fieldId, fieldName: resFieldName, plotId, plotName: resPlotName } = resolution;

    // Ubicación ELEGIDA en un formulario (ver cmdToParsedIncome): "todo el
    // campo" guarda a nivel campo; "ninguno, es general" sin campo ni lote.
    const incomeLoc = data as ParsedIncome & { fieldLevel?: boolean; noLocation?: boolean };
    const explicitFieldLevel = incomeLoc.fieldLevel === true && !plotName;
    const explicitGeneral = incomeLoc.noLocation === true && !plotName && !fieldName;
    const explicitNoPlot = explicitFieldLevel || explicitGeneral;
    if (explicitNoPlot) {
      plotId = null;
      resPlotName = null;
      if (explicitGeneral) {
        fieldId = null;
        resFieldName = null;
      }
    }

    // Venta de grano con comprador y sin lote ("vendí 50 tn de soja a Cargill"):
    // el lote es dato OPCIONAL, y el income_flow que preguntaba "¿en qué lote?"
    // se tragaba el mensaje siguiente ("retiré 5 tn…" → lote «retiré…») y
    // perdía el comprador (P1-7, QA sep 2026). Se deduce del único lote con
    // campaña reciente de ese cultivo; si no es único, queda a nivel campo.
    let grainSaleNoPlot = false;
    if (!plotId && !explicitNoPlot && !resolution.notFound && data.buyer && GRAIN_SALE_CATEGORIES.has((data.category || '').toLowerCase())) {
      try {
        const { findPlotsWithCrop } = await import('../../services/expenses.js');
        const candidates = await findPlotsWithCrop(Number(userId), data.category, fieldId ?? null);
        if (candidates.length === 1) {
          plotId = candidates[0].id;
          resPlotName = candidates[0].name;
          fieldId = candidates[0].field_id;
          resFieldName = candidates[0].field_name;
          console.log(`[INTERCEPT] log_income venta de grano: lote deducido de la campaña de ${data.category} → ${resPlotName}`);
        } else {
          grainSaleNoPlot = true;
          const fieldIds = new Set(candidates.map(c => c.field_id));
          if (!fieldId && fieldIds.size === 1) {
            fieldId = candidates[0].field_id;
            resFieldName = candidates[0].field_name;
          }
          console.log(`[INTERCEPT] log_income venta de grano sin lote: ${candidates.length} campañas de ${data.category} → nivel campo`);
        }
      } catch (err) {
        console.warn('[INTERCEPT] log_income venta de grano: no pude deducir el lote:', (err as Error).message);
        grainSaleNoPlot = true;
      }
    }

    // If the referenced field/plot doesn't exist, redirect to flow for plot selection.
    // EXCEPT bulk mode (compound with 2+ writes): save without flow.
    if (resolution.notFound && !bulkMode) {
      const label = resolution.notFound.type === 'field' ? 'campo' : 'lote';
      const name = resolution.notFound.name;
      const currency = data.currency === 'USD' ? 'USD' : 'ARS';
      return {
        messages: [`\u26a0\ufe0f No encontré el ${label} *${name}*.\n\n\ud83d\udcb0 *${data.category}* \u2014 ${formatMoney(data.amount, data.currency)}\n\n\u00bfEn qu\u00e9 lote lo registramos?`],
        sideEffects: {
          offerForm: this.moneyFormOffer('log_income', data, fieldName, plotName),
          startFlow: {
            state: 'income_flow' as FlowState,
            data: {
              amount: { amount: data.amount, currency },
              category: data.category,
              description: data.description || text,
              quantity: data.quantity ?? null,
              unit: data.unit ?? null,
              unit_price: data.unit_price ?? null,
              ...(data.incomeDate ? { incomeDate: data.incomeDate } : {}),
              ...(data.buyer ? { buyer: data.buyer } : {}),
              ...(data.price_status ? { price_status: data.price_status } : {}),
            },
          },
        },
      };
    }

    // Hybrid plot assignment: try to auto-assign plot
    if (!plotId && !explicitNoPlot) {
      if (resolution.needPlotSelection && !bulkMode && !grainSaleNoPlot) {
        // 2+ plots in field → redirect to income flow at plot step
        const currency = data.currency === 'USD' ? 'USD' : 'ARS';
        return {
          messages: [`${data.category ? `\ud83d\udcb0 *${data.category}* \u2014 ${formatMoney(data.amount, data.currency)}\n\n` : `\ud83d\udcb0 ${formatMoney(data.amount, data.currency)} (sin categor\u00eda a\u00fan)\n\n`}\u00bfEn qu\u00e9 lote lo registramos?`],
          sideEffects: {
            offerForm: this.moneyFormOffer('log_income', data, fieldName, plotName),
            startFlow: {
              state: 'income_flow' as FlowState,
              data: {
                amount: { amount: data.amount, currency },
                category: data.category,
                description: data.description || text,
                quantity: data.quantity ?? null,
                unit: data.unit ?? null,
                unit_price: data.unit_price ?? null,
                ...(data.incomeDate ? { incomeDate: data.incomeDate } : {}),
              },
            },
          },
        };
      }
      if (resolution.needPlotCreation) {
        // Field exists but 0 plots → block, tell user to create a plot
        return buildNoPlotsBlockResponse('un ingreso', resFieldName ?? undefined);
      }
      if (!fieldId) {
        if (allUserPlots.length === 1) {
          const singlePlot = allUserPlots[0];
          const field = await this.service.getFieldByName(userId, singlePlot.field_name);
          if (field) {
            fieldId = field.id;
            resFieldName = field.name;
            plotId = singlePlot.id;
            resPlotName = singlePlot.name;
          }
        }
      }
    }

    // Conversational memory: inherit field/plot from recent financial message
    if (!fieldId && !plotId && !explicitNoPlot) {
      const recentCtx = await this.service.getRecentFinancialContext(userId);
      if (recentCtx && recentCtx.plotId) {
        fieldId = recentCtx.fieldId;
        resFieldName = recentCtx.fieldName;
        plotId = recentCtx.plotId;
        resPlotName = recentCtx.plotName;
      }
    }

    // No plot resolved → redirect to income flow so user picks one.
    // Bulk mode (compound with 2+ writes): save at user level without flow.
    // Venta de grano con comprador: nivel campo, sin flow (ver arriba).
    if (!plotId && !bulkMode && !grainSaleNoPlot && !explicitNoPlot) {
      const currency = data.currency === 'USD' ? 'USD' : 'ARS';
      return {
        messages: [],
        sideEffects: {
          offerForm: this.moneyFormOffer('log_income', data, fieldName, plotName),
          startFlow: {
            state: 'income_flow' as FlowState,
            data: {
              amount: { amount: data.amount, currency },
              category: data.category,
              description: data.description || text,
              quantity: data.quantity ?? null,
              unit: data.unit ?? null,
              unit_price: data.unit_price ?? null,
              ...(data.incomeDate ? { incomeDate: data.incomeDate } : {}),
              ...(data.buyer ? { buyer: data.buyer } : {}),
              ...(data.price_status ? { price_status: data.price_status } : {}),
            },
          },
        },
      };
    }

    // --- Category resolution ---
    let categoryNote: string | null = null;
    let rawIncomeCategory = (data as ParsedIncome & { category_match?: string }).category_match === 'new'
      ? data.category
      : data.category ?? null;
    let incomeCategoryIntent = (data as ParsedIncome & { category_match?: string }).category_match === 'new'
      ? 'new' as const
      : (data as ParsedIncome & { category_match?: string }).category_match === 'exact'
        ? 'exact' as const
        : 'unknown' as const;

    // When the agent claims it's a new category, first check for a similar existing one
    if (incomeCategoryIntent === 'new' && rawIncomeCategory && rawIncomeCategory.trim()
        && !(data as ParsedIncome & { categoryConfirmedNew?: boolean }).categoryConfirmedNew) {
      const similar = await this.categoryService.findSimilar(userId as number, 'income', rawIncomeCategory);
      if (similar) {
        // En un compuesto no se pregunta (invariante 7): el botón de este paso
        // lo pisaba el siguiente y el registro se perdía sin aviso.
        if (bulkMode) {
          console.log(`[INTERCEPT] compound: categoría "${rawIncomeCategory}" → parecida "${similar.name}" (ingreso)`);
          categoryNote = `📂 «${rawIncomeCategory.trim()}»: usé tu categoría parecida *${similar.name}*.`;
          rawIncomeCategory = similar.name;
          incomeCategoryIntent = 'exact';
        } else {
        // Token, nunca el payload inline (64 bytes de Telegram, y el token queda
        // atado a este usuario — AIS-1).
        const payload = callbackPayloadStore.set(encodePendingIncomePayload({ data, fieldId: fieldId ?? null, plotId: plotId ?? null }));
        return {
          messages: [],
          interactive: {
            type: 'buttons' as const,
            body: `Ya tenés una categoría parecida: *${similar.name}*.\n¿Usás esa o creás *${rawIncomeCategory.trim()}* como nueva?`,
            buttons: [
              { id: `cat_sim_use_inc_${payload}_${similar.id}`, title: `Usar ${similar.name}` },
              { id: `cat_sim_new_inc_${payload}_${encodeURIComponent(rawIncomeCategory.trim())}`, title: `Crear ${rawIncomeCategory.trim()}` },
              { id: 'cat_sim_cancel', title: 'Cancelar' },
            ],
          },
        };
        }
      }
    }

    let incomeCatMatch = await this.categoryService.match(
      userId as number, 'income', rawIncomeCategory, incomeCategoryIntent,
    );

    if (incomeCatMatch.kind === 'needs-confirmation' && bulkMode) {
      console.log(`[INTERCEPT] compound: ingreso sin categoría clara (${rawIncomeCategory ?? '-'}) → Otros`);
      incomeCatMatch = await this.categoryService.match(userId as number, 'income', 'Otros', 'new');
      categoryNote = `📂 El ingreso de ${formatMoney(Number(data.amount), data.currency)} lo guardé en *Otros*. Si era otra categoría, cambiala desde el panel.`;
    }

    if (incomeCatMatch.kind === 'needs-confirmation') {
      const payload = encodePendingIncomePayload({ data, fieldId: fieldId ?? null, plotId: plotId ?? null });
      // See expense picker comment — Telegram callback_data 64-byte limit fix.
      const { callbackPayloadStore } = await import('../../middleware/callback-payload-store.js');
      const token = callbackPayloadStore.set(payload);
      const body = `¿En qué categoría va este ingreso de ${formatMoney(Number(data.amount), data.currency)}?`;
      if (incomeCatMatch.suggestions.length > 3) {
        const rows = incomeCatMatch.suggestions.map(c => ({
          id: `cat_pick_inc_${token}_${c.id}`,
          title: c.name.slice(0, 24),
        }));
        rows.push({ id: `cat_new_inc_${token}`, title: '+ Otra' });
        return {
          messages: [],
          interactive: {
            type: 'list' as const,
            body,
            buttonText: 'Elegir categoría',
            sections: [{ title: 'Tus categorías', rows }],
          },
        };
      }
      const buttons = incomeCatMatch.suggestions.map(c => ({
        id: `cat_pick_inc_${token}_${c.id}`,
        title: c.name,
      }));
      buttons.push({ id: `cat_new_inc_${token}`, title: '+ Otra' });
      return {
        messages: [],
        interactive: {
          type: 'buttons' as const,
          body,
          buttons,
        },
      };
    }

    data.category = incomeCatMatch.category.name;
    const matchedIncomeCategoryId = incomeCatMatch.category.id;

    if (settings.confirm_before_save && !bulkMode) {
      const pendingMsg = buildPendingMessage('income', data, resFieldName, resPlotName);
      return {
        messages: [],
        interactive: {
          type: 'buttons' as const,
          body: pendingMsg,
          buttons: [
            { id: 'confirm_pending', title: 'Confirmar' },
            { id: 'cancel_pending', title: 'Cancelar' },
          ],
        },
        sideEffects: {
          setPending: { type: 'income', data, fieldId, fieldName: resFieldName, plotId, plotName: resPlotName, timestamp: Date.now() },
        },
      };
    }

    const savedIncome = await this.service.saveIncome(userId, data, fieldId, plotId);
    this.categoryService.bump(matchedIncomeCategoryId).catch(() => {});
    const messages = [await buildIncomeConfirmation(data, resFieldName, resPlotName)];
    if (categoryNote) messages.push(categoryNote);
    if (grainSaleNoPlot) messages.push('💡 Sin lote asignado (hay más de una campaña de ese cultivo). Si es de un lote, nombralo: _"vendí … del Norte"_.');
    const byCur = await this.service.getMonthlyResultByCurrency(userId);
    if (Object.values(byCur).some(v => v.gastos > 0)) {
      messages.push(formatResultByCurrency(byCur, 'Resultado del mes hasta ahora'));
    }

    // Grain sale → suggest stock deduction
    const GRAIN_CATEGORIES = new Set(['soja', 'maíz', 'trigo', 'girasol', 'sorgo', 'cebada']);
    const category = (data.category || '').toLowerCase();
    // Venta con comprador → la venta descuenta del saldo entregado a ese acopio
    // (migración 120). Con comprador NO se ofrece descontar del stock propio:
    // el grano ya estaba en el acopio, no en el silo.
    if (GRAIN_CATEGORIES.has(category) && data.buyer) {
      const line = await grainBalanceLine(userId, data);
      if (line) messages.push(line);
      return { messages, suggestionKey: 'income_saved' };
    }
    if (GRAIN_CATEGORIES.has(category) && data.quantity && data.unit && fieldId) {
      try {
        const { FeatureGate } = await import('../billing/feature-gate.js');
        const fg = new FeatureGate();
        const hasStock = await fg.hasFeature(userId, 'stock');
        if (hasStock) {
          const { StockService } = await import('../stock/stock.service.js');
          const stockService = new StockService();
          // El GRANO del campo, no "Semilla soja" (STK-8).
          const stockItem = await findGrainStockItem(stockService, userId, data.category, fieldId);
          if (stockItem && stockItem.current_quantity > 0) {
            const qty = data.quantity;
            const unit = data.unit;
            messages.push(`\n📦 Tenés *${stockItem.current_quantity}${stockItem.unit}* de *${stockItem.name}* en stock.\n¿Descontar *${qty}${unit}*?`);
            return {
              messages,
              interactive: {
                type: 'buttons',
                body: `Descontar ${qty}${unit} de ${data.category} del stock?`,
                buttons: [
                  { id: `stock_grain_sale_yes_${savedIncome?.id || 0}`, title: 'Sí, descontar' },
                  { id: `stock_grain_sale_no_${savedIncome?.id || 0}`, title: 'No' },
                ],
              },
              sideEffects: {
                setPendingStockDeduction: {
                  type: 'grain_sale',
                  incomeId: savedIncome?.id ?? null,
                  stockItemId: stockItem.id,
                  product: stockItem.name,
                  totalQuantity: qty,
                  unit,
                  fieldId,
                  warehouseName: stockItem.warehouse_name || 'Principal',
                  currentStock: stockItem.current_quantity,
                },
              },
              suggestionKey: 'income_saved',
            };
          }
        }
      } catch (stockErr) { console.error('[financial] Stock deduction suggestion failed:', stockErr); logError('financial', 'STOCK_DEDUCTION_SUGGEST', stockErr as Error, { userId }); }
    }

    const incomeBulkPlotHint = bulkMode && !plotId && fieldId
      ? { savedFinanceWithoutPlot: { kind: 'income' as const, id: savedIncome.id as number, fieldId } }
      : {};
    return { messages, suggestionKey: 'income_saved', ...incomeBulkPlotHint };
  }

  // --- Confirm pending ---

  async handleConfirm(
    userId: UserId,
    pending: PendingTransaction,
    settings: UserSettings,
    user: User
  ): Promise<HandlerResponse> {
    // La tarjeta "¿Confirmo?" pudo quedar abierta desde antes de que el dueño
    // quitara a este usuario del campo: se revalida el acceso AL CONFIRMAR, no
    // solo al armar la tarjeta (auditoría oct 2026, CAM-3 / AIS-7).
    const foreign = await findInaccessibleLocation(userId as number, { fieldId: pending.fieldId, plotId: pending.plotId });
    if (foreign) {
      console.log(`[INTERCEPT] handleConfirm: user=${userId} ya no tiene acceso al ${foreign} (field=${pending.fieldId} plot=${pending.plotId}) — no se guarda`);
      return { messages: [`⚠️ Ya no tenés acceso a ese ${foreign}, así que no guardé el ${pending.type === 'income' ? 'ingreso' : 'gasto'}.`] };
    }
    if (pending.type === 'income') {
      const incomeData = pending.data as ParsedIncome;
      const savedIncome = await this.service.saveIncome(userId, incomeData, pending.fieldId, pending.plotId);
      const messages = [await buildIncomeConfirmation(incomeData, pending.fieldName, pending.plotName)];
      // El ingreso YA está guardado: un error en el resumen no puede propagarse
      // (el llamador lo daría por no guardado y se cargaría dos veces).
      try {
        const byCur = await this.service.getMonthlyResultByCurrency(userId);
        if (Object.values(byCur).some(v => v.gastos > 0)) {
          messages.push(formatResultByCurrency(byCur, 'Resultado del mes hasta ahora'));
        }
      } catch (err) { logError('financial', 'POST_SAVE_RESULT', err as Error, { userId }); }

      // Grain sale → suggest stock deduction (mirror of the handleIncome path so the
      // prompt also surfaces when the income goes through pending→confirm).
      const GRAIN_CATEGORIES = new Set(['soja', 'maíz', 'trigo', 'girasol', 'sorgo', 'cebada']);
      const category = (incomeData.category || '').toLowerCase();
      // Con comprador, la venta descuenta del saldo del acopio (migración 120).
      if (GRAIN_CATEGORIES.has(category) && incomeData.buyer) {
        const line = await grainBalanceLine(userId, incomeData).catch((err: unknown) => {
          logError('financial', 'POST_SAVE_BALANCE', err as Error, { userId });
          return null;
        });
        if (line) messages.push(line);
        return { messages, suggestionKey: 'income_saved' };
      }
      if (GRAIN_CATEGORIES.has(category) && incomeData.quantity && incomeData.unit && pending.fieldId) {
        try {
          const { FeatureGate } = await import('../billing/feature-gate.js');
          const fg = new FeatureGate();
          if (await fg.hasFeature(userId, 'stock')) {
            const { StockService } = await import('../stock/stock.service.js');
            const stockService = new StockService();
            const stockItem = await findGrainStockItem(stockService, userId, incomeData.category, pending.fieldId);
            if (stockItem && stockItem.current_quantity > 0) {
              const qty = incomeData.quantity;
              const unit = incomeData.unit;
              messages.push(`\n📦 Tenés *${stockItem.current_quantity}${stockItem.unit}* de *${stockItem.name}* en stock.\n¿Descontar *${qty}${unit}*?`);
              return {
                messages,
                interactive: {
                  type: 'buttons',
                  body: `Descontar ${qty}${unit} de ${incomeData.category} del stock?`,
                  buttons: [
                    { id: `stock_grain_sale_yes_${savedIncome?.id || 0}`, title: 'Sí, descontar' },
                    { id: `stock_grain_sale_no_${savedIncome?.id || 0}`, title: 'No' },
                  ],
                },
                sideEffects: {
                  setPendingStockDeduction: {
                    type: 'grain_sale',
                    incomeId: savedIncome?.id ?? null,
                    stockItemId: stockItem.id,
                    product: stockItem.name,
                    totalQuantity: qty,
                    unit,
                    fieldId: pending.fieldId,
                    warehouseName: stockItem.warehouse_name || 'Principal',
                    currentStock: stockItem.current_quantity,
                  },
                },
              };
            }
          }
        } catch (stockErr) { console.error('[financial] Stock deduction suggestion (confirm) failed:', stockErr); logError('financial', 'STOCK_DEDUCTION_SUGGEST_CONFIRM', stockErr as Error, { userId }); }
      }

      return { messages, suggestionKey: 'income_saved' };
    } else {
      const expenseData = pending.data as ParsedExpense;
      const saved = await this.service.saveExpense(userId, expenseData, pending.fieldId, pending.plotId);
      const messages = [await buildExpenseConfirmation(expenseData, pending.fieldName, pending.plotName)];
      const payment = await paymentFollowUp(userId, saved?.id, expenseData);
      if (payment.line) messages.push(payment.line);
      if (settings.budget_alerts) {
        const alert = await this.service.checkBudgetAlert(userId, expenseData.category, user.name).catch((err: unknown) => {
          logError('financial', 'POST_SAVE_BUDGET', err as Error, { userId });
          return null;
        });
        if (alert) {
          messages.push(alert);
          const now = new Date();
          const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
          const alertType = alert.startsWith('\u{1F534}') ? 'budget_100' : 'budget_80';
          recordAlert(userId, alertType, alert, {
            dedupKey: `${expenseData.category}_${monthKey}`,
            payload: { category: expenseData.category },
          }).catch(() => {});
        }
      }

      // Suggest stock entry for insumo expenses
      if (expenseData.expenseType === 'insumo' && expenseData.product && expenseData.quantity && expenseData.unit && pending.fieldId && !(expenseData as { stockLoaded?: boolean }).stockLoaded) {
        try {
          const { StockPurchaseService } = await import('../stock/stock-purchase.service.js');
          const purchaseService = new StockPurchaseService();
          const suggestion = await purchaseService.suggestStockEntry(
            userId, saved.id, expenseData.product, expenseData.quantity, expenseData.unit, pending.fieldId,
          );
          if (suggestion) {
            messages.push(
              `\n📦 ¿Querés cargar *${expenseData.quantity} ${expenseData.unit} de ${suggestion.product}* al stock del Depósito ${suggestion.warehouseName}?`
            );
            return {
              messages,
              interactive: {
                type: 'buttons' as const,
                body: messages.join('\n'),
                buttons: [
                  { id: `stock_entry_yes_${saved.id}`, title: 'Sí, cargar' },
                  { id: `stock_entry_no_${saved.id}`, title: 'No' },
                ],
              },
              sideEffects: {
                setPendingStockEntry: suggestion,
              },
            };
          }
        } catch (stockErr) {
          console.error('[financial] Stock suggestion failed in handleConfirm:', stockErr);
          logError('financial', 'STOCK_SUGGEST_CONFIRM', stockErr as Error, { userId });
        }
      }

      if (payment.ask) return { messages, interactive: payment.ask };
      return { messages, suggestionKey: 'expense_saved' };
    }
  }

  /** Si hay compras a pagar, el reporte lo dice en una línea (lo comprado ≠ lo pagado). */
  private async appendPayables(response: HandlerResponse, userId: UserId): Promise<HandlerResponse> {
    try {
      const totals = await payablesTotals(userId);
      if (totals.length === 0 || response.messages.length === 0) return response;
      const n = totals.reduce((a, t) => a + t.count, 0);
      const line = `\n\n💳 _Los gastos de arriba son lo comprado. De eso tenés pendiente de pago ${totals.map(t => formatMoney(t.total, t.currency)).join(' + ')} (${n} compra${n === 1 ? '' : 's'}): escribí *mis deudas*._`;
      const messages = [...response.messages];
      messages[messages.length - 1] += line;
      return { ...response, messages };
    } catch { return response; }
  }

  // --- Command handlers ---

  async handleCommand(cmd: ParsedCommand, userId: UserId, user: User, settings: UserSettings): Promise<HandlerResponse> {
    switch (cmd.command) {
      // --- Compras a pagar ---
      case 'list_payables': {
        const debts = await listPayables(userId);
        if (debts.length === 0) {
          return { messages: ['✅ No tenés compras pendientes de pago.\n_Cuando compres a crédito, decímelo ("compré urea a crédito") y la llevo acá._'] };
        }
        const totals = (await payablesTotals(userId)).map(t => formatMoney(t.total, t.currency)).join(' + ');
        const lines = debts.slice(0, 15).map((d, i) => `${i + 1}. ${describePayable(d)}`);
        if (debts.length > 15) lines.push(`…y ${debts.length - 15} más`);
        const { callbackPayloadStore } = await import('../../middleware/callback-payload-store.js');
        const rows = debts.slice(0, 10).map(d => ({
          id: `${DEBT_PREFIX}${callbackPayloadStore.set(JSON.stringify({ expenseId: d.id }))}`,
          title: `${d.product || d.category}`.slice(0, 24),
          description: `Debés ${formatMoney(d.outstanding, d.currency)}`.slice(0, 72),
        }));
        return {
          messages: [],
          interactive: {
            type: 'list' as const,
            body: `💳 *Compras a pagar* — ${totals}\n\n${lines.join('\n')}\n\nPara registrar un pago, elegí la compra.`,
            buttonText: 'Registrar pago',
            sections: [{ title: 'Compras a pagar', rows }],
          },
        };
      }
      case 'register_payment': {
        const expenseId = Number(cmd.expenseId);
        const amount = Number(cmd.amount ?? cmd.unit_price ?? 0);
        const r = await addPayment(userId, expenseId, amount);
        if (!r.ok) {
          if (r.reason === 'too_much') {
            const ask = `⚠️ Eso es más de lo que debés: el saldo es *${formatMoney(r.outstanding ?? 0, r.currency)}*. ¿Cuánto pagaste?`;
            return { messages: [ask], sideEffects: { setPendingActivity: { command: 'register_payment', data: { command: 'register_payment', expenseId }, missing: ['amount'], askPrompt: ask } } };
          }
          return { messages: [r.reason === 'not_found' ? 'No encontré esa compra. Escribí *mis deudas* para ver las que tenés.' : 'Necesito cuánto pagaste (ej: "300 mil").'] };
        }
        return {
          messages: [r.outstanding > 0
            ? `💵 Pago registrado: *${formatMoney(amount, r.currency)}* de ${r.category}.\nQueda un saldo de *${formatMoney(r.outstanding, r.currency)}*.`
            : `💵 Pago registrado: *${formatMoney(amount, r.currency)}* de ${r.category}. ✅ Esa compra quedó paga.`],
        };
      }

      // --- Unified financial report (agent tool_use) ---
      case 'financial_report': {
        return this.appendPayables(await this.handleFinancialReport(cmd, userId), userId);
      }

      // --- Edit last expense: full editor (amount, category, date, lot/field) ---
      case 'edit_last_expense': {
        const categoryFilter = cmd.categoryFilter as string | null;
        const newAmount = cmd.newAmount as number | null;
        const newCategoryRaw = cmd.newCategory as string | null;
        const newDate = cmd.newDate as string | null;
        const newPlotName = cmd.newPlotName as string | null;
        const newFieldName = cmd.newFieldName as string | null;
        const clearLot = !!cmd.clearLot;

        // FIN-19: "el ingreso eran 3000 dólares" llegaba como gasto con filtro
        // "ingreso" y respondía "no encontré un gasto de tipo ingreso".
        if (categoryFilter && /^ingresos?$/i.test(categoryFilter.trim())) {
          console.log('[INTERCEPT] edit_last_expense con filtro "ingreso" → edit_last_income');
          return this.handleCommand({ ...cmd, command: 'edit_last_income', categoryFilter: null } as ParsedCommand, userId, user, settings);
        }
        // FIN-19: "era en dólares" solo es una corrección válida (la moneda se
        // detectaba DESPUÉS de este chequeo y se preguntaba "¿qué corregimos?").
        const { detectCurrencyTerm: detectCurExp } = await import('../../utils/lexicon.js');
        const earlyCurrency = detectCurExp((cmd.originalText as string) || '');

        // At least one editable field required
        if (newAmount == null && !newCategoryRaw && !newDate && !newPlotName && !clearLot && !newFieldName && !earlyCurrency) {
          return { messages: ['¿Qué corregimos del gasto? Decime el nuevo monto, categoría, lote o fecha. Ej:\n✏️ *no eran 30 mil eran 50 mil*\n✏️ *el último era de febrero*\n✏️ *el gasoil al lote norte*'] };
        }

        const last = await this.service.findLastExpenseByCategory(userId, categoryFilter);
        if (!last) {
          const filterDesc = categoryFilter ? ` de tipo *${categoryFilter}*` : '';
          return { messages: [`No encontré un gasto reciente${filterDesc} para editar.`] };
        }

        // Resolve plot/field changes
        let newPlotId: number | null | undefined = undefined;
        let newFieldId: number | null | undefined = undefined;
        let newPlotLabel: string | null = null;
        if (clearLot) {
          newPlotId = null;
          newFieldId = last.field_id;
          newPlotLabel = '(sin lote)';
        } else if (newPlotName) {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, newFieldName, newPlotName);
          if (!resolved.plotId) {
            return { messages: [`No encontré el lote *${newPlotName}*. Revisá el nombre o escribí *mis lotes*.`] };
          }
          newPlotId = resolved.plotId;
          newFieldId = resolved.fieldId;
          newPlotLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);
        }

        // Canonicalize category if changing
        let newCategory: string | null = null;
        if (newCategoryRaw) {
          const { detectarCategoria } = await import('../../utils/parser.js');
          newCategory = detectarCategoria(newCategoryRaw) || newCategoryRaw;
        }

        const { inheritAmountScale: inheritScaleExp } = await import('../../middleware/conversation-engine.js');
        // Corrección de MONEDA ("en realidad era en dólares" / "son 450 USD"):
        // antes era un no-op que confirmaba éxito sin tocar nada (test fuerte
        // Ago 2026). Si el texto trae un término de moneda distinto al del
        // registro, se corrige la moneda.
        const { detectCurrencyTerm, normLex } = await import('../../utils/lexicon.js');
        const correctedCurrency = detectCurrencyTerm((cmd.originalText as string) || '');
        const newCurrency = correctedCurrency && correctedCurrency !== last.currency ? correctedCurrency : null;
        const scaledNewAmount = newAmount != null ? inheritScaleExp(newAmount, Number(last.amount) || null, cmd.originalText as string | null, newCurrency ?? ((last.currency as string | null) ?? null)) : newAmount;
        await this.service.editLastExpenseFull(userId, {
          newAmount: scaledNewAmount,
          newCurrency,
          newCategory,
          newDate,
          newFieldId,
          newPlotId,
        }, categoryFilter);

        // Build a focused message showing what changed
        const { formatMoney } = await import('../../utils/format-money.js');
        const parts: string[] = [];
        const finalCurrency = newCurrency || last.currency || 'ARS';
        if (scaledNewAmount != null) parts.push(`💵 ${formatMoney(Number(last.amount), last.currency || 'ARS')} → ${formatMoney(scaledNewAmount, finalCurrency)}`);
        else if (newCurrency) parts.push(`💱 Moneda: ${last.currency || 'ARS'} → *${newCurrency}*`);
        if (newCategory && normLex(String(newCategory)) !== normLex(String(last.category ?? ''))) parts.push(`🏷️ *${last.category}* → *${newCategory}*`);
        if (newDate) parts.push(`📅 → ${newDate}`);
        if (newPlotLabel) {
          const oldLabel = last.plot_name ? formatPlotLocation(last.field_name, last.plot_name) : (last.field_name || 'sin lote');
          if (oldLabel !== newPlotLabel) parts.push(`📍 ${oldLabel} → *${newPlotLabel}*`);
        }
        return { messages: [`✏️ Gasto corregido (${last.category}):\n${parts.join('\n')}`] };
      }

      // --- Edit specific expense by filter ---
      case 'edit_specific_expense': {
        const filterAmount = cmd.filterAmount as number | null;
        const filterCategory = cmd.filterCategory as string | null;
        const filterDate = cmd.filterDate as string | null;
        const newAmount = cmd.newAmount as number | null;
        const newCategoryRaw = cmd.newCategory as string | null;
        const newDate = cmd.newDate as string | null;
        const newPlotName = cmd.newPlotName as string | null;
        const newFieldName = cmd.newFieldName as string | null;
        const clearLot = !!cmd.clearLot;

        if (filterAmount == null && !filterCategory && !filterDate) {
          return { messages: ['¿Cuál gasto querés editar? Decime monto, categoría o fecha. Ej:\n✏️ *cambia el de 30 mil por 50 mil*\n✏️ *editar gasto de gasoil a 40 mil*'] };
        }
        if (newAmount == null && !newCategoryRaw && !newDate && !newPlotName && !clearLot && !newFieldName) {
          return { messages: ['¿A qué lo cambio? Decime el nuevo monto, categoría, lote o fecha.'] };
        }

        let newPlotId: number | null | undefined = undefined;
        let newFieldId: number | null | undefined = undefined;
        if (clearLot) { newPlotId = null; }
        else if (newPlotName) {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, newFieldName, newPlotName);
          if (!resolved.plotId) return { messages: [`No encontré el lote *${newPlotName}*.`] };
          newPlotId = resolved.plotId;
          newFieldId = resolved.fieldId;
        }

        let newCategory: string | null = null;
        if (newCategoryRaw) {
          const { detectarCategoria } = await import('../../utils/parser.js');
          newCategory = detectarCategoria(newCategoryRaw) || newCategoryRaw;
        }

        const edited = await this.service.editSpecificExpenseFull(
          userId,
          { amount: filterAmount, category: filterCategory, date: filterDate },
          { newAmount, newCategory, newDate, newFieldId, newPlotId },
        );
        if (!edited) {
          const desc = [filterAmount && `monto ${filterAmount}`, filterCategory && `cat. ${filterCategory}`, filterDate && `fecha ${filterDate}`].filter(Boolean).join(', ');
          return { messages: [`No encontré un gasto con ${desc}.`] };
        }
        const { formatMoney } = await import('../../utils/format-money.js');
        const parts: string[] = [];
        if (newAmount != null) parts.push(`💵 → ${formatMoney(newAmount, edited.currency)}`);
        if (newCategory) parts.push(`🏷️ → *${newCategory}*`);
        if (newDate) parts.push(`📅 → ${newDate}`);
        return { messages: [`✏️ Gasto corregido (${edited.oldCategory} ${formatMoney(edited.oldAmount, edited.currency)}):\n${parts.join('\n')}`] };
      }

      // --- Delete last expense (with optional category filter) ---
      case 'delete_last_expense': {
        const categoryFilter = cmd.categoryFilter as string | null;
        // El id que se mostró en la confirmación (FIN-10): se borra ESE, con el
        // usuario en la query, aunque entre medio haya entrado otro gasto.
        const targetId = Number((cmd as Record<string, unknown>)._targetExpenseId) || null;
        const targeted = targetId
          ? (await pool.query(`SELECT * FROM expenses WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`, [targetId, userId])).rows[0] ?? null
          : null;
        const last = categoryFilter
          ? (targeted ?? await this.service.findLastExpenseByCategory(userId, categoryFilter))
          : await (async () => {
              const deleted = await this.service.deleteLastExpense(userId);
              return deleted ? { deleted: true, category: deleted.category, amount: deleted.amount } : null;
            })();
        if (categoryFilter) {
          const row = last as any;
          if (!row) return { messages: [`No encontré un gasto de tipo *${categoryFilter}* para borrar.`] };
          await this.service.deleteExpense(row.id);
          const { formatMoney } = await import('../../utils/format-money.js');
          return { messages: [`🗑️ Gasto eliminado: ${row.category} ${formatMoney(Number(row.amount), row.currency || 'ARS')}`] };
        }
        if (!last) return { messages: ['No hay gastos para borrar.'] };
        const r = last as { category: string; amount: number; currency: string };
        const { formatMoney } = await import('../../utils/format-money.js');
        return { messages: [`🗑️ Gasto eliminado: ${r.category} ${formatMoney(r.amount, r.currency)}`] };
      }

      // --- Delete specific expense by filter ---
      case 'delete_specific_expense': {
        const filterAmount = cmd.filterAmount as number | null;
        const filterCategory = cmd.filterCategory as string | null;
        const filterDate = cmd.filterDate as string | null;
        if (filterAmount == null && !filterCategory && !filterDate) {
          return { messages: ['¿Cuál gasto querés borrar? Decime monto, categoría o fecha. Ej:\n🗑️ *borra el de 30 mil*\n🗑️ *elimina el gasto de gasoil*'] };
        }
        const deleted = await this.service.deleteSpecificExpenseByCriteria(userId, {
          amount: filterAmount, category: filterCategory, date: filterDate,
        });
        if (!deleted) {
          const desc = [filterAmount != null && `monto ${filterAmount}`, filterCategory && `cat. ${filterCategory}`, filterDate && `fecha ${filterDate}`].filter(Boolean).join(', ');
          return { messages: [`No encontré un gasto con ${desc}.`] };
        }
        const { formatMoney } = await import('../../utils/format-money.js');
        return { messages: [`🗑️ Gasto eliminado: ${deleted.category} ${formatMoney(deleted.amount, deleted.currency)}`] };
      }

      // --- Edit last income (full editor) ---
      case 'edit_last_income': {
        const incomeCategoryFilter = cmd.categoryFilter as string | null;
        const newAmount = cmd.newAmount as number | null;
        const newCategoryRaw = cmd.newCategory as string | null;
        const newDate = cmd.newDate as string | null;
        const newPlotName = cmd.newPlotName as string | null;
        const newFieldName = cmd.newFieldName as string | null;
        const clearLot = !!cmd.clearLot;
        const newUnitPrice = (cmd.newUnitPrice as number | null) ?? null;
        const priceStatus = (cmd.priceStatus as string | null) ?? null;
        // FIN-19: la moneda de un ingreso también se corrige ("era en dólares").
        const { detectCurrencyTerm: detectCurInc } = await import('../../utils/lexicon.js');
        const incCurrencyTerm = detectCurInc((cmd.originalText as string) || '');
        if (newAmount == null && !newCategoryRaw && !newDate && !newPlotName && !clearLot && !newFieldName && newUnitPrice == null && !priceStatus && !incCurrencyTerm) {
          return { messages: ['¿Qué corregimos del ingreso? Decime el nuevo monto, categoría, lote o fecha.'] };
        }
        // Referent given ("el de soja") but no matching income → say so instead of
        // silently editing an unrelated income (P1: wrong-row correction).
        if (incomeCategoryFilter) {
          const match = await this.service.findLastIncomeByCategory(userId, incomeCategoryFilter);
          if (!match) {
            return { messages: [`No encontré un ingreso reciente de tipo *${incomeCategoryFilter}* para editar.`] };
          }
        }
        let newPlotId: number | null | undefined = undefined;
        let newFieldId: number | null | undefined = undefined;
        if (clearLot) { newPlotId = null; }
        else if (newPlotName) {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, newFieldName, newPlotName);
          if (!resolved.plotId) return { messages: [`No encontré el lote *${newPlotName}*.`] };
          newPlotId = resolved.plotId;
          newFieldId = resolved.fieldId;
        }
        let newCategory: string | null = null;
        if (newCategoryRaw) {
          const { detectarCategoriaIngreso } = await import('../../utils/parser.js');
          newCategory = detectarCategoriaIngreso(newCategoryRaw) || newCategoryRaw;
        }
        const { inheritAmountScale: inheritScaleInc } = await import('../../middleware/conversation-engine.js');
        let scaledIncAmount = newAmount;
        if (newAmount != null) {
          try {
            const prevInc = await this.service.findLastIncomeByCategory(userId, incomeCategoryFilter);
            scaledIncAmount = inheritScaleInc(newAmount, prevInc ? Number(prevInc.amount) || null : null, cmd.originalText as string | null, (prevInc?.currency as string | null) ?? null);
          } catch { /* best-effort */ }
        }
        const prevForCurrency = await this.service.findLastIncomeByCategory(userId, incomeCategoryFilter);
        const newIncCurrency = incCurrencyTerm && incCurrencyTerm !== (prevForCurrency?.currency || 'ARS') ? incCurrencyTerm : null;
        const edited = await this.service.editLastIncomeFull(userId, { newAmount: scaledIncAmount, newCategory, newDate, newFieldId, newPlotId, newUnitPrice, priceStatus, newCurrency: newIncCurrency }, incomeCategoryFilter);
        if (!edited) return { messages: ['No hay ingresos para editar.'] };
        const { formatMoney } = await import('../../utils/format-money.js');
        const parts: string[] = [];
        if (newUnitPrice != null) parts.push(`🏷️ Precio fijado: ${formatMoney(newUnitPrice, edited.currency)} por unidad`);
        const shownAmount = scaledIncAmount ?? edited.newAmount;
        if (shownAmount != null) parts.push(`💵 ${formatMoney(edited.oldAmount, edited.oldCurrency)} → ${formatMoney(shownAmount, edited.currency)}`);
        else if (newIncCurrency) parts.push(`💱 Moneda: ${edited.oldCurrency} → *${newIncCurrency}*`);
        if (newCategory) parts.push(`🏷️ → *${newCategory}*`);
        if (newDate) parts.push(`📅 → ${newDate}`);
        return { messages: [`✏️ Ingreso corregido (${edited.category}):\n${parts.join('\n')}`] };
      }

      // --- Edit specific income by filter ---
      case 'edit_specific_income': {
        const filterAmount = cmd.filterAmount as number | null;
        const filterCategory = cmd.filterCategory as string | null;
        const filterDate = cmd.filterDate as string | null;
        const newAmount = cmd.newAmount as number | null;
        const newCategoryRaw = cmd.newCategory as string | null;
        const newDate = cmd.newDate as string | null;
        const newPlotName = cmd.newPlotName as string | null;
        const newFieldName = cmd.newFieldName as string | null;
        const clearLot = !!cmd.clearLot;
        if (filterAmount == null && !filterCategory && !filterDate) return { messages: ['¿Cuál ingreso querés editar?'] };
        if (newAmount == null && !newCategoryRaw && !newDate && !newPlotName && !clearLot && !newFieldName) return { messages: ['¿A qué lo cambio?'] };
        let newPlotId: number | null | undefined = undefined;
        let newFieldId: number | null | undefined = undefined;
        if (clearLot) { newPlotId = null; }
        else if (newPlotName) {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, newFieldName, newPlotName);
          if (!resolved.plotId) return { messages: [`No encontré el lote *${newPlotName}*.`] };
          newPlotId = resolved.plotId;
          newFieldId = resolved.fieldId;
        }
        let newCategory: string | null = null;
        if (newCategoryRaw) {
          const { detectarCategoriaIngreso } = await import('../../utils/parser.js');
          newCategory = detectarCategoriaIngreso(newCategoryRaw) || newCategoryRaw;
        }
        const edited = await this.service.editSpecificIncomeFull(
          userId,
          { amount: filterAmount, category: filterCategory, date: filterDate },
          { newAmount, newCategory, newDate, newFieldId, newPlotId },
        );
        if (!edited) return { messages: ['No encontré un ingreso con esos criterios.'] };
        const { formatMoney } = await import('../../utils/format-money.js');
        const parts: string[] = [];
        if (newAmount != null) parts.push(`💵 → ${formatMoney(newAmount, edited.currency)}`);
        if (newCategory) parts.push(`🏷️ → *${newCategory}*`);
        if (newDate) parts.push(`📅 → ${newDate}`);
        return { messages: [`✏️ Ingreso corregido (${edited.oldCategory} ${formatMoney(edited.oldAmount, edited.currency)}):\n${parts.join('\n')}`] };
      }

      // --- Delete specific income by filter ---
      case 'delete_specific_income': {
        const filterAmount = cmd.filterAmount as number | null;
        const filterCategory = cmd.filterCategory as string | null;
        const filterDate = cmd.filterDate as string | null;
        if (filterAmount == null && !filterCategory && !filterDate) {
          return { messages: ['¿Cuál ingreso querés borrar? Decime monto, categoría o fecha.'] };
        }
        const deleted = await this.service.deleteSpecificIncomeByCriteria(userId, {
          amount: filterAmount, category: filterCategory, date: filterDate,
        });
        if (!deleted) return { messages: ['No encontré un ingreso con esos criterios.'] };
        const { formatMoney } = await import('../../utils/format-money.js');
        return { messages: [`🗑️ Ingreso eliminado: ${deleted.category} ${formatMoney(deleted.amount, deleted.currency)}`] };
      }

      // --- Result / Rentability ---
      case 'monthly_result': {
        const byCur = await this.service.getMonthlyResultByCurrency(userId);
        if (Object.values(byCur).every(v => v.ingresos === 0 && v.gastos === 0)) {
          return { messages: ['No hay movimientos este mes.'], suggestionKey: 'report_shown' };
        }
        return { messages: [formatResultByCurrency(byCur, `📊 Resultado financiero (${currentMonthLabel()})`)], suggestionKey: 'report_shown' };
      }

      case 'field_result': {
        // If user said "resultado lote X", compute lote-level result
        if (cmd.entityKeyword === 'lote') {
          const plotResult = await this.service.getPlotResult(userId, cmd.fieldName as string);
          if (!plotResult) {
            return { messages: [`No encontré el lote *${cmd.fieldName}*.`], suggestionKey: 'report_shown' };
          }
          if (plotResult.ingresos === 0 && plotResult.gastos === 0) {
            return { messages: [`No hay movimientos para lote *${plotResult.plotName}* este mes.`], suggestionKey: 'report_shown' };
          }
          return { messages: [formatResultByCurrency(plotResult.byCurrency, `📊 Resultado financiero — lote ${plotResult.plotName} (${plotResult.fieldName}, ${currentMonthLabel()})`)], suggestionKey: 'report_shown' };
        }
        const fieldResult = await this.service.getFieldResult(userId, cmd.fieldName as string);
        if (fieldResult.ingresos === 0 && fieldResult.gastos === 0) {
          return { messages: [`No hay movimientos para ${cmd.fieldName} este mes.`], suggestionKey: 'report_shown' };
        }
        return { messages: [formatResultByCurrency(fieldResult.byCurrency, `📊 Resultado financiero — ${cmd.fieldName} (${currentMonthLabel()})`)], suggestionKey: 'report_shown' };
      }

      // --- Compare months ---
      case 'compare_months': {
        const now = new Date();
        const year = now.getFullYear();
        const [gastos1, gastos2] = await Promise.all([
          this.service.getMonthlyReportForMonth(userId, cmd.mes1 as number, year),
          this.service.getMonthlyReportForMonth(userId, cmd.mes2 as number, year),
        ]);
        // Sum per category across currencies (the % trend is relative, so this
        // is fine) but keep absolute totals split per currency for display.
        const sumByCat = (rows: Array<CategoryTotal & { currency?: string }>) => {
          const m: Record<string, number> = {};
          for (const r of rows) m[r.category] = (m[r.category] || 0) + Number(r.total);
          return m;
        };
        const sumByCurrency = (rows: Array<CategoryTotal & { currency?: string }>) => {
          const m: Record<string, number> = {};
          for (const r of rows) { const c = r.currency || 'ARS'; m[c] = (m[c] || 0) + Number(r.total); }
          return m;
        };
        const map1 = sumByCat(gastos1);
        const map2 = sumByCat(gastos2);
        const allCats = [...new Set([...Object.keys(map1), ...Object.keys(map2)])];

        if (allCats.length === 0) {
          return { messages: [`No hay datos para comparar ${cmd.mes1Name} con ${cmd.mes2Name}.`] };
        }

        let total1 = 0, total2 = 0;
        const mes1Name = cmd.mes1Name as string;
        const mes2Name = cmd.mes2Name as string;
        let msg = `📊 Comparación financiera — ${mes1Name.charAt(0).toUpperCase() + mes1Name.slice(1)} vs ${mes2Name.charAt(0).toUpperCase() + mes2Name.slice(1)} (${year})\n\n`;
        for (const cat of allCats) {
          const v1 = map1[cat] || 0;
          const v2 = map2[cat] || 0;
          total1 += v1;
          total2 += v2;
          if (v2 > 0) {
            const pct = Math.round(((v1 - v2) / v2) * 100);
            const sign = pct >= 0 ? '+' : '';
            msg += `${cat}: ${sign}${pct}%\n`;
          } else if (v1 > 0) {
            msg += `${cat}: nuevo\n`;
          }
        }
        if (total2 > 0) {
          const totalPct = Math.round(((total1 - total2) / total2) * 100);
          const totalSign = totalPct >= 0 ? '+' : '';
          msg += `\nTotal: ${totalSign}${totalPct}%`;
        }
        const moneyList = (m: Record<string, number>) =>
          Object.entries(m).filter(([, v]) => v !== 0).map(([c, v]) => formatMoney(v, c)).join(' + ') || formatMoney(0, 'ARS');
        msg += `\n\n${mes1Name}: ${moneyList(sumByCurrency(gastos1))}`;
        msg += `\n${mes2Name}: ${moneyList(sumByCurrency(gastos2))}`;
        return { messages: [msg], suggestionKey: 'report_shown' };
      }

      // --- Weekly report ---
      case 'weekly_report': {
        const rows = await this.service.getWeeklyReport(userId);
        if (rows.length === 0) {
          return { messages: ['No hay gastos registrados esta semana.'], suggestionKey: 'report_shown' };
        }
        const { lines, totalsByCurrency } = formatReportRows(rows);
        return { messages: [`📊 *Resumen financiero* (${currentWeekLabel()})\n\n${lines}\n${formatTotalsLine('Total', totalsByCurrency)}\n\n_Pedí "resumen mes" para ver el mes completo._`], suggestionKey: 'report_shown' };
      }

      // --- Monthly report ---
      case 'monthly_report': {
        const rows = await this.service.getMonthlyReport(userId);
        const pnl = await this.service.getMonthlyResultByCurrency(userId);

        const hasAny = rows.length > 0
          || Object.values(pnl).some(v => v.ingresos > 0 || v.gastos > 0);
        if (!hasAny) {
          return { messages: [`No hay movimientos este mes.`], suggestionKey: 'report_shown' };
        }

        // ── Header: P&L summary per currency ──
        let msg = `📊 *Movimientos del mes* (${currentMonthLabel()})\n`;
        for (const [cur, v] of Object.entries(pnl)) {
          if (v.ingresos === 0 && v.gastos === 0) continue;
          const symbol = cur === 'ARS' ? '$' : `${cur} `;
          const result = v.ingresos - v.gastos;
          msg += `\n💰 Ingresos: ${symbol}${v.ingresos.toLocaleString('es-AR')}`;
          msg += `\n💸 Gastos:   ${symbol}${v.gastos.toLocaleString('es-AR')}`;
          msg += `\n${result >= 0 ? '📈' : '📉'} Resultado: ${result < 0 ? '-' : ''}${symbol}${Math.abs(result).toLocaleString('es-AR')}`;
          if (Object.keys(pnl).filter(k => pnl[k].ingresos > 0 || pnl[k].gastos > 0).length > 1) {
            msg += ` (${cur})`;
          }
          msg += '\n';
        }

        // ── Categorías de gastos ──
        if (rows.length > 0) {
          const { lines, totalsByCurrency } = formatReportRows(rows);
          msg += `\n*Por categoría (gastos):*\n${lines}\n${formatTotalsLine('Total', totalsByCurrency)}`;
        }

        // ── Per-plot breakdown (one line per plot, per currency) ──
        const plotRows = await this.service.getMonthlyReportByPlot(userId);
        if (plotRows.length > 0) {
          msg += '\n\n📍 *Por lote:*';
          // Group the (plot, currency) rows back under each plot so a lote with
          // both ARS and USD movements shows one line per currency.
          const byPlot = new Map<string, { plot_name: string; field_name: string; rows: typeof plotRows }>();
          for (const pr of plotRows) {
            const key = `${pr.field_name}|${pr.plot_name}`;
            if (!byPlot.has(key)) byPlot.set(key, { plot_name: pr.plot_name, field_name: pr.field_name, rows: [] });
            byPlot.get(key)!.rows.push(pr);
          }
          for (const { plot_name, field_name, rows: prRows } of byPlot.values()) {
            const parts = prRows.map((pr) => {
              const resultado = pr.income_total - pr.expense_total;
              let s = `gastos ${formatMoney(pr.expense_total, pr.currency)}`;
              if (pr.income_total > 0) s += `, ingresos ${formatMoney(pr.income_total, pr.currency)}`;
              if (pr.income_total > 0 || pr.expense_total > 0) s += ` → ${formatMoney(resultado, pr.currency)}`;
              return s;
            });
            msg += `\n• ${plot_name} (${field_name}): ${parts.join(' | ')}`;
          }
        }

        return { messages: [msg], suggestionKey: 'report_shown' };
      }

      // --- Plot report ---
      case 'plot_report': {
        const report = await this.service.getPlotReport(userId, cmd.plotName as string);
        if (!report) {
          const allPlots = await this.service.findAllUserPlots(userId);
          if (allPlots.length === 0) {
            return { messages: [`No encontré el lote *${cmd.plotName}*.\nNo tenés lotes registrados.`] };
          }
          let msg = `No encontré el lote *${cmd.plotName}*.\n\nTus lotes son:\n`;
          for (const p of allPlots) msg += `• ${p.name} (campo ${p.field_name})\n`;
          return { messages: [msg.trimEnd()] };
        }
        if (report.rows.length === 0 && report.incomeTotal === 0) {
          return { messages: [`No hay movimientos para lote *${report.plotName}* (${currentMonthLabel()}).\n\n_Para ver actividades agronómicas: "qué pasó en el lote ${report.plotName}"_`], suggestionKey: 'report_shown' };
        }
        const { lines: plotLines, totalsByCurrency: plotExpByCur } = formatReportRows(report.rows);
        let plotMsg = `📊 *Resumen financiero — lote ${report.plotName}* (${report.fieldName}, ${currentMonthLabel()})\n`;
        if (report.rows.length > 0) plotMsg += `\n${plotLines}`;
        plotMsg += renderResultBlock(plotExpByCur, report.incomeByCurrency);
        plotMsg += `\n\n_Para actividades agronómicas: "qué pasó en el lote ${report.plotName}"_`;
        return { messages: [plotMsg], suggestionKey: 'report_shown' };
      }

      // --- Field report ---
      case 'field_report': {
        // Safety net: if entityKeyword is "lote", try plot report first
        if (cmd.entityKeyword === 'lote') {
          const plotReport = await this.service.getPlotReport(userId, cmd.fieldName as string);
          if (plotReport) {
            if (plotReport.rows.length === 0 && plotReport.incomeTotal === 0) {
              return { messages: [`No hay movimientos para lote *${plotReport.plotName}* (${currentMonthLabel()}).\n\n_Para actividades agronómicas: "qué pasó en el lote ${plotReport.plotName}"_`], suggestionKey: 'report_shown' };
            }
            const { lines: pLines, totalsByCurrency: pExpByCur } = formatReportRows(plotReport.rows);
            let pMsg = `📊 *Resumen financiero — lote ${plotReport.plotName}* (${plotReport.fieldName}, ${currentMonthLabel()})\n`;
            if (plotReport.rows.length > 0) pMsg += `\n${pLines}`;
            pMsg += renderResultBlock(pExpByCur, plotReport.incomeByCurrency);
            pMsg += `\n\n_Para actividades agronómicas: "qué pasó en el lote ${plotReport.plotName}"_`;
            return { messages: [pMsg], suggestionKey: 'report_shown' };
          }
        }
        const rows = await this.service.getFieldReport(userId, cmd.fieldName as string);
        if (rows.length === 0) {
          return { messages: [`No hay gastos registrados para ${cmd.fieldName} (${currentMonthLabel()}).\n\n_Para reporte agronómico: "reporte campo ${cmd.fieldName}"_`], suggestionKey: 'report_shown' };
        }
        const { lines, totalsByCurrency } = formatReportRows(rows);
        return { messages: [`📊 *Resumen financiero — ${cmd.fieldName}* (${currentMonthLabel()})\n\n${lines}\n${formatTotalsLine('Total', totalsByCurrency)}\n\n_Para reporte agronómico: "reporte campo ${cmd.fieldName}"_`], suggestionKey: 'report_shown' };
      }

      // --- Date range report (flexible: field, plot, category, type filters) ---
      case 'date_range_report': {
        // Resolve dates: AI sends strings ("2026-01-01") or days (30)
        let desde: Date;
        let hasta: Date = new Date();
        hasta.setHours(23, 59, 59, 999);

        if (cmd.desde) {
          desde = new Date(cmd.desde as string);
        } else if (cmd.days) {
          desde = new Date();
          desde.setDate(desde.getDate() - (cmd.days as number));
        } else {
          // Default: current month
          desde = new Date();
          desde.setDate(1);
        }
        desde.setHours(0, 0, 0, 0);

        if (cmd.hasta) {
          hasta = new Date(cmd.hasta as string);
          hasta.setHours(23, 59, 59, 999);
        }

        const fieldName = cmd.fieldName as string | null;
        const plotName = cmd.plotName as string | null;
        const category = cmd.category as string | null;
        const reportType = (cmd.reportType as string) || 'both';
        const isAll = !!(cmd as Record<string, unknown>).isAll;

        // Detail-mode triggers: category filter set OR user asked "todos".
        // In detail-mode we list individual movements; otherwise we aggregate
        // by category (the original behavior).
        const detailMode = !!category || isAll;

        const desdeStr = desde.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
        const hastaStr = hasta.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
        const rangeLabel = isAll ? 'Todo el historial' : `${desdeStr} — ${hastaStr}`;

        const scopeParts: string[] = [];
        if (fieldName) scopeParts.push(`campo ${fieldName}`);
        if (plotName) scopeParts.push(`lote ${plotName}`);
        if (category) scopeParts.push(category.toLowerCase());
        const scopeLabel = scopeParts.length > 0 ? ` — ${scopeParts.join(', ')}` : '';

        // Sum amounts split by currency (NEVER mix ARS and USD)
        const sumByCurrency = (rows: Array<{ amount: string | number; currency: string }>) => {
          const out: Record<string, number> = {};
          for (const r of rows) {
            const c = r.currency || 'ARS';
            out[c] = (out[c] || 0) + Number(r.amount);
          }
          return out;
        };
        const fmtMoney = (n: number, cur: string) => cur === 'USD'
          ? `USD ${n.toLocaleString('es-AR')}`
          : `$${n.toLocaleString('es-AR')}`;

        const fmtDay = (d: Date | string) => formatDayShortAR(d);

        if (detailMode) {
          // Fetch individual movements
          const { getMovementsInRange } = await import('../../services/expenses.js');
          const movs = await getMovementsInRange(userId, desde, hasta, {
            fieldName, plotName, category, limit: REPORT_ROW_CAP,
            type: reportType === 'expenses' ? ('expenses' as const) : reportType === 'incomes' ? ('incomes' as const) : ('both' as const),
          });

          const hasE = movs.expenses.length > 0;
          const hasI = movs.incomes.length > 0;
          if (!hasE && !hasI) {
            return { messages: [`No hay registros${scopeLabel} (${rangeLabel}).`], suggestionKey: 'report_shown' };
          }

          let msg = `📊 *Movimientos${scopeLabel}*\n📅 ${rangeLabel}\n`;
          const LIST_CAP = 20;

          if (hasE) {
            const expTotalsByCur = sumByCurrency(movs.expenses);
            msg += `\n*Gastos* (${movs.expenses.length})\n`;
            if (movs.expenses.length <= LIST_CAP) {
              for (const r of movs.expenses) {
                const loc = [r.field_name, r.plot_name].filter(Boolean).join('/');
                const tail = loc ? ` · ${loc}` : '';
                msg += `• ${fmtDay(r.date)} — ${r.description || r.category} — ${fmtMoney(Number(r.amount), r.currency)}${tail}\n`;
              }
            } else {
              msg += `_(${movs.expenses.length} movimientos — descargá CSV para verlos todos)_\n`;
            }
            for (const [cur, total] of Object.entries(expTotalsByCur)) {
              msg += `*Total: ${fmtMoney(total, cur)}*\n`;
            }
          }

          if (hasI) {
            const incTotalsByCur = sumByCurrency(movs.incomes);
            msg += `\n*Ingresos* (${movs.incomes.length})\n`;
            if (movs.incomes.length <= LIST_CAP) {
              for (const r of movs.incomes) {
                const loc = [r.field_name, r.plot_name].filter(Boolean).join('/');
                const tail = loc ? ` · ${loc}` : '';
                msg += `• ${fmtDay(r.date)} — ${r.description || r.category} — ${fmtMoney(Number(r.amount), r.currency)}${tail}\n`;
              }
            } else {
              msg += `_(${movs.incomes.length} movimientos — descargá CSV para verlos todos)_\n`;
            }
            for (const [cur, total] of Object.entries(incTotalsByCur)) {
              msg += `*Total: ${fmtMoney(total, cur)}*\n`;
            }
          }

          // Offer CSV when listing was truncated
          const totalRows = movs.expenses.length + movs.incomes.length;
          if (totalRows > LIST_CAP) {
            return {
              messages: [msg.trim()],
              interactive: {
                type: 'buttons',
                body: '¿Querés descargar el detalle?',
                buttons: [
                  { id: 'cmd_exportar_csv', title: '📥 Exportar CSV' },
                  { id: 'back_menu', title: '📋 Menú' },
                ],
              },
              suggestionKey: 'report_shown',
            };
          }
          return { messages: [msg.trim()], suggestionKey: 'report_shown' };
        }

        // ── Aggregate mode (no category, normal date range) ──
        const results = await this.service.getDateRangeReport(userId, desde, hasta, {
          fieldName, plotName, category,
          type: reportType === 'expenses' ? ('expenses' as const) : reportType === 'incomes' ? ('incomes' as const) : ('both' as const),
        });

        const hasExpenses = results.expenses.length > 0;
        const hasIncomes = results.incomes.length > 0;
        if (!hasExpenses && !hasIncomes) {
          return { messages: [`No hay registros${scopeLabel} (${rangeLabel}).`], suggestionKey: 'report_shown' };
        }

        let msg = `📊 *Resumen financiero${scopeLabel}*\n📅 ${rangeLabel}\n`;

        if (hasExpenses) {
          msg += '\n*Gastos por categoría:*\n';
          for (const r of results.expenses) {
            const monto = Number(r.total);
            msg += `${r.category}: ${fmtMoney(monto, r.currency || 'ARS')}\n`;
          }
          const expByCur = sumByCurrency(results.expenses.map(r => ({ amount: r.total, currency: r.currency || 'ARS' })));
          for (const [cur, total] of Object.entries(expByCur)) {
            msg += `*Total gastos: ${fmtMoney(total, cur)}*\n`;
          }
        }

        if (hasIncomes) {
          msg += '\n*Ingresos por categoría:*\n';
          for (const r of results.incomes) {
            const monto = Number(r.total);
            msg += `${r.category}: ${fmtMoney(monto, r.currency || 'ARS')}\n`;
          }
          const incByCur = sumByCurrency(results.incomes.map(r => ({ amount: r.total, currency: r.currency || 'ARS' })));
          for (const [cur, total] of Object.entries(incByCur)) {
            msg += `*Total ingresos: ${fmtMoney(total, cur)}*\n`;
          }
        }

        return { messages: [msg.trim()], suggestionKey: 'report_shown' };
      }

      // --- Budget ---
      case 'set_budget': {
        const budgetCurrency = cmd.currency === 'USD' ? 'USD' : 'ARS';
        await this.service.setBudget(userId, cmd.category as string, cmd.amount as number, budgetCurrency);
        return { messages: [`\ud83d\udccb Presupuesto configurado: ${cmd.category}: ${formatMoney(cmd.amount as number, budgetCurrency)}/mes` +
          (budgetCurrency === 'USD' ? '\n_Cuenta solo los gastos cargados en dólares._' : '')] };
      }

      // "cómo voy con el presupuesto": cada tope contra lo gastado este mes.
      case 'budget_status': {
        const { budgetStatusQuery } = await import('../../services/expenses.js');
        const { getTodayISO } = await import('../../utils/date.js');
        const { rows } = await budgetStatusQuery(userId, getTodayISO().slice(0, 7) + '-01');
        if (rows.length === 0) {
          return { messages: ['📋 Todavía no tenés presupuestos. Para poner uno: *"presupuesto de gasoil 500 mil por mes"*.'] };
        }
        const lines = rows.map((r: { category: string; monthly_limit: unknown; spent: unknown; currency: string }) => {
          const limit = Number(r.monthly_limit), spent = Number(r.spent);
          const cur = r.currency === 'USD' ? 'USD' : 'ARS';
          const pct = limit > 0 ? Math.round((spent / limit) * 100) : 0;
          const rest = limit - spent;
          const state = rest < 0
            ? `🔴 te pasaste por *${formatMoney(-rest, cur)}*`
            : `${pct >= 80 ? '🟡' : '🟢'} te quedan *${formatMoney(rest, cur)}*`;
          return `• *${r.category}*: llevás ${formatMoney(spent, cur)} de ${formatMoney(limit, cur)} (${pct} %) — ${state}`;
        });
        return { messages: [['📋 *Presupuestos de este mes*', '', ...lines].join('\n')], suggestionKey: 'report_shown' };
      }

      // --- Delete / Edit ---
      case 'delete_last': {
        const deleted = await this.service.deleteLastExpense(userId);
        if (!deleted) {
          return { messages: ['No hay gastos para borrar.'] };
        }
        return { messages: [`\ud83d\uddd1\ufe0f Gasto eliminado: ${deleted.category} ${formatMoney(deleted.amount, deleted.currency)}`] };
      }

      case 'delete_last_income': {
        const referent = (cmd.categoryFilter as string | null) || null;
        const deleted = referent
          ? await this.service.deleteLastIncomeMatching(userId, referent)
          : await this.service.deleteLastIncome(userId);
        if (!deleted) {
          return { messages: [referent ? `No encontré un ingreso de *${referent}* para borrar.` : 'No hay ingresos para borrar.'] };
        }
        return { messages: [`\ud83d\uddd1\ufe0f Ingreso eliminado: ${deleted.category} ${formatMoney(deleted.amount, deleted.currency)}`] };
      }

      case 'delete_specific': {
        const deleted = await this.service.deleteSpecificExpense(userId, cmd.filter as string);
        if (!deleted) {
          return { messages: [`No encontr\u00e9 un gasto con "${cmd.filter}".`] };
        }
        return { messages: [`\ud83d\uddd1\ufe0f Gasto eliminado: ${deleted.category} ${formatMoney(deleted.amount, deleted.currency)}`] };
      }

      case 'edit_specific': {
        const edited = await this.service.editSpecificExpense(userId, cmd.filter as string, cmd.amount as number);
        if (!edited) {
          return { messages: [`No encontr\u00e9 un gasto con "${cmd.filter}".`] };
        }
        return { messages: [`\u270f\ufe0f Gasto actualizado: ${edited.category}\n${formatMoney(edited.oldAmount, edited.currency)} \u2192 ${formatMoney(cmd.amount as number, edited.currency)}`] };
      }

      case 'edit_last':
      // edit_last_amount is the clearer alias kept in sync — same behavior:
      // amount-only edit of the most recent expense. Use edit_last_expense
      // (separate case ~line 1334) for full-field editing (category, plot...).
      case 'edit_last_amount': {
        const edited = await this.service.editLastExpense(userId, cmd.amount as number);
        if (!edited) {
          return { messages: ['No hay gastos para editar.'] };
        }
        return { messages: [`\u270f\ufe0f Gasto actualizado: ${edited.category}\n${formatMoney(edited.oldAmount, edited.currency)} \u2192 ${formatMoney(cmd.amount as number, edited.currency)}`] };
      }

      // --- Expense Templates (recurring) ---
      case 'create_expense_template': {
        const templateName = cmd.name as string | undefined;
        const templateAmount = cmd.amount as number | undefined;
        if (!templateName || !templateAmount) {
          return { messages: ['Necesito al menos el nombre y monto del gasto recurrente.'] };
        }
        const recurrenceType = (cmd.recurrenceType as string) || 'monthly';
        let recurrenceDay = cmd.recurrenceDay as number | undefined;
        if (recurrenceDay == null) {
          recurrenceDay = recurrenceType === 'monthly' ? 1 : 1; // 1st of month or Monday
        }

        let fieldId: number | null = null;
        let plotId: number | null = null;
        const fieldName = cmd.fieldName as string | undefined;
        const plotName = cmd.plotName as string | undefined;
        // FIN-27: si el usuario nombró un lote y no llegó (el validador lo
        // descarta cuando no es un lote suyo), no se crea un gasto fijo sin
        // ubicación como si nada.
        if (!plotName && !fieldName) {
          const { userExplicitlyReferencedPlot } = await import('../../utils/plot-intent.js');
          if (userExplicitlyReferencedPlot(cmd.originalText as string)) {
            console.log(`[INTERCEPT] create_expense_template: el texto nombra un lote que no se resolvió (user ${userId}) — no se crea`);
            return { messages: ['No encontré el lote que nombraste, así que no creé el gasto fijo. Revisá el nombre (escribí *mis lotes*) y volvé a pedirlo.'] };
          }
        }
        if (fieldName || plotName) {
          const resolution = await this.service.resolveField(userId, fieldName, plotName);
          fieldId = resolution.fieldId ?? null;
          plotId = resolution.plotId ?? null;
          // FIN-27: un lote o campo que no existe se ignoraba en silencio y el
          // gasto fijo quedaba sin ubicación todos los meses.
          if ((plotName && !plotId) || (fieldName && !fieldId)) {
            const missing = plotName && !plotId ? `el lote *${plotName}*` : `el campo *${fieldName}*`;
            console.log(`[INTERCEPT] create_expense_template: no existe ${missing} (user ${userId}) — no se crea`);
            return { messages: [`No encontré ${missing}, así que no creé el gasto fijo. Revisá el nombre (escribí *mis lotes*) y volvé a pedirlo.`] };
          }
        }

        const { ExpenseTemplateService } = await import('./expense-template.service.js');
        const templateService = new ExpenseTemplateService();
        const template = await templateService.create(userId, {
          name: templateName,
          amount: templateAmount,
          currency: (cmd.currency as string) || 'ARS',
          category: cmd.category as string | undefined,
          description: cmd.description as string | undefined,
          fieldId: fieldId ?? undefined,
          plotId: plotId ?? undefined,
          recurrenceType,
          recurrenceDay,
        });

        const freqLabel = recurrenceType === 'weekly' ? 'semanal' : recurrenceType === 'biweekly' ? 'quincenal' : 'mensual';
        let msg = `\u2705 Gasto recurrente creado\n\n`;
        msg += `\ud83d\udcdd *${template.name}*\n`;
        msg += `\ud83d\udcb0 ${formatMoney(template.amount, template.currency)}\n`;
        msg += `\ud83d\udd04 Frecuencia: ${freqLabel}\n`;
        const nextRunStr1 = typeof template.next_run_date === 'string' ? template.next_run_date : new Date(template.next_run_date as unknown as string | Date).toISOString().slice(0, 10);
        msg += `\ud83d\udcc5 Pr\u00f3ximo: ${new Date(nextRunStr1 + 'T12:00:00').toLocaleDateString('es-AR')}`;
        if (template.field_name) msg += `\n\ud83d\udccd ${template.field_name}`;
        if (template.plot_name) msg += ` - ${template.plot_name}`;
        return { messages: [msg] };
      }

      case 'list_expense_templates': {
        const { ExpenseTemplateService } = await import('./expense-template.service.js');
        const templateService = new ExpenseTemplateService();
        const templates = await templateService.list(userId);

        if (templates.length === 0) {
          return { messages: ['No ten\u00e9s gastos recurrentes configurados.\n\nPod\u00e9s crear uno con:\n_"gasto fijo mensual 50k combustible"_'] };
        }

        let msg = `\ud83d\udd04 *Gastos recurrentes activos*\n`;
        for (const t of templates) {
          const freqLabel = t.recurrence_type === 'weekly' ? 'semanal' : t.recurrence_type === 'biweekly' ? 'quincenal' : 'mensual';
          msg += `\n\u2022 *${t.name}* — ${formatMoney(t.amount, t.currency)} (${freqLabel})`;
          const nextRunRaw = typeof t.next_run_date === 'string' ? t.next_run_date : new Date(t.next_run_date as unknown as string | Date).toISOString().slice(0, 10);
          const nextDate = new Date(nextRunRaw + 'T12:00:00').toLocaleDateString('es-AR');
          msg += `\n  Pr\u00f3ximo: ${nextDate}`;
          if (t.field_name) msg += ` | ${t.field_name}`;
          if (t.plot_name) msg += ` - ${t.plot_name}`;
        }
        return { messages: [msg] };
      }

      case 'delete_expense_template': {
        const { ExpenseTemplateService } = await import('./expense-template.service.js');
        const templateService = new ExpenseTemplateService();
        let deleted = false;

        if (cmd.templateId) {
          deleted = await templateService.delete(userId, cmd.templateId as number);
        } else if (cmd.name) {
          deleted = await templateService.deleteByName(userId, cmd.name as string);
        } else {
          return { messages: ['Necesito el nombre del gasto recurrente a eliminar.\n\nEscrib\u00ed _"mis gastos fijos"_ para ver la lista.'] };
        }

        if (!deleted) {
          return { messages: ['No encontr\u00e9 un gasto recurrente activo con ese nombre.'] };
        }
        return { messages: ['\ud83d\uddd1\ufe0f Gasto recurrente eliminado correctamente.'] };
      }

      // --- Export ---
      case 'export_csv': {
        const rows = await this.service.getMonthlyExpenses(userId);
        if (rows.length === 0) {
          return { messages: ['No hay gastos este mes para exportar.'] };
        }
        const csv = generateCSV(rows);
        const now = new Date();
        const filename = `gastos_${now.getFullYear()}_${String(now.getMonth() + 1).padStart(2, '0')}.csv`;
        return {
          messages: [],
          attachment: {
            buffer: Buffer.from(csv, 'utf-8'),
            filename,
            mime: 'text/plain',
            caption: '\ud83d\udcce Gastos del mes',
          },
        };
      }

      // --- Fields ---
      case 'set_field_city': {
        // Respuesta informativa según el resultado del lookup. Antes las ramas
        // non-exact DESCARTABAN el resultado y re-preguntaban el genérico
        // "¿En qué ciudad/localidad está X?" — el usuario decía "Junin" (válido
        // pero ambiguo: Bs As / Mendoza / San Luis) y recibía la MISMA pregunta
        // sin pista de qué estuvo mal (visto en vivo, Jul 2026).
        const cityAskFor = (lookup: ReturnType<typeof localidadLookup.lookup>, rawCity: string): string => {
          if (lookup.status === 'disambiguate') {
            const options = lookup.matches.map(m => `• ${m.nombre}, ${m.provincia}`).join('\n');
            return `Hay varias localidades llamadas *${rawCity}*:\n\n${options}\n\nEscribí el nombre con la provincia, ej: *${lookup.matches[0].nombre}, ${lookup.matches[0].provincia}*`;
          }
          if (lookup.status === 'suggestions') {
            const suggestions = lookup.matches.map(m => `• ${m.nombre}, ${m.provincia}`).join('\n');
            return `No encontré "${rawCity}". ¿Quisiste decir?\n\n${suggestions}`;
          }
          return `No encontré la localidad "${rawCity}" en el listado argentino. Revisá el nombre e intentá de nuevo.`;
        };
        const cityFieldName = cmd.fieldName as string | null;
        const cityValue = cmd.city as string | null;

        // No field specified — auto-assign if single field
        if (!cityFieldName) {
          const fields = await this.service.getUserFields(userId);
          if (fields.length === 0) {
            return { messages: ['No tenés campos registrados.\n\nPrimero creá un campo:\n\ud83d\udccd *agregar campo [nombre]*'] };
          }
          if (fields.length === 1) {
            const singleField = fields[0];
            if (cityValue) {
              const lookup = localidadLookup.lookup(cityValue);
              if (lookup.status === 'exact') {
                const loc = lookup.matches[0];
                if (!(await this.service.setFieldCity(userId, singleField.name, loc.nombre, loc.provincia))) {
                  return { messages: [`Solo el dueño del campo *${singleField.name}* puede cambiar su ubicación. No cambié nada.`] };
                }
                return { messages: [`\ud83d\udccd Campo *${singleField.name}* ubicado en *${formatLocation(loc.nombre, loc.provincia)}*`] };
              }
              // Non-exact: mostrar QU\u00c9 pas\u00f3 con la ciudad dada + pending para la respuesta
              return {
                messages: [cityAskFor(lookup, cityValue)],
                sideEffects: { setPendingFieldCity: { fieldName: singleField.name } },
              };
            }
            return {
              messages: [`\u00bfEn qu\u00e9 ciudad/localidad est\u00e1 tu campo *${singleField.name}*?`],
              sideEffects: { setPendingFieldCity: { fieldName: singleField.name } },
            };
          }
          // Multiple fields — ask which one
          return {
            messages: [`Ten\u00e9s ${fields.length} campos. \u00bfA cu\u00e1l quer\u00e9s asignarle ubicaci\u00f3n?\n\n${fields.map(f => `\u2022 *${f.name}*`).join('\n')}\n\nEscrib\u00ed: *campo [nombre] est\u00e1 en [ciudad]*`],
          };
        }

        const labelCity = (!cmd.entityKeyword || cmd.entityKeyword === 'campo') ? 'Campo' : 'Lote';
        const existingFieldCity = await this.service.getFieldByName(userId, cityFieldName);
        if (!existingFieldCity) {
          return {
            messages: [`No encontr\u00e9 el ${labelCity.toLowerCase()} *${cityFieldName}*.\nPrimero crealo: *agregar campo ${cityFieldName}*`],
          };
        }
        if (!cityValue) {
          return {
            messages: [`\u00bfEn qu\u00e9 ciudad/localidad est\u00e1 *${cityFieldName}*?`],
            sideEffects: { setPendingFieldCity: { fieldName: cityFieldName } },
          };
        }
        // Validate city via localidad lookup
        const lookupResult = localidadLookup.lookup(cityValue);
        if (lookupResult.status === 'exact') {
          const loc = lookupResult.matches[0];
          if (!(await this.service.setFieldCity(userId, cityFieldName, loc.nombre, loc.provincia))) {
            return { messages: [`Solo el dueño del campo *${cityFieldName}* puede cambiar su ubicación. No cambié nada.`] };
          }
          return { messages: [`\ud83d\udccd ${labelCity} *${cityFieldName}* ubicado en *${formatLocation(loc.nombre, loc.provincia)}*`] };
        }
        // Non-exact: mostrar QU\u00c9 pas\u00f3 con la ciudad dada + pending para la respuesta
        return {
          messages: [cityAskFor(lookupResult, cityValue)],
          sideEffects: { setPendingFieldCity: { fieldName: cityFieldName } },
        };
      }

      case 'add_field_city': {
        const city = cmd.city as string;
        return {
          messages: [],
          sideEffects: {
            startFlow: { state: 'field_flow' as FlowState, data: { city } },
          },
        };
      }

      case 'add_field': {
        const kwAdd = (cmd.entityKeyword as string) || 'campo';

        // Guard: never crash on a missing name (e.g. the field name got dropped
        // upstream as a "filler" token like "X"). Ask for it instead of throwing.
        if (!cmd.fieldName || (typeof cmd.fieldName === 'string' && cmd.fieldName.trim() === '')) {
          if (kwAdd !== 'lote') {
            // Invariante 5: la pregunta por el nombre va con el flow (pending
            // machine-readable), no como texto suelto — la respuesta pelada
            // ("Establecimiento Roma") terminaba en el agente.
            return { messages: [], sideEffects: { startFlow: { state: 'field_flow' as const, data: {} } } };
          }
          return { messages: [`¿Cómo se llama el lote?\nEj: *agregar lote Norte*`] };
        }

        // Smart lote flow: when user says "agregar lote X" without specifying field
        if (kwAdd === 'lote') {
          const fields = await this.service.getUserFields(userId);

          if (fields.length === 0) {
            // No fields → ask user to create a field first
            return {
              messages: [`No tenés campos registrados.\n\nPara agregar el lote *${cmd.fieldName}*, primero creá un campo:\n📍 *agregar campo [nombre]*\n\nDespués podés agregar el lote.`],
            };
          }

          if (fields.length === 1) {
            // Single field → auto-assign lot to it
            const field = await this.service.getFieldByName(userId, fields[0].name);
            if (field) {
              const plotsBefore = await this.service.findAllUserPlots(userId);
              const plot = await this.service.getOrCreatePlot(field.id, tidyPlotName(cmd.fieldName as string));
              const messages: string[] = [];
              const loteSideEffects: HandlerResponse['sideEffects'] = {};
              if (cmd.hectares) {
                await this.service.setPlotArea(plot.id, cmd.hectares as number, userId);
                messages.push(`📍 Lote *${plot.name}* (${cmd.hectares} ha) creado en campo *${fields[0].name}*`);
              } else {
                messages.push(`📍 Lote *${plot.name}* creado en campo *${fields[0].name}*`);
                loteSideEffects.setPendingPlotArea = { plotId: plot.id, plotName: plot.name, fieldName: fields[0].name };
              }
              if (plotsBefore.length === 0) {
                const welcomeMsg = await getSetting('ONBOARDING_FIRST_PLOT_MESSAGE');
                if (welcomeMsg) messages.push(interpolate(welcomeMsg, { nombre: user.name || '', campo: fields[0].name, lote: plot.name }).replace(/\n{3,}/g, '\n\n').trim());
              }
              return { messages, suggestionKey: 'plot_created', sideEffects: loteSideEffects };
            }
          }

          // Multiple fields → buttons (up to 3) or list (4+)
          const bodyMsg = `\u00bfEn qu\u00e9 campo quer\u00e9s crear el lote *${cmd.fieldName}*?`;
          const plotSlug = (cmd.fieldName as string).replace(/\s+/g, '_');

          if (fields.length <= 3) {
            return {
              messages: [bodyMsg],
              interactive: {
                type: 'buttons',
                body: bodyMsg,
                buttons: fields.map(f => ({
                  id: `create_plot_${plotSlug}_in_${f.name.replace(/\s+/g, '_')}`,
                  title: f.name.substring(0, 20),
                })),
              },
            };
          }

          // 4+ fields → use list (max 10 rows)
          return {
            messages: [bodyMsg],
            interactive: {
              type: 'list',
              body: bodyMsg,
              buttonText: 'Elegir campo',
              sections: [{
                title: 'Tus campos',
                rows: fields.slice(0, 10).map(f => ({
                  id: `create_plot_${plotSlug}_in_${f.name.replace(/\s+/g, '_')}`,
                  title: f.name.substring(0, 24),
                  description: f.city ? formatLocation(f.city, f.province).substring(0, 72) : undefined,
                })),
              }],
            },
          };
        }

        // Max fields check for campo/parcela
        const fieldCount = await this.service.getUserFieldCount(userId);
        const maxFields = (settings as any).max_fields || 10;
        if (fieldCount >= maxFields) {
          return { messages: [`Ya ten\u00e9s ${fieldCount} campos (m\u00e1ximo: ${maxFields}). Elimin\u00e1 uno antes de agregar otro.`] };
        }

        const fieldName = (cmd.fieldName as string).trim();
        // Label default: 'Campo'. The earlier 'Lote' default was wrong for
        // add_field (the user typed "campo X" but the bot replied "Lote X creado").
        // 'Parcela' / 'Lote' overrides apply only when entityKeyword is set.
        const labelAdd = cmd.entityKeyword === 'parcela' ? 'Parcela' : (cmd.entityKeyword === 'lote' ? 'Lote' : 'Campo');

        // Check if field already exists — ask user what to do (never silent overwrite)
        const existing = await this.service.getFieldByName(userId, fieldName);
        if (existing) {
          const city = cmd.city as string | null;
          const cityChanged = city && city.toLowerCase() !== (existing.city || '').toLowerCase();
          let msg = `⚠️ Ya existe un ${labelAdd.toLowerCase()} llamado *${existing.name}*`;
          if (existing.city) msg += ` (ubicación: ${formatLocation(existing.city, existing.province)})`;
          msg += '.';
          if (cityChanged) msg += `\nLa nueva ubicación sería *${city}*.`;
          msg += '\n\n¿Qué querés hacer?';

          const buttons: { id: string; title: string }[] = [];
          if (cityChanged) buttons.push({ id: 'field_dup_update', title: 'Actualizar ubic.' });
          buttons.push({ id: 'field_dup_rename', title: 'Otro nombre' });
          buttons.push({ id: 'field_dup_cancel', title: 'Cancelar' });

          return {
            messages: [msg],
            interactive: { type: 'buttons' as const, body: '¿Qué querés hacer?', buttons },
            sideEffects: { setFieldDuplicate: { name: fieldName, city } },
          };
        }

        // If city was provided and matches exactly, fast path (create + set city immediately)
        if (cmd.city) {
          const lookup = localidadLookup.lookup(cmd.city as string);
          if (lookup.status === 'exact') {
            await this.service.getOrCreateField(userId, fieldName);
            const loc = lookup.matches[0];
            await this.service.setFieldCity(userId, fieldName, loc.nombre, loc.provincia);
            return {
              messages: [`\ud83d\udccd ${labelAdd} *${fieldName}* creado en *${formatLocation(loc.nombre, loc.provincia)}*`],
              suggestionKey: 'field_created',
            };
          }
        }

        // BULK MODE EXCEPTION (onboarding): in compound the user typed everything
        // in one go — do NOT start the field_flow (it would block subsequent
        // tools that depend on this field). Create the field NOW; if the user
        // provided a city, take the FIRST candidate from the lookup. The
        // post-compound flow can ask for the precise location later.
        if ((cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true) {
          const createdField = await this.service.getOrCreateField(userId, fieldName);
          let cityMsg = '';
          if (cmd.city) {
            const lookup = localidadLookup.lookup(cmd.city as string);
            if (lookup.matches.length > 0) {
              const loc = lookup.matches[0];
              await this.service.setFieldCity(userId, fieldName, loc.nombre, loc.provincia);
              cityMsg = ` en *${formatLocation(loc.nombre, loc.provincia)}*`;
            } else {
              cityMsg = ` (ubicación "${cmd.city}" pendiente)`;
            }
          } else {
            cityMsg = ' (sin ubicación todavía)';
          }
          return {
            messages: [`📍 ${labelAdd} *${createdField.name}* creado${cityMsg}`],
            suggestionKey: 'field_created',
          };
        }

        // No city or non-exact match: start field_flow with name pre-filled
        // so the user sees the 3 location method buttons
        const prefillData: Record<string, unknown> = { name: fieldName };
        const introMessages = [`📍 Vamos a crear el campo *${fieldName}*.`];
        if (cmd.city) {
          // User already typed a city but it didn't match exactly — skip to city step
          prefillData.locationMethod = 'city';
          // Decirle POR QUÉ le volvemos a preguntar la localidad que acaba de
          // escribir: "campo X en Junín" saltaba al paso city con un
          // "¿En qué localidad?" pelado, sin mencionar que Junín es ambiguo.
          const lookup = localidadLookup.lookup(cmd.city as string);
          if (lookup.status === 'disambiguate') {
            const options = lookup.matches.map(m => `• ${m.nombre}, ${m.provincia}`).join('\n');
            introMessages.push(`Hay varias localidades llamadas *${cmd.city}*:\n\n${options}\n\nEscribí el nombre con la provincia, ej: *${lookup.matches[0].nombre}, ${lookup.matches[0].provincia}*`);
          } else if (lookup.status === 'suggestions') {
            const options = lookup.matches.map(m => `• ${m.nombre}, ${m.provincia}`).join('\n');
            introMessages.push(`No encontré "${cmd.city}". ¿Quisiste decir?\n\n${options}`);
          } else {
            introMessages.push(`No encontré la localidad "${cmd.city}". Revisá el nombre.`);
          }
        }
        return {
          messages: introMessages,
          sideEffects: { startFlow: { state: 'field_flow' as const, data: prefillData } },
        };
      }

      case 'list_fields': {
        // "los campos de Pérez": filtra por persona (dueño/apoderado/productor).
        if (typeof cmd.person === 'string' && cmd.person.trim()) return this.fieldPeople.listFieldsByPerson(cmd, userId);
        const fields = await this.service.getUserFields(userId);
        if (fields.length === 0) {
          return { messages: ['No ten\u00e9s campos registrados.\n\nPara agregar uno escrib\u00ed:\n\ud83d\udccd *agregar campo norte en Pergamino*\no\n\ud83d\udccd *tengo un campo en Lincoln*'] };
        }
        let totalHa = 0;
        // Productor agropecuario de cada campo (una sola query), solo nombre: va debajo del campo si tiene.
        const productors = await this.fieldPeople.productorsByField(userId);
        let msg = `\ud83d\udccd *Tus campos (${fields.length}):*\n`;
        for (const f of fields) {
          const loc = f.city
            ? formatLocation(f.city, f.province)
            : f.province
              ? f.province
              : (f as any).location_method === 'map'
                ? 'ubicado en mapa'
                : null;
          const plotCount = (f as any).plot_count || 0;
          const ha = Number((f as any).total_hectares) || 0;
          totalHa += ha;
          const details: string[] = [];
          if (plotCount > 0) details.push(`${plotCount} lote${plotCount > 1 ? 's' : ''}`);
          if (ha > 0) details.push(`${ha.toLocaleString('es-AR')} ha`);
          const detailStr = details.length > 0 ? ` (${details.join(', ')})` : '';
          msg += `\n\u2022 *${f.name}*${loc ? ` \u2014 ${loc}` : ' \u2014 sin ubicaci\u00f3n'}${detailStr}`;
          const prod = productors.get((f as { id: number }).id);
          if (prod && prod.length) msg += `\n  \ud83d\udc64 Productor: ${prod.join(', ')}`;
        }
        if (totalHa > 0) {
          msg += `\n\n\ud83d\udcd0 *Total: ${totalHa.toLocaleString('es-AR')} ha*`;
        }
        msg += '\n\n_Comandos: agregar campo X, lotes del campo X, info campo X_';
        return { messages: [msg] };
      }

      case 'delete_field': {
        // "borr\u00e1/elimin\u00e1 el lote X" (sin nombrar campo) reaches here with
        // entityKeyword='lote' and fieldName=the LOTE name. Treat it as a plot
        // deletion, auto-resolving the field (the common 1-field / 1-match case)
        // instead of failing with "No encontr\u00e9 el campo X".
        if (cmd.entityKeyword === 'lote') {
          const targetName = cmd.fieldName as string;
          const matches = await this.service.findPlotByNameAcrossFields(userId, targetName);
          if (matches.length === 0) {
            return { messages: [`No encontr\u00e9 el lote *${targetName}*.\n\nEscrib\u00ed *mis lotes* para verlos.`] };
          }
          if (matches.length > 1) {
            const bodyMsg = `Ten\u00e9s varios lotes llamados *${targetName}*. \u00bfDe qu\u00e9 campo quer\u00e9s borrarlo?`;
            return {
              messages: [bodyMsg],
              interactive: {
                type: 'buttons',
                body: bodyMsg,
                buttons: matches.slice(0, 3).map(p => ({
                  id: `confirm_delete_plot_${targetName.replace(/\s+/g, '_')}_in_${(p.field_name as string).replace(/\s+/g, '_')}`,
                  title: (p.field_name as string).substring(0, 20),
                })),
              },
              sideEffects: { setPendingDeleteConfirm: { kind: 'plot', plotName: targetName, fieldName: null } },
            };
          }
          const onlyPlot = matches[0];
          const isOwnerPlot = await this.sharingService.isOwner(userId, onlyPlot.field_id);
          if (!isOwnerPlot) {
            return { messages: [`Solo el due\u00f1o del campo *${onlyPlot.field_name}* puede eliminar sus lotes.`] };
          }
          const cargoPlot = await deletionCargoNote({ plotId: onlyPlot.id as number });
          const confirmMsg = `\u00bfSeguro que quer\u00e9s eliminar el lote *${onlyPlot.name}* del campo *${onlyPlot.field_name}*?${cargoPlot}\n\n_Pod\u00e9s restaurarlo despu\u00e9s con "restaurar lote ${onlyPlot.name} del campo ${onlyPlot.field_name}"_`;
          return {
            messages: [confirmMsg],
            interactive: {
              type: 'buttons',
              body: confirmMsg,
              buttons: [
                { id: `confirm_delete_plot_${(onlyPlot.name as string).replace(/\s+/g, '_')}_in_${(onlyPlot.field_name as string).replace(/\s+/g, '_')}`, title: 'Confirmar' },
                { id: 'cancel_action', title: 'Cancelar' },
              ],
            },
            sideEffects: { setPendingDeleteConfirm: { kind: 'plot', plotName: onlyPlot.name as string, fieldName: onlyPlot.field_name as string } },
          };
        }

        const labelDel = cmd.entityKeyword === 'campo' ? 'Campo' : 'Lote';
        const exists = await this.service.getFieldByName(userId, cmd.fieldName as string);
        if (!exists) {
          return { messages: [`No encontr\u00e9 ${labelDel.toLowerCase()} *${cmd.fieldName}*.`] };
        }

        // Owner-only check for shared fields
        const isOwnerDel = await this.sharingService.isOwner(userId, exists.id);
        if (!isOwnerDel) {
          return { messages: [`Solo el dueño del campo *${cmd.fieldName}* puede eliminarlo.`] };
        }

        // Get associated data counts for confirmation message
        const info = await this.service.getFieldInfo(userId, cmd.fieldName as string);
        const plotCount = info ? info.plotCount : 0;

        let confirmMsg = `\u00bfSeguro que quer\u00e9s eliminar ${labelDel.toLowerCase()} *${cmd.fieldName}*?`;
        if (plotCount && plotCount > 0) confirmMsg += `\nTiene ${plotCount} lote${plotCount > 1 ? 's' : ''} que tambi\u00e9n se eliminar\u00e1${plotCount > 1 ? 'n' : ''}.`;
        confirmMsg += await deletionCargoNote({ fieldId: exists.id });

        // Warn about shared members
        try {
          const members = await this.sharingService.listMembers(userId, exists.id);
          const nonOwners = members.filter((m: any) => m.role !== 'owner');
          if (nonOwners.length > 0) {
            confirmMsg += `\n⚠️ ${nonOwners.length} usuario${nonOwners.length > 1 ? 's' : ''} compartido${nonOwners.length > 1 ? 's' : ''} perderá${nonOwners.length > 1 ? 'n' : ''} acceso.`;
          }
        } catch { /* sharing query failed — continue without warning */ }

        confirmMsg += `\n\n_Pod\u00e9s restaurarlo despu\u00e9s con "restaurar ${labelDel.toLowerCase()} ${cmd.fieldName}"_`;

        return {
          messages: [confirmMsg],
          interactive: {
            type: 'buttons',
            body: confirmMsg,
            buttons: [
              { id: `confirm_delete_field_${(cmd.fieldName as string).replace(/\s+/g, '_')}`, title: 'Confirmar' },
              { id: 'cancel_action', title: 'Cancelar' },
            ],
          },
          sideEffects: { setPendingDeleteConfirm: { kind: 'field', fieldName: cmd.fieldName as string } },
        };
      }

      case 'rename_field': {
        // Default to "Campo" — this case ONLY handles field renames. Plot renames
        // go to case 'rename_plot'. The entityKeyword check was a holdover from
        // when both paths shared a label.
        const labelRen = cmd.entityKeyword === 'lote' ? 'Lote' : 'Campo';
        // Check ownership before renaming
        const fieldToRename = await this.service.getFieldByName(userId, cmd.oldName as string);
        if (!fieldToRename) {
          return { messages: [`No encontré ${labelRen.toLowerCase()} *${cmd.oldName}*.`] };
        }
        const isOwnerRen = await this.sharingService.isOwner(userId, fieldToRename.id);
        if (!isOwnerRen) {
          return { messages: [`Solo el dueño del campo *${cmd.oldName}* puede renombrarlo.`] };
        }
        let renamed: boolean;
        try {
          renamed = await this.service.renameField(userId, cmd.oldName as string, cmd.newName as string);
        } catch (err) {
          const taken = nameTakenReply(err);
          if (taken) return taken;
          throw err;
        }
        if (!renamed) {
          return { messages: [`No encontré ${labelRen.toLowerCase()} *${cmd.oldName}*.`] };
        }
        return { messages: [`✏️ ${labelRen} *${cmd.oldName}* renombrado a *${cmd.newName}*`] };
      }

      case 'rename_plot': {
        const oldPlotName = cmd.oldName as string;
        const newPlotName = cmd.newName as string;
        const renPlotFieldName = cmd.fieldName as string | null;

        // Resolve field for ownership check
        let renPlotField: any = null;
        if (renPlotFieldName) {
          renPlotField = await this.service.getFieldByName(userId, renPlotFieldName);
          if (!renPlotField) {
            return { messages: [`No encontré el campo *${renPlotFieldName}*.`] };
          }
        } else {
          // Auto-resolve: find plots with oldName across user's fields
          const plotMatches = await this.service.findPlotByNameAcrossFields(userId, oldPlotName);
          if (plotMatches.length === 0) {
            return { messages: [`No encontré el lote *${oldPlotName}*.`] };
          }
          if (plotMatches.length > 1) {
            return { messages: [`Hay ${plotMatches.length} lotes con nombre *${oldPlotName}*. Indicá el campo:\n*renombrar lote ${oldPlotName} a ${newPlotName} en campo [nombre]*`] };
          }
          renPlotField = await this.service.getFieldByName(userId, plotMatches[0].field_name);
        }

        if (renPlotField) {
          const isOwnerRenPlot = await this.sharingService.isOwner(userId, renPlotField.id);
          if (!isOwnerRenPlot) {
            return { messages: [`Solo el dueño del campo *${renPlotField.name}* puede renombrar sus lotes.`] };
          }
        }

        let renamedPlot: Awaited<ReturnType<typeof this.service.renamePlot>>;
        try {
          renamedPlot = await this.service.renamePlot(userId, oldPlotName, newPlotName, renPlotFieldName);
        } catch (err) {
          const taken = nameTakenReply(err);
          if (taken) return taken;
          throw err;
        }
        if (!renamedPlot) {
          return { messages: [`No encontré el lote *${oldPlotName}*${renPlotFieldName ? ` en campo *${renPlotFieldName}*` : ''}.`] };
        }
        return { messages: [`✏️ Lote *${oldPlotName}* renombrado a *${newPlotName}* (campo ${renamedPlot.fieldName})`] };
      }

      case 'field_info': {
        // Plot lookup: route through plotDiscovery so we get fuzzy whitespace
        // matching, "__last__" pronoun resolution AND a side-effect that
        // updates conversation_state. Without this, follow-up questions
        // ("ese lote", "promedio?", "y la cosecha?") infer wrong plots
        // because field_info wasn't bumping last_plot_id.
        if (cmd.entityKeyword === 'lote') {
          // Dos lotes con ese nombre en distintos campos: se pregunta cuál. Antes
          // caía en el lote del contexto ("norte" mostraba la ficha de Monte).
          const sheet = await this.plotSheet(userId, cmd.fieldName as string, cmd.plotFieldName as string | undefined);
          if (sheet) return sheet;
          const resolved = await this.plotDiscovery.resolveFromNamesWithContext(
            userId, null, cmd.fieldName as string,
          );
          if (resolved.plotId && resolved.plotName) {
            const plotInfo = await this.service.getPlotInfo(userId, resolved.plotName);
            if (plotInfo) {
              return { messages: [this.formatPlotInfo(plotInfo)], suggestionKey: 'field_info_shown' };
            }
          }
          // Fall through to field lookup
        }
        const info = await this.service.getFieldInfo(userId, cmd.fieldName as string);
        if (!info) {
          const label = cmd.entityKeyword === 'lote' ? 'lote' : 'campo';
          return { messages: [`No encontr\u00e9 el ${label} *${cmd.fieldName}*.\nEscrib\u00ed *mis campos* para ver los que ten\u00e9s.`] };
        }
        // Same layout philosophy as formatPlotInfo: agro first, financial as
        // a one-liner, PDF hint at the end. Empty observations render as
        // "ninguna" instead of being silently omitted.
        const resultado = info.incomes.total - info.expenses.total;
        const metaParts: string[] = [];
        if (info.plotCount && info.plotCount > 0) {
          metaParts.push(`${info.plotCount} lote${info.plotCount > 1 ? 's' : ''}`);
        }
        const totalHa = info.totalHectares ?? 0;
        if (totalHa > 0) metaParts.push(`${totalHa.toLocaleString('es-AR')} ha`);
        let msg = `📍 *Campo ${info.name}*${metaParts.length ? ` · ${metaParts.join(' · ')}` : ''}\n`;
        msg += info.city ? `📌 ${formatLocation(info.city, info.province)}\n` : `📌 Ubicación: sin asignar\n`;
        // "¿Quién es el dueño del campo X?": dueño / apoderado / productor, solo nombre y rol.
        const peopleLine = info.id ? await this.fieldPeople.fieldPeopleLine(userId, info.id) : null;
        if (peopleLine) msg += peopleLine;

        msg += `\n🔍 *Observaciones recientes:* `;
        if (info.observations && info.observations.length > 0) {
          msg += `\n`;
          for (const o of info.observations) {
            const date = new Date(o.created_at);
            const dateStr = `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}`;
            const plotLabel = o.plot_name ? ` [${o.plot_name}]` : '';
            msg += `  • ${o.observation_text}${plotLabel} (${dateStr})\n`;
          }
        } else {
          msg += `ninguna\n`;
        }

        msg += `🌧️ *Lluvia (mes):* ${info.rainfall.count > 0 ? `${info.rainfall.total} mm (${info.rainfall.count} reg.)` : '0 mm'}\n`;

        msg += `\n💰 *Resumen mes:* gastos $${info.expenses.total.toLocaleString('es-AR')} (${info.expenses.count}) · ingresos $${info.incomes.total.toLocaleString('es-AR')} (${info.incomes.count}) · resultado $${resultado.toLocaleString('es-AR')}\n`;

        msg += `\n📊 *Reportes en PDF:* pedí _"reporte agro campo ${info.name}"_ o _"reporte financiero campo ${info.name}"_`;

        return { messages: [msg.trimEnd()], suggestionKey: 'field_info_shown' };
      }

      // --- Plots ---
      case 'list_plots': {
        // "qué lotes tengo sin sembrar" / "cuánto me falta sembrar": solo lo libre.
        if (cmd.unsown) {
          return this.renderUnsownPlots(userId, (cmd.fieldName as string | undefined) ?? null);
        }
        // Grupo filter takes priority over field filter
        if (cmd.grupo) {
          const grupoName = (cmd.grupo as string).trim();
          const grupoPlots = await this.service.findPlotsByGrupo(userId, grupoName);
          if (grupoPlots.length === 0) {
            return {
              messages: [`No encontré lotes asignados al grupo *${grupoName}*.\n\nPara asignar: *los lotes A, B son del grupo ${grupoName}*`],
            };
          }
          let msg = `🏷️ *Lotes del grupo ${grupoName} (${grupoPlots.length}):*\n`;
          let total = 0;
          const grouped = new Map<string, typeof grupoPlots>();
          for (const p of grupoPlots) {
            const list = grouped.get(p.field_name) || [];
            list.push(p);
            grouped.set(p.field_name, list);
          }
          for (const [fieldName, plots] of grouped) {
            msg += `\n• *${fieldName}*`;
            for (const p of plots) {
              const ha = p.area_hectares ? Number(p.area_hectares) : 0;
              total += ha;
              msg += `\n  └ ${p.name}${ha > 0 ? ` — ${ha.toLocaleString('es-AR')} ha` : ''}`;
            }
          }
          if (total > 0) {
            msg += `\n\n📐 *Total: ${total.toLocaleString('es-AR')} ha*`;
          }
          return { messages: [msg], suggestionKey: 'field_info_shown' };
        }
        if (!cmd.fieldName) {
          const fields = await this.service.getUserFields(userId);
          const allPlots = await this.service.findAllUserPlots(userId);

          if (fields.length === 0) {
            return {
              messages: ['No tenés campos registrados, por lo tanto no hay lotes todavía.\n\nPara empezar, agregá un campo:\n📍 *agregar campo norte en Pergamino*'],
              suggestionKey: 'field_info_shown',
            };
          }

          if (allPlots.length === 0) {
            const example = fields[0].name;
            return {
              messages: [`Tenés ${fields.length} campo${fields.length > 1 ? 's' : ''} pero todavía no registraste lotes.\n\nPara agregar uno escribí:\n📍 *agregar lote 1 en campo ${example}*`],
              suggestionKey: 'field_info_shown',
            };
          }

          const fieldSet = new Set(allPlots.map(p => p.field_name));
          let msg = `📍 *Tus lotes (${allPlots.length}) en ${fieldSet.size} campo${fieldSet.size > 1 ? 's' : ''}:*\n`;
          const grouped = new Map<string, typeof allPlots>();
          for (const p of allPlots) {
            const list = grouped.get(p.field_name) || [];
            list.push(p);
            grouped.set(p.field_name, list);
          }
          let grandTotal = 0;
          for (const [fieldName, plots] of grouped) {
            let fieldHa = 0;
            const plotLines: string[] = [];
            for (const p of plots) {
              const ha = p.area_hectares ? Number(p.area_hectares) : 0;
              fieldHa += ha;
              plotLines.push(`\n  └ ${p.name}${ha > 0 ? ` — ${ha.toLocaleString('es-AR')} ha` : ''}`);
            }
            grandTotal += fieldHa;
            const fieldHaLabel = fieldHa > 0 ? ` (${fieldHa.toLocaleString('es-AR')} ha)` : '';
            msg += `\n• *${fieldName}*${fieldHaLabel}`;
            msg += plotLines.join('');
          }
          if (grandTotal > 0) {
            msg += `\n\n📐 *Total: ${grandTotal.toLocaleString('es-AR')} ha*`;
          }
          return { messages: [msg], suggestionKey: 'field_info_shown' };
        }
        const field = await this.service.getFieldByName(userId, cmd.fieldName as string);
        if (!field) {
          return { messages: [`No encontré el campo *${cmd.fieldName}*. Escribí *mis campos* para ver tus campos.`] };
        }
        const plots = await this.service.getPlotsByField(field.id);
        if (plots.length === 0) {
          return { messages: [`El campo *${field.name}* no tiene lotes.\n\nPara agregar uno escrib\u00ed:\n\ud83d\udccd *agregar lote 3 en campo ${field.name}*`] };
        }
        let msg = `\ud83d\udccd *Lotes de ${field.name} (${plots.length}):*\n`;
        let totalHa = 0;
        for (const p of plots) {
          msg += `\n\u2022 *${p.name}*`;
          if (p.area_hectares) {
            msg += ` \u2014 ${p.area_hectares} ha`;
            totalHa += Number(p.area_hectares);
          }
          if (p.soil_type) msg += ` (${p.soil_type})`;
        }
        if (totalHa > 0) {
          msg += `\n\n📐 *Total: ${totalHa.toLocaleString('es-AR')} ha*`;
        }
        return { messages: [msg] };
      }

      case 'add_plots_batch': {
        const plotNames = cmd.plotNames as string[];
        if (!plotNames || plotNames.length === 0) {
          return { messages: ['No pude detectar los nombres de los lotes.\n\nEscrib\u00ed: *agregar lotes A, B y C*'] };
        }
        // Server-side defense: "agreg\u00e1 los lotes A, B y C de 40 has cada uno"
        // sometimes leaves the homogeneous area spec ("40 has cada uno") sitting
        // in fieldName (the agent/regex misreads it as the campo). Detect it,
        // use it as the uniform area, and drop the bogus field so we auto-resolve
        // the user's single field instead of failing "No encontr\u00e9 el campo".
        if (typeof cmd.fieldName === 'string') {
          const areaSpec = cmd.fieldName.match(/^(?:de\s+)?(\d+(?:[.,]\d+)?)\s*(?:has?\.?|hect[a\u00e1]reas?)(?:\s+(?:cada\s+(?:uno|una)|c\/u|cu))?\s*$/i);
          if (areaSpec) {
            const a = parseFloat(areaSpec[1].replace(',', '.'));
            if (a > 0 && a < 100000 && (cmd as Record<string, unknown>).hectares == null && cmd.area == null) {
              cmd.area = a;
            }
            delete cmd.fieldName;
          }
        }
        const fields = await this.service.getUserFields(userId);
        if (fields.length === 0) {
          return { messages: ['No ten\u00e9s campos registrados.\n\nPrimero cre\u00e1 un campo:\n\ud83d\udccd *agregar campo [nombre]*'] };
        }
        let targetField: { id: number; name: string };
        if (cmd.fieldName) {
          const f = await this.service.getFieldByName(userId, cmd.fieldName as string);
          if (!f) {
            return { messages: [`No encontré el campo *${cmd.fieldName}*.\n\nEscribí *mis campos* para ver tus campos.`] };
          }
          targetField = f;
        } else if (fields.length === 1) {
          const f = await this.service.getFieldByName(userId, fields[0].name);
          if (!f) return { messages: ['Error al obtener el campo.'] };
          targetField = f;
        } else {
          return {
            messages: [`Ten\u00e9s ${fields.length} campos. Indic\u00e1 en cu\u00e1l crear los lotes.\n\nEscrib\u00ed: *agregar lote [nombre] en [campo]*`],
          };
        }
        const plotsBeforeBatch = await this.service.findAllUserPlots(userId);
        const created: Array<{ name: string; id: number; area: number | null }> = [];
        const existing: string[] = [];
        const existingPlots = await this.service.getPlotsByField(targetField.id);

        // Resolve per-plot hectares from three sources, in priority order:
        //   (1) embedded in the name ("Norte 120 has") — requires an explicit ha UNIT so
        //       we never mangle legit numeric names like "Lote 3" / "1A";
        //   (2) an aligned `hectares` array ([120,85,60]);
        //   (3) a uniform `hectares`/`area` number ("de 50 ha cada uno").
        // Plots are always created with a CLEAN name (never "Norte 120 has").
        const splitNameArea = (raw: string): { name: string; area: number | null } => {
          const m = raw.match(/^(.+?)[\s,]+(\d+(?:[.,]\d+)?)\s*(?:has?\.?|hect[aá]reas?)$/i);
          if (m) {
            const a = parseFloat(m[2].replace(',', '.'));
            if (a > 0 && a < 100000) return { name: m[1].trim(), area: a };
          }
          return { name: raw.trim(), area: null };
        };
        const hectaresParam = (cmd as Record<string, unknown>).hectares;
        const uniformAreaParam = typeof hectaresParam === 'number' && hectaresParam > 0
          ? hectaresParam
          : (typeof cmd.area === 'number' && cmd.area > 0 ? cmd.area : null);
        const parsed = plotNames.map(splitNameArea);
        const areaFor = (i: number): number | null => {
          if (parsed[i].area != null) return parsed[i].area;
          if (Array.isArray(hectaresParam) && hectaresParam[i] != null) {
            const a = Number(hectaresParam[i]);
            return a > 0 && a < 100000 ? a : null;
          }
          return uniformAreaParam;
        };

        for (let i = 0; i < parsed.length; i++) {
          const name = parsed[i].name;
          const already = existingPlots.some(p => p.name.toLowerCase() === name.toLowerCase());
          if (already) {
            existing.push(name);
          } else {
            const plot = await this.service.getOrCreatePlot(targetField.id, tidyPlotName(name));
            const area = areaFor(i);
            if (area != null) await this.service.setPlotArea(plot.id, area, userId);
            created.push({ name: plot.name, id: plot.id, area });
          }
        }

        let msg = '';
        if (created.length > 0) {
          msg += `📍 Lotes creados en campo *${targetField.name}*:\n${created.map(c => `  \u2022 *${c.name}*${c.area != null ? ` \u2014 ${c.area} ha` : ''}`).join('\n')}`;
        }
        if (existing.length > 0) {
          if (created.length > 0) msg += '\n\n';
          msg += `Ya exist\u00edan: ${existing.map(n => `*${n}*`).join(', ')}`;
        }
        const batchMessages = [msg];
        if (created.length > 0 && plotsBeforeBatch.length === 0) {
          const welcomeMsg = await getSetting('ONBOARDING_FIRST_PLOT_MESSAGE');
          if (welcomeMsg) batchMessages.push(interpolate(welcomeMsg, { nombre: user.name || '', campo: targetField.name, lote: created[0].name }).replace(/\n{3,}/g, '\n\n').trim());
        }
        const batchSideEffects: HandlerResponse['sideEffects'] = {};
        const needArea = created.filter(c => c.area == null);
        if (needArea.length > 0) {
          batchSideEffects.setPendingPlotAreaQueue = needArea.map(c => ({
            plotId: c.id, plotName: c.name, fieldName: targetField.name,
          }));
        }
        return { messages: batchMessages, suggestionKey: 'plot_created', sideEffects: batchSideEffects };
      }

      case 'add_plot': {
        if (!cmd.plotName || (typeof cmd.plotName === 'string' && cmd.plotName.trim() === '')) {
          // Invariante 5: la pregunta del nombre queda abierta (antes era texto
          // suelto y el nombre pelado que seguía caía en el agente).
          return askPlotName(cmd as Record<string, unknown>);
        }
        if (cmd.__askedName && typeof cmd.plotName === 'string') {
          // Respuesta a "¿Cómo se llama el lote?": puede venir con prefijo,
          // superficie o campo ("lote Norte 120 ha en La Esperanza").
          let name = cmd.plotName.trim().replace(/^(?:(?:agregar|crear|nuevo)\s+)?(?:el\s+)?lote\s+/i, '');
          const inField = name.match(/\s+en\s+(?:el\s+)?(?:campo\s+)?(.+)$/i);
          if (inField && !cmd.fieldName) { cmd.fieldName = inField[1].trim(); name = name.slice(0, inField.index).trim(); }
          const area = name.match(/[\s,]+(?:de\s+)?(\d+(?:[.,]\d+)?)\s*(?:has?\.?|hect[aá]reas?)\s*$/i);
          if (area) {
            const a = parseFloat(area[1].replace(',', '.'));
            if (a > 0 && a < 100000 && cmd.hectares == null) cmd.hectares = a;
            name = name.slice(0, area.index).trim();
          }
          if (!name) return askPlotName(cmd as Record<string, unknown>);
          cmd.plotName = name;
          delete cmd.__askedName;
        }
        // "agregar lote Único 65 hectáreas" (sin coma): la superficie no es parte del
        // nombre (quedaba un lote llamado «Único 65 hectáreas»).
        if (typeof cmd.plotName === 'string' && cmd.hectares == null) {
          const tailArea = cmd.plotName.match(/[\s,]+(?:de\s+)?(\d+(?:[.,]\d+)?)\s*(?:has?\.?|hect[aá]reas?)\s*$/i);
          const ha = tailArea ? parseFloat(tailArea[1].replace(',', '.')) : NaN;
          const rest = tailArea ? cmd.plotName.slice(0, tailArea.index).trim() : '';
          if (rest && ha > 0 && ha < 100000) {
            console.log(`[INTERCEPT] add_plot: «${cmd.plotName}» → lote «${rest}» con ${ha} ha`);
            cmd.plotName = rest;
            cmd.hectares = ha;
          }
        }
        // Server-side defense: "agregá el lote norte de 10 has" sometimes leaves
        // the area spec ("10 has") in fieldName. Treat it as hectares and drop
        // the bogus field so we auto-resolve the user's single campo.
        if (typeof cmd.fieldName === 'string') {
          const areaSpec = cmd.fieldName.match(/^(?:de\s+)?(\d+(?:[.,]\d+)?)\s*(?:has?\.?|hect[aá]reas?)(?:\s+(?:cada\s+(?:uno|una)|c\/u|cu))?\s*$/i);
          if (areaSpec) {
            const a = parseFloat(areaSpec[1].replace(',', '.'));
            if (a > 0 && a < 100000 && cmd.hectares == null) cmd.hectares = a;
            delete cmd.fieldName;
          }
        }
        // Auto-split: if plotName contains commas or " y ", redirect to add_plots_batch
        if (typeof cmd.plotName === 'string' && /[,]|\sy\s/.test(cmd.plotName)) {
          const names = cmd.plotName.split(/\s*,\s*|\s+y\s+/).map((n: string) => n.trim()).filter(Boolean);
          if (names.length > 1) {
            cmd.command = 'add_plots_batch';
            cmd.plotNames = names;
            delete cmd.plotName;
            return this.handleCommand(cmd, userId, user, settings);
          }
        }
        let field: any;
        if (!cmd.fieldName) {
          const fields = await this.service.getUserFields(userId);
          if (fields.length === 0) {
            return {
              messages: ['Para agregar un lote primero necesit\u00e1s crear un campo.\n\n\ud83d\udccd Escrib\u00ed *agregar campo [nombre]*'],
            };
          }
          if (fields.length === 1) {
            field = fields[0];
          } else {
            // Buttons cap at 3 on WhatsApp; use a list (10 rows) when the
            // user has more than 3 campos so they can pick from all of them.
            const plotSlugAdd = (cmd.plotName as string).replace(/\s+/g, '_');
            const askMsgAdd = `\u00bfEn qu\u00e9 campo quer\u00e9s agregar el lote *${cmd.plotName}*?`;
            if (fields.length <= 3) {
              const buttons = fields.map((f: any) => ({
                id: `create_plot_${plotSlugAdd}_in_${f.name.replace(/\s+/g, '_')}`,
                title: f.name.slice(0, 20),
              }));
              return {
                messages: [askMsgAdd],
                interactive: { type: 'buttons' as const, body: '\u00bfEn qu\u00e9 campo?', buttons },
              };
            }
            return {
              messages: [askMsgAdd],
              interactive: {
                type: 'list' as const,
                body: askMsgAdd,
                buttonText: 'Elegir campo',
                sections: [{
                  title: 'Tus campos',
                  rows: fields.slice(0, 10).map((f: any) => ({
                    id: `create_plot_${plotSlugAdd}_in_${f.name.replace(/\s+/g, '_')}`,
                    title: f.name.substring(0, 24),
                    description: f.city ? formatLocation(f.city, f.province).substring(0, 72) : undefined,
                  })),
                }],
              },
            };
          }
        } else {
          field = await this.service.getFieldByName(userId, cmd.fieldName as string);
        }
        if (!field) {
          return {
            messages: [`No encontr\u00e9 el campo *${cmd.fieldName}*.\n\nPrimero cre\u00e1 el campo:\n\ud83d\udccd *agregar campo ${cmd.fieldName}*`],
          };
        }
        // Check if plot already exists before creating
        const existingPlots = await this.service.getPlotsByField(field.id);
        const plotExists = existingPlots.some(p => p.name.toLowerCase() === (cmd.plotName as string).toLowerCase());
        const plotsBeforeAdd = await this.service.findAllUserPlots(userId);
        const plot = await this.service.getOrCreatePlot(field.id, tidyPlotName(cmd.plotName as string));
        // Update conversation state so "ahí"/"ese lote" references the new plot
        await updateConversationState(userId, field.id, plot.id);
        if (plotExists) {
          return {
            messages: [`Ya existía el lote *${plot.name}* en campo *${field.name}*.`],
            suggestionKey: 'field_info_shown',
          };
        }
        const addPlotMessages: string[] = [];
        const addPlotSideEffects: HandlerResponse['sideEffects'] = {};
        // If hectares provided inline, set area immediately
        if (cmd.hectares) {
          await this.service.setPlotArea(plot.id, cmd.hectares as number, userId);
          addPlotMessages.push(`📍 Lote *${plot.name}* (${cmd.hectares} ha) creado en campo *${field.name}*`);
        } else {
          addPlotMessages.push(`📍 Lote *${plot.name}* creado en campo *${field.name}*`);
          addPlotSideEffects.setPendingPlotArea = { plotId: plot.id, plotName: plot.name, fieldName: field.name };
        }
        if (plotsBeforeAdd.length === 0) {
          const welcomeMsg = await getSetting('ONBOARDING_FIRST_PLOT_MESSAGE');
          if (welcomeMsg) addPlotMessages.push(interpolate(welcomeMsg, { nombre: user.name || '', campo: field.name, lote: plot.name }).replace(/\n{3,}/g, '\n\n').trim());
        }
        return { messages: addPlotMessages, suggestionKey: 'plot_created', sideEffects: addPlotSideEffects };
      }

      case 'delete_plot': {
        const field = await this.service.getFieldByName(userId, cmd.fieldName as string);
        if (!field) {
          return { messages: [`No encontr\u00e9 el campo *${cmd.fieldName}*.`] };
        }

        // Owner-only check
        const isOwnerDelPlot = await this.sharingService.isOwner(userId, field.id);
        if (!isOwnerDelPlot) {
          return { messages: [`Solo el dueño del campo *${cmd.fieldName}* puede eliminar sus lotes.`] };
        }

        const plotsForDel = await this.service.findPlotByNameAcrossFields(userId, cmd.plotName as string);
        const plotForDel = plotsForDel.find(p => p.field_id === field.id);
        if (!plotForDel) {
          return { messages: [`No encontr\u00e9 el lote *${cmd.plotName}* en campo *${cmd.fieldName}*.`] };
        }

        const cargoPlot2 = await deletionCargoNote({ plotId: plotForDel.id as number });
        const confirmPlotMsg = `\u00bfSeguro que quer\u00e9s eliminar el lote *${cmd.plotName}* del campo *${cmd.fieldName}*?${cargoPlot2}\n\n_Pod\u00e9s restaurarlo despu\u00e9s con "restaurar lote ${cmd.plotName} del campo ${cmd.fieldName}"_`;
        return {
          messages: [confirmPlotMsg],
          interactive: {
            type: 'buttons',
            body: confirmPlotMsg,
            buttons: [
              { id: `confirm_delete_plot_${(cmd.plotName as string).replace(/\s+/g, '_')}_in_${(cmd.fieldName as string).replace(/\s+/g, '_')}`, title: 'Confirmar' },
              { id: 'cancel_action', title: 'Cancelar' },
            ],
          },
          sideEffects: { setPendingDeleteConfirm: { kind: 'plot', plotName: cmd.plotName as string, fieldName: cmd.fieldName as string } },
        };
      }

      case 'plot_info': {
        const sheet = await this.plotSheet(userId, cmd.plotName as string, (cmd.plotFieldName ?? cmd.fieldName) as string | undefined);
        if (sheet) return sheet;
        const plotInfo = await this.service.getPlotInfo(userId, cmd.plotName as string);
        if (!plotInfo) {
          const allPlots = await this.service.findAllUserPlots(userId);
          if (allPlots.length === 0) {
            return { messages: [`No encontr\u00e9 el lote *${cmd.plotName}*.\nNo ten\u00e9s lotes registrados.`] };
          }
          return { messages: [`No encontré el lote *${cmd.plotName}*.\n\nTus lotes:\n${formatPlotListGrouped(allPlots)}`] };
        }
        return { messages: [this.formatPlotInfo(plotInfo)], suggestionKey: 'field_info_shown' };
      }

      case 'set_plot_area': {
        const plots = await this.plotsNamedIn(userId, cmd.plotName as string, cmd.fieldName as string | undefined);
        if (plots.length === 0) {
          return { messages: [`No encontr\u00e9 el lote *${cmd.plotName}*${cmd.fieldName ? ` en el campo *${cmd.fieldName}*` : ''}.`] };
        }
        // CAM-12: con dos lotes del mismo nombre la superficie iba al primero sin
        // preguntar. Se pregunta de qué campo (botón = el comando completo).
        if (plots.length > 1) {
          const body = `Tenés ${plots.length} lotes llamados *${plots[0].name}*. ¿De qué campo?`;
          return {
            messages: [body],
            interactive: {
              type: 'buttons',
              body,
              buttons: plots.slice(0, 3).map((p) => ({
                id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, fieldName: p.field_name }))}`,
                title: String(p.field_name).slice(0, 20),
              })),
            },
          };
        }
        // Misma regla que el pending de superficie: > 0 y < 100.000 ha. Antes
        // aceptaba 0, negativos y 99.999.999.999 ha (CAM-11).
        const ha = Number(cmd.hectares);
        if (!Number.isFinite(ha) || ha <= 0 || ha >= 100000) {
          console.log(`[INTERCEPT] set_plot_area rechazado: ${String(cmd.hectares)} ha (user ${userId})`);
          return { messages: [`🤔 *${cmd.hectares ?? '?'} ha* no es una superficie válida para el lote *${plots[0].name}*. Decime las hectáreas (ej: "el lote ${plots[0].name} tiene 50 ha").`] };
        }
        const areaOk = await this.service.setPlotArea(plots[0].id, ha, userId);
        if (!areaOk) {
          return { messages: [`Solo el dueño del campo *${plots[0].field_name}* puede cambiar la superficie de sus lotes. No cambié nada.`] };
        }
        return { messages: [`\ud83d\udccd Lote *${plots[0].name}*: superficie actualizada a *${cmd.hectares} ha*`] };
      }

      case 'set_plot_grupo': {
        const grupo = cmd.grupo as string;
        // Support both batch (plotNames[]) and single (plotName) for backward compat with regex
        const targetNames: string[] = Array.isArray(cmd.plotNames) && cmd.plotNames.length > 0
          ? (cmd.plotNames as string[])
          : cmd.plotName
            ? [cmd.plotName as string]
            : [];
        if (targetNames.length === 0) {
          return { messages: ['No pude detectar los lotes. Escribí: *asignar grupo X al lote Y* o *los lotes A, B son del grupo X*.'] };
        }
        if (!grupo) {
          return { messages: ['No pude detectar el grupo/sociedad. Escribí: *lote Y es del grupo X*.'] };
        }
        const updated: string[] = [];
        const notFound: string[] = [];
        const notOwner: string[] = [];
        const ambiguous: string[] = [];
        for (const rawName of targetNames) {
          const name = rawName.trim();
          if (!name) continue;
          const plots = await this.plotsNamedIn(userId, name, cmd.fieldName as string | undefined);
          if (plots.length === 0) {
            notFound.push(name);
            continue;
          }
          // CAM-12: un nombre que está en varios campos no se asigna a ciegas.
          if (plots.length > 1) {
            ambiguous.push(`${plots[0].name} (${plots.map((p) => p.field_name).join(' / ')})`);
            continue;
          }
          if (!(await this.service.setPlotGrupo(plots[0].id, grupo, userId))) {
            notOwner.push(`${plots[0].name} (campo ${plots[0].field_name})`);
            continue;
          }
          updated.push(plots[0].name);
        }
        const notOwnerNote = notOwner.length > 0 ? `Solo el dueño del campo puede cambiar el grupo de: ${notOwner.join(', ')}.` : '';
        const ambiguousNote = ambiguous.length > 0
          ? `Hay más de un lote con ese nombre: ${ambiguous.join(', ')}. Decime de qué campo (ej: "el lote X del campo Y es del grupo ${grupo}").`
          : '';
        if (updated.length === 0) {
          return { messages: [[notFound.length > 0 ? `No encontré los lotes: ${notFound.join(', ')}.` : '', ambiguousNote, notOwnerNote].filter(Boolean).join('\n')] };
        }
        const lines: string[] = [];
        if (updated.length === 1) {
          lines.push(`🏷️ Lote *${updated[0]}*: grupo asignado → *${grupo}*`);
        } else {
          lines.push(`🏷️ ${updated.length} lotes asignados al grupo *${grupo}*:`);
          for (const n of updated) lines.push(`  • ${n}`);
        }
        if (notFound.length > 0) {
          lines.push(`\n⚠️ No encontré: ${notFound.join(', ')}`);
        }
        if (ambiguousNote) lines.push(`\n⚠️ ${ambiguousNote}`);
        if (notOwnerNote) lines.push(`\n⚠️ ${notOwnerNote}`);
        return { messages: [lines.join('\n')] };
      }

      case 'restore_field': {
        const kwRestore = (cmd.entityKeyword as string) || 'campo';

        // If regex gave entityKeyword='lote', search deleted plots instead
        if (kwRestore === 'lote') {
          // Try to find which field the deleted plot belongs to
          const allFields = await this.service.getUserFields(userId);
          for (const f of allFields) {
            let restoredPlot;
            try {
              restoredPlot = await this.service.restorePlot(userId, cmd.fieldName as string, f.name);
            } catch (err) {
              const taken = nameTakenReply(err);
              if (taken) return taken;
              throw err;
            }
            if (restoredPlot) {
              return {
                messages: [`✅ Lote *${restoredPlot.name}* restaurado correctamente en campo *${f.name}*.`],
                suggestionKey: 'field_created',
              };
            }
          }
          return { messages: [`No encontré lote eliminado con nombre *${cmd.fieldName}*.`] };
        }

        let restored;
        try {
          restored = await this.service.restoreField(userId, cmd.fieldName as string);
        } catch (err) {
          const taken = nameTakenReply(err);
          if (taken) return taken;
          throw err;
        }
        if (!restored) {
          return { messages: [`No encontr\u00e9 campo eliminado con nombre *${cmd.fieldName}*.`] };
        }
        return {
          messages: [`\u2705 Campo *${restored.name}* restaurado correctamente.\nVolvieron sus lotes, su hacienda y los registros que tenía asignados.`],
          suggestionKey: 'field_created',
        };
      }

      case 'restore_plot': {
        const plotToRestore = cmd.plotName as string;
        const fieldForRestore = cmd.fieldName as string;
        let restoredPlot;
        try {
          restoredPlot = await this.service.restorePlot(userId, plotToRestore, fieldForRestore);
        } catch (err) {
          const taken = nameTakenReply(err);
          if (taken) return taken;
          throw err;
        }
        if (!restoredPlot) {
          const fieldR = await this.service.getFieldByName(userId, fieldForRestore);
          if (fieldR && !(await this.sharingService.isOwner(userId, fieldR.id))) {
            return { messages: [`Solo el dueño del campo *${fieldR.name}* puede restaurar sus lotes.`] };
          }
          return { messages: [`No encontré lote eliminado *${plotToRestore}* en campo *${fieldForRestore}*.`] };
        }
        return {
          messages: [`✅ Lote *${restoredPlot.name}* restaurado correctamente en campo *${fieldForRestore}*.`],
          suggestionKey: 'field_created',
        };
      }

      // Bulk plot reassignment after a compound that saved 1+ records at field
      // level (field has 2+ plots → couldn't auto-resolve). The interactive
      // router builds a bap2_<base64>_<plotId> callback; one tap routes here
      // and we UPDATE all records across kinds (expense, income, activity,
      // observation, scouting, livestock, rainfall) in a single transaction.
      case 'assign_bulk_plot': {
        const plotId = cmd.plotId as number | null; // null = leave at field level
        const records = (cmd.records as Record<string, number[]> | undefined) ?? {};
        const assigned = await this.handleAssignBulkPlot(userId, plotId, records);
        // Quedan registros por ubicar: se pregunta el siguiente en la misma respuesta.
        const pending = (cmd.nextRecords as Array<{ kind: string; id: number; fieldId: number }> | undefined) ?? [];
        if (pending.length === 0) return assigned;
        const { buildRecordPlotPrompt } = await import('../record-plot-prompt.js');
        const next = await buildRecordPlotPrompt(pending, userId, (cmd.progress as { done: number; total: number } | null) ?? undefined);
        if (!next) return assigned;
        return { ...assigned, messages: [...(assigned.messages ?? []), next.message], interactive: next.interactive };
      }

      // Re-execution endpoints for the unified pending action system. When the
      // user originally fired a partial log_income/log_expense (missing amount
      // or price) in a compound, the CompoundExecutor sets a pending state
      // with command='log_income' or 'log_expense' + missing=['amount']. After
      // the user replies with the missing amount, pending-action-processor
      // merges and re-routes here.
      case 'log_income': {
        const data = this.cmdToParsedIncome(cmd);
        return this.handleIncome(
          userId,
          data,
          (cmd.description as string) || '',
          settings,
          (cmd.field as string) ?? (cmd.fieldName as string) ?? null,
          (cmd.plot as string) ?? (cmd.plotName as string) ?? null,
          // Honor bulkMode set by routeCommand (e.g. serial-queue re-route) so a
          // priced partial income saves at field-level instead of asking plot.
          (cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true,
        );
      }
      case 'log_expense': {
        const data = this.cmdToParsedExpense(cmd);
        return this.handleExpense(
          userId,
          data,
          (cmd.description as string) || '',
          settings,
          user,
          (cmd.field as string) ?? (cmd.fieldName as string) ?? null,
          (cmd.plot as string) ?? (cmd.plotName as string) ?? null,
          (cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true,
        );
      }

      default:
        return { messages: [] };
    }
  }

  /** Coerce a re-routed ParsedCommand back into the ParsedIncome shape that handleIncome expects. */
  private cmdToParsedIncome(cmd: ParsedCommand): ParsedIncome {
    const c = cmd as unknown as Record<string, unknown>;
    const amount = typeof c.amount === 'number' ? c.amount
      : (typeof c.quantity === 'number' && typeof c.unit_price === 'number' ? c.quantity * c.unit_price : 0);
    return {
      type: 'income',
      amount,
      category: (c.category as string) || '',
      description: (c.description as string) || '',
      currency: (c.currency === 'USD' ? 'USD' : 'ARS') as Currency,
      quantity: typeof c.quantity === 'number' ? c.quantity : null,
      unit: typeof c.unit === 'string' ? c.unit : null,
      unit_price: typeof c.unit_price === 'number' ? c.unit_price : null,
      ...(typeof c.incomeDate === 'string' ? { incomeDate: c.incomeDate } : {}),
      // Comprador (formulario de ingreso): sin esto la venta no entraba al saldo por acopio.
      ...(typeof c.buyer === 'string' && c.buyer.trim() ? { buyer: c.buyer.trim() } : {}),
      // routeCommand (formularios, re-ruteo de pendings): la intención de
      // categoría viajaba en el comando y acá se perdía — una categoría escrita
      // a mano caía siempre en el picker.
      ...(c.category_match === 'new' || c.category_match === 'exact' ? { category_match: c.category_match } : {}),
      ...(c.categoryConfirmedNew === true ? { categoryConfirmedNew: true } : {}),
      // Ubicación ELEGIDA en un formulario: "todo el campo X" (fieldLevel) o
      // "ninguno, es general" (noLocation). No es un lote sin resolver: no se
      // pregunta "¿en qué lote?" ni se hereda uno del contexto.
      ...(c.fieldLevel === true ? { fieldLevel: true } : {}),
      ...(c.noLocation === true ? { noLocation: true } : {}),
    } as ParsedIncome;
  }

  /** Coerce a re-routed ParsedCommand back into the ParsedExpense shape that handleExpense expects. */
  /**
   * Oferta del formulario de gasto/ingreso junto al flujo guiado: lo que el
   * usuario ya dijo viaja como prefill (nombres del dominio; form-prefill los
   * traduce). Se suprime solo en bulkMode (invariante 7) — lo hace el executor.
   */
  private moneyFormOffer(
    action: 'log_expense' | 'log_income',
    data: ParsedExpense | ParsedIncome,
    fieldName?: string | null,
    plotName?: string | null,
  ): { action: 'log_expense' | 'log_income'; prefill: Record<string, unknown> } {
    return {
      action,
      prefill: moneyPrefill(action, {
        ...(data as unknown as Record<string, unknown>),
        plot: plotName ?? null,
        field: fieldName ?? null,
        plotName: plotName ?? null,
        fieldName: fieldName ?? null,
      }),
    };
  }

  private cmdToParsedExpense(cmd: ParsedCommand): ParsedExpense {
    const c = cmd as unknown as Record<string, unknown>;
    const amount = typeof c.amount === 'number' ? c.amount
      : (typeof c.quantity === 'number' && typeof c.unit_price === 'number' ? c.quantity * c.unit_price : 0);
    return {
      type: 'expense',
      amount,
      category: (c.category as string) || '',
      description: (c.description as string) || '',
      currency: (c.currency === 'USD' ? 'USD' : 'ARS') as Currency,
      expenseType: (c.expenseType as 'insumo' | 'varios') || 'varios',
      product: (c.product as string) || null,
      quantity: typeof c.quantity === 'number' ? c.quantity : null,
      unit: typeof c.unit === 'string' ? c.unit : null,
      unit_price: typeof c.unit_price === 'number' ? c.unit_price : null,
      ...(typeof c.expenseDate === 'string' ? { expenseDate: c.expenseDate } : {}),
      // routeCommand (formularios, re-ruteo de pendings): la intención de
      // categoría viajaba en el comando y acá se perdía — una categoría escrita
      // a mano caía siempre en el picker.
      ...(c.category_match === 'new' || c.category_match === 'exact' ? { category_match: c.category_match } : {}),
      ...(c.categoryConfirmedNew === true ? { categoryConfirmedNew: true } : {}),
      // Ubicación ELEGIDA en un formulario: "todo el campo X" (fieldLevel) o
      // "ninguno, es general" (noLocation). No es un lote sin resolver: no se
      // pregunta "¿en qué lote?" ni se hereda uno del contexto.
      ...(c.fieldLevel === true ? { fieldLevel: true } : {}),
      ...(c.noLocation === true ? { noLocation: true } : {}),
      // El insumo ya entró al depósito (compra cargada como stock): no se vuelve a ofrecer.
      ...(c.__stockLoaded === true ? { stockLoaded: true } : {}),
      // Condición de pago: lo que ya venía decidido o lo que dice el mensaje original.
      paymentCue: (c.paymentCue === 'paid' || c.paymentCue === 'credit') ? c.paymentCue : readPaymentIntent(c.originalText as string | null).cue,
      isPurchase: c.isPurchase === true || readPaymentIntent(c.originalText as string | null).isPurchase,
      ...(c.__notDebt === true ? { notDebtPayment: true } : {}),
    } as ParsedExpense;
  }

  /**
   * Bulk-update plot_id across records of multiple kinds the user picked via
   * one tap. Each kind → its own table. user_id-scoped UPDATEs so a crafted
   * callback can't touch other users' rows.
   */
  private async handleAssignBulkPlot(
    userId: UserId,
    plotId: number | null,
    records: Record<string, number[]>,
  ): Promise<HandlerResponse> {
    const totalIds = Object.values(records).reduce((a, ids) => a + (Array.isArray(ids) ? ids.length : 0), 0);
    if (totalIds === 0) return { messages: ['No encontré registros para reasignar.'] };

    let plotName: string | null = null;
    let fieldId: number | null = null;
    if (plotId != null) {
      const plotRes = await pool.query(
        `SELECT p.id, p.name, p.field_id, f.user_id
         FROM plots p JOIN fields f ON f.id = p.field_id
         WHERE p.id = $1 AND p.deleted_at IS NULL AND f.deleted_at IS NULL`,
        [plotId],
      );
      const plot = plotRes.rows[0];
      if (!plot || Number(plot.user_id) !== Number(userId)) {
        return { messages: ['No pude asignar al lote (ya no existe o no es tuyo).'] };
      }
      plotName = plot.name as string;
      fieldId = plot.field_id as number;
    }

    // Per-kind UPDATE spec. user_id_check defines how to scope the UPDATE to
    // the current user (some tables have user_id directly, others via joins).
    const KIND_TABLE: Record<string, { table: string; plotCol: string; userScope: string; deletedCheck?: string }> = {
      expense:        { table: 'expenses',           plotCol: 'plot_id',     userScope: 'user_id = $userId',                                          deletedCheck: 'deleted_at IS NULL' },
      income:         { table: 'incomes',            plotCol: 'plot_id',     userScope: 'user_id = $userId',                                          deletedCheck: 'deleted_at IS NULL' },
      activity:       { table: 'domain_events',      plotCol: 'plot_id',     userScope: 'user_id = $userId' },
      observation:    { table: 'agro_observations',  plotCol: 'plot_id',     userScope: 'user_id = $userId' },
      scouting:       { table: 'crop_scoutings',     plotCol: 'plot_id',     userScope: 'user_id = $userId' },
      rainfall:       { table: 'rainfall',           plotCol: 'plot_id',     userScope: 'user_id = $userId' },
      // livestock: plot_id mapping is via location_id on livestock_groups
      // when location_type='plot'. To avoid type collisions we only update if
      // the existing location_type is plot/null (don't override a feedlot ref).
      livestock:      { table: 'livestock_groups',   plotCol: 'plot_id',     userScope: 'user_id = $userId' },
      // stock_movement has no plot. Skip silently in the UPDATE — keep for parity.
    };

    let totalUpdated = 0;
    const perKindUpdates: Array<{ label: string; count: number }> = [];
    const KIND_LABEL: Record<string, [string, string]> = {
      expense:     ['gasto',          'gastos'],
      income:      ['ingreso',        'ingresos'],
      activity:    ['actividad',      'actividades'],
      observation: ['observación',    'observaciones'],
      scouting:    ['monitoreo',      'monitoreos'],
      rainfall:    ['lluvia',         'lluvias'],
      livestock:   ['movimiento',     'movimientos'],
    };

    for (const [kind, ids] of Object.entries(records)) {
      if (!Array.isArray(ids) || ids.length === 0) continue;
      const spec = KIND_TABLE[kind];
      if (!spec) continue; // unknown kind (e.g. stock_movement) — silently skip

      // Build dynamic SQL safely (table+col names from a closed allow-list above)
      const whereParts: string[] = [];
      const params: unknown[] = [];
      params.push(plotId); // $1
      params.push(userId); // $2
      params.push(ids);    // $3
      whereParts.push(spec.userScope.replace('$userId', '$2'));
      whereParts.push(`id = ANY($3::int[])`);
      if (spec.deletedCheck) whereParts.push(spec.deletedCheck);

      const setParts: string[] = [`${spec.plotCol} = $1`];
      if (fieldId != null && (kind === 'expense' || kind === 'income' || kind === 'activity' || kind === 'observation' || kind === 'scouting' || kind === 'rainfall' || kind === 'livestock')) {
        params.push(fieldId); // $4
        setParts.push(`field_id = COALESCE(field_id, $${params.length})`);
      }

      const sql = `UPDATE ${spec.table} SET ${setParts.join(', ')} WHERE ${whereParts.join(' AND ')}`;
      try {
        const res = await pool.query(sql, params);
        const count = res.rowCount ?? 0;
        totalUpdated += count;
        if (count > 0) {
          const labels = KIND_LABEL[kind] ?? [kind, `${kind}s`];
          perKindUpdates.push({ label: count === 1 ? labels[0] : labels[1], count });
        }
      } catch (err) {
        // `ids` no es un campo de primer nivel del meta de logError; va en context.
        logError('assign_bulk_plot', `KIND_${kind.toUpperCase()}`, err as Error, { userId, context: { ids } });
      }
    }

    if (totalUpdated === 0) {
      return { messages: ['No pude asignar los registros (puede que ya no existan o hayan sido borrados).'] };
    }
    // Botón stale parcial: algunos registros fueron borrados entre que se
    // renderizó el botón y el tap. Avisamos cuántos quedaron afuera en vez de
    // confirmar como si hubiese salido todo.
    const skippedNote = totalUpdated < totalIds
      ? `\n⚠️ ${totalIds - totalUpdated} registro${totalIds - totalUpdated === 1 ? '' : 's'} ya no existía${totalIds - totalUpdated === 1 ? '' : 'n'} (probablemente borrado${totalIds - totalUpdated === 1 ? '' : 's'} después de generar los botones).`
      : '';
    if (plotId == null) {
      return { messages: [`✅ Listo, dejé ${totalUpdated} registro${totalUpdated === 1 ? '' : 's'} a nivel campo.${skippedNote}`] };
    }
    const parts = perKindUpdates.map(p => `${p.count} ${p.label}`);
    return { messages: [`✅ Asigné ${parts.join(' + ')} al *Lote ${plotName}*.${skippedNote}`] };
  }

  // --- Category pick/create (interactive button callbacks) ---

  /**
   * Guarda el gasto/ingreso que quedó esperando categoría, desde cualquiera de
   * los botones de categoría (elegir, crear, usar la parecida, crear igual).
   *
   * Tres guardas antes de escribir (auditoría oct 2026):
   * - payload null o ilegible = botón vencido (o token de otro usuario, que el
   *   store ya no resuelve) → no se guarda nada;
   * - el campo/lote del payload tiene que ser accesible para quien tapea
   *   (AIS-1: un botón armado a mano guardaba en el campo de otro);
   * - el payload se consume UNA vez: un doble toque, o elegir otra categoría
   *   del mismo teclado, ya no guarda un segundo gasto (FIN-9 / CONV-2).
   */
  private async saveFromCategoryButton(
    userId: UserId,
    kind: 'expense' | 'income',
    payload: unknown,
    category: { id: number; name: string },
    prefix = '',
  ): Promise<HandlerResponse> {
    const stale = { messages: ['⏰ Ese botón venció (pasaron unos minutos o hubo una actualización). Volvé a registrar el gasto/ingreso y elegí la categoría ahí — *no se guardó nada*.'] };
    if (typeof payload !== 'string' || !payload) return stale;
    const decoded = kind === 'expense' ? decodePendingExpensePayload(payload) : decodePendingIncomePayload(payload);
    if (!decoded) return stale;
    const { data, fieldId, plotId } = decoded;
    const foreign = await findInaccessibleLocation(userId as number, { fieldId, plotId });
    if (foreign) {
      console.log(`[INTERCEPT] botón de categoría con ${foreign} ajeno: user=${userId} field=${fieldId} plot=${plotId} — no se guarda`);
      return stale;
    }
    const hash = createHash('sha256').update(payload).digest('base64url').slice(0, 16);
    if (!consumeOnce(userId as number, `catpayload:${hash}`)) {
      const what = kind === 'expense' ? 'gasto' : 'ingreso';
      console.log(`[INTERCEPT] botón de categoría repetido: user=${userId} — el ${what} ya se tomó con el primer toque`);
      // Genérico a propósito: con "confirmar antes de guardar" el primer toque
      // mostró la tarjeta, todavía no guardó.
      return { messages: ['ℹ️ Esta operación ya fue procesada. No realicé ningún cambio adicional.'] };
    }
    data.category = category.name;
    const resFieldName = fieldId ? await this.lookupFieldName(userId, fieldId) : null;
    const resPlotName = plotId ? await this.lookupPlotName(userId, plotId) : null;
    // La preferencia de confirmar vale por CUALQUIER camino: antes el botón de
    // categoría guardaba directo aunque el usuario pidiera confirmar (el mismo
    // gasto con la categoría clara sí mostraba la tarjeta).
    let confirmFirst = false;
    try {
      const { UserRepository } = await import('../users/user.repository.js');
      confirmFirst = (await new UserRepository().getSettings(userId))?.confirm_before_save === true;
    } catch { /* sin configuración legible: se guarda como antes */ }
    if (confirmFirst) {
      console.log(`[INTERCEPT] categoría elegida por botón: user=${userId} pide confirmar — se muestra la tarjeta`);
      return {
        messages: prefix ? [prefix.trim()] : [],
        interactive: {
          type: 'buttons' as const,
          body: buildPendingMessage(kind, data as ParsedExpense | ParsedIncome, resFieldName, resPlotName),
          buttons: [
            { id: 'confirm_pending', title: 'Confirmar' },
            { id: 'cancel_pending', title: 'Cancelar' },
          ],
        },
        sideEffects: {
          setPending: { type: kind, data, fieldId, fieldName: resFieldName, plotId, plotName: resPlotName, timestamp: Date.now() },
        },
      } as HandlerResponse;
    }
    if (kind === 'expense') await this.service.saveExpense(userId, data as ParsedExpense, fieldId, plotId);
    else await this.service.saveIncome(userId, data as ParsedIncome, fieldId, plotId);
    this.categoryService.bump(category.id).catch(() => {});
    const confirmation = kind === 'expense'
      ? await buildExpenseConfirmation(data as ParsedExpense, resFieldName, resPlotName)
      : await buildIncomeConfirmation(data as ParsedIncome, resFieldName, resPlotName);
    return { messages: [prefix + confirmation] };
  }

  async pickCategory(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const kind = (cmd.kind as string) as 'expense' | 'income';
    const category = await this.categoryService.findById(userId as number, Number(cmd.categoryId));
    if (!category || category.kind !== kind) {
      return { messages: ['No encontré esa categoría. Probá registrar el gasto/ingreso de nuevo.'] };
    }
    return this.saveFromCategoryButton(userId, kind, cmd.payload, category);
  }

  async createCategoryInline(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const kind = (cmd.kind as string) as 'expense' | 'income';
    if (typeof cmd.payload !== 'string' || !cmd.payload) {
      return { messages: ['⏰ Ese botón venció (pasaron unos minutos o hubo una actualización). Volvé a registrar el gasto/ingreso y elegí la categoría ahí — *no se guardó nada*.'] };
    }
    const { pool: dbPool } = await import('../../config/db.js');
    await dbPool.query(
      `INSERT INTO conversation_state (user_id, flow_state, flow_step, flow_data, updated_at)
       VALUES ($1, 'awaiting_new_category_name', 0, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         flow_state = 'awaiting_new_category_name',
         flow_step = 0,
         flow_data = $2::jsonb,
         updated_at = NOW()`,
      [userId, JSON.stringify({ kind, payload: cmd.payload })],
    );
    return {
      messages: [`¿Cómo se llama la nueva categoría de ${kind === 'expense' ? 'gasto' : 'ingreso'}?`],
    };
  }

  async resumeCreateCategory(userId: UserId, name: string, flowData: { kind: 'expense' | 'income'; payload: string }): Promise<HandlerResponse> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 60) {
      return { messages: ['El nombre tiene que tener entre 1 y 60 caracteres. Probá de nuevo:'] };
    }

    // Similarity check before creating
    const similar = await this.categoryService.findSimilar(userId as number, flowData.kind, trimmed);
    if (similar) {
      const token = callbackPayloadStore.set(flowData.payload);
      const kindPrefix = flowData.kind === 'expense' ? 'exp' : 'inc';
      return {
        messages: [],
        interactive: {
          type: 'buttons' as const,
          body: `Ya tenés una categoría parecida: *${similar.name}*.\n¿Usás esa o creás *${trimmed}* como nueva?`,
          buttons: [
            { id: `cat_sim_use_${kindPrefix}_${token}_${similar.id}`, title: `Usar ${similar.name}` },
            { id: `cat_sim_new_${kindPrefix}_${token}_${encodeURIComponent(trimmed)}`, title: `Crear ${trimmed}` },
            { id: 'cat_sim_cancel', title: 'Cancelar' },
          ],
        },
      };
    }

    const cat = await this.categoryService.match(userId as number, flowData.kind, trimmed, 'new');
    if (cat.kind !== 'matched') {
      return { messages: ['No pude crear la categoría. Probá de nuevo o cancelá.'] };
    }
    return this.saveFromCategoryButton(userId, flowData.kind, flowData.payload, cat.category, `✅ Categoría '${cat.category.name}' creada.\n`);
  }

  async categorySimilarUse(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const kind = cmd.kind as 'expense' | 'income';
    const category = await this.categoryService.findById(userId as number, Number(cmd.categoryId));
    if (!category || category.kind !== kind) {
      return { messages: ['No encontré esa categoría. Probá registrar el gasto/ingreso de nuevo.'] };
    }
    return this.saveFromCategoryButton(userId, kind, cmd.payload, category);
  }

  async categorySimilarNew(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const kind = cmd.kind as 'expense' | 'income';
    if (typeof cmd.payload !== 'string' || !cmd.payload) {
      return { messages: ['⏰ Ese botón venció (pasaron unos minutos o hubo una actualización). Volvé a registrar el gasto/ingreso y elegí la categoría ahí — *no se guardó nada*.'] };
    }
    const newName = decodeURIComponent(cmd.newName as string);
    const cat = await this.categoryService.match(userId as number, kind, newName, 'new');
    if (cat.kind !== 'matched') {
      return { messages: ['No pude crear la categoría. Probá de nuevo.'] };
    }
    return this.saveFromCategoryButton(userId, kind, cmd.payload, cat.category, `✅ Categoría '${cat.category.name}' creada.\n`);
  }

  async categorySimilarCancel(_cmd: ParsedCommand, _userId: UserId): Promise<HandlerResponse> {
    return { messages: ['Cancelado. Si querés volver a intentarlo, registrá el gasto/ingreso de nuevo.'] };
  }

  /** "¿Qué lotes tengo sin sembrar?" — lotes libres y la parte libre de los sembrados a medias. */
  private async renderUnsownPlots(userId: UserId, fieldName: string | null): Promise<HandlerResponse> {
    const allPlots = await this.service.findAllUserPlots(userId);
    if (allPlots.length === 0) {
      return {
        messages: ['Todavía no tenés lotes cargados.\n\nPara agregar uno escribí:\n📍 *agregar lote 1 en campo <nombre>*'],
        suggestionKey: 'field_info_shown',
      };
    }
    let plots = allPlots;
    let scopeLabel = '';
    if (fieldName) {
      const field = await this.service.getFieldByName(userId, fieldName);
      if (!field) {
        return { messages: [`No encontré el campo *${fieldName}*. Escribí *mis campos* para ver tus campos.`] };
      }
      plots = allPlots.filter((p) => p.field_id === field.id);
      scopeLabel = ` en ${field.name}`;
    }

    const activeCrops = await getAllActiveCrops(userId);
    const unsown = computeUnsownPlots(plots, activeCrops);
    const fmt = (n: number) => n.toLocaleString('es-AR');

    if (unsown.length === 0) {
      return {
        messages: [`🌱 No te quedan lotes sin sembrar${scopeLabel}: todo tiene un cultivo activo.\n\n_Para ver qué hay en cada lote: *qué tengo sembrado*._`],
        suggestionKey: 'field_info_shown',
      };
    }

    const grouped = new Map<string, typeof unsown>();
    for (const u of unsown) {
      const list = grouped.get(u.fieldName) ?? [];
      list.push(u);
      grouped.set(u.fieldName, list);
    }
    const lines: string[] = [`📍 *Lotes sin sembrar${scopeLabel} (${unsown.length}):*`];
    let totalFree = 0;
    for (const [fName, list] of grouped) {
      lines.push(`\n• *${fName}*`);
      for (const u of list) {
        if (u.freeHa != null) totalFree += u.freeHa;
        let line = `  └ ${u.plotName} — `;
        if (u.sownCrops.length > 0) {
          const sown = u.sownCrops.map((c) => `${fmt(c.ha)} ha de ${c.crop}`).join(', ');
          line += `sembrado parcialmente (${sown}); `;
          line += u.freeHa != null && u.areaHa != null
            ? `quedan ${fmt(u.freeHa)} de ${fmt(u.areaHa)} ha libres`
            : 'sin la superficie del lote no sé cuánto queda libre';
        } else {
          line += u.freeHa != null ? `${fmt(u.freeHa)} ha libres` : 'libre, sin superficie cargada';
        }
        if (u.harvestedCrops.length > 0) {
          line += ` · cosechado (${u.harvestedCrops.join(', ')}), campaña abierta`;
        }
        lines.push(line);
      }
    }
    const totalArea = plots.reduce((s, p) => s + (Number(p.area_hectares) || 0), 0);
    if (totalFree > 0) {
      lines.push(`\n📐 *Libres: ${fmt(Math.round(totalFree * 100) / 100)} ha*${totalArea > 0 ? ` de ${fmt(totalArea)} ha` : ''}`);
    }
    const withoutArea = unsown.filter((u) => u.needsArea).map((u) => u.plotName);
    if (withoutArea.length > 0) {
      const names = withoutArea.map((n) => `*${n}*`).join(', ');
      lines.push(
        `\n💡 ${withoutArea.length === 1 ? 'Al lote' : 'A los lotes'} ${names} le${withoutArea.length === 1 ? '' : 's'} falta la superficie. ` +
        `Cargala así sé cuánto tenés libre: _lote ${withoutArea[0]} tiene 50 ha_.`,
      );
    }
    return { messages: [lines.join('\n')], suggestionKey: 'field_info_shown' };
  }

  private async lookupFieldName(userId: UserId, fieldId: number): Promise<string | null> {
    const { pool: dbPool } = await import('../../config/db.js');
    const { rows } = await dbPool.query('SELECT name FROM fields WHERE id = $1 AND user_id = $2', [fieldId, userId]);
    return rows[0]?.name ?? null;
  }

  private async lookupPlotName(userId: UserId, plotId: number): Promise<string | null> {
    const { pool: dbPool } = await import('../../config/db.js');
    const { rows } = await dbPool.query(
      `SELECT p.name FROM plots p JOIN fields f ON f.id = p.field_id WHERE p.id = $1 AND f.user_id = $2`,
      [plotId, userId],
    );
    return rows[0]?.name ?? null;
  }
}

// ─── Helpers + renderers for the unified financial_report ───────────────────

interface RawRow {
  id: number;
  date: string | Date;
  category: string;
  description: string | null;
  product?: string | null;
  amount: string | number;
  currency: string;
  quantity?: string | number | null;
  unit?: string | null;
  field_name: string | null;
  plot_name: string | null;
}

interface RenderCtx {
  rangeLabel: string;
  scope: string;
  isAll: boolean;
  filters: { category?: string | null; descriptionSearch?: string | null; currency?: string | null; type?: string; groupBy?: string; categories?: string[] };
}

const LIST_CAP = 20;
/**
 * Los totales de un reporte se calculan sobre las filas traídas: con el tope de
 * 200 de antes, un usuario con más movimientos veía totales falsos sin aviso
 * (FIN-12). El listado igual se recorta a LIST_CAP al mostrarse.
 */
const REPORT_ROW_CAP = 50_000;

function buildScopeLabel(f: { fieldName?: string | null; plotName?: string | null; category?: string | null; categories?: string[]; descriptionSearch?: string | null; currency?: string | null; excludeCategories?: string[]; amountMin?: number | null; amountMax?: number | null }): string {
  const parts: string[] = [];
  if (f.fieldName) parts.push(`campo ${f.fieldName}`);
  if (f.plotName) parts.push(`lote ${f.plotName}`);
  if (f.category) parts.push(f.category.toLowerCase());
  if (f.categories && f.categories.length > 0) {
    // Collapse long lists ("cereales" = 8 categories) into a single noun rather than dumping them
    parts.push(f.categories.length > 3 ? `${f.categories.length} categorías` : f.categories.join('/').toLowerCase());
  }
  if (f.descriptionSearch) parts.push(`"${f.descriptionSearch}"`);
  if (f.currency) parts.push(f.currency);
  if (f.excludeCategories && f.excludeCategories.length > 0) parts.push(`sin ${f.excludeCategories.join('/').toLowerCase()}`);
  if (f.amountMin != null && f.amountMax != null) parts.push(`$${f.amountMin.toLocaleString('es-AR')}–$${f.amountMax.toLocaleString('es-AR')}`);
  else if (f.amountMin != null) parts.push(`> $${f.amountMin.toLocaleString('es-AR')}`);
  else if (f.amountMax != null) parts.push(`< $${f.amountMax.toLocaleString('es-AR')}`);
  return parts.length > 0 ? ` — ${parts.join(', ')}` : '';
}

function sumByCurrency(rows: Array<{ amount: string | number; currency: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const c = r.currency || 'ARS';
    out[c] = (out[c] || 0) + Number(r.amount);
  }
  return out;
}

function fmtMoney(n: number, cur: string): string {
  return cur === 'USD' ? `USD ${n.toLocaleString('es-AR')}` : `$${n.toLocaleString('es-AR')}`;
}

function fmtDay(d: string | Date): string {
  return formatDayShortAR(d);
}

function renderMovementLine(r: RawRow): string {
  const loc = [r.field_name, r.plot_name].filter(Boolean).join('/');
  const tail = loc ? ` · ${loc}` : '';
  const desc = r.description || r.product || r.category;
  return `• ${fmtDay(r.date)} — ${desc} — ${fmtMoney(Number(r.amount), r.currency)}${tail}`;
}

function renderDetail(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  const hasE = rows.expenses.length > 0;
  const hasI = rows.incomes.length > 0;
  if (!hasE && !hasI) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }

  let msg = `📊 *Movimientos${ctx.scope}*\n📅 ${ctx.rangeLabel}\n`;
  let truncated = false;

  if (hasE) {
    msg += `\n*Gastos* (${rows.expenses.length})\n`;
    if (rows.expenses.length <= LIST_CAP) {
      for (const r of rows.expenses) msg += renderMovementLine(r) + '\n';
    } else {
      truncated = true;
      msg += `_(${rows.expenses.length} movimientos — descargá CSV para verlos todos)_\n`;
    }
    for (const [cur, total] of Object.entries(sumByCurrency(rows.expenses))) {
      msg += `*Total: ${fmtMoney(total, cur)}*\n`;
    }
  }

  if (hasI) {
    msg += `\n*Ingresos* (${rows.incomes.length})\n`;
    if (rows.incomes.length <= LIST_CAP) {
      for (const r of rows.incomes) msg += renderMovementLine(r) + '\n';
    } else {
      truncated = true;
      msg += `_(${rows.incomes.length} movimientos — descargá CSV para verlos todos)_\n`;
    }
    for (const [cur, total] of Object.entries(sumByCurrency(rows.incomes))) {
      msg += `*Total: ${fmtMoney(total, cur)}*\n`;
    }
  }

  if (truncated) {
    return {
      messages: [msg.trim()],
      interactive: {
        type: 'buttons',
        body: '¿Querés descargar el detalle?',
        buttons: [
          { id: 'cmd_exportar_csv', title: '📥 Exportar CSV' },
          { id: 'back_menu', title: '📋 Menú' },
        ],
      },
      suggestionKey: 'report_shown',
    };
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

function renderAggregate(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  const hasE = rows.expenses.length > 0;
  const hasI = rows.incomes.length > 0;
  if (!hasE && !hasI) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }

  // Group by category+currency for the aggregate view
  const aggregate = (xs: RawRow[]) => {
    const map = new Map<string, { category: string; currency: string; total: number }>();
    for (const r of xs) {
      const key = `${r.category}__${r.currency || 'ARS'}`;
      const prev = map.get(key) || { category: r.category, currency: r.currency || 'ARS', total: 0 };
      prev.total += Number(r.amount);
      map.set(key, prev);
    }
    return [...map.values()].sort((a, b) => b.total - a.total);
  };

  let msg = `📊 *Resumen financiero${ctx.scope}*\n📅 ${ctx.rangeLabel}\n`;

  // If a category appears in multiple currencies, label the non-default ones
  // explicitly so the user doesn't see two "Insumos" lines next to each other.
  const labelLine = (r: { category: string; currency: string; total: number }, multiCurrencies: Set<string>): string => {
    const showCur = multiCurrencies.has(r.category) && r.currency !== 'ARS';
    const label = showCur ? `${r.category} (${r.currency})` : r.category;
    return `${label}: ${fmtMoney(r.total, r.currency)}\n`;
  };
  const findMultiCurrencyCats = (agg: { category: string; currency: string; total: number }[]): Set<string> => {
    const seen = new Map<string, Set<string>>();
    for (const r of agg) {
      const s = seen.get(r.category) || new Set<string>();
      s.add(r.currency);
      seen.set(r.category, s);
    }
    return new Set([...seen.entries()].filter(([, s]) => s.size > 1).map(([c]) => c));
  };

  if (hasE) {
    const agg = aggregate(rows.expenses);
    const multi = findMultiCurrencyCats(agg);
    msg += '\n*Gastos por categoría:*\n';
    for (const r of agg) msg += labelLine(r, multi);
    for (const [cur, total] of Object.entries(sumByCurrency(rows.expenses))) {
      msg += `*Total gastos: ${fmtMoney(total, cur)}*\n`;
    }
  }

  if (hasI) {
    const agg = aggregate(rows.incomes);
    const multi = findMultiCurrencyCats(agg);
    msg += '\n*Ingresos por categoría:*\n';
    for (const r of agg) msg += labelLine(r, multi);
    for (const [cur, total] of Object.entries(sumByCurrency(rows.incomes))) {
      msg += `*Total ingresos: ${fmtMoney(total, cur)}*\n`;
    }
  }

  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

function renderTopCategories(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  // Pick which side to rank. Default to gastos for 'both' (the common framing).
  const isIncome = ctx.filters.type === 'incomes';
  const xs = isIncome ? rows.incomes : rows.expenses;
  const label = isIncome ? 'ingresos' : 'gastos';
  const titleLabel = isIncome ? 'Top categorías de ingresos' : 'Top categorías de gastos';
  if (xs.length === 0) {
    return { messages: [`No hay ${label}${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  // Rank per currency separately (mixing currencies in a ranking is misleading).
  // Critical for ingresos: grain sales are typically USD, so an ARS-only ranking would be empty.
  const byCurrency = new Map<string, Map<string, number>>();
  for (const r of xs) {
    const cur = r.currency || 'ARS';
    const inner = byCurrency.get(cur) || new Map<string, number>();
    inner.set(r.category, (inner.get(r.category) || 0) + Number(r.amount));
    byCurrency.set(cur, inner);
  }
  // Title already says "Top categorías de gastos/ingresos", drop "de gastos/ingresos" from scope to avoid duplication
  const scopeForTitle = ctx.scope;
  let msg = `🏆 *${titleLabel}${scopeForTitle}*\n📅 ${ctx.rangeLabel}\n`;
  for (const [cur, inner] of byCurrency.entries()) {
    const ranked = [...inner.entries()].sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((s, [, v]) => s + v, 0);
    msg += `\n*${cur}:*\n`;
    let i = 1;
    for (const [cat, sum] of ranked.slice(0, 10)) {
      const pct = Math.round((sum / total) * 100);
      msg += `${i}. ${cat}: ${fmtMoney(sum, cur)} (${pct}%)\n`;
      i++;
    }
    msg += `*Total: ${fmtMoney(total, cur)}*\n`;
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

function renderMax(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx, topN: number): HandlerResponse {
  // Respect ctx.filters.type — pick gastos / ingresos based on the request.
  const isIncome = ctx.filters.type === 'incomes';
  const xs = isIncome ? rows.incomes : (rows.expenses.length > 0 ? rows.expenses : rows.incomes);
  if (xs.length === 0) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  // Sort by amount within each currency separately (can't compare ARS to USD)
  const byCurrency = new Map<string, RawRow[]>();
  for (const r of xs) {
    const c = r.currency || 'ARS';
    byCurrency.set(c, [...(byCurrency.get(c) || []), r]);
  }
  const kindLabel = isIncome ? 'ingreso' : 'gasto';
  let msg = topN === 1
    ? `🔝 *El ${kindLabel} más alto${ctx.scope}* (${ctx.rangeLabel})\n`
    : `🔝 *Top ${topN} ${kindLabel}s más altos${ctx.scope}* (${ctx.rangeLabel})\n`;
  for (const [cur, items] of byCurrency.entries()) {
    items.sort((a, b) => Number(b.amount) - Number(a.amount));
    msg += `\n*${cur}:*\n`;
    for (const r of items.slice(0, topN)) msg += renderMovementLine(r) + '\n';
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}


/**
 * view='min' — el movimiento más chico. Espejo de renderMax.
 *
 * Faltaba: financial_report era el dominio MÁS consultado y el que menos
 * vistas tenía (9 contra 10-11 del resto). No había forma de preguntar
 * "cuál fue el gasto más chico" ni "el ingreso más bajo".
 */
/**
 * Clave YYYY-MM en hora argentina. r.date llega como objeto Date desde pg:
 * `String(date).slice(0,7)` daba "Mon Feb" y de ahí Invalid Date + buckets
 * duplicados (un bucket por día de la semana en vez de uno por mes).
 */
function monthKeyAR(d: Date | string): string {
  const dt = d instanceof Date ? d : new Date(String(d));
  return dt.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).slice(0, 7);
}

function renderMin(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx, topN: number): HandlerResponse {
  const isIncome = ctx.filters.type === 'incomes';
  const xs = isIncome ? rows.incomes : (rows.expenses.length > 0 ? rows.expenses : rows.incomes);
  if (xs.length === 0) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  const byCurrency = new Map<string, RawRow[]>();
  for (const r of xs) {
    const c = r.currency || 'ARS';
    byCurrency.set(c, [...(byCurrency.get(c) || []), r]);
  }
  const kindLabel = isIncome ? 'ingreso' : 'gasto';
  let msg = topN === 1
    ? `🔽 *El ${kindLabel} más chico${ctx.scope}* (${ctx.rangeLabel})\n`
    : `🔽 *Los ${topN} ${kindLabel}s más chicos${ctx.scope}* (${ctx.rangeLabel})\n`;
  for (const [cur, items] of byCurrency.entries()) {
    items.sort((a, b) => Number(a.amount) - Number(b.amount));
    msg += `\n*${cur}:*\n`;
    for (const r of items.slice(0, topN)) msg += renderMovementLine(r) + '\n';
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

/**
 * view='avg' — promedio por movimiento y por mes.
 *
 * El promedio POR MES se calcula sobre los meses que realmente tuvieron
 * movimientos, no sobre el largo del rango: con "todo el historial" dividir
 * por 300 meses daría un número sin sentido.
 */
function renderAvg(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  const isIncome = ctx.filters.type === 'incomes';
  const xs = isIncome ? rows.incomes : (rows.expenses.length > 0 ? rows.expenses : rows.incomes);
  if (xs.length === 0) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  const kindLabel = isIncome ? 'ingresos' : 'gastos';
  const byCurrency = new Map<string, RawRow[]>();
  for (const r of xs) {
    const c = r.currency || 'ARS';
    byCurrency.set(c, [...(byCurrency.get(c) || []), r]);
  }
  let msg = `📊 *Promedio de ${kindLabel}${ctx.scope}*\n📅 ${ctx.rangeLabel}\n`;
  for (const [cur, items] of byCurrency.entries()) {
    const total = items.reduce((s, r) => s + Number(r.amount), 0);
    const perMovement = Math.round(total / items.length);
    const months = new Set(items.map(r => monthKeyAR(r.date)));
    const perMonth = Math.round(total / months.size);
    msg += `\n*${cur}:*\n`;
    msg += `• Por movimiento: ${fmtMoney(perMovement, cur)} _(${items.length} movs)_\n`;
    msg += `• Por mes: ${fmtMoney(perMonth, cur)} _(${months.size} ${months.size === 1 ? 'mes' : 'meses'} con registros)_\n`;
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

/**
 * view='monthly' — serie mes a mes.
 *
 * Existía en lluvias pero no en finanzas, que es donde más se pregunta
 * ("cómo vengo mes a mes", "gastos por mes"). Marca el mes más alto para que
 * el pico se vea sin leer toda la lista.
 */
function renderMonthly(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  const isIncome = ctx.filters.type === 'incomes';
  const both = ctx.filters.type === 'both';
  const xs = isIncome ? rows.incomes : (both ? [...rows.expenses, ...rows.incomes] : rows.expenses);
  if (xs.length === 0) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  // Solo ARS: mezclar monedas en una serie temporal daría una curva falsa.
  const ars = xs.filter(r => (r.currency || 'ARS') !== 'USD');
  if (ars.length === 0) {
    return { messages: [`Solo hay registros en USD${ctx.scope} — la serie mensual se arma en ARS.`], suggestionKey: 'report_shown' };
  }
  const byMonth = new Map<string, { exp: number; inc: number }>();
  const expIds = new Set(rows.expenses.map(r => r.id));
  for (const r of ars) {
    const k = monthKeyAR(r.date);
    const cur = byMonth.get(k) ?? { exp: 0, inc: 0 };
    if (expIds.has(r.id) && !isIncome) cur.exp += Number(r.amount);
    else cur.inc += Number(r.amount);
    byMonth.set(k, cur);
  }
  const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const peak = Math.max(...months.map(([, v]) => (isIncome ? v.inc : v.exp) || v.inc + v.exp));
  const kindLabel = isIncome ? 'Ingresos' : (both ? 'Movimientos' : 'Gastos');

  let msg = `📆 *${kindLabel} mes a mes${ctx.scope}*\n📅 ${ctx.rangeLabel}\n`;
  for (const [k, v] of months) {
    const [y, m] = k.split('-');
    const label = new Date(Date.UTC(Number(y), Number(m) - 1, 15))
      .toLocaleDateString('es-AR', { month: 'short', year: '2-digit', timeZone: 'UTC' });
    const val = isIncome ? v.inc : (both ? v.inc - v.exp : v.exp);
    const mark = !both && ((isIncome ? v.inc : v.exp) === peak) ? ' 🔺' : '';
    if (both) {
      msg += `• ${label}: ingresos ${fmtMoney(v.inc, 'ARS')} − gastos ${fmtMoney(v.exp, 'ARS')} = *${fmtMoney(val, 'ARS')}*\n`;
    } else {
      msg += `• ${label}: *${fmtMoney(val, 'ARS')}*${mark}\n`;
    }
  }
  const totalArs = months.reduce((s, [, v]) => s + (isIncome ? v.inc : (both ? v.inc - v.exp : v.exp)), 0);
  msg += `━━━━━━━━━━━━━━\n*Total: ${fmtMoney(totalArs, 'ARS')}*`;
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}
function renderCompare(
  a: { expenses: RawRow[]; incomes: RawRow[] },
  b: { expenses: RawRow[]; incomes: RawRow[] },
  opts: { labelA: string; labelB: string; type: string },
): HandlerResponse {
  const collectTotals = (set: { expenses: RawRow[]; incomes: RawRow[] }) => {
    const rows = opts.type === 'incomes' ? set.incomes : set.expenses;
    return sumByCurrency(rows);
  };
  const ta = collectTotals(a);
  const tb = collectTotals(b);
  const currencies = new Set([...Object.keys(ta), ...Object.keys(tb)]);
  let msg = `📊 *Comparación: ${opts.labelA} vs ${opts.labelB}*\n`;
  for (const cur of currencies) {
    const va = ta[cur] || 0;
    const vb = tb[cur] || 0;
    msg += `\n${cur}:\n`;
    msg += `• ${opts.labelA}: ${fmtMoney(va, cur)}\n`;
    msg += `• ${opts.labelB}: ${fmtMoney(vb, cur)}\n`;
    if (vb > 0) {
      const pct = Math.round(((va - vb) / vb) * 100);
      msg += `Δ: ${pct >= 0 ? '+' : ''}${pct}%\n`;
    }
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

// --- top_locations: rank by plot or field (mirror of top_categories but per-location) ---
function renderTopLocations(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  const isIncome = ctx.filters.type === 'incomes';
  const xs = isIncome ? rows.incomes : rows.expenses;
  const label = isIncome ? 'ingresos' : 'gastos';
  const dim = ctx.filters.groupBy === 'field' ? 'field_name' : 'plot_name';
  const dimLabel = ctx.filters.groupBy === 'field' ? 'campos' : 'lotes';
  if (xs.length === 0) {
    return { messages: [`No hay ${label}${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  const byCurrency = new Map<string, Map<string, number>>();
  for (const r of xs) {
    const loc = (r as RawRow & Record<string, string | null>)[dim] || 'Sin asignar';
    const cur = r.currency || 'ARS';
    const inner = byCurrency.get(cur) || new Map<string, number>();
    inner.set(loc, (inner.get(loc) || 0) + Number(r.amount));
    byCurrency.set(cur, inner);
  }
  let msg = `🏆 *Top ${dimLabel} por ${label}${ctx.scope}*\n📅 ${ctx.rangeLabel}\n`;
  for (const [cur, inner] of byCurrency.entries()) {
    const ranked = [...inner.entries()].sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((s, [, v]) => s + v, 0);
    msg += `\n*${cur}:*\n`;
    let i = 1;
    for (const [loc, sum] of ranked.slice(0, 10)) {
      const pct = total > 0 ? Math.round((sum / total) * 100) : 0;
      msg += `${i}. ${loc}: ${fmtMoney(sum, cur)} (${pct}%)\n`;
      i++;
    }
    msg += `*Total: ${fmtMoney(total, cur)}*\n`;
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

// --- balance: ingresos - gastos, optionally grouped by plot/field/category/month ---
function renderBalance(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  const { expenses, incomes } = rows;
  if (expenses.length === 0 && incomes.length === 0) {
    return { messages: [`No hay movimientos${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  const gb = ctx.filters.groupBy;
  const bucket = (xs: RawRow[], keyOf: (r: RawRow) => string): Map<string, Record<string, number>> => {
    const m = new Map<string, Record<string, number>>();
    for (const r of xs) {
      const k = keyOf(r);
      const cur = r.currency || 'ARS';
      const inner = m.get(k) || {};
      inner[cur] = (inner[cur] || 0) + Number(r.amount);
      m.set(k, inner);
    }
    return m;
  };
  const keyOf: (r: RawRow) => string =
    gb === 'plot' ? (r) => r.plot_name || 'Sin lote' :
    gb === 'field' ? (r) => r.field_name || 'Sin campo' :
    gb === 'month' ? (r) => {
      const d = new Date(r.date);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    } :
    gb === 'category' ? (r) => r.category || 'Sin categoría' :
    () => '__all__';

  const ePer = bucket(expenses, keyOf);
  const iPer = bucket(incomes, keyOf);
  const allKeys = new Set([...ePer.keys(), ...iPer.keys()]);

  const netLine = (ing: Record<string, number>, gas: Record<string, number>): string => {
    const currencies = new Set([...Object.keys(ing), ...Object.keys(gas)]);
    const lines: string[] = [];
    for (const cur of currencies) {
      const i = ing[cur] || 0;
      const g = gas[cur] || 0;
      const net = i - g;
      const sign = net >= 0 ? '🟢' : '🔴';
      lines.push(`${sign} ${cur}: ingresos ${fmtMoney(i, cur)} − gastos ${fmtMoney(g, cur)} = *${fmtMoney(net, cur)}*`);
    }
    return lines.join('\n');
  };

  if (gb !== 'plot' && gb !== 'field' && gb !== 'category' && gb !== 'month') {
    const ing = iPer.get('__all__') || {};
    const gas = ePer.get('__all__') || {};
    return {
      messages: [`💰 *Balance${ctx.scope}*\n📅 ${ctx.rangeLabel}\n\n${netLine(ing, gas)}`],
      suggestionKey: 'report_shown',
    };
  }

  const groupLabel = gb === 'plot' ? 'lote' : gb === 'field' ? 'campo' : gb === 'month' ? 'mes' : 'categoría';
  const groupsAsNet = [...allKeys].map(k => {
    const ing = iPer.get(k) || {};
    const gas = ePer.get(k) || {};
    const currencies = new Set([...Object.keys(ing), ...Object.keys(gas)]);
    const nets: Record<string, number> = {};
    for (const cur of currencies) nets[cur] = (ing[cur] || 0) - (gas[cur] || 0);
    const sortVal = Math.abs(nets['ARS'] || 0) + Math.abs(nets['USD'] || 0) * 1000;
    return { k, ing, gas, sortVal };
  }).sort((a, b) => gb === 'month' ? a.k.localeCompare(b.k) : b.sortVal - a.sortVal);

  let msg = `💰 *Balance por ${groupLabel}${ctx.scope}*\n📅 ${ctx.rangeLabel}\n`;
  for (const g of groupsAsNet.slice(0, 12)) {
    msg += `\n*${g.k}*\n${netLine(g.ing, g.gas)}\n`;
  }
  const totIng: Record<string, number> = {};
  const totGas: Record<string, number> = {};
  for (const r of incomes) {
    const cur = r.currency || 'ARS';
    totIng[cur] = (totIng[cur] || 0) + Number(r.amount);
  }
  for (const r of expenses) {
    const cur = r.currency || 'ARS';
    totGas[cur] = (totGas[cur] || 0) + Number(r.amount);
  }
  msg += `\n━━━━━━━━━━━━━━\n*Total ${ctx.rangeLabel}:*\n${netLine(totIng, totGas)}`;
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

// --- volume: physical quantity (tn / litros / bolsas / kg) per category, expenses OR incomes ---
// Strategy: keep separate buckets per unit-family because we can't compare litros vs tn.
// Show movements when filtered to one category; show ranked summary when scoping by all.
function renderVolume(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx): HandlerResponse {
  const isIncome = ctx.filters.type === 'incomes' || (rows.incomes.length > 0 && rows.expenses.length === 0);
  const xs = isIncome ? rows.incomes : rows.expenses;
  const verb = isIncome ? 'vendido' : 'comprado';
  if (xs.length === 0) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  // Family = mass / volume / count. We aggregate to a base unit per family so 1 kg + 1 tn add correctly.
  type Family = 'mass' | 'volume' | 'count' | 'unknown';
  const classify = (u: unknown): { family: Family; base: number; baseLabel: string } => {
    const unit = String(u || '').toLowerCase().trim();
    // mass → kg
    if (unit === 'tn' || unit.startsWith('tonel')) return { family: 'mass', base: 1000, baseLabel: 'kg' };
    if (unit === 'qq' || unit.startsWith('quint')) return { family: 'mass', base: 100, baseLabel: 'kg' };
    if (unit === 'kg') return { family: 'mass', base: 1, baseLabel: 'kg' };
    if (unit === 'bolsas') return { family: 'mass', base: 40, baseLabel: 'kg' }; // bolsa ≈ 40 kg AR
    // volume → litros
    if (unit === 'lt' || unit === 'l' || unit === 'litros' || unit === 'litro') return { family: 'volume', base: 1, baseLabel: 'lt' };
    if (unit === 'ml' || unit === 'cc') return { family: 'volume', base: 0.001, baseLabel: 'lt' };
    // count
    if (unit === 'u' || unit === 'unidad' || unit === 'unidades') return { family: 'count', base: 1, baseLabel: 'u' };
    return { family: 'unknown', base: 1, baseLabel: unit || '?' };
  };

  // Group by category × family. Track base-unit total + per-row details + per-currency revenue/cost.
  type Bucket = { totalBase: number; baseLabel: string; rowsWithQty: number; totalRows: number; revenue: Record<string, number>; rows: { date: string | Date; qty: number; unit: string; baseValue: number }[] };
  const map = new Map<string, Map<Family, Bucket>>();
  for (const r of xs) {
    const inner = map.get(r.category) || new Map<Family, Bucket>();
    const { family, base, baseLabel } = classify(r.unit);
    const b = inner.get(family) || { totalBase: 0, baseLabel, rowsWithQty: 0, totalRows: 0, revenue: {}, rows: [] };
    b.totalRows++;
    const qty = r.quantity != null && Number.isFinite(Number(r.quantity)) ? Number(r.quantity) : null;
    if (qty != null && qty > 0) {
      const baseValue = qty * base;
      b.totalBase += baseValue;
      b.rowsWithQty++;
      b.rows.push({ date: r.date, qty, unit: String(r.unit || ''), baseValue });
    }
    const cur = r.currency || 'ARS';
    b.revenue[cur] = (b.revenue[cur] || 0) + Number(r.amount);
    inner.set(family, b);
    map.set(r.category, inner);
  }

  // Format a "mass" total as the most legible unit (tn if >= 1000kg, else kg).
  const fmtBaseTotal = (total: number, family: Family, baseLabel: string): string => {
    if (family === 'mass') {
      if (total >= 1000) return `${(total / 1000).toLocaleString('es-AR', { maximumFractionDigits: 2 })} tn`;
      return `${total.toLocaleString('es-AR', { maximumFractionDigits: 0 })} kg`;
    }
    if (family === 'volume') return `${total.toLocaleString('es-AR', { maximumFractionDigits: 2 })} lt`;
    if (family === 'count') return `${total.toLocaleString('es-AR', { maximumFractionDigits: 0 })} u`;
    return `${total.toLocaleString('es-AR', { maximumFractionDigits: 2 })} ${baseLabel}`;
  };

  // If filtering to one category AND only one family, show detail list (more useful for "total de soja").
  const singleCat = ctx.filters.category || (ctx.filters.categories && ctx.filters.categories.length === 1 ? ctx.filters.categories[0] : null);
  const firstCatBuckets = singleCat ? map.get(singleCat) : null;
  if (firstCatBuckets && firstCatBuckets.size === 1) {
    const [family, b] = [...firstCatBuckets.entries()][0];
    // Build a scope label that omits the category (already in the title)
    const scopeWithoutCat = buildScopeLabel({ ...ctx.filters, category: null, categories: undefined });
    let msg = `📦 *Total de ${singleCat} ${verb}${scopeWithoutCat}*\n📅 ${ctx.rangeLabel}\n\n`;
    if (b.rows.length === 0) {
      msg += '_(no hay registros con cantidad cargada)_';
    } else {
      const sortedRows = [...b.rows].sort((a, b2) => new Date(b2.date).getTime() - new Date(a.date).getTime());
      for (const r of sortedRows) {
        const qtyLabel = `${r.qty.toLocaleString('es-AR', { maximumFractionDigits: 2 })} ${r.unit || ''}`.trim();
        msg += `• ${fmtDay(r.date)} — ${qtyLabel}\n`;
      }
      msg += `\n*Total ${verb}: ${fmtBaseTotal(b.totalBase, family, b.baseLabel)}*`;
      if (b.rowsWithQty < b.totalRows) {
        msg += `  _(${b.rowsWithQty}/${b.totalRows} registros con cantidad)_`;
      }
      // Avg USD/tn or USD/lt if applicable. Round to integer for legibility
      // (avoid "USD 295,455" which looks like 295k due to es-AR decimal comma).
      if (b.totalBase > 0 && (b.revenue['USD'] || 0) > 0) {
        if (family === 'mass') {
          const avgPerTn = Math.round((b.revenue['USD'] || 0) / (b.totalBase / 1000));
          msg += `\n   • ~${fmtMoney(avgPerTn, 'USD')}/tn promedio`;
        } else if (family === 'volume') {
          const avgPerLt = Math.round((b.revenue['USD'] || 0) / b.totalBase);
          msg += `\n   • ~${fmtMoney(avgPerLt, 'USD')}/lt promedio`;
        }
      }
    }
    return { messages: [msg.trim()], suggestionKey: 'report_shown' };
  }

  // Multi-category or multi-family view: ranked summary per family
  const ranked = [...map.entries()].sort((a, b) => {
    const sumA = [...a[1].values()].reduce((s, x) => s + (x.totalBase || 0), 0);
    const sumB = [...b[1].values()].reduce((s, x) => s + (x.totalBase || 0), 0);
    return sumB - sumA;
  });
  let msg = `📦 *Volumen ${verb}${ctx.scope}*\n📅 ${ctx.rangeLabel}\n`;
  for (const [cat, families] of ranked) {
    msg += `\n*${cat}*`;
    for (const [family, b] of families.entries()) {
      const label = b.totalBase > 0 ? fmtBaseTotal(b.totalBase, family, b.baseLabel) : '— (sin cantidad cargada)';
      msg += `\n   • ${label}`;
      if (b.rowsWithQty < b.totalRows) msg += `  _(${b.rowsWithQty}/${b.totalRows})_`;
      if (b.totalBase > 0 && (b.revenue['USD'] || 0) > 0 && family === 'mass') {
        const avg = Math.round((b.revenue['USD'] || 0) / (b.totalBase / 1000));
        msg += `\n     ~${fmtMoney(avg, 'USD')}/tn`;
      }
    }
  }
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

// --- last: most recent N records, sorted by date desc ---
function renderLast(rows: { expenses: RawRow[]; incomes: RawRow[] }, ctx: RenderCtx, topN: number): HandlerResponse {
  const isIncome = ctx.filters.type === 'incomes';
  const xs = isIncome ? rows.incomes : (rows.expenses.length > 0 ? rows.expenses : rows.incomes);
  if (xs.length === 0) {
    return { messages: [`No hay registros${ctx.scope} (${ctx.rangeLabel}).`], suggestionKey: 'report_shown' };
  }
  const sorted = [...xs].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()).slice(0, topN);
  const kindLabel = isIncome ? 'ingreso' : 'movimiento';
  const title = topN === 1 ? `📅 *Último ${kindLabel}${ctx.scope}*` : `📅 *Últimos ${topN} ${kindLabel}s${ctx.scope}*`;
  let msg = title + '\n';
  for (const r of sorted) msg += renderMovementLine(r) + '\n';
  return { messages: [msg.trim()], suggestionKey: 'report_shown' };
}

/**
 * Ítem de GRANO a descontar por una venta: categoría 'granos', del campo de la
 * venta si lo hay ahí. Antes buscaba "soja" por substring en todo el stock y
 * proponía descontar "Semilla soja" (STK-8, auditoría oct 2026).
 */
async function findGrainStockItem(
  stockService: import('../stock/stock.service.js').StockService,
  userId: UserId, crop: string, fieldId: number | null | undefined,
) {
  return (fieldId ? await stockService.findProduct(userId, crop, undefined, { fieldId, category: 'granos' }) : null)
    ?? await stockService.findProduct(userId, crop, undefined, { category: 'granos' });
}
