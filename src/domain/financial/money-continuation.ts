/**
 * Un gasto o ingreso contado DE A PEDAZOS es un solo registro.
 *
 * "gasté 80 mil" → (se guarda) → "en gasoil" → "en el norte": el modelo
 * re-arma el gasto entero en cada mensaje con el monto del historial, y cada
 * vez salía un registro nuevo (tres gastos de $80.000 por uno). El segundo y
 * el tercer mensaje no son gastos: COMPLETAN el que se acaba de guardar.
 *
 * Regla: si el mensaje no trae ningún número ni verbo de compra/venta, y hay
 * un registro del mismo monto guardado hace instantes, el mensaje lo corrige
 * (por id, con la corrección de siempre) en vez de crear otro. Si no hay tal
 * registro, sigue el camino normal.
 */
import { pool } from '../../config/db.js';
import { normLex, statesAnyNumber } from '../../utils/lexicon.js';
import { TARGET_KEY } from '../shared/record-reference.js';
import type { ParsedCommand, UserId } from '../../types/index.js';

/** Cuánto dura "recién": pasado esto, un mensaje así es un registro aparte. */
const RECENT_MINUTES = 10;
const NEW_RECORD_VERB_RE = /\b(?:compre|compramos|gaste|gastamos|pague|pagamos|abone|vendi|vendimos|cobre|cobramos|otro|otra|otros|otras)\b/;

type Kind = 'expense' | 'income';
type MoneyData = { amount?: number; currency?: string | null; category?: string | null; plot?: string | null; field?: string | null };

/** ¿El mensaje solo agrega un dato ("en gasoil", "en el norte", "era para el sur")? */
export function looksLikeComplement(text: string): boolean {
  const t = normLex(text).trim();
  return t.length > 0 && t.split(/\s+/).length <= 6 && !statesAnyNumber(text) && !NEW_RECORD_VERB_RE.test(t) && !/\?/.test(text);
}

/**
 * El comando de corrección sobre el registro recién guardado, o null si el
 * mensaje es un registro nuevo (o no hay nada que cambiarle al anterior).
 */
export async function moneyContinuation(userId: UserId, kind: Kind, data: MoneyData, text: string): Promise<ParsedCommand | null> {
  const amount = Number(data.amount);
  if (!(amount > 0) || !looksLikeComplement(text)) return null;
  const table = kind === 'expense' ? 'expenses' : 'incomes';
  const { rows } = await pool.query(
    `SELECT r.id, r.category, p.name AS plot_name
       FROM ${table} r LEFT JOIN plots p ON p.id = r.plot_id
      WHERE r.user_id = $1 AND r.deleted_at IS NULL AND r.amount = $2 AND COALESCE(r.currency, 'ARS') = $3
        AND r.created_at > NOW() - make_interval(mins => $4)
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    [userId, amount, data.currency === 'USD' ? 'USD' : 'ARS', RECENT_MINUTES],
  );
  const row = rows[0] as { id: number; category: string | null; plot_name: string | null } | undefined;
  if (!row) return null;
  const same = (a: string | null | undefined, b: string | null | undefined) => normLex(a ?? '') === normLex(b ?? '');
  const newCategory = data.category && data.category !== 'Otros' && !same(data.category, row.category) ? data.category : null;
  const newPlotName = data.plot && !same(data.plot, row.plot_name) ? data.plot : null;
  if (!newCategory && !newPlotName) return null;
  console.log(`[INTERCEPT] "${text.slice(0, 40)}" completa el ${kind === 'expense' ? 'gasto' : 'ingreso'} ${row.id} recién guardado (${[newCategory && `categoría → ${newCategory}`, newPlotName && `lote → ${newPlotName}`].filter(Boolean).join(', ')}): no se crea otro`);
  return {
    command: kind === 'expense' ? 'edit_last_expense' : 'edit_last_income',
    [TARGET_KEY]: row.id,
    newCategory,
    newPlotName,
    newFieldName: newPlotName ? (data.field ?? null) : null,
    originalText: text,
  } as unknown as ParsedCommand;
}
