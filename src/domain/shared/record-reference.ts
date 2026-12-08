/**
 * A QUÉ registro se refiere una corrección o un borrado (dic 2026, nota de Juan).
 *
 * Regla: el contexto ayuda a interpretar, pero un registro solo se modifica si
 * se lo identificó sin dudas. "El gasto de ayer eran 90 mil" nombra CUÁL gasto
 * (el de ayer), no el último cargado. Antes cada dominio tomaba "el último" y
 * la fecha se leía como dato nuevo o se ignoraba; la regla existía solo para
 * lluvias.
 *
 * Fuente ÚNICA para todos los dominios:
 *   - `referencedDay`: el día que el mensaje usa como referencia (o null).
 *   - `resolveRecordReference`: con ese día busca los registros del tipo del
 *     comando. Ninguno → no se cambia nada y se dice. Varios → se pregunta
 *     cuál, con botones. Uno → queda fijado (`__targetId`) y el comando sigue.
 *   - `pinFor`: el registro fijado, para que todas las búsquedas de "el
 *     último" devuelvan ese (utils/record-pin.ts).
 *
 * Dominio nuevo con "corregir / borrar el último" = una entrada en `SPECS`.
 */
import { pool } from '../../config/db.js';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { correctionDateRole } from '../../utils/lexicon.js';
import { resolveRelativeDate } from '../../utils/relative-dates.js';
import { formatDateAR, getTodayISO, toISODateAR } from '../../utils/date.js';
import { normalizeEntityName } from '../../utils/entity-matcher.js';
import { extractAmount } from '../../utils/parser.js';
import { parseNumberAR } from '../../utils/number-ar.js';
import type { PinKind, RecordPin } from '../../utils/record-pin.js';
import type { HandlerResponse, ParsedCommand, UserId } from '../../types/index.js';

export const TARGET_KEY = '__targetId';

/**
 * Día que el mensaje usa para decir CUÁL registro. null cuando no nombra un
 * día o cuando el día es el dato nuevo ("era de ayer": eso es mover).
 * `agentDate`: la fecha que mandó el agente, solo como respaldo de un día que
 * el mensaje sí nombra (un "12/11" que relative-dates no resuelve).
 */
export function referencedDay(text: string | null | undefined, agentDate?: string | null): string | null {
  if (correctionDateRole(text) !== 'target') return null;
  const t = String(text ?? '');
  return resolveRelativeDate(t) ?? toISODateAR(agentDate ?? null) ?? (/\bhoy\b/i.test(t) ? getTodayISO() : null);
}

interface Candidate { id: number; label: string; haystack: string }
interface Spec {
  kind: PinKind;
  /** "gasto" */
  noun: string;
  /** "ningún gasto cargado" */
  none: string;
  /** "gastos" */
  plural: string;
  action: 'corrijo' | 'borro';
  find(userId: UserId, dayISO: string, cmd: Record<string, unknown>): Promise<Candidate[]>;
}

const money = (amount: unknown, currency: unknown) =>
  `${currency === 'USD' ? 'US$ ' : '$'}${Number(amount).toLocaleString('es-AR')}`;

async function expensesOn(userId: UserId, day: string): Promise<Candidate[]> {
  const { rows } = await pool.query(
    `SELECT id, category, description, product, amount, currency FROM expenses
      WHERE user_id = $1 AND deleted_at IS NULL AND expense_date::date = $2::date
      ORDER BY created_at DESC, id DESC`, [userId, day]);
  return rows.map(r => ({
    id: Number(r.id),
    label: `${r.category || 'Gasto'} ${money(r.amount, r.currency)}`,
    haystack: `${r.category ?? ''} ${r.description ?? ''} ${r.product ?? ''}`,
  }));
}

async function incomesOn(userId: UserId, day: string): Promise<Candidate[]> {
  const { rows } = await pool.query(
    `SELECT id, category, description, product, buyer, amount, currency FROM incomes
      WHERE user_id = $1 AND deleted_at IS NULL AND income_date::date = $2::date
      ORDER BY created_at DESC, id DESC`, [userId, day]);
  return rows.map(r => ({
    id: Number(r.id),
    label: `${r.category || 'Ingreso'} ${money(r.amount, r.currency)}`,
    haystack: `${r.category ?? ''} ${r.description ?? ''} ${r.product ?? ''} ${r.buyer ?? ''}`,
  }));
}

const EVENT_LABEL: Record<string, string> = {
  sowing: 'Siembra', harvest: 'Cosecha', spraying: 'Fumigación', fertilization: 'Fertilización',
  tillage: 'Labranza', irrigation: 'Riego',
};

