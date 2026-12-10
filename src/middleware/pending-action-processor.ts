/**
 * Pending action processor — the controller entry point that turns a sequence
 * of multi-turn user messages into a single completed write tool call.
 *
 * Flow:
 *   handler returns sideEffects.setPendingActivity({
 *     command: 'log_fertilization',
 *     data: { event_date: '2026-05-21' },
 *     missing: ['product', 'plot', 'quantity'],
 *     askPrompt: '¿Qué producto, en qué lote y qué cantidad?',
 *   })
 *
 *   controller saves it to pendingActStore + sends askPrompt.
 *
 *   next user message → controller calls processPendingAction(text, pending).
 *   The extractor pulls every slot it can from the text and merges with
 *   pending.data. If all required slots are filled, the command is re-routed
 *   to the handler. If some are still missing, the controller re-asks only
 *   for what's left.
 *
 * The user can ALWAYS escape by:
 *   - sending a clear new financial intent (handled by detectsFinancialIntent
 *     in the caller — this module does not see escape cases)
 *   - typing "cancelar"
 */

import type { PendingActivity } from './pending-activities.js';
import { extractSlots, extractPriceMassUnit, type ExtractedSlots, type SlotName } from './slot-extractor.js';
import { convertMass } from '../utils/mass-units.js';
import { stripAnswerPrefix, fieldPersonRoleCue, sameEntityAnswer, isSocietyName } from '../utils/lexicon.js';
import { looksLikePersonName, looksLikeBusinessName } from '../utils/entity-matcher.js';
import { normalizarMonto } from '../utils/parser.js';
import { looksLikeAnimalId } from '../utils/animal-id.js';

/** Slots que esperan una caravana/RFID: aceptan solo texto con forma de identificador. */
const ID_SLOTS = new Set<string>(['newRfid', 'rfid', 'animalRef']);

/**
 * Commands that START a brand-new write and therefore legitimately interrupt a
 * pending activity (the user pivoted). A pending with missing slots must NOT be
 * escaped just because the reply happens to parse as a READ/query command —
 * "maíz" parses as a crop query, "lote A" as a plot query, "280" as a number —
 * those are ANSWERS to the pending, not pivots. Escaping on them was the cause
 * of the compound-siembra and gasto-plot data loss. Only a real new write (or a
 * financial intent, handled separately) should clear the pending.
 */
const NEW_ACTION_WRITE_COMMANDS: ReadonlySet<string> = new Set([
  'add_field', 'add_plot', 'add_plots_batch',
  'sow_crop', 'harvest_crop', 'log_spraying', 'log_fertilization',
  'log_tillage', 'log_irrigation', 'log_rainfall', 'log_observation',
  'log_crop_scouting',
  'log_expense', 'log_income', 'set_budget',
  'add_livestock', 'remove_livestock', 'transfer_livestock', 'adjust_livestock',
  'record_livestock_birth', 'record_livestock_death',
  'log_health_event', 'log_repro_event', 'log_weighing', 'log_tacto',
  'add_stock', 'create_warehouse',
  // Compartir otro campo mientras está abierto "¿a qué número?" es un pedido
  // NUEVO, no la respuesta: sin esto, "compartir campo Sur" se consumía como
  // si fuera el teléfono del pending anterior.
  'share_field',
  // Pedir un formulario (o retomar uno) con un pending abierto es un pedido
  // NUEVO: el pending se resuelve con la política de pivot (se guarda si
  // estaba completo o se avisa) y nunca se come "formulario de gasto" como
  // respuesta del slot. Un solo colector activo por usuario.
  'open_form', 'open_form_sow', 'open_form_harvest', 'open_form_expense', 'open_form_income',
  'open_form_activity', 'open_form_livestock', 'open_form_field_person', 'resume_form',
]);

/**
 * True when a parsed command should interrupt an open pending (a genuine new
 * write), as opposed to a read/query that is really the pending's answer.
 */
export function isNewActionInterrupt(cmd: { command?: string } | null | undefined): boolean {
  return !!cmd?.command && NEW_ACTION_WRITE_COMMANDS.has(cmd.command);
}

