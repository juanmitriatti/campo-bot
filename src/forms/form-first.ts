// Formulario SIEMPRE antes de guardar (dic 2026, decisión de producto).
//
// En siembra, cosecha y alta de hacienda el bot ya no guarda directo cuando
// entiende el mensaje completo: manda el formulario cargado con lo que entendió
// y recién guarda cuando el usuario toca Registrar. Así siempre ve lote,
// cultivo, hectáreas y cabezas antes de que queden escritos (en prod una siembra
// cayó en el «Norte» de otro campo sin preguntar, y un alta de dos categorías
// confirmó una sola).
//
// Cómo funciona, en dos mitades:
//   1. El pipeline marca el comando (`__formFirst`) SOLO cuando es un mensaje
//      nuevo de una sola acción y el canal puede mostrar el formulario
//      (`markFormFirst`). Un compuesto, un toque de botón, la respuesta a una
//      pregunta abierta o el envío de un formulario nunca llevan la marca: esos
//      siguen guardando directo.
//   2. El handler, en el punto exacto donde iba a escribir —con el lote ya
//      resuelto y todas sus preguntas hechas—, llama a `reviewInForm`: si hay
//      marca devuelve la oferta del formulario en lugar de guardar.
// Si el formulario no se pudo ofrecer (canal sin formulario), el pipeline
// vuelve a rutear sin la marca: nunca queda un mensaje sin respuesta.
//
// Excepciones que siguen guardando directo, a propósito: datos que el
// formulario no tiene (más de 5 camiones, densidad, "de segunda": la oferta
// llega `undefined`), tandas y correcciones de una siembra, rinde de una
// cosecha ya cargada, y varios lotes juntos (su propia confirmación).
import { pool } from '../config/db.js';
import { getSetting } from '../services/settings.service.js';
import { FORM_DEFINITIONS } from './form-definitions.js';
import { resolveWhatsAppFormProvider } from './form-provider.js';
import { currentTurn } from '../middleware/conversation-logger.js';
import type { FormAction, HandlerResponse, ParsedCommand } from '../types/index.js';

type OfferForm = NonNullable<NonNullable<HandlerResponse['sideEffects']>['offerForm']>;

/** Comando del chat → formulario que lo carga. */
const FORM_FIRST_COMMANDS: Record<string, FormAction> = {
  sow_crop: 'sow_crop',
  harvest_crop: 'harvest_crop',
  add_livestock: 'add_livestock',
  log_expense: 'log_expense',
  log_income: 'log_income',
};

// La marca vale SOLO en el turno que la puso. Los handlers guardan el comando
// entero detrás de sus botones («Sí, es correcto», «En un lote»): sin esto el
// toque posterior traía la marca copiada y volvía a mandar el formulario.
const markedTurns = new WeakMap<object, object>();
const markedOnce = new WeakSet<object>();

/** Acciones activas (setting `FORM_FIRST_ACTIONS`, grupo bot; vacío = apagado). */
let actionsOverride: string[] | null = null;
/** Test seam: fija las acciones activas sin tocar el setting (que es global a la base). */
export function setFormFirstForTests(actions: string[] | null): void { actionsOverride = actions; }

async function activeActions(): Promise<Set<string>> {
  if (actionsOverride) return new Set(actionsOverride);
  const raw = String((await getSetting('FORM_FIRST_ACTIONS')) ?? '');
  return new Set(raw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean));
}

/** ¿Está activo el formulario-primero para esta acción? */
export async function isFormFirstActive(action: FormAction): Promise<boolean> {
  return (await activeActions()).has(action);
}

/** ¿Este canal puede mostrar el formulario de esta acción ahora? */
async function channelCanShow(action: FormAction, channel: string): Promise<boolean> {
  if (channel === 'whatsapp') return (await resolveWhatsAppFormProvider(FORM_DEFINITIONS[action])).kind === 'meta_flow';
  return !!String((await getSetting('PUBLIC_URL')) ?? '').trim();
}

/**
 * Marca el comando para que su handler ofrezca el formulario en vez de guardar.
 * La llama el pipeline en el ruteo de un mensaje nuevo de una sola acción.
 */
