// src/forms/form-submit.service.ts
// Submit de un formulario estructurado: valida contra la FormDefinition,
// resuelve las referencias (lote / campo / corral) con scoping por usuario,
// serializa con el lock del usuario y entra por DomainRouter.routeCommand
// (mismo handler que el chat — cero IA).
//
// Es el ÚNICO camino de persistencia de los tres renderers: form web
// (Telegram Mini App), WhatsApp Flow (nfm_reply, hoy apagado) y el colector
// conversacional de WhatsApp. Ninguno escribe por su cuenta.
//
// Idempotencia (Sep 2026): el token se RECLAMA de forma atómica dentro de la
// misma transacción que el write. Antes se validaba fuera del lock y se
// marcaba usado al final: dos POST / dos nfm_reply concurrentes pasaban la
// validación y escribían dos veces.
import { pool, withTransaction } from '../config/db.js';
import { applyFormEdit, readEditTarget, FormEditError } from './form-edit.js';
import { formSessionService, type FormSessionRow } from '../services/form-session.service.js';
import { FORM_DEFINITIONS, validateFormPayload, type FormAction, type FormDefinition } from './form-definitions.js';
import { isSameFlowOpen, closeLinkedFlow, type FlowMarker } from './form-flow-link.js';
import { applyCarry } from './activity-form-offer.js';
import { isLivestockFlowPayload, splitLivestockRows } from './livestock-rows.js';
import { submitLivestockRows } from './livestock-submit.js';
import { findRecordSinceForm, duplicateQuestion } from './form-duplicate.js';
import { buildFormCommand, FORM_PERSISTS_TO, type ResolvedRefs } from './form-commands.js';
import { parseLocationId, computeFormOptions, NO_LOCATION_ID } from './form-options.js';
import { unflattenFlowPayload } from './whatsapp-flow-generator.js';
import {
  domainRouter, userRepository, pendingActStore,
  hydratePendingStores, applySideEffects,
} from '../services/message-pipeline.js';
import { withUserLock } from '../middleware/user-lock.js';
import { runWithCallbackOwner } from '../middleware/callback-payload-store.js';
import { sendTelegramMessage, sendTelegramButtons, sendTelegramList } from '../services/telegram.js';
import { sendMessage as sendWhatsAppText, sendInteractiveButtons, sendInteractiveList } from '../services/whatsapp.js';
import { CategoryRepository } from '../domain/financial/category.repository.js';
import { CategoryService } from '../domain/financial/category.service.js';
import { getActiveCrop } from '../services/expenses.js';
import { accessibleFieldsSql, ownedFieldsSql } from '../domain/shared/accessible-fields.js';
import { getTodayISO } from '../utils/date.js';
import { isGrainSaleCategory } from '../utils/crops.js';
import type { HandlerResponse, InteractiveMessage, AttachmentPayload } from '../types/index.js';

type SubmitResult =
  | { ok: true; message: string; response?: HandlerResponse }
  | { ok: false; status: number; error: string; field?: string };

export interface SubmitFormOptions {
  /**
   * El payload viene de un WhatsApp Flow (nfm_reply): los grupos llegan
   * aplanados (`loads_1_driver_name`…) y hay que re-armarlos antes de validar.
   */
  flowResponse?: boolean;
  /**
   * `chat` (default): la confirmación se empuja al chat del usuario (form web
   * y Flow no tienen otro canal de vuelta). `return`: el llamador la rinde
   * como respuesta del turno (colector conversacional).
   */
  deliver?: 'chat' | 'return';
  /** Si viene, el token tiene que ser de ESTE usuario (anti-IDOR). */
  userId?: number;
  /**
   * El llamador YA corre dentro del lock del usuario (nfm_reply del webhook de
   * WhatsApp, confirmación del colector conversacional). withUserLock no es
   * reentrante: pedirlo de nuevo con la misma clave se trabaría para siempre.
   */
  alreadyLocked?: boolean;
}

/**
 * Clave del lock por usuario IGUAL a la de los controllers (wa:/tg:/tb:).
 * Antes el submit usaba `session.phone` a secas: un POST del form web no se
 * serializaba con los mensajes de chat del mismo usuario.
 */
export function lockKeyForSession(session: Pick<FormSessionRow, 'channel' | 'channel_id' | 'phone'>): string {
  if (session.channel === 'whatsapp') return `wa:${session.phone}`;
  if (session.channel === 'telegram') return `tg:${session.channel_id}`;
  return `tb:${session.phone}`;
}