/** Slots de plata: solo se mergean "de yapa" en registros que manejan plata. */
const MONEY_SLOTS: ReadonlySet<SlotName> = new Set(['amount', 'unit_price', 'currency', 'category'] as SlotName[]);
const MONEY_COMMANDS: ReadonlySet<string> = new Set([
  'log_expense', 'log_income', 'set_livestock_price', 'add_livestock', 'remove_livestock',
  'add_stock', 'log_harvest_costs', 'set_budget', 'edit_last_expense', 'edit_last_income',
]);

/**
 * Un slot con string vacío/whitespace está VACÍO a efectos del merge. El agente
 * a veces emite `crop: ""` en vez de omitir el param — si ese '' entra al
 * pending.data, el merge no-overwrite lo trataba como "lleno" y NINGUNA
 * respuesta del usuario podía llenarlo (pending envenenado de nacimiento —
 * eval sow-crop-missing-crop, Ago 2026).
 */
export function isBlankSlotValue(v: unknown): boolean {
  return v == null || (typeof v === 'string' && v.trim() === '');
}

export interface PendingProcessResult {
  /** Updated pending state (merged). null = pending fully satisfied → caller should re-route the command. */
  next: PendingActivity | null;
  /** What was newly extracted from THIS message (for debug + the bot's "ok, anoté X" line). */
  extracted: ExtractedSlots;
  /** Human-readable list of slots still missing after merge. Empty when ready to execute. */
  stillMissing: SlotName[];
  /**
   * Fully merged data — includes pending.data + extracted slots + any
   * overwrites (currency, etc.) applied by the processor. Callers should
   * use this directly when re-routing the command rather than re-merging
   * from the (now-stale) pending.data. Without this, a "later turn
   * overrides earlier default" — like the user clarifying "100 mil
   * dólares" after the agent defaulted currency to ARS — is silently
   * lost because the controller's own merge applies no-overwrite to
   * pending.data again.
   */
  finalData: Record<string, unknown>;
}

/**
 * Merge a new user message into the pending action.
 *
 * @param text Raw user message.
 * @param pending Current pending state with `data` (already-filled) and `missing` (required slots).
 * @returns Updated pending + what changed.
 */
