/**
 * Una labor contada DE A PEDAZOS es un solo registro.
 *
 * "fertilicé con urea" → (se guarda, sin dosis) → "la dosis fueron doscientos
 * kilos por hectárea": el segundo mensaje no es otra labor ni una corrección
 * de cultivo: COMPLETA la que se acaba de guardar. En prod (9 dic 2026) el
 * modelo lo mandó tres veces como una corrección sin dato nuevo y la dosis
 * no quedó nunca.
 *
 * Regla: el mensaje trae una dosis (cantidad + unidad de insumo), no cuenta una
 * labor nueva (sin verbo en primera persona ni lote nombrado) y hay una
 * fumigación o fertilización SIN dosis guardada hace instantes → se le carga la
 * dosis, por id. El tipo de acción que haya elegido el modelo no cuenta.
 */
import { pool } from '../../config/db.js';
import { extractSlots } from '../../middleware/slot-extractor.js';
import { hasActionVerb } from '../../middleware/conversation-guards.js';
import { normLex, productStatedIn } from '../../utils/lexicon.js';
import { TARGET_KEY } from '../shared/record-reference.js';
import type { ParsedCommand, UserId } from '../../types/index.js';

/** Cuánto dura "recién": pasado esto, el mensaje se procesa como cualquier otro. */
const RECENT_MINUTES = 30;
const DOSE_UNITS = new Set(['kg', 'lt', 'cc', 'tn', 'qq', 'bolsas', 'kg/ha', 'lt/ha', 'cc/ha', 'tn/ha', 'qq/ha', 'bolsas/ha']);
/** Verbo de una labor NUEVA en primera persona ("apliqué", "fumigamos"): eso es otro registro. */
const NEW_LABOR_RE = /\b(?:fumigu?e|fumigamos|pulverice|pulverizamos|fertilice|fertilizamos|aplique|aplicamos|tire|tiramos|eche|echamos|abone|abonamos|sembre|sembramos|coseche|cosechamos|compre|compramos|gaste|gastamos|pague|pagamos|vendi|vendimos|otra|otro)\b/;

/** Kilos y litros que no son de un insumo: hacienda, cosecha, lluvia, plata. */
const OTHER_DOMAIN_RE = /\b(?:pes[eo]|pesa\w*|pesaje|promedio|cabezas?|animales?|terner[oa]s?|vacas?|vaquillonas?|novill\w+|toros?|hacienda|rind\w+|rinde|cosech\w+|camion\w*|llov\w+|lluvia|precio|pesos?|dolares?|stock)\b/;

export interface DoseStatement { quantity: number; unit: string; product: string | null }

/** La dosis que el mensaje agrega, o null si no es un complemento de dosis. */
export function doseStatement(text: string): DoseStatement | null {
  if (!text || /\?/.test(text) || text.length > 160) return null;
  const t = normLex(text);
  if (NEW_LABOR_RE.test(t) || OTHER_DOMAIN_RE.test(t)) return null;
  // Sin la palabra "dosis", cualquier verbo de acción cuenta otra cosa
  // ("pesé los novillos, promedio 380 kg" no es la dosis de la fumigación).
  if (!/\bdosis\b/.test(t) && hasActionVerb(text)) return null;
  const said = extractSlots(text, { type: 'activity' }) as Record<string, unknown>;
  const quantity = Number(said.quantity);
  const unit = typeof said.unit === 'string' ? said.unit : '';
  if (!(quantity > 0) || !DOSE_UNITS.has(unit)) return null;
  if (said.plot) return null;
  return { quantity, unit, product: typeof said.product === 'string' ? said.product : null };
}

const LABOR_QUESTIONS = new Set(['log_spraying', 'log_fertilization']);

/**
 * Con la pregunta de una labor abierta ("¿qué producto?", "¿qué cantidad?"),
 * ¿el mensaje trae justo el dato que falta? Entonces es la respuesta, aunque
 * su redacción ("la dosis de urea que se aplicó…") parezca una consulta.
 */
export function answersLaborQuestion(pending: { command?: string; missing?: string[] } | null | undefined, text: string): boolean {
  if (!pending?.command || !LABOR_QUESTIONS.has(pending.command) || !pending.missing?.length) return false;
  if (!text || text.includes('?') || NEW_LABOR_RE.test(normLex(text))) return false;
  const said = extractSlots(text, { type: 'activity' }) as Record<string, unknown>;
  return pending.missing.some(slot => (slot === 'product' || slot === 'quantity') && said[slot] != null && said[slot] !== '');
}

/**
 * El comando que completa la labor recién guardada, o null si el mensaje no es
 * un complemento o no hay una labor sin dosis esperándolo.
 */
export async function activityContinuation(userId: UserId, text: string): Promise<ParsedCommand | null> {
  const dose = doseStatement(text);
  if (!dose) return null;
  const { rows } = await pool.query(
    `SELECT id, event_type, product
       FROM domain_events
      WHERE user_id = $1 AND deleted_at IS NULL AND event_type IN ('spraying', 'fertilization')
        AND created_at > NOW() - make_interval(mins => $2)
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [userId, RECENT_MINUTES],
  );
  const last = rows[0] as { id: number; event_type: string; product: string | null } | undefined;
  if (!last) return null;
  const { rows: full } = await pool.query(`SELECT quantity FROM domain_events WHERE id = $1`, [last.id]);
  if (full[0]?.quantity != null) return null;
  // Nombra otro producto que el de la labor: no es su dosis.
  if (dose.product && last.product && !productStatedIn(last.product, dose.product) && !productStatedIn(dose.product, last.product)) return null;
  console.log(`[INTERCEPT] "${text.slice(0, 50)}" completa la ${last.event_type === 'spraying' ? 'fumigación' : 'fertilización'} ${last.id} recién guardada (dosis → ${dose.quantity} ${dose.unit}): no se crea otra ni se corrige otro dato`);
  return {
    command: 'edit_last_activity',
    [TARGET_KEY]: last.id,
    activityFilter: last.event_type,
    newQuantity: dose.quantity,
    newUnit: dose.unit,
    originalText: text,
  } as unknown as ParsedCommand;
}