export const DUPLICATE_SUBMIT_MESSAGE = '✅ Eso ya quedó registrado. No lo dupliqué.';
const EXPIRED_MESSAGE = 'Este formulario venció. Pedime otro en el chat con «formulario» y elegí cuál.';

// Ownership con la fuente ÚNICA de acceso (accessibleFieldsSql): el dueño Y los
// miembros de un campo compartido. Antes era `f.user_id = $2` (solo dueño)
// mientras computeFormOptions ofrecía también los campos compartidos: un
// colaborador elegía su lote y el submit decía "ya no existe".
async function loadUserPlot(
  userId: number,
  plotId: number,
): Promise<{ id: number; name: string; field_name: string } | null> {
  if (!Number.isInteger(plotId) || plotId <= 0) return null;
  const { rows } = await pool.query(
    `SELECT p.id, p.name, f.name AS field_name
       FROM plots p JOIN fields f ON f.id = p.field_id
      WHERE p.id = $1 AND p.deleted_at IS NULL AND f.deleted_at IS NULL
        AND f.id IN (${accessibleFieldsSql(2)})`,
    [plotId, userId],
  );
  return rows[0] ?? null;
}

async function loadUserField(userId: number, fieldId: number): Promise<{ id: number; name: string } | null> {
  if (!Number.isInteger(fieldId) || fieldId <= 0) return null;
  const { rows } = await pool.query(
    `SELECT f.id, f.name FROM fields f
      WHERE f.id = $1 AND f.deleted_at IS NULL AND f.id IN (${accessibleFieldsSql(2)})`,
    [fieldId, userId],
  );
  return rows[0] ?? null;
}

async function loadOwnedField(userId: number, fieldId: number): Promise<{ id: number; name: string } | null> {
  if (!Number.isInteger(fieldId) || fieldId <= 0) return null;
  const { rows } = await pool.query(
    `SELECT f.id, f.name FROM fields f
      WHERE f.id = $1 AND f.deleted_at IS NULL AND f.id IN (${ownedFieldsSql(2)})`,
    [fieldId, userId],
  );
  return rows[0] ?? null;
}

async function loadUserCorral(
  userId: number,
  corralId: number,
): Promise<{ id: number; name: string; feedlot_name: string | null; field_name: string } | null> {
  if (!Number.isInteger(corralId) || corralId <= 0) return null;
  const { rows } = await pool.query(
    `SELECT c.id, c.name, fl.name AS feedlot_name, f.name AS field_name
       FROM corrals c JOIN feedlots fl ON fl.id = c.feedlot_id JOIN fields f ON f.id = fl.field_id
      WHERE c.id = $1 AND c.deleted_at IS NULL AND fl.deleted_at IS NULL AND f.deleted_at IS NULL
        AND f.id IN (${accessibleFieldsSql(2)})`,
    [corralId, userId],
  );
  return rows[0] ?? null;
}

/**
 * Confirmación al chat tras un submit del form web / Flow, CON los botones del
 * paso siguiente si el handler los ofreció (cargar el grano al stock, descontar
 * el producto del depósito, costo de cosecha). Antes solo iba el texto: el
 * pending de esos botones se aplicaba igual y quedaba una pregunta colgada que
 * el usuario nunca vio.
 */