async function eventsOn(userId: UserId, day: string, cmd: Record<string, unknown>): Promise<Candidate[]> {
  const { normalizeActivityFilter } = await import('../agronomy/agronomy.handler.js');
  const type = normalizeActivityFilter((cmd.activityFilter as string | null) ?? null);
  const { rows } = await pool.query(
    `SELECT de.id, de.event_type, de.crop, de.product, p.name AS plot_name
       FROM domain_events de LEFT JOIN plots p ON p.id = de.plot_id
      WHERE de.user_id = $1 AND de.deleted_at IS NULL AND de.event_date::date = $2::date
        AND ($3::text IS NULL OR de.event_type = $3)
      ORDER BY de.created_at DESC, de.id DESC`, [userId, day, type]);
  return rows.map(r => ({
    id: Number(r.id),
    label: `${EVENT_LABEL[r.event_type] ?? r.event_type}${r.plot_name ? ` ${r.plot_name}` : ''}`,
    haystack: `${r.event_type} ${r.crop ?? ''} ${r.product ?? ''} ${r.plot_name ?? ''}`,
  }));
}

async function rainfallOn(userId: UserId, day: string): Promise<Candidate[]> {
  const { getRainfallRowsOnDate } = await import('../../services/expenses.js');
  const rows = await getRainfallRowsOnDate(userId, day) as Array<{ id: number; millimeters: unknown; field_name: string | null }>;
  return rows.map(r => ({
    id: Number(r.id),
    label: `${r.field_name ?? 'Sin campo'} (${Number(r.millimeters)} mm)`,
    haystack: r.field_name ?? '',
  }));
}

const SPECS: Record<string, Spec> = {
  edit_last_expense: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'corrijo', find: expensesOn },
  edit_specific_expense: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'corrijo', find: expensesOn },
  edit_last_amount: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'corrijo', find: expensesOn },
  delete_last_expense: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'borro', find: expensesOn },
  delete_last: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'borro', find: expensesOn },
  edit_last_income: { kind: 'income', noun: 'ingreso', none: 'ningún ingreso cargado', plural: 'ingresos', action: 'corrijo', find: incomesOn },
  delete_last_income: { kind: 'income', noun: 'ingreso', none: 'ningún ingreso cargado', plural: 'ingresos', action: 'borro', find: incomesOn },
  edit_last_activity: { kind: 'event', noun: 'actividad', none: 'ninguna actividad cargada', plural: 'actividades', action: 'corrijo', find: eventsOn },
  delete_last_activity: { kind: 'event', noun: 'actividad', none: 'ninguna actividad cargada', plural: 'actividades', action: 'borro', find: eventsOn },
  delete_last_rainfall: { kind: 'rainfall', noun: 'lluvia', none: 'ninguna lluvia cargada', plural: 'lluvias', action: 'borro', find: rainfallOn },
};

/**
 * Comandos de cada tipo de registro y dónde va el valor nuevo. Sirve para
 * cambiar de tipo cuando el modelo eligió mal: "no, lo de hoy fueron 25" es la
 * lluvia de hoy aunque haya llamado a la corrección de actividades.
 */
const BY_KIND: Record<PinKind, { edit: string; del: string; valueKey: string; find: Spec['find']; named: RegExp }> = {
  expense: { edit: 'edit_last_expense', del: 'delete_last_expense', valueKey: 'newAmount', find: expensesOn, named: /\b(?:gastos?|compras?|pagos?)\b/ },
  income: { edit: 'edit_last_income', del: 'delete_last_income', valueKey: 'newAmount', find: incomesOn, named: /\b(?:ingresos?|ventas?|cobros?)\b/ },
  event: { edit: 'edit_last_activity', del: 'delete_last_activity', valueKey: 'newQuantity', find: eventsOn, named: /\b(?:siembras?|sembr\w*|cosechas?|cosech\w*|fumig\w*|fertiliz\w*|labor(?:es)?|labranzas?|riegos?|actividad(?:es)?)\b/ },
  rainfall: { edit: 'edit_last_rainfall', del: 'delete_last_rainfall', valueKey: 'newMm', find: rainfallOn, named: /\b(?:lluvias?|llovi\w*|llovio|mm|milimetros?)\b/ },
};
const VALUE_KEYS = ['newAmount', 'newQuantity', 'newMm', 'newHectares'] as const;

