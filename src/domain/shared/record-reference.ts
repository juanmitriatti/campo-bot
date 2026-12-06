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
  edit_last_amount: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'corrijo', find: expensesOn },
  delete_last_expense: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'borro', find: expensesOn },
  delete_last: { kind: 'expense', noun: 'gasto', none: 'ningún gasto cargado', plural: 'gastos', action: 'borro', find: expensesOn },
  edit_last_income: { kind: 'income', noun: 'ingreso', none: 'ningún ingreso cargado', plural: 'ingresos', action: 'corrijo', find: incomesOn },
  delete_last_income: { kind: 'income', noun: 'ingreso', none: 'ningún ingreso cargado', plural: 'ingresos', action: 'borro', find: incomesOn },
  edit_last_activity: { kind: 'event', noun: 'actividad', none: 'ninguna actividad cargada', plural: 'actividades', action: 'corrijo', find: eventsOn },
  delete_last_activity: { kind: 'event', noun: 'actividad', none: 'ninguna actividad cargada', plural: 'actividades', action: 'borro', find: eventsOn },
  delete_last_rainfall: { kind: 'rainfall', noun: 'lluvia', none: 'ninguna lluvia cargada', plural: 'lluvias', action: 'borro', find: rainfallOn },
};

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
  const spec = SPECS[String(cmd.command)];
  const c = cmd as Record<string, unknown>;
  if (!spec || c[TARGET_KEY] != null) return null;
  const agentDate = (c.newDate ?? c.filterDate ?? c.eventDate ?? null) as string | null;
  const day = referencedDay(text, agentDate);
  if (!day) return null;

  let rows = await spec.find(userId, day, c);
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