async function sendToChat(session: FormSessionRow, text: string, interactive?: InteractiveMessage, attachment?: AttachmentPayload): Promise<void> {
  try {
    // Archivo que devolvió el handler (PDF de la orden de aplicación): va después del texto.
    if (attachment?.buffer && (session.channel === 'telegram' || session.channel === 'whatsapp')) {
      if (text) await (session.channel === 'telegram' ? sendTelegramMessage(session.channel_id, text) : sendWhatsAppText(session.channel_id, text));
      if (session.channel === 'telegram') {
        const { sendTelegramDocument } = await import('../services/telegram.js');
        await sendTelegramDocument(session.channel_id, attachment.buffer, attachment.filename, attachment.caption);
      } else {
        const { uploadMedia, sendDocument } = await import('../services/whatsapp.js');
        const mediaId = await uploadMedia(attachment.buffer, attachment.filename, attachment.mime);
        await sendDocument(session.channel_id, mediaId, attachment.filename, attachment.caption);
      }
      console.log(`[FORM] adjunto ${attachment.filename} enviado al chat (${session.channel})`);
      text = '';
    }
    if (session.channel === 'telegram') {
      if (text) await sendTelegramMessage(session.channel_id, text);
      if (interactive?.type === 'buttons') await sendTelegramButtons(session.channel_id, interactive.body, interactive.buttons);
      else if (interactive?.type === 'list') await sendTelegramList(session.channel_id, interactive.body, interactive.sections);
    } else if (session.channel === 'whatsapp') {
      if (text) await sendWhatsAppText(session.channel_id, text);
      if (interactive?.type === 'buttons') await sendInteractiveButtons(session.channel_id, interactive.body, interactive.buttons);
      else if (interactive?.type === 'list') await sendInteractiveList(session.channel_id, interactive.body, interactive.buttonText, interactive.sections);
    }
    // testbot: sin push — el resultado viaja en la respuesta HTTP del form
    if (interactive) console.log(`[FORM] interactive de éxito reenviado al chat (${session.channel})`);
  } catch (err) {
    console.error('[FORM] fallo el envío de confirmación al chat:', err);
  }
}

const STALE_REF = 'Ese lote o ubicación ya no existe. Cerrá y pedí el formulario de nuevo.';

/**
 * Selects con opciones DINÁMICAS sin "otro": el valor tiene que estar en la
 * lista de ESE usuario (categoría de hacienda, raza…). Antes solo se validaban
 * las opciones fijas; un payload manipulado pasaba cualquier string al handler.
 * Lote/ubicación se validan aparte (ownership contra la DB).
 */
function allowListedFields(def: FormDefinition) {
  return def.fields.filter(f =>
    f.type === 'select' && f.optionsSource && !f.allowOther
    && f.key !== 'plot_id' && f.key !== 'location' && f.key !== 'field_id');
}

export type PreparedSubmission =
  | { ok: true; data: Record<string, unknown>; refs: ResolvedRefs }
  | { ok: false; status: number; error: string; field?: string };

/**
 * Todo lo que se valida ANTES de escribir, sin escribir nada: payload contra
 * la FormDefinition, ownership de lote/campo/corral, allow-list de selects
 * dinámicos y cultivo activo de la cosecha. La usa el submit (dentro del
 * lock) y el colector conversacional ANTES de mostrar el resumen — así un
 * resumen nunca promete algo que el submit después rechaza.
 */