/** De esos tipos, el del registro cargado más recientemente ese día. */
async function latestKindOn(userId: UserId, day: string, kinds: PinKind[], recentMinutes: number | null = null): Promise<PinKind | null> {
  const { rows } = await pool.query(
    `SELECT kind FROM (
       SELECT 'expense' AS kind, MAX(created_at) AS at FROM expenses WHERE user_id = $1 AND deleted_at IS NULL AND expense_date::date = $2::date
       UNION ALL SELECT 'income', MAX(created_at) FROM incomes WHERE user_id = $1 AND deleted_at IS NULL AND income_date::date = $2::date
       UNION ALL SELECT 'event', MAX(created_at) FROM domain_events WHERE user_id = $1 AND deleted_at IS NULL AND event_date::date = $2::date
       UNION ALL SELECT 'rainfall', MAX(COALESCE(updated_at, created_at)) FROM rainfall WHERE user_id = $1 AND rainfall_date = $2::date
     ) k WHERE at IS NOT NULL AND kind = ANY($3::text[]) AND ($4::int IS NULL OR at > NOW() - make_interval(mins => $4::int))
      ORDER BY at DESC LIMIT 1`, [userId, day, kinds, recentMinutes]);
  return (rows[0]?.kind as PinKind | undefined) ?? null;
}

/**
 * Corrección PELADA: el mensaje no dice de qué habla ("no, lo de hoy fueron
 * 25", "perdón, eran 30"). Solo queda el andamiaje de una corrección y un
 * número: ni un sustantivo, ni plata ("mil", "lucas", "$"), ni unidad. Una
 * corrección así habla de lo último que se registró, sea del tipo que sea; el
 * tipo que elija el modelo no cuenta.
 */
const SCAFFOLD_RE = /\b(?:no|perdon|disculpa|uy|ah|en realidad|mejor dicho|quise decir|me equivoque|lo|la|el|los|las|de|del|hoy|ayer|anteayer|fueron|fue|eran|era|son|es|que|y|\d+(?:[.,]\d+)?)\b/g;
/** Cuánto dura "recién registrado" para una corrección pelada. */
const RECENT_MINUTES = 30;
export function isBareCorrection(text: string): boolean {
  const t = normalizeEntityName(text);
  return /\d/.test(t) && t.replace(SCAFFOLD_RE, ' ').replace(/[^a-z0-9$]+/g, '') === '';
}

/** El tipo de registro que el mensaje nombra con su palabra, si nombra uno solo. */
function kindNamedIn(text: string): PinKind | null {
  const t = normalizeEntityName(text);
  const hits = (Object.keys(BY_KIND) as PinKind[]).filter(k => BY_KIND[k].named.test(t));
  return hits.length === 1 ? hits[0] : null;
}

/** Pasa el comando al tipo de registro correcto, llevando el valor nuevo a su clave. */
function switchKind(c: Record<string, unknown>, from: Spec, to: PinKind, text: string, why: string): void {
  const target = BY_KIND[to];
  // El valor nuevo: el que mandó el modelo o, si su herramienta no tenía dónde
  // ponerlo, el número del mensaje (sin contar una fecha escrita).
  const plain = text.replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ');
  const typed = to === 'expense' || to === 'income'
    ? extractAmount(plain)
    : parseNumberAR((/\d+(?:[.,]\d+)?/.exec(plain) ?? [''])[0]);
  const value = VALUE_KEYS.map(k => c[k]).find(v => v != null) ?? typed ?? undefined;
  const before = String(c.command);
  for (const k of VALUE_KEYS) delete c[k];
  if (value != null) c[target.valueKey] = value;
  c.command = from.action === 'borro' ? target.del : target.edit;
  c.originalText = text;
  // Filtros del tipo anterior (categoría, cultivo, tipo de actividad) no valen en el nuevo.
  delete c.categoryFilter; delete c.activityFilter; delete c.crop; delete c.targetPlotName;
  console.log(`[INTERCEPT] ${before} → ${String(c.command)}: ${why} ("${text.slice(0, 40)}")`);
}

/** El registro fijado en el comando, para `runWithPin`. */
export function pinFor(cmd: ParsedCommand): RecordPin | null {
  const spec = SPECS[String(cmd.command)];
  const id = Number((cmd as Record<string, unknown>)[TARGET_KEY]);
  return spec && Number.isInteger(id) && id > 0 ? { kind: spec.kind, id } : null;
}

/**
 * Resuelve a qué registro se refiere el comando. Devuelve una respuesta cuando
 * no hay que seguir (no hay registro ese día, o hay varios y se pregunta);
 * null cuando el comando sigue (sin día nombrado, o con el registro ya fijado).
 */
