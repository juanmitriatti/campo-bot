/**
 * Varios gastos / ingresos en un mensaje: interpretar → PREPARAR → persistir
 * (dic 2026, nota de Juan sobre «Dos gastos en un mensaje»).
 *
 * "gasté 80 lucas en gasoil y 120 en semillas" se guardaba directo, sin tarjeta:
 * un compuesto desactivaba la confirmación, así que el usuario no veía que las
 * semillas habían quedado como Combustible hasta mirar el reporte. Ahora, con
 * `confirm_before_save` activo, un mensaje cuyas acciones son TODAS de plata se
 * prepara y se muestra en una sola tarjeta; se escribe recién con «Confirmar
 * todo», por el mismo CompoundExecutor (una transacción: todo o nada).
 *
 * El plan viaja detrás del botón (callback-payload-store: 24 h, sobrevive a un
 * deploy, atado al usuario) y el botón es de un solo uso: un doble toque no
 * guarda dos veces. Un mensaje que mezcla plata con otras acciones sigue como
 * antes (invariante 7: un compuesto mixto no se frena).
 *
 * «Corregir uno»: se elige un registro, ese sale de la tarjeta y se corrige
 * aparte (su formulario, o su tarjeta de siempre, que acepta "no, eran 90");
 * el resto vuelve a mostrarse esperando su confirmación. Los tres botones de
 * una tarjeta comparten el token: confirmada o partida, esa tarjeta no vuelve
 * a valer (one-shot por token).
 */
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { dismissButton } from '../../middleware/dismiss-button.js';
import { formatMoney } from '../../utils/format-money.js';
import { describeAction } from '../action-label.js';
import { getSetting } from '../../services/settings.service.js';
import type { InteractiveMessage, ParseResult } from '../../types/index.js';

/** Qué mensajes de varias acciones se preparan y se confirman antes de guardar. */
export type PreparedScope = 'off' | 'money' | 'all';

export const MONEY_BATCH_PREFIX = 'mbatch_ok_';
export const MONEY_BATCH_EDIT_PREFIX = 'mbatch_edit_';
export const MONEY_BATCH_PICK_PREFIX = 'mbatch_pick_';

export interface MoneyBatchPlan { results: ParseResult[]; text: string }

type MoneyData = {
  amount?: number; category?: string; description?: string; currency?: string;
  plot?: string; plotName?: string; field?: string; fieldName?: string;
  quantity?: number | null; unit?: string | null; buyer?: string | null; price_status?: string | null;
};
const kindOf = (r: ParseResult): string => String((r.intent as { type?: string }).type ?? '');
const dataOf = (r: ParseResult): MoneyData => ((r.intent as { data?: MoneyData }).data ?? {}) as MoneyData;

let scopeOverride: PreparedScope | null = null;
/** Test seam: fija el alcance sin tocar el setting (que es global a la base). */
export function setPreparedScopeForTests(scope: PreparedScope | null): void { scopeOverride = scope; }

/** Alcance vigente (setting `PREPARED_BATCH_SCOPE`, grupo bot; por defecto solo plata). */
export async function preparedScope(): Promise<PreparedScope> {
  if (scopeOverride) return scopeOverride;
  const raw = String((await getSetting('PREPARED_BATCH_SCOPE')) ?? '').trim().toLowerCase();
  return raw === 'all' || raw === 'off' ? raw : 'money';
}

const isMoney = (r: ParseResult): boolean => kindOf(r) === 'expense' || kindOf(r) === 'income';
const commandOf = (r: ParseResult): Record<string, unknown> | null =>
  (kindOf(r) === 'command' ? ((r.intent as { data?: Record<string, unknown> }).data ?? null) : null);
/** Un registro que se puede mostrar y confirmar: plata, o una acción con rótulo. */
const isPreparable = (r: ParseResult): boolean => {
  if (isMoney(r)) return true;
  const c = commandOf(r);
  return !!c && describeAction(String(c.command), c) !== null;
};