export async function prepareSubmission(
  userId: number,
  action: FormAction,
  payload: Record<string, unknown>,
): Promise<PreparedSubmission> {
  const def = FORM_DEFINITIONS[action];
  const refs: ResolvedRefs = {};

  // Campo directo (persona del campo): obligatorio y DE SU PROPIEDAD. Cargar o quitar personas es del
  // dueño del campo; un miembro (o un id armado a mano) se rechaza acá, antes de escribir nada.
  if (def.fields.some(f => f.key === 'field_id')) {
    const field = await loadOwnedField(userId, Number(payload.field_id));
    if (!field) {
      console.log('[FORM] rejected: campo ajeno, sin ser dueño, o inexistente');
      return { ok: false, status: 422, field: 'field_id', error: 'Ese campo no existe o no es tuyo: solo el dueño del campo carga sus personas.' };
    }
    refs.field = field;
  }

  // Lote directo (siembra, cosecha, labores): obligatorio y accesible.
  if (def.fields.some(f => f.key === 'plot_id')) {
    const plot = await loadUserPlot(userId, Number(payload.plot_id));
    if (!plot) {
      console.log('[FORM] rejected: lote ajeno o inexistente');
      return { ok: false, status: 422, field: 'plot_id', error: 'El lote elegido ya no existe. Cerrá y pedí el formulario de nuevo.' };
    }
    refs.plot = { id: plot.id, name: plot.name, fieldName: plot.field_name };
  }

  const validated = validateFormPayload(def, payload, getTodayISO());
  if (!validated.ok) {
    console.log(`[FORM] rejected: validación (${validated.errors.length} errores)`);
    return { ok: false, status: 422, error: validated.errors.join('\n') };
  }
  const data = validated.data;
  if (typeof payload.category_other === 'string' && payload.category_other.trim()) {
    const catField = def.fields.find(f => f.key === 'category');
    const kind = catField?.optionsSource === 'expense_categories' ? 'expense'
      : catField?.optionsSource === 'income_categories' ? 'income' : null;
    // El colector ya preguntó "crear nueva / usar la parecida". El form web y
    // el Flow no pueden preguntar: elegir "Otro…" y escribir ES la decisión de
    // crearla — salvo que exista una casi igual (plural, error de tipeo), que
    // se usa en vez de duplicar.
    const similar = kind && payload.category_other_confirmed !== true
      ? await new CategoryService(new CategoryRepository()).findSimilar(userId, kind, payload.category_other.trim()).catch(() => null)
      : null;
    if (similar) {
      console.log(`[FORM] categoría "${payload.category_other.trim()}" → se usa la parecida "${similar.name}"`);
      data.category = similar.name;
    } else {
      refs.newCategory = true;
    }
  }

  // Gasto / ingreso SIN lote es una elección, no un dato faltante. Antes el
  // formulario ofrecía "Omitir" y "Todo el campo" y el handler igual contestaba
  // "¿En qué lote lo registramos?" (QA formularios, oct 2026).
  const locField = def.fields.find(f => f.key === 'location');
  if (locField?.optionsSource === 'locations') {
    if (data.location === NO_LOCATION_ID) {
      refs.noLocation = true;
      delete data.location;
    } else if (data.location === undefined && action === 'log_income'
        && typeof data.buyer === 'string' && data.buyer
        && isGrainSaleCategory(data.category)) {
      // Venta de grano con comprador: el handler deduce el lote de la campaña
      // del cultivo (o la deja a nivel campo). No es una ubicación faltante.
    } else if (data.location === undefined) {
      const o = await computeFormOptions(action, userId);
      if (o.plots.length > 1) {
        // Con un solo lote el handler lo asigna solo (como siempre).
        if (o.fields.length === 1) {
          refs.field = o.fields[0];
          refs.fieldLevel = true;
        } else {
          console.log('[FORM] rejected: sin ubicación con varios campos');
          return { ok: false, status: 422, field: 'location', error: 'Elegí un lote, un campo o «Ninguno (general)».' };
        }
      }
    }
  }

  // Ubicación mixta (gasto, ingreso, hacienda): p:/f:/c: con scoping por usuario.
  if (locField && data.location !== undefined) {
    const ref = parseLocationId(data.location);
    if (!ref) { console.log('[FORM] rejected: location inválida'); return { ok: false, status: 422, field: 'location', error: STALE_REF }; }
    if (ref.kind === 'plot') {
      const plot = await loadUserPlot(userId, ref.id);
      if (!plot) { console.log('[FORM] rejected: lote ajeno o inexistente'); return { ok: false, status: 422, field: 'location', error: STALE_REF }; }
      refs.plot = { id: plot.id, name: plot.name, fieldName: plot.field_name };
    } else if (ref.kind === 'field') {
      const field = await loadUserField(userId, ref.id);
      if (!field) { console.log('[FORM] rejected: campo ajeno o inexistente'); return { ok: false, status: 422, field: 'location', error: STALE_REF }; }
      refs.field = field;
      refs.fieldLevel = true;
    } else {
      const corral = await loadUserCorral(userId, ref.id);
      if (!corral) { console.log('[FORM] rejected: corral ajeno o inexistente'); return { ok: false, status: 422, field: 'location', error: STALE_REF }; }
      refs.corral = { id: corral.id, name: corral.name, feedlotName: corral.feedlot_name, fieldName: corral.field_name };
    }
  }

  const listed = allowListedFields(def).filter(f => data[f.key] !== undefined);
  if (listed.length > 0) {
    const opts = await computeFormOptions(action, userId);
    for (const f of listed) {
      const allowed = opts.lists[f.optionsSource!] ?? [];
      if (!allowed.some(o => o.id === data[f.key])) {
        console.log(`[FORM] rejected: opción fuera de la lista field=${f.key}`);
        return { ok: false, status: 422, field: f.key, error: `${f.label}: opción inválida.` };
      }
    }
  }

  // Siembra sobre un lote con OTRO cultivo activo: no se rechaza acá (el
  // colector lo avisa en el resumen); el commit exige la confirmación.
  if (action === 'sow_crop' && refs.plot) {
    const active = await getActiveCrop(refs.plot.id) as { crop: string } | null;
    const crop = typeof data.crop === 'string' ? data.crop : '';
    refs.activeOther = active && crop && active.crop.toLowerCase() !== crop.toLowerCase() ? active.crop : null;
    const confirmed = typeof payload.replace_active_crop === 'string' ? payload.replace_active_crop : '';
    refs.replaceConfirmed = !!refs.activeOther && confirmed.toLowerCase() === refs.activeOther.toLowerCase();
  }

  if (action === 'harvest_crop' && refs.plot) {
    const active = await getActiveCrop(refs.plot.id);
    if (!active) {
      console.log('[FORM] rejected: lote sin cultivo activo');
      return { ok: false, status: 422, field: 'plot_id', error: 'Ese lote no tiene cultivo activo para cosechar.' };
    }
    refs.activeCrop = (active as { crop: string }).crop;
  }

  return { ok: true, data, refs };
}