export async function resolveRecordReference(cmd: ParsedCommand, userId: UserId, text: string): Promise<HandlerResponse | null> {
  const initial = SPECS[String(cmd.command)];
  const c = cmd as Record<string, unknown>;
  if (!initial || c[TARGET_KEY] != null) return null;
  const agentDate = (c.newDate ?? c.filterDate ?? c.eventDate ?? null) as string | null;
  const day = referencedDay(text, agentDate);
  if (!day) return null;

  // ¿El modelo eligió el tipo de registro correcto? Manda la palabra del
  // mensaje ("la lluvia de ayer"); sin palabra, si ese día no hay nada del tipo
  // elegido y hay de UN solo otro tipo, es ese.
  let spec = initial;
  let rows = await spec.find(userId, day, c);
  const named = kindNamedIn(text);
  let moveTo: PinKind | null = named && named !== spec.kind ? named : null;
  if (!named && isBareCorrection(text)) {
    // Sin nombrar nada: lo último que se cargó ese día (hace instantes), del tipo que sea.
    const latest = await latestKindOn(userId, day, Object.keys(BY_KIND) as PinKind[], RECENT_MINUTES);
    moveTo = latest && latest !== spec.kind ? latest : null;
  } else if (!named && rows.length === 0) {
    const others: PinKind[] = [];
    for (const k of (Object.keys(BY_KIND) as PinKind[]).filter(k => k !== spec.kind)) {
      if ((await BY_KIND[k].find(userId, day, {})).length > 0) others.push(k);
    }
    // Con varios tipos ese día, el que se cargó último: una corrección sin
    // nombre ("no, lo de hoy fueron 25") habla de lo recién registrado.
    moveTo = others.length === 1 ? others[0] : others.length > 1 ? await latestKindOn(userId, day, others) : null;
  }
  if (moveTo) {
    switchKind(c, spec, moveTo, text, named ? 'el mensaje nombra ese tipo de registro' : 'es lo último que se registró ese día');
    const next = SPECS[String(c.command)];
    // La corrección de lluvia identifica su fila sola (suma por día y campo).
    if (!next) return null;
    spec = next;
    rows = await spec.find(userId, day, c);
  }
  // Lo que el usuario nombró además del día ("el gasoil de ayer") achica la lista.
  // Vale el filtro del agente y también las palabras del propio mensaje (el
  // agente no siempre manda el filtro).
  if (rows.length > 1) {
    const referent = normalizeEntityName(String(c.categoryFilter ?? c.crop ?? c.targetPlotName ?? ''));
    const said = ` ${normalizeEntityName(text)} `;
    const named = (r: Candidate) => {
      const hay = normalizeEntityName(r.haystack);
      return (referent && hay.includes(referent)) || hay.split(' ').some(w => w.length >= 4 && said.includes(` ${w} `));
    };
    const narrowed = rows.filter(named);
    if (narrowed.length > 0 && narrowed.length < rows.length) rows = narrowed;
  }
  const dayLabel = formatDateAR(day);
  if (rows.length === 0) {
    console.log(`[INTERCEPT] ${cmd.command}: el mensaje nombra el ${day} y no hay ${spec.noun} ese día — no se modifica nada`);
    return { messages: [`No tengo ${spec.none} el ${dayLabel}, así que no cambié nada.`] };
  }
  if (rows.length > 1) {
    console.log(`[INTERCEPT] ${cmd.command}: ${rows.length} ${spec.plural} el ${day} — se pregunta cuál`);
    const pick = (r: Candidate) => `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...c, originalText: text, [TARGET_KEY]: r.id }))}`;
    const body = `El ${dayLabel} tengo ${rows.length} ${spec.plural}. ¿Cuál ${spec.action}? Todavía no cambié nada.`;
    if (rows.length <= 3) {
      return { messages: [], interactive: { type: 'buttons', body, buttons: rows.map(r => ({ id: pick(r), title: r.label.slice(0, 20) })) } };
    }
    return {
      messages: [],
      interactive: {
        type: 'list', body, buttonText: 'Elegir',
        sections: [{ title: `Del ${dayLabel}`.slice(0, 24), rows: rows.slice(0, 10).map(r => ({ id: pick(r), title: r.label.slice(0, 24) })) }],
      },
    };
  }
  c[TARGET_KEY] = rows[0].id;
  // El día ya cumplió su papel de referencia: no es una fecha nueva.
  if (c.newDate && toISODateAR(c.newDate as string) === day) c.newDate = null;
  console.log(`[INTERCEPT] ${cmd.command}: "${text.slice(0, 40)}" → ${spec.noun} ${rows[0].id} del ${day}, no el último cargado`);
  return null;
}