/** ¿Todas las acciones del mensaje son gastos o ingresos (y hay dos o más)? */
export function isMoneyBatch(results: ParseResult[] | undefined): boolean {
  return !!results && results.length >= 2 && results.every(isMoney);
}

/**
 * Interpretar → PREPARAR → persistir, para cualquier mensaje con varias
 * acciones (nota de Juan, dic 2026): si TODAS son registros que se pueden
 * mostrar, se muestran juntos y se guardan recién con «Confirmar todo». Con una
 * sola acción que no se puede mostrar (crear un campo, una consulta) el mensaje
 * sigue como siempre: no se prepara a medias.
 */
export function isPreparableBatch(results: ParseResult[] | undefined, scope: PreparedScope): boolean {
  if (scope === 'off' || !results || results.length < 2) return false;
  return scope === 'money' ? results.every(isMoney) : results.every(isPreparable);
}

/** Rótulo corto de un registro, para elegirlo en una lista. */
function shortLabel(r: ParseResult, i: number): string {
  if (!isMoney(r)) {
    const c = commandOf(r) as Record<string, unknown>;
    return String(describeAction(String(c.command), c));
  }
  const d = dataOf(r);
  const amount = Number(d.amount) > 0 ? formatMoney(Number(d.amount), d.currency === 'USD' ? 'USD' : 'ARS') : 'sin monto';
  // El monto primero: los botones cortan a 20 caracteres y "$80" por "$80.000" confunde.
  void i;
  return `${amount} ${d.category?.trim() || d.description?.trim() || (kindOf(r) === 'income' ? 'Ingreso' : 'Gasto')}`;
}

/** Renglón de una acción que no es plata: qué es, dónde y cuándo. */
function actionLine(r: ParseResult, i: number): string {
  const c = commandOf(r) as Record<string, unknown>;
  const where = c.plotName ?? c.plot ?? c.destPlot ?? c.corralName ?? c.fieldName ?? c.field;
  const ha = Number(c.hectares) > 0 ? ` · ${Number(c.hectares)} ha` : '';
  const mm = Number(c.mm) > 0 ? ` · ${Number(c.mm)} mm` : '';
  const price = Number(c.unit_price_ars ?? c.unit_price_usd) > 0
    ? ` · ${formatMoney(Number(c.unit_price_ars ?? c.unit_price_usd), c.unit_price_usd ? 'USD' : 'ARS')} c/u` : '';
  const when = typeof c.eventDate === 'string' && c.eventDate ? ` · ${c.eventDate.split('-').reverse().slice(0, 2).join('/')}` : '';
  return `${i + 1}. 📝 ${describeAction(String(c.command), c)}${where ? ` · ${String(where)}` : ''}${ha}${mm}${price}${when}`;
}

function line(r: ParseResult, i: number): string {
  if (!isMoney(r)) return actionLine(r, i);
  const d = dataOf(r);
  const income = kindOf(r) === 'income';
  const amount = Number(d.amount) > 0
    ? formatMoney(Number(d.amount), d.currency === 'USD' ? 'USD' : 'ARS')
    : d.price_status === 'a_fijar' ? 'precio a fijar' : '_falta el monto_';
  const category = d.category?.trim() ? `*${d.category.trim()}*` : '_sin categoría_';
  const detail = d.description?.trim() && d.description.trim().toLowerCase() !== d.category?.trim().toLowerCase() ? ` (${d.description.trim()})` : '';
  const plot = d.plot ?? d.plotName;
  const field = d.field ?? d.fieldName;
  const where = plot ? ` · lote ${plot}` : field ? ` · ${field}` : '';
  return `${i + 1}. ${income ? '💰 Ingreso' : '💸 Gasto'} ${category}${detail} — ${amount}${where}`;
}