/**
 * ¿El handler GUARDÓ el registro? Se mira en la MISMA transacción qué tablas
 * escribió (pg_stat_xact_user_tables) contra FORM_PERSISTS_TO. Una pregunta de
 * vuelta (picker de categoría, "¿en qué lote?") no escribe esas tablas: no es
 * éxito aunque traiga texto. null = no se pudo medir (se decide por la forma
 * de la respuesta, como antes).
 */
async function recordWasWritten(action: FormAction): Promise<boolean | null> {
  try {
    const res = await pool.query(
      `SELECT relname FROM pg_stat_xact_user_tables
        WHERE relname = ANY($1::text[]) AND (n_tup_ins + n_tup_upd) > 0`,
      [FORM_PERSISTS_TO[action]],
    );
    if (!res || !Array.isArray(res.rows)) return null;
    return res.rows.length > 0;
  } catch (err) {
    console.warn('[FORM] no pude verificar la escritura del registro:', (err as Error).message);
    return null;
  }
}

/**
 * Qué dato del formulario pide un handler que contestó con una pregunta en vez
 * de guardar (para que el colector conversacional re-pregunte ESE campo).
 */
function fieldAskedBy(def: FormDefinition, r: HandlerResponse): string | undefined {
  const has = (k: string) => def.fields.some(f => f.key === k);
  const inter = r.interactive;
  const ids = inter
    ? (inter.type === 'buttons' ? inter.buttons.map(b => b.id) : inter.sections.flatMap(s => s.rows.map(x => x.id)))
    : [];
  if (ids.some(id => id.startsWith('cat_')) && has('category')) return 'category';
  const missing = (r.sideEffects?.setPendingActivity as { missing?: string[] } | undefined)?.missing ?? [];
  const wantsPlace = missing.some(m => m === 'plot' || m === 'field')
    || ids.some(id => /^(flow_plot_|flow_field_|lv_loc_|bap2_)/.test(id));
  if (wantsPlace) return has('location') ? 'location' : has('plot_id') ? 'plot_id' : undefined;
  const direct = missing.find(m => has(m));
  return direct;
}

/** Error interno para abortar la transacción del commit (rollback del claim). */
class CommitAborted extends Error {
  constructor(readonly result: SubmitResult) { super('commit aborted'); }
}

/** El handler no guardó porque el valor es improbable y pregunta con botones. */
class ConfirmationNeeded extends Error {
  constructor(readonly response: HandlerResponse) { super('confirmation needed'); }
}

async function explainDeadToken(token: string): Promise<SubmitResult> {
  const row = await formSessionService.find(token).catch(() => null);
  if (row?.used_at && (row.status === 'submitted' || row.status == null)) {
    console.log('[FORM] rejected: token ya usado (submit duplicado)');
    return { ok: false, status: 409, error: DUPLICATE_SUBMIT_MESSAGE };
  }
  console.log('[FORM] rejected: token inválido/vencido');
  return { ok: false, status: 404, error: EXPIRED_MESSAGE };
}

