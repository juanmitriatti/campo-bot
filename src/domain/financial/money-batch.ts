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
 */
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { dismissButton } from '../../middleware/dismiss-button.js';
import { formatMoney } from '../../utils/format-money.js';
import type { InteractiveMessage, ParseResult } from '../../types/index.js';

export const MONEY_BATCH_PREFIX = 'mbatch_ok_';

export interface MoneyBatchPlan { results: ParseResult[]; text: string }

type MoneyData = {
  amount?: number; category?: string; description?: string; currency?: string;
  plot?: string; plotName?: string; field?: string; fieldName?: string;
  quantity?: number | null; unit?: string | null; buyer?: string | null; price_status?: string | null;
};
const kindOf = (r: ParseResult): string => String((r.intent as { type?: string }).type ?? '');
const dataOf = (r: ParseResult): MoneyData => ((r.intent as { data?: MoneyData }).data ?? {}) as MoneyData;

/** ¿Todas las acciones del mensaje son gastos o ingresos (y hay dos o más)? */
export function isMoneyBatch(results: ParseResult[] | undefined): boolean {
  return !!results && results.length >= 2 && results.every(r => kindOf(r) === 'expense' || kindOf(r) === 'income');
}

function line(r: ParseResult, i: number): string {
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
  console.log(`[INTERCEPT] ${n} registros de plata en un mensaje: se muestran para confirmar antes de guardar`);
  return {
    type: 'buttons',
    body: `¿Confirmo estos ${n} registros?\n\n${plan.results.map(line).join('\n')}\n\nSi algo está mal, tocá *Cancelar* y mandámelo de nuevo.\n_Todavía no guardé nada._`,
    buttons: [
      { id: `${MONEY_BATCH_PREFIX}${token}`, title: 'Confirmar todo' },
      dismissButton('Cancelar', '👌 Listo, no guardé ninguno de esos registros.'),
    ],
  };
}

export function readMoneyBatch(callbackId: string): MoneyBatchPlan | null {
  if (!callbackId.startsWith(MONEY_BATCH_PREFIX)) return null;
  const raw = callbackPayloadStore.get(callbackId.slice(MONEY_BATCH_PREFIX.length));
  if (!raw) return null;
  try {
    const plan = JSON.parse(raw) as MoneyBatchPlan;
    return isMoneyBatch(plan.results) ? plan : null;
  } catch {
    return null;
  }
}