/** La tarjeta de revisión. Nada se escribe hasta «Confirmar todo». */
export function moneyBatchConfirmation(plan: MoneyBatchPlan): InteractiveMessage {
  // El primer resultado de un compuesto lleva la lista entera colgada
  // (`_compoundResults`): es circular y no es parte del plan.
  const results = plan.results.map((r) => {
    const { _compoundResults: _drop, ...rest } = r as ParseResult & { _compoundResults?: unknown };
    return rest as ParseResult;
  });
  const token = callbackPayloadStore.set(JSON.stringify({ results, text: plan.text }));
  const n = plan.results.length;
  console.log(`[INTERCEPT] ${n} registro(s) de plata para confirmar antes de guardar`);
  if (n === 1) {
    return {
      type: 'buttons',
      body: `¿Confirmo este registro?\n\n${line(plan.results[0], 0)}\n\n_Todavía no lo guardé._`,
      buttons: [
        { id: `${MONEY_BATCH_PREFIX}${token}`, title: 'Confirmar' },
        { id: `${MONEY_BATCH_PICK_PREFIX}${token}_0`, title: 'Corregir' },
        dismissButton('Cancelar', '👌 Listo, no guardé ese registro.'),
      ],
    };
  }
  return {
    type: 'buttons',
    body: `¿Confirmo estos ${n} registros?\n\n${plan.results.map(line).join('\n')}\n\nSi uno está mal, tocá *Corregir uno*.\n_Todavía no guardé nada._`,
    buttons: [
      { id: `${MONEY_BATCH_PREFIX}${token}`, title: 'Confirmar todo' },
      { id: `${MONEY_BATCH_EDIT_PREFIX}${token}`, title: 'Corregir uno' },
      dismissButton('Cancelar', '👌 Listo, no guardé ninguno de esos registros.'),
    ],
  };
}

function planOf(token: string): MoneyBatchPlan | null {
  const raw = callbackPayloadStore.get(token);
  if (!raw) return null;
  try {
    const plan = JSON.parse(raw) as MoneyBatchPlan;
    return Array.isArray(plan.results) && plan.results.length >= 1 && plan.results.every(isPreparable) ? plan : null;
  } catch {
    return null;
  }
}

/** «Corregir uno»: la lista para elegir cuál. null = la tarjeta ya no vale. */
export function moneyBatchPicker(callbackId: string): InteractiveMessage | null {
  if (!callbackId.startsWith(MONEY_BATCH_EDIT_PREFIX)) return null;
  const token = callbackId.slice(MONEY_BATCH_EDIT_PREFIX.length);
  const plan = planOf(token);
  if (!plan) return null;
  const body = '¿Cuál corregimos? Los demás quedan esperando tu confirmación.';
  const options = plan.results.map((r, i) => ({ id: `${MONEY_BATCH_PICK_PREFIX}${token}_${i}`, title: shortLabel(r, i) }));
  return options.length <= 3
    ? { type: 'buttons', body, buttons: options.map(o => ({ id: o.id, title: o.title.slice(0, 20) })) }
    : { type: 'list', body, buttonText: 'Elegir', sections: [{ title: 'Registros', rows: options.slice(0, 10).map(o => ({ id: o.id, title: o.title.slice(0, 24) })) }] };
}

/** El registro elegido y el plan con los que quedan. null = la tarjeta ya no vale. */
/** ¿El registro es un gasto o un ingreso? (los demás van por su comando). */
export function isMoneyRecord(r: ParseResult): boolean { return isMoney(r); }

export function splitMoneyBatch(callbackId: string): { picked: ParseResult; rest: MoneyBatchPlan | null; text: string } | null {
  const m = /^mbatch_pick_([A-Za-z0-9_-]{8})_(\d+)$/.exec(callbackId);
  if (!m) return null;
  const plan = planOf(m[1]);
  const index = Number(m[2]);
  if (!plan || !plan.results[index]) return null;
  const rest = plan.results.filter((_, i) => i !== index);
  return { picked: plan.results[index], rest: rest.length ? { results: rest, text: plan.text } : null, text: plan.text };
}

export function readMoneyBatch(callbackId: string): MoneyBatchPlan | null {
  if (!callbackId.startsWith(MONEY_BATCH_PREFIX)) return null;
  return planOf(callbackId.slice(MONEY_BATCH_PREFIX.length));
}