export async function submitForm(
  token: string,
  rawPayload: Record<string, unknown>,
  opts: SubmitFormOptions = {},
): Promise<SubmitResult> {
  const session = await formSessionService.validate(token);
  if (!session) return explainDeadToken(token);
  if (opts.userId !== undefined && Number(session.user_id) !== Number(opts.userId)) {
    // Nunca confirmar que el token existe para otro usuario.
    console.warn(`[FORM] rejected: token de otro usuario (user=${opts.userId})`);
    return { ok: false, status: 404, error: EXPIRED_MESSAGE };
  }

  const action = session.action as FormAction;
  const def = FORM_DEFINITIONS[action];
  if (!def) {
    console.log(`[FORM] rejected: action desconocida ${String(session.action)}`);
    return { ok: false, status: 404, error: 'Este formulario ya no existe. Pedime otro en el chat.' };
  }

  let payload = rawPayload;
  if (opts.flowResponse) {
    payload = unflattenFlowPayload(def, rawPayload);
    const groups = def.fields.filter(f => f.type === 'group').map(f => `${f.key}=${(payload[f.key] as unknown[] | undefined)?.length ?? 0}`);
    console.log(`[FORM] flow payload re-armado action=${action} campos=[${Object.keys(payload).join(', ')}]${groups.length ? ` grupos=[${groups.join(', ')}]` : ''}`);
  }

  const { rows: userRows } = await pool.query(
    'SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL',
    [session.user_id],
  );
  const user = userRows[0];
  if (!user) return { ok: false, status: 404, error: 'Usuario no encontrado.' };

  const commit = async (): Promise<SubmitResult> => {
    // Prueba vencida: un token emitido antes del vencimiento (el conversacional
    // vive hasta 24 h) seguía guardando (auditoría oct 2026, AIS-20). El token
    // no se consume: si paga, puede confirmar el mismo formulario.
    const { getUserAccessMode, trialExpiredCopy } = await import('../services/access-gate.service.js');
    if (await getUserAccessMode(Number(session.user_id)) === 'trial_expired_readonly') {
      console.log(`[TRIAL_EXPIRED] user=${session.user_id} submit de formulario bloqueado action=${action}`);
      return { ok: false, status: 403, error: await trialExpiredCopy() };
    }
    await hydratePendingStores(session.phone);

    // Corrección de un registro ya guardado (forms/form-edit.ts): no pasa por el
    // handler de alta. Validación, cambio y cierre del token en una transacción.
    const editTarget = readEditTarget(session.prefill as Record<string, unknown> | null | undefined);
    if (editTarget) {
      const flowRows = action === 'add_livestock' && opts.flowResponse && isLivestockFlowPayload(payload) ? splitLivestockRows(payload) : null;
      if (flowRows && flowRows.length > 1) {
        return { ok: false, status: 422, error: 'Para corregir un alta va una sola categoría: sacá las que agregaste abajo.' };
      }
      const prepared = await prepareSubmission(session.user_id, action, flowRows ? flowRows[0].payload : payload);
      if (!prepared.ok) return prepared;
      let message: string;
      try {
        message = await withTransaction(async () => {
          const text = await applyFormEdit(Number(session.user_id), editTarget, prepared.data, flowRows ? flowRows[0].extra : null);
          if (!(await formSessionService.claim(token))) throw new FormEditError(EXPIRED_MESSAGE);
          return text;
        });
      } catch (err) {
        if (!(err instanceof FormEditError)) throw err;
        console.log(`[FORM] rejected: corrección de ${editTarget.kind} ${editTarget.id} — ${err.message.slice(0, 80)}`);
        return { ok: false, status: 422, error: err.message };
      }
      if ((opts.deliver ?? 'chat') === 'chat') await sendToChat(session, message, undefined);
      console.log(`[FORM] submitted (corrección) action=${action} target=${editTarget.kind}:${editTarget.id} user=${session.user_id}`);
      return { ok: true, message, response: { messages: [message] } };
    }

    // Alta de hacienda del Flow v2 (varias categorías, origen, forma de precio):
    // su propio commit, con las mismas validaciones fila por fila.
    if (action === 'add_livestock' && opts.flowResponse && isLivestockFlowPayload(payload)) {
      const done = await submitLivestockRows(token, session, splitLivestockRows(payload), user,
        row => prepareSubmission(session.user_id, action, row));
      if (done.ok && (opts.deliver ?? 'chat') === 'chat') {
        await sendToChat(session, done.response.messages.join('\n\n'), done.response.interactive);
      }
      return done;
    }

    const pending = pendingActStore.get(session.phone);
    // El formulario acompañaba una pregunta de flujo (gasto / ingreso / labor):
    // solo se cierra ESE flujo, no uno abierto después.
    const marker = (session.prefill as { _flow?: FlowMarker } | null | undefined)?._flow;
    const linked = marker && await isSameFlowOpen(Number(session.user_id), marker) ? marker : undefined;

    // Validación completa DENTRO del lock: el estado (lotes, cultivo activo)
    // no cambia entre validar y escribir.
    const prepared = await prepareSubmission(session.user_id, action, payload);
    if (!prepared.ok) return prepared;
    if (prepared.refs.activeOther && !prepared.refs.replaceConfirmed) {
      // Form web / Flow no tienen cómo confirmar un reemplazo de campaña.
      console.log('[FORM] rejected: siembra sobre lote con otro cultivo activo sin confirmar');
      return {
        ok: false, status: 422, field: 'plot_id',
        error: `El lote ${prepared.refs.plot?.name ?? ''} ya tiene ${prepared.refs.activeOther} activo. Elegí otro lote, o cargá la siembra por el chat para reemplazar esa campaña.`,
      };
    }
    const cmd = buildFormCommand(action, prepared.data, prepared.refs);
    applyCarry(cmd, session.prefill as Record<string, unknown> | null | undefined);
    // El mensaje decía "compré": el alta es una compra aunque el formulario
    // (web / chat) no tenga el selector de origen. Sin precio, queda preguntando.
    if (action === 'add_livestock' && (session.prefill as { isPurchase?: boolean } | null | undefined)?.isPurchase === true) {
      (cmd as Record<string, unknown>).isPurchase = true;
    }
    // Llega tarde (la pregunta ya se contestó, venció o cambió): se guarda,
    // salvo que parezca repetido; ahí se pregunta, no se descarta.
    const loaded = await findRecordSinceForm(token, Number(session.user_id), action, prepared.data, prepared.refs,
      session.prefill as Record<string, unknown> | undefined);

    // El formulario YA es la confirmación: no volver a preguntar "¿confirmás?"
    // (el submit trataría los botones como éxito y quemaría el token sin guardar).
    const settings = await userRepository.getSettings(session.user_id as never);

    // Si había un pending del mismo action y ya no tiene cola, limpiarlo
    const consumePending = (done: Record<string, unknown>): void => {
      const pendingCmd = (pending as { command?: string } | undefined)?.command;
      const sameAction = pendingCmd === action || pendingCmd === (done.command as string);
      if (pending && sameAction && !(pending as { nextInQueue?: unknown[] }).nextInQueue?.length) {
        pendingActStore.clear(session.phone);
        console.log('[FORM] pending consumido por submit');
      }
    };

    // Nada quedó escrito y el botón guarda el comando completo: el formulario se
    // cierra y el pending y el flujo que acompañaba se consumen acá (si no, se
    // podía registrar dos veces).
    const askToConfirm = async (asked: HandlerResponse): Promise<SubmitResult> => {
      if (!(await formSessionService.claim(token))) return explainDeadToken(token);
      if (linked) await closeLinkedFlow(Number(session.user_id));
      consumePending(cmd);
      const question = asked.interactive?.body ?? '';
      if ((opts.deliver ?? 'chat') === 'chat') await sendToChat(session, '', asked.interactive);
      console.log(`[FORM] submitted action=${action} user=${session.user_id} pide confirmación (nada guardado todavía)`);
      return { ok: true, message: `${question}\n\nRespondé con los botones en el chat.`, response: asked };
    };
    if (loaded) {
      console.log(`[FORM] [INTERCEPT] posible duplicado (${action}): se pregunta`);
      return askToConfirm(duplicateQuestion(loaded, cmd as Record<string, unknown>));
    }

    let response: HandlerResponse;
    try {
      response = await withTransaction(async () => {
        const claimed = await formSessionService.claim(token);
        if (!claimed) throw new CommitAborted(await explainDeadToken(token));

        const r = await domainRouter.routeCommand(
          cmd as never,
          session.user_id as never,
          user,
          { ...settings, confirm_before_save: false } as typeof settings,
        );
        const fx = r?.sideEffects as Record<string, unknown> | undefined;
        // Una tarjeta "¿Confirmo?" (setPending) también es una pregunta abierta:
        // con confirm_before_save:false no debería aparecer, pero si aparece
        // el registro NO está guardado.
        const firstMsg = r?.messages?.[0] ?? '';
        const written = r ? await recordWasWritten(action) : false;
        // Una pregunta de OTRO comando sobre algo ya escrito (el precio de una
        // compra de hacienda recién guardada) no es un dato que falte: el alta
        // quedó y la pregunta sigue abierta en el chat.
        const asked = fx?.setPendingActivity as { command?: string } | undefined;
        const complementary = !!asked && written === true && asked.command !== (cmd as { command?: string }).command;
        const blocking = !!((asked && !complementary) || fx?.startFlow || fx?.setPending || fx?.setFieldDuplicate);
        // El handler dice "eso ya estaba registrado, nada nuevo que sumar"
        // (siembra / cosecha repetida): no escribe y NO es un error — el
        // formulario se cierra con ese mensaje.
        const alreadyRecorded = r?.alreadyRecorded === true;
        // Valor improbable (rinde sobre el techo del cultivo): la pregunta con
        // botones ES la salida. Antes contaba como error y los botones se perdían.
        if (r?.needsConfirmation) throw new ConfirmationNeeded(r);
        const failed = !r || blocking || firstMsg.startsWith('❌')
          || (written === false && !alreadyRecorded)
          || (written === null && !firstMsg);
        if (failed) {
          const question = r?.interactive?.body ?? '';
          const error = (firstMsg.startsWith('❌') ? firstMsg : '') || question || firstMsg
            || 'No se pudo registrar. Probá de nuevo o cargalo por el chat.';
          const field = r ? fieldAskedBy(def, r) : undefined;
          console.log('[FORM] rejected: handler no guardó', { blocking, written, field, msg: error.slice(0, 80) });
          // Rollback: el token vuelve a quedar libre para corregir y reintentar.
          throw new CommitAborted({ ok: false, status: 422, error, ...(field ? { field } : {}) });
        }
        if (linked) {
          await closeLinkedFlow(Number(session.user_id));
          console.log('[FORM] flujo de chat cerrado por el submit');
        }
        return r;
      }) as HandlerResponse;
    } catch (err) {
      if (err instanceof CommitAborted) return err.result;
      if (!(err instanceof ConfirmationNeeded)) throw err;
      return askToConfirm(err.response);
    }

    // Éxito: side effects legítimos (ej. botones de cierre de campaña tras
    // cosecha) se aplican por la vía canónica (invariante 9).
    // La pregunta que este formulario contestaba se cierra ANTES de aplicar lo
    // nuevo: si no, borraba también la pregunta de precio que deja el alta.
    consumePending(cmd);
    if (response.sideEffects) {
      applySideEffects(response.sideEffects, session.phone);
    }

    // Siembra, cosecha y alta de hacienda se corrigen con el mismo formulario:
    // se dice acá, que es cuando el usuario ve lo que quedó guardado.
    const editWord = ({ sow_crop: 'siembra', harvest_crop: 'cosecha', add_livestock: 'hacienda' } as Record<string, string>)[action];
    const editHint = editWord && response.messages?.length ? `_¿Algo quedó mal? Escribí *corregir ${editWord}*._` : null;
    const fullText = [...(response.messages ?? []), ...(editHint ? [editHint] : [])].join('\n\n');
    if ((opts.deliver ?? 'chat') === 'chat') {
      await sendToChat(session, fullText, response.interactive, response.attachment);
    }
    // Un handler puede confirmar SOLO con botones (alta de hacienda: mensaje
    // vacío + interactive). La pantalla web recibía message:'' y se quedaba sin
    // mostrar nada aunque el registro estaba guardado.
    // La confirmación puede venir en los botones (alta de hacienda) y el texto ser
    // solo un consejo: la pantalla del formulario muestra las dos cosas.
    const resultText = [response.interactive?.body, fullText].filter(Boolean).join('\n\n') || '✅ Registrado.';

    console.log(`[FORM] submitted action=${action} cmd=${String(cmd.command)} user=${session.user_id} msg="${fullText.slice(0, 80).replace(/\n/g, ' ')}"`);
    return { ok: true, message: resultText, response };
  };

  // Los botones que arma el submit («Guardar igual», confirmar un valor raro)
  // quedan en la base antes de devolver la respuesta.
  const owned = () => runWithCallbackOwner(session.user_id, async () => {
    try { return await commit(); }
    finally { await (await import('../middleware/callback-persistence.js')).flushCallbackState(); }
  });
  return opts.alreadyLocked ? owned() : withUserLock(lockKeyForSession(session), owned);
}