export function markFormFirst(cmd: ParsedCommand, channel: string): Promise<boolean> {
  return markFormFirstAs(FORM_FIRST_COMMANDS[String(cmd.command)], cmd, channel);
}

/**
 * Igual, para lo que no llega como comando: un gasto o un ingreso viajan como
 * dato (`ParsedExpense` / `ParsedIncome`) y la acción la dice quien llama.
 */
export async function markFormFirstAs(action: FormAction | undefined, cmd: object, channel: string): Promise<boolean> {
  if (!action) return false;
  const c = cmd as Record<string, unknown>;
  if (c.__fromForm === true || c.__confirmedByTap === true || c._bulkMode === true) return false;
  if (!(await activeActions()).has(action)) return false;
  if (!(await channelCanShow(action, channel))) {
    console.log(`[FORM] form-first omitido: el canal ${channel} no puede mostrar el formulario de ${action}`);
    return false;
  }
  // Un toque de botón no tiene turno: la marca vale para ESE objeto, una vez.
  const turn = currentTurn();
  if (turn) markedTurns.set(turn, cmd); else markedOnce.add(cmd);
  c.__formFirst = true;
  return true;
}

/**
 * En el punto donde el handler iba a guardar: con la marca, devuelve la oferta
 * del formulario (nada queda escrito). Sin marca o sin oferta, null y el
 * handler sigue como siempre.
 */
export function reviewInForm(cmd: object, offer: OfferForm | undefined): HandlerResponse | null {
  const turn = currentTurn();
  const marked = turn ? markedTurns.get(turn) === cmd : markedOnce.delete(cmd);
  if ((cmd as Record<string, unknown>).__formFirst !== true || !offer || !marked) return null;
  console.log(`[FORM] form-first: ${offer.action} va al formulario antes de guardar (nada escrito todavía)`);
  // `_review`: la sesión queda marcada como "cargado, sin enviar" (ver `unsentReview`).
  return { messages: [], sideEffects: { offerForm: { ...offer, prefill: { ...(offer.prefill ?? {}), _review: true }, explicit: true, review: true } } };
}

/** Tipo de registro que corrige cada comando de corrección → formularios que lo cargan. */
const EDIT_TO_FORMS: Record<string, FormAction[]> = {
  edit_last_expense: ['log_expense'],
  edit_last_amount: ['log_expense'],
  edit_last_income: ['log_income'],
  edit_last_activity: ['sow_crop', 'harvest_crop'],
};

/**
 * "no, eran 90 mil" justo después de un formulario de revisión SIN enviar: ese
 * registro todavía no existe, así que la corrección caería sobre el anterior.
 * Devuelve el aviso; null si no hay formulario de ese tipo esperando (15 min).
 */
export async function unsentReview(cmd: ParsedCommand, userId: number): Promise<string | null> {
  const actions = EDIT_TO_FORMS[String(cmd.command)];
  if (!actions) return null;
  const { rows } = await pool.query(
    `SELECT action FROM form_sessions
      WHERE user_id = $1 AND action = ANY($2::text[]) AND used_at IS NULL AND expires_at > NOW()
        AND prefill->>'_review' = 'true' AND (status IS NULL OR status <> 'cancelled')
        AND created_at > NOW() - interval '15 minutes'
      ORDER BY created_at DESC LIMIT 1`, [userId, actions]);
  if (rows.length === 0) return null;
  const label = FORM_DEFINITIONS[rows[0].action as FormAction]?.label ?? 'ese registro';
  console.log(`[INTERCEPT] ${cmd.command} con un formulario de ${rows[0].action} sin enviar: no se corrige el registro anterior`);
  return `✋ Todavía no guardé ${label}: está en el formulario de arriba. Cambiá el dato ahí y tocá *Registrar*.
_Si querías corregir otro registro, decime de qué día es ("el de ayer eran…")._`;
}

/** ¿La respuesta de un handler es una oferta de revisión (form-first)? */
export function isReviewOffer(response: HandlerResponse | null | undefined): boolean {
  return response?.sideEffects?.offerForm?.review === true;
}
