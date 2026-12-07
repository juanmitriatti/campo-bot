/**
 * Comprar, deber y pagar son tres cosas distintas.
 *
 * Hasta acá todo gasto con monto era, implícitamente, plata que ya salió. Una
 * compra a crédito quedaba igual que una pagada y no había forma de contestar
 * "¿cuánto debo?" ni "¿cuánto pagué de verdad?".
 *
 * Modelo (migración 148), sin tocar lo que ya suman los reportes:
 *   - el GASTO sigue siendo lo comprado/devengado (expenses.amount);
 *   - cada gasto tiene su condición de pago (`payment_status`) y lo pagado
 *     hasta ahora (`paid_amount`); lo que falta es amount − paid_amount;
 *   - cada pago es una fila de `expense_payments` (un gasto se puede pagar en
 *     varias veces sin tocar ni duplicar la compra).
 * `unknown` = nadie dijo cómo se pagó (todo lo anterior a esta migración): no se
 * cuenta como pagado ni como deuda.
 *
 * Fuente ÚNICA de la condición de pago: cualquier regla nueva va acá.
 */
import { pool, withTransaction } from '../../config/db.js';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { formatMoney } from '../../utils/format-money.js';
import { mentionsPurchase, paymentCue } from '../../utils/lexicon.js';
import type { InteractiveMessage, UserId } from '../../types/index.js';

export type PaymentStatus = 'unknown' | 'paid' | 'credit' | 'partial' | 'pending';
export const PAYMENT_PREFIX = 'pay_';
export const DEBT_PREFIX = 'paydebt_';

const STATUS_LABEL: Record<PaymentStatus, string> = {
  unknown: 'sin información de pago', paid: 'pagado', credit: 'a crédito', partial: 'pago parcial', pending: 'pendiente de pago',
};

export interface PayableRow {
  id: number; category: string; description: string | null; product: string | null;
  amount: number; paid: number; outstanding: number; currency: string;
  status: PaymentStatus; date: string;
}

/** Lo que el mensaje dice del pago y si es una compra. Idempotente: se puede llamar en cada capa. */
export function readPaymentIntent(text: string | null | undefined): { cue: 'paid' | 'credit' | null; isPurchase: boolean } {
  return { cue: paymentCue(text ?? ''), isPurchase: mentionsPurchase(text ?? '') };
}