export function processPendingAction(text: string, pending: PendingActivity): PendingProcessResult {
  const slotCtx = deriveSlotContext(pending.command);
  const extracted = extractSlots(text, slotCtx);

  // Single-slot fallback: when only one slot is missing and the SlotExtractor
  // couldn't pull anything (or pulled the wrong thing), treat a short message
  // as the answer to that slot directly. E.g. pending.missing=['product']
  // (asked "¿qué vacuna?") and user replies "aftosa" — the regex needs "con
  // aftosa" to match. This fallback handles bare-word answers.
  // CRITICAL: slot-aware validation. Numeric slots (quantity/amount/unit_price/
  // count/hectares) must receive a number — otherwise a date like "el 15 de
  // mayo" gets stored as quantity and crashes downstream with "invalid input
  // syntax for type numeric". Also bail when the user clearly types a
  // correction pattern instead of a slot value.
  const missing = pending.missing ?? [];
  // "¿Es el mismo?": un "sí" / "no, es otro" ES la respuesta (el fallback genérico descarta los acuses).
  if (missing.includes('samePerson') && sameEntityAnswer(text)) (extracted as Record<string, unknown>).samePerson = text.trim();
  const NUMERIC_SLOTS = new Set<SlotName>(['quantity' as SlotName, 'amount' as SlotName, 'unit_price' as SlotName, 'count' as SlotName, 'hectares' as SlotName]);
  const CORRECTION_PREFIX = /^(no,?|perd[oó]n|en realidad|quise decir|mejor|cambio)\b/i;
  // Frases que claramente NO son la respuesta al slot (duda, demora, saludo,
  // pregunta). Sin este guard, "después te digo" se guardaba como nombre de
  // producto/categoría — dato basura silencioso. Las consultas/acciones nuevas
  // ya escapan ANTES en el controller (looksLikeNewActionOrQuery); esto cubre
  // el residuo conversacional corto que no escapa.
  // Acuses ("dale", "ok", "listo") tampoco son un valor: "dale" quedaba como
  // producto de la fumigación (CONV-11).
  const NON_ANSWER_RE = /^(?:hola|buenas|buen\s+d[ií]a|gracias|despu[eé]s\s+te\s+digo|despu[eé]s\s+veo|ahora\s+no|m[aá]s\s+tarde|luego\s+te|esper[aá]|dejame\s+pensar|no\s+s[eé]\b|ni\s+idea|qu[eé]\s|c[oó]mo\s|por\s+qu[eé]|(?:dale|ok|okey|listo|bueno|joya|perfecto|s[ií]|ya)\s*[.!]*$)/i;
  // Compute the slots that are STILL empty — a pending may list several required
  // slots ('product','plot','quantity') while data already holds most of them, so
  // effectively only ONE is missing. Using this (not raw missing.length) lets the
  // plot/field strip fire even when the pending carried extra already-filled slots
  // (#15: "no, en Sur" on a spray that already had product+quantity).
  const pdata = (pending.data ?? {}) as Record<string, unknown>;

  const stillEmpty = missing.filter((s) => {
    if (extracted[s as SlotName] != null) return false;
    // Un precio POR UNIDAD con la cantidad ya conocida completa el monto por
    // cross-fill: el fallback numérico no debe tomar ese número como total
    // ("a 400 mil la tonelada" sobre 30 tn — FIN-5).
    if (s === 'amount' && extracted.unit_price != null && Number(pdata.quantity) > 0) return false;
    return slotToCmdKeys(s as SlotName).every((k) => isBlankSlotValue(pdata[k]));
  });
  if (stillEmpty.length === 1) {
    const slot = stillEmpty[0] as SlotName;
    const cleaned = text.trim();
    // "¿Qué corregimos?": la respuesta entera ES la corrección ("eran 150
    // kg/ha", "era en el lote B"); el handler lee de ahí el dato nuevo.
    if ((slot as string) === 'correction' && cleaned.length > 0 && cleaned.length <= 200 && !/\?/.test(cleaned) && !NON_ANSWER_RE.test(cleaned)) {
      (extracted as Record<string, unknown>).correction = cleaned;
      console.log(`[INTERCEPT] pending ${pending.command}: "${cleaned.slice(0, 50)}" es la corrección pedida`);
    }
    const shapeOk = cleaned.length > 0 && cleaned.length <= 60
      && /^[A-Za-záéíóúñ0-9][\wáéíóúñ\s.,-]*$/i.test(cleaned);
    if (shapeOk && (slot === 'plot' || slot === 'field' || (slot as string) === 'destPlot')) {
      // Plot/field answers commonly carry a correction prefix and/or "en":
      // "no, en Sur", "en el Norte", "mejor el lote A". Strip them and use the
      // remainder as the name — otherwise the CORRECTION_PREFIX bail drops the
      // whole activity (P1-A / #15).
      // El mensaje ya se entendió como OTRO dato (producto, dosis, cultivo…):
      // no es además el nombre del lote. "con glifosato" quedaba como lote
      // «con glifosato» y "2 litros por hectárea" gastaba la escalera (prod 7
      // dic 2026). Solo vale como lote la cola "… en el bajo", si la hay.
      // Solo cuenta lo que es inequívoco: un producto, un cultivo o una dosis
      // con su unidad. Un número suelto no («El Uno», «lote 3» dan `amount`).
      const ex = extracted as Record<string, unknown>;
      const answersOther = ex.product != null || ex.crop != null || (ex.quantity != null && ex.unit != null);
      const tail = answersOther ? /\ben\s+(?:el\s+|la\s+|los\s+|las\s+)?(?:lote\s+|potrero\s+)?([^,]{1,40})$/i.exec(cleaned) : null;
      if (answersOther && !tail) console.log(`[INTERCEPT] pending ${pending.command}: "${cleaned.slice(0, 40)}" contesta otro dato (${Object.keys(extracted).join(', ')}), no el ${slot}`);
      const stripped = answersOther ? (tail ? stripAnswerPrefix(tail[1]) : '') : stripAnswerPrefix(cleaned);
      if (stripped) {
        (extracted as Record<string, unknown>)[slot] = stripped;
        // "en Este" also makes the field-extractor fire (field="Este") — a false
        // positive for a PLOT answer. Drop it so the re-route doesn't look for a
        // nonexistent FIELD named after the plot (#15: spray dropped on "no, en Este").
        if (slot === 'plot') delete (extracted as Record<string, unknown>).field;
      }
    } else if (shapeOk && !CORRECTION_PREFIX.test(cleaned) && !NON_ANSWER_RE.test(cleaned) && !/\?/.test(cleaned)) {
      if (slot === 'count' && !/^[0-9]+$/.test(cleaned) && !/\btod[ao]s?\b/i.test(cleaned)) {
        // Cantidad de animales: el PRIMER número que no lleva unidad. "20 de 380
        // kilos" daba 380 y "20 a 500 mil cada una" daba 500.000 (HAC-12): el
        // camino de plata y "el último número de la frase" no sirven para contar.
        const m = cleaned.match(/(?:^|\s)(\d{1,6})(?!\s*(?:[.,]\d|kg\b|kilos?|tn\b|ton|ha\b|has\b|hect|lt\b|litros?|qq\b|mil\b|lucas?|palos?|millon|d[oó]lar|usd|pesos?|%|\$))/i);
        if (m) {
          (extracted as Record<string, unknown>)[slot] = Number(m[1]);
          console.log(`[INTERCEPT] single-slot count: "${cleaned.slice(0, 40)}" → ${m[1]}`);
        }
      } else if (NUMERIC_SLOTS.has(slot)) {
        const numMatch = cleaned.match(/^[0-9]+(?:[.,][0-9]+)?$/);
        if (numMatch) {
          (extracted as Record<string, unknown>)[slot] = parseFloat(cleaned.replace(',', '.'));
        } else {
          // "500 mil" / "medio palo" / "1,5 millones": el slot numérico esperaba
          // dígitos puros y rechazaba estas formas argentinas → la respuesta al
          // pending se perdía (visto live: precio de compra de hacienda "500 mil"
          // rechazado, gasto vinculado nunca creado). normalizarMonto las cubre.
          const money = normalizarMonto(cleaned);
          if (money != null && money > 0) {
            (extracted as Record<string, unknown>)[slot] = money;
            console.log(`[INTERCEPT] single-slot numeric fallback: slot=${slot} "${cleaned.slice(0, 40)}" → ${money}`);
          } else if (slot === 'count' && /\btod[ao]s?\b/i.test(cleaned) && Number((pending.data as Record<string, unknown>)?.__allCount) > 0) {
            // "a todas" / "todos" con el total del grupo conocido (lo guarda el
            // ask de hacienda) — antes re-preguntaba idéntico (barrido Ago 2026).
            (extracted as Record<string, unknown>)[slot] = Number((pending.data as Record<string, unknown>).__allCount);
            console.log(`[INTERCEPT] single-slot count "todas" → ${(pending.data as Record<string, unknown>).__allCount}`);
          } else if (slot === 'count') {
            // "a todas, las 120" / "las 40 que compré": el conteo viene envuelto
            // en frase — extraer el número (QA agentes Ago 2026: la respuesta se
            // rechazaba con re-ask idéntico).
            const inPhrase = cleaned.match(/\b(\d{1,5})\b(?!.*\d)/);
            if (inPhrase) {
              (extracted as Record<string, unknown>)[slot] = Number(inPhrase[1]);
              console.log(`[INTERCEPT] single-slot count-in-phrase: "${cleaned.slice(0, 40)}" → ${inPhrase[1]}`);
            }
          }
          // sigue sin número → leave unfilled, controller will re-ask
        }
      } else if (ID_SLOTS.has(slot as string) && !looksLikeAnimalId(cleaned)) {
        // Un slot de caravana solo acepta algo con forma de identificador. En
        // prod (8 sep 2026) "la 10 es macho, cambialo" entró como newRfid y
        // reemplazó la caravana 0000010 por LA10ESMACHOCAMBIALO. Se deja vacío
        // → el handler re-pregunta y la escalera de escalamiento sigue.
        console.log(`[INTERCEPT] single-slot id-slot rejected: slot=${slot} "${cleaned.slice(0, 60)}" no parece una caravana (command=${pending.command})`);
      } else if (slot === 'lastName' && !looksLikePersonName(cleaned)) {
        // El apellido tiene forma de nombre: "fumigué el norte con glifosato" no es un apellido.
        console.log(`[INTERCEPT] single-slot text-slot rechazado: slot=lastName "${cleaned.slice(0, 40)}" no tiene forma de apellido (command=${pending.command})`);
      } else if (slot === 'person' && !(looksLikePersonName(cleaned) || (isSocietyName(cleaned) && looksLikeBusinessName(cleaned) && cleaned.split(/s+/).length <= 6))) {
        console.log(`[INTERCEPT] single-slot text-slot rechazado: slot=person "${cleaned.slice(0, 40)}" no tiene forma de nombre (command=${pending.command})`);
      } else if (slot === 'role' && !fieldPersonRoleCue(cleaned)) {
        console.log(`[INTERCEPT] single-slot text-slot rechazado: slot=role "${cleaned.slice(0, 40)}" no es dueño, apoderado ni productor (command=${pending.command})`);
      } else if (slot === 'crop' && cleaned.split(/\s+/).length > 3) {
        // Un cultivo que el extractor no reconoció tiene que tener forma de
        // nombre ("colza", "soja de segunda"); una frase larga no lo es. Prod
        // 13 oct 2026: "Y lo que había en esos lotes" quedó como cultivo de una
        // cosecha. Se deja vacío → re-pregunta y, a la segunda, el rescate por
        // agente entiende la frase con el pending entero.
        console.log(`[INTERCEPT] single-slot text-slot rechazado: slot=crop "${cleaned.slice(0, 40)}" no tiene forma de cultivo (command=${pending.command})`);
      } else if (/^[\d\s.,-]+$/.test(cleaned)) {
        // Un slot de TEXTO (cultivo, producto, categoría…) no es un número suelto:
        // "12345" quedaba como cultivo (CONV-11). Se deja vacío → re-pregunta.
        console.log(`[INTERCEPT] single-slot text-slot rechazado: slot=${slot} "${cleaned.slice(0, 40)}" es solo un número (command=${pending.command})`);
      } else {
        (extracted as Record<string, unknown>)[slot] = cleaned;
        console.log(`[INTERCEPT] single-slot fallback: slot=${slot} consumed="${cleaned.slice(0, 60)}" (command=${pending.command})`);
      }
    }
  }

  // Merge extracted into pending.data WITHOUT overwriting slots already filled
  // — unless the new value is for a slot in `missing` (then the merge IS the
  // whole point). The "no overwrite" rule prevents an extractor from clobbering
  // a confirmed value on a later turn (e.g. the user already said "soja", the
  // next turn mentions "trigo en la región" — keep soja).
  // NOTE: `missing` was already declared above for the single-slot fallback;
  // reuse it here (previously this line re-declared it as `const missing` and
  // tsx/esbuild silently bailed on the transform — breaking every multi-turn
  // pending answer with a 500 error).
  const data = { ...pending.data };
  const filledByThisTurn: SlotName[] = [];

  for (const slot of missing) {
    const key = slot as SlotName;
    const value = (extracted as Record<string, unknown>)[key];
    if (value == null) continue;
    // Map slot name → cmd field. Most are 1:1, a few translate.
    const targetKeys = slotToCmdKeys(key);
    for (const target of targetKeys) {
      if (isBlankSlotValue(data[target])) data[target] = value;
    }
    filledByThisTurn.push(key);
  }

  // ALSO merge "adjacent" extracted slots that aren't in `missing` but are
  // commonly needed to compute it. Example: pending.missing=['amount'] for a
  // partial income, user replies "550 USD por tonelada" → extractor pulls
  // unit_price+currency (not amount). If we don't merge these, the cross-fill
  // below (qty*unit_price → amount) has nothing to work with. We still
  // respect the no-overwrite rule.
  // Adjacent slots that we also merge if extracted, even when not in `missing`.
  // This handles cases like a partial income with missing=['amount'] where the
  // user replies "Lote a2" — without 'plot' here, the plot would be extracted
  // but silently dropped (user 4 incident, 2026-05-28).
  const ADJACENT_SLOTS: SlotName[] = ['unit_price', 'quantity', 'unit', 'currency', 'amount', 'plot', 'field', 'category', 'crop', 'product'];
  // Currency CAN overwrite — the agent often defaults to ARS on a partial
  // intent ("10tn de soja"), and the user clarifies later ("100 mil dolares").
  // Without an overwrite the saved record has the wrong currency.
  const OVERWRITABLE: ReadonlySet<SlotName> = new Set(['currency' as SlotName]);
  // Plata y categoría solo se pegan a un registro que maneja plata: en una
  // siembra, "en los tres lotes" dejaba `amount: 3, category: "Fertilizantes"`
  // en el pending (prod 12 oct 2026) — basura que viajaba al rescate del agente
  // y podía terminar guardada.
  const handlesMoney = MONEY_COMMANDS.has(pending.command)
    || missing.some((s) => MONEY_SLOTS.has(s as SlotName))
    || Object.keys(pdata).some((k) => k === 'amount' || k === 'unit_price' || k === 'unitPrice');
  for (const slot of ADJACENT_SLOTS) {
    if (missing.includes(slot)) continue; // already handled above
    const value = (extracted as Record<string, unknown>)[slot];
    if (value == null) continue;
    if (!handlesMoney && MONEY_SLOTS.has(slot)) {
      console.log(`[INTERCEPT] pending ${pending.command}: ignoro ${slot}=${JSON.stringify(value)} (no es un registro de plata)`);
      continue;
    }
    const targetKeys = slotToCmdKeys(slot);
    for (const target of targetKeys) {
      if (isBlankSlotValue(data[target]) || OVERWRITABLE.has(slot)) data[target] = value;
    }
  }

  const stillMissing = missing.filter((s) => !filledByThisTurn.includes(s as SlotName)) as SlotName[];

  // Special case: when amount + quantity + unit_price are all in flight, the
  // handler may treat unit_price as the missing slot but the user provides
  // amount directly. Cross-fill.
  if (stillMissing.includes('amount' as SlotName) && data.amount != null) {
    stillMissing.splice(stillMissing.indexOf('amount' as SlotName), 1);
  }

  // Cross-fill #2 — CRITICAL: when a partial financial action queued with
  // `missing: ['amount']` (the income_partial / expense_partial path) gets a
  // reply like "550 USD por tonelada", the slot-extractor pulls unit_price
  // but NOT amount. If the partial already had `quantity` (from the original
  // compound message), we can compute amount = quantity * unit_price right
  // here and treat 'amount' as filled. Without this, the bot saves `$0` for
  // the partial then re-asks plot — silent data corruption seen in QA suite
  // qa-broad-coverage-30 tests A04 + E22.
  if (stillMissing.includes('amount' as SlotName)
      && typeof data.quantity === 'number' && data.quantity > 0
      && typeof data.unit_price === 'number' && data.unit_price > 0) {
    // El precio puede venir en OTRA unidad que la cantidad ("30.000 kg" a
    // "300 dólares la tonelada"): se lleva la cantidad a la unidad del precio.
    // Si no se pueden convertir (la cantidad no es de masa), se multiplica como antes.
    const priceUnit = extractPriceMassUnit(text);
    const qtyUnit = (data as Record<string, unknown>).unit as string | undefined;
    const converted = priceUnit && qtyUnit ? convertMass(data.quantity, qtyUnit, priceUnit) : null;
    if (converted != null && converted !== data.quantity) {
      console.log(`[INTERCEPT] pending ${pending.command}: precio por ${priceUnit} y cantidad en ${qtyUnit} → ${data.quantity} ${qtyUnit} = ${converted} ${priceUnit}`);
    }
    data.amount = Math.round((converted ?? data.quantity) * data.unit_price * 100) / 100;
    stillMissing.splice(stillMissing.indexOf('amount' as SlotName), 1);
  }

  // Cross-fill #3 — el pending espera unit_price ("¿a cuánto fue la compra?")
  // y el usuario contesta con un monto sin calificador per-unit ("si 500000
  // pesos"). En contexto de esa pregunta, el monto ES el precio por unidad.
  // Visto live (Jun 2026): 2 audios con el precio re-preguntados porque el
  // extractor llenaba amount pero no unit_price.
  if (stillMissing.includes('unit_price' as SlotName)
      && data.unit_price == null
      && typeof data.amount === 'number' && data.amount > 0) {
    data.unit_price = data.amount;
    (data as Record<string, unknown>).unitPrice = data.amount;
    console.log(`[INTERCEPT] cross-fill amount→unit_price: ${data.amount} (command=${pending.command})`);
    stillMissing.splice(stillMissing.indexOf('unit_price' as SlotName), 1);
  }

  if (stillMissing.length === 0) {
    return { next: null, extracted, stillMissing: [], finalData: data };
  }

  // ¿La pregunta va a ser la MISMA que la anterior? (mismo missing set → cero
  // progreso). Preservar el askPrompt original del handler cuando existe: es
  // más informativo que la plantilla ("¿En qué lote?" + lista de lotes reales
  // vs "Me falta el lote" a secas — el loop de prod mostraba la genérica).
  const sameMissingSet = stillMissing.length === (pending.missing ?? []).length
    && stillMissing.every((s) => (pending.missing ?? []).includes(s));

  return {
    next: {
      command: pending.command,
      data,
      timestamp: Date.now(),
      missing: stillMissing,
      askPrompt: sameMissingSet && pending.askPrompt
        ? pending.askPrompt
        : buildAskPromptForMissing(stillMissing, pending.askPrompt),
      // Preserve the serial queue across a still-missing re-ask. Without this, a
      // pivot/garbage answer that couldn't fill the slot re-asked but DROPPED the
      // queued siblings → the rest of a multi-item compound was silently lost (N1).
      ...(pending.nextInQueue && pending.nextInQueue.length > 0 ? { nextInQueue: pending.nextInQueue } : {}),
      // Escalera de escalamiento: si no hubo progreso, el intento cuenta; con
      // progreso parcial (llenó un slot pero faltan otros) se resetea.
      attempts: sameMissingSet ? (pending.attempts ?? 0) + 1 : 0,
      ...(pending.lastRejected ? { lastRejected: pending.lastRejected } : {}),
    },
    extracted,
    stillMissing,
    finalData: data,
  };
}