async function loadOwned(userId: UserId, expenseId: number) {
  const { rows } = await pool.query(
    `SELECT id, amount::float AS amount, paid_amount::float AS paid, currency, category, description, payment_status AS status
       FROM expenses WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
    [expenseId, Number(userId)],
  );
  return rows[0] as { id: number; amount: number; paid: number; currency: string; category: string; description: string | null; status: PaymentStatus } | undefined;
}

/**
 * Fija la condición de pago de un gasto. `paid`: se registra el pago del saldo.
 * `credit` / `pending`: queda como deuda (no se registra ningún pago).
 */
export async function setPaymentCondition(
  userId: UserId, expenseId: number, status: Exclude<PaymentStatus, 'unknown' | 'partial'>,
): Promise<{ amount: number; outstanding: number; currency: string; category: string } | null> {
  return withTransaction(async () => {
    const e = await loadOwned(userId, expenseId);
    if (!e) return null;
    if (status === 'paid') {
      const rest = Math.round((e.amount - e.paid) * 100) / 100;
      if (rest > 0) {
        await pool.query(`INSERT INTO expense_payments (expense_id, user_id, amount) VALUES ($1, $2, $3)`, [e.id, Number(userId), rest]);
      }
      await pool.query(`UPDATE expenses SET payment_status = 'paid', paid_amount = amount WHERE id = $1`, [e.id]);
      console.log(`[PAYMENT] gasto ${e.id}: pagado (${rest} ${e.currency})`);
      return { amount: e.amount, outstanding: 0, currency: e.currency, category: e.category };
    }
    await pool.query(`UPDATE expenses SET payment_status = $2 WHERE id = $1`, [e.id, e.paid > 0 ? 'partial' : status]);
    console.log(`[PAYMENT] gasto ${e.id}: ${status} (deuda ${e.amount - e.paid} ${e.currency})`);
    return { amount: e.amount, outstanding: Math.round((e.amount - e.paid) * 100) / 100, currency: e.currency, category: e.category };
  });
}

/** Un pago (total o parcial) sobre un gasto. No toca el monto de la compra. */
export async function addPayment(
  userId: UserId, expenseId: number, amount: number,
): Promise<{ ok: true; paid: number; outstanding: number; currency: string; category: string } | { ok: false; reason: 'not_found' | 'too_much' | 'invalid'; outstanding?: number; currency?: string }> {
  if (!(amount > 0)) return { ok: false, reason: 'invalid' };
  return withTransaction(async () => {
    const e = await loadOwned(userId, expenseId);
    if (!e) return { ok: false as const, reason: 'not_found' as const };
    const rest = Math.round((e.amount - e.paid) * 100) / 100;
    if (amount > rest + 0.005) return { ok: false as const, reason: 'too_much' as const, outstanding: rest, currency: e.currency };
    const paid = Math.round((e.paid + amount) * 100) / 100;
    const left = Math.round((e.amount - paid) * 100) / 100;
    await pool.query(`INSERT INTO expense_payments (expense_id, user_id, amount) VALUES ($1, $2, $3)`, [e.id, Number(userId), amount]);
    await pool.query(`UPDATE expenses SET paid_amount = $2, payment_status = $3 WHERE id = $1`, [e.id, paid, left <= 0 ? 'paid' : 'partial']);
    console.log(`[PAYMENT] gasto ${e.id}: pago de ${amount} ${e.currency} — saldo ${left}`);
    return { ok: true as const, paid, outstanding: left, currency: e.currency, category: e.category };
  });
}

/** "¿Cómo fue el pago?": cuatro opciones, un solo uso por token. */
export function paymentQuestion(expenseId: number, amount: number, currency: string): InteractiveMessage {
  const token = callbackPayloadStore.set(JSON.stringify({ expenseId }));
  return {
    type: 'list',
    body: `💳 ¿Cómo fue el pago de los *${formatMoney(amount, currency)}*?`,
    buttonText: 'Elegir',
    sections: [{
      title: 'Condición de pago',
      rows: [
        { id: `${PAYMENT_PREFIX}${token}_paid`, title: 'Pagado', description: 'Ya salió la plata.' },
        { id: `${PAYMENT_PREFIX}${token}_credit`, title: 'A crédito', description: 'Queda como deuda con el proveedor.' },
        { id: `${PAYMENT_PREFIX}${token}_partial`, title: 'Pago parcial', description: 'Pagué una parte; el resto queda como deuda.' },
        { id: `${PAYMENT_PREFIX}${token}_pending`, title: 'Pendiente de pago', description: 'Todavía no pagué nada.' },
      ],
    }],
  };
}

export function readPaymentTap(callbackId: string): { expenseId: number; status: 'paid' | 'credit' | 'partial' | 'pending' } | null {
  const m = callbackId.match(/^pay_([A-Za-z0-9_-]{8})_(paid|credit|partial|pending)$/);
  if (!m) return null;
  const raw = callbackPayloadStore.get(m[1]);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as { expenseId?: number };
    return Number(p.expenseId) > 0 ? { expenseId: Number(p.expenseId), status: m[2] as never } : null;
  } catch { return null; }
}

/**
 * Qué hacer con el pago de un gasto recién guardado:
 *   - el mensaje ya lo dijo ("pagué", "a crédito") → se fija y se informa en una línea;
 *   - es una compra y no lo dijo → se pregunta (la condición queda `unknown` hasta que conteste);
 *   - cualquier otro gasto → no se pregunta nada.
 */
export async function paymentFollowUp(
  userId: UserId,
  expenseId: number | null | undefined,
  data: { amount: number; currency?: string | null; paymentCue?: 'paid' | 'credit' | null; isPurchase?: boolean },
): Promise<{ line: string | null; ask: InteractiveMessage | null }> {
  if (!expenseId || !(Number(data.amount) > 0)) return { line: null, ask: null };
  const currency = data.currency === 'USD' ? 'USD' : 'ARS';
  try {
    if (data.paymentCue === 'paid') {
      await setPaymentCondition(userId, expenseId, 'paid');
      // Lo normal ("gasté", "pagué"): se anota como pagado sin agregar ruido a la respuesta.
      return { line: null, ask: null };
    }
    if (data.paymentCue === 'credit') {
      await setPaymentCondition(userId, expenseId, 'credit');
      return { line: `📅 A crédito: quedan *${formatMoney(Number(data.amount), currency)}* como deuda. Escribí *mis deudas* para verla o pagarla.`, ask: null };
    }
  } catch (err) {
    console.warn('[PAYMENT] no pude fijar la condición de pago:', (err as Error).message);
    return { line: null, ask: null };
  }
  if (!data.isPurchase) return { line: null, ask: null };
  return { line: null, ask: paymentQuestion(expenseId, Number(data.amount), currency) };
}

/** Compras con saldo pendiente (a crédito, parciales o pendientes), las más viejas primero. */
export async function listPayables(userId: UserId): Promise<PayableRow[]> {
  const { rows } = await pool.query(
    `SELECT id, category, description, product, amount::float AS amount, paid_amount::float AS paid,
            (amount - paid_amount)::float AS outstanding, currency, payment_status AS status, expense_date::text AS date
       FROM expenses
      WHERE user_id = $1 AND deleted_at IS NULL
        AND payment_status IN ('credit', 'partial', 'pending') AND amount > paid_amount
      ORDER BY expense_date, id`,
    [Number(userId)],
  );
  return rows;
}

/** Total adeudado por moneda, para una línea en los reportes. */
export async function payablesTotals(userId: UserId): Promise<Array<{ currency: string; total: number; count: number }>> {
  const { rows } = await pool.query(
    `SELECT currency, SUM(amount - paid_amount)::float AS total, COUNT(*)::int AS count
       FROM expenses
      WHERE user_id = $1 AND deleted_at IS NULL
        AND payment_status IN ('credit', 'partial', 'pending') AND amount > paid_amount
      GROUP BY currency ORDER BY currency`,
    [Number(userId)],
  );
  return rows;
}

/**
 * "pagué 300 mil de la urea" cuando hay una compra de eso con saldo: puede ser
 * el pago de esa deuda (y no un gasto nuevo, que la contaría dos veces).
 */
export async function findMatchingPayable(
  userId: UserId, data: { amount: number; currency?: string | null; category?: string | null; description?: string | null; product?: string | null },
): Promise<PayableRow | null> {
  const currency = data.currency === 'USD' ? 'USD' : 'ARS';
  const terms = [data.product, data.description].filter((t): t is string => typeof t === 'string' && t.trim().length >= 3).map(t => `%${t.trim().toLowerCase()}%`);
  const { rows } = await pool.query(
    `SELECT id, category, description, product, amount::float AS amount, paid_amount::float AS paid,
            (amount - paid_amount)::float AS outstanding, currency, payment_status AS status, expense_date::text AS date
       FROM expenses
      WHERE user_id = $1 AND deleted_at IS NULL AND currency = $2
        AND payment_status IN ('credit', 'partial', 'pending') AND (amount - paid_amount) >= $3
        -- La categoría comodín no identifica una deuda: "gasté 50 mil en alambre"
        -- (Otros) no es el pago de otra compra que también cayó en «Otros».
        AND ((LOWER(category) = LOWER($4) AND LOWER($4) NOT IN ('', 'otros'))
             OR LOWER(COALESCE(product, '')) LIKE ANY($5) OR LOWER(COALESCE(description, '')) LIKE ANY($5))
      ORDER BY (LOWER(COALESCE(product, '')) LIKE ANY($5) OR LOWER(COALESCE(description, '')) LIKE ANY($5)) DESC, expense_date, id
      LIMIT 1`,
    [Number(userId), currency, Number(data.amount), data.category ?? '', terms],
  );
  return rows[0] ?? null;
}

export function describePayable(p: Pick<PayableRow, 'category' | 'description' | 'product' | 'outstanding' | 'amount' | 'currency' | 'status'>): string {
  const what = p.product || p.description || p.category;
  const detail = what && what.toLowerCase() !== p.category.toLowerCase() ? ` (${what})` : '';
  const of = p.outstanding < p.amount ? ` de ${formatMoney(p.amount, p.currency)}` : '';
  return `*${p.category}*${detail} — debés ${formatMoney(p.outstanding, p.currency)}${of} · ${STATUS_LABEL[p.status]}`;
}