function deriveSlotContext(command: string): { type?: 'expense' | 'income' | 'activity' } {
  if (command === 'log_expense') return { type: 'expense' };
  if (command === 'log_income') return { type: 'income' };
  return { type: 'activity' };
}

/**
 * Map a generic slot name to the cmd-object field name(s) the handler reads.
 * Most cmd shapes use the same camelCase but a few have aliases (plot vs
 * plotName, field vs fieldName).
 */
export function slotToCmdKeys(slot: SlotName): string[] {
  switch (slot) {
    case 'plot': return ['plot', 'plotName'];
    case 'field': return ['field', 'fieldName'];
    case 'unit_price': return ['unit_price', 'unitPrice'];
    case 'hectares': return ['hectares'];
    case 'currency': return ['currency'];
    default: return [slot];
  }
}

// Record<string>: los handlers también piden slots que no extrae el
// slot-extractor (cost, due_date, description…) y se mostraban crudos (CONV-22).
export const SLOT_LABEL: Record<string, string> = {
  amount: 'el monto',
  category: 'la categoría',
  plot: 'el lote',
  plotName: 'el nombre del lote',
  field: 'el campo',
  crop: 'el cultivo',
  quantity: 'la cantidad',
  unit: 'la unidad',
  unit_price: 'el precio unitario',
  product: 'el producto',
  currency: 'la moneda',
  count: 'la cantidad de animales',
  hectares: 'las hectáreas',
  time: 'la hora',
  phone: 'el número de teléfono',
  lastName: 'el apellido',
  person: 'el nombre y apellido',
  role: 'el rol (dueño, apoderado o productor)',
  samePerson: 'si es el mismo (sí o no)',
  cost: 'el costo',
  due_date: 'la fecha',
  description: 'qué te recuerdo',
  weight: 'el peso',
  rfid: 'la caravana',
  newRfid: 'la caravana nueva',
  animalRef: 'la caravana',
};

function buildAskPromptForMissing(missing: SlotName[], fallback?: string): string {
  if (missing.length === 0) return fallback ?? '';
  if (missing.length === 1) return `Me falta ${SLOT_LABEL[missing[0]]}. ¿Me lo decís?`;
  const last = SLOT_LABEL[missing[missing.length - 1]];
  const rest = missing.slice(0, -1).map((s) => SLOT_LABEL[s]).join(', ');
  return `Me faltan ${rest} y ${last}. ¿Me los pasás?`;
}
