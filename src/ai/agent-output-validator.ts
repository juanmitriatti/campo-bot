/**
 * Agent output validator.
 *
 * Strips entities the agent inferred without backing in the user's original text.
 * The model is treated as a hint generator; the validator is the source of truth.
 *
 * Validation rules ship incrementally and are gated by individual flags so each
 * one can be toggled without redeploying. The caller (intent-classifier.ts)
 * loads the flags and passes them via `ValidationOptions`. When all flags are
 * false the function is a passthrough.
 *
 * Pronouns intentionally bypass strict matching — `__last__` is preserved when
 * the user text has an explicit pronoun ("ahí", "ese lote"), so legitimate
 * multi-turn references keep working.
 */

import { extractAllCropsFromText } from '../utils/crops.js';

export interface ValidationContext {
  toolName: string;
  input: Record<string, unknown>;
  originalText: string;
}

import { soundsLikeToken, entityNameKey, numeralFold, personSearchTokens, normalizeEntityName } from '../utils/entity-matcher.js';

export interface ValidationOptions {
  /** Strip `crop` when the user's text doesn't mention any known crop. */
  validateCrop?: boolean;
  /** Strip `plot`/`field` when not in user text or not a valid pronoun. */
  validatePlotField?: boolean;
  /** Canonical plot names owned/shared with the user (for plot validation). */
  userPlots?: string[];
  /** Canonical field names owned/shared with the user (for field validation). */
  userFields?: string[];
  /**
   * Texto de los turnos recientes del usuario (historial). Un cultivo que el
   * usuario nombró un turno antes ("Quiero sembrar soja" → "¿En qué lote?" →
   * "Norte") NO es alucinación: el agente lo arrastra con razón. Sin esto, el
   * validador dropeaba ese crop porque no estaba en el mensaje actual ("Norte").
   */
  recentText?: string;
}

export interface ValidationResult {
  input: Record<string, unknown>;
  droppedFields: string[];
}

import { normalizeAnimalId } from '../utils/animal-id.js';
import { stripLocationNumbers, hasWholeQuantifier, statesAnyNumber, productStatedIn } from '../utils/lexicon.js';
import { hasActionVerbOrQuery } from '../middleware/conversation-guards.js';

/** Tools where `crop` should reflect a real cultivo named by the user. */
const CROP_AWARE_TOOLS = new Set([
  'sow_crop',
  'harvest_crop',
  'log_spraying',
  'log_fertilization',
  'log_tillage',
  'log_irrigation',
  'log_observation',
  'log_crop_scouting',
  'active_crop',
  'campaign_stats',
  'compare_campaigns',
  'query_plot_history',
]);

/**
 * Tools that CREATE or RENAME entities — the plot/field name in their input
 * may not exist yet, so plot/field validation must skip them. Validating these
 * would break add_plot ("agregar lote tommy") and rename_field flows.
 */
const ENTITY_CREATION_TOOLS = new Set([
  'add_field',
  'add_plot',
  'add_plots_batch',
  'rename_field',
  'rename_plot',
  'delete_field',
  'delete_plot',
  'restore_plot',
  'restore_field',
  'set_field_city',
  'share_field',
  'accept_invite',
  'remove_field_member',
  'list_field_members',
  'list_fields',
  'create_warehouse',
  'create_feedlot',
  'create_corral',
  'rename_corral',
  'delete_corral',
]);

// Normalización canónica compartida (entity-matcher) — la MISMA que usan los
// lookups SQL de lotes/campos. Si el validador normaliza distinto que el
// resolver, un nombre puede pasar la validación y no resolver (o viceversa).
import { normalizeEntityName as normalize } from '../utils/entity-matcher.js';

/**
 * Pronoun phrases that legitimately reference the previous plot/field.
 * Mirrors the same set declared in the agent prompt. Patterns run against
 * accent-stripped + lowercased text, so accents don't need handling here.
 */
const PRONOUN_PATTERNS: RegExp[] = [
  /\bahi\b/,
  /\balla\b/,
  /\balli\b/,
  // Sincronizado con utils/pronoun-expander.ts: ese/este/aquel/aquella + lote/campo/potrero/parcela
  /\b(ese|este|aquel|aquella|esa)\s+(lote|campo|potrero|parcela|mismo)\b/,
  /\besa\s+misma\b/,
  /\bel\s+(mismo|otro|anterior|de\s+(antes|recien|hoy))\b/,
  /\bla\s+(misma|de\s+antes)\b/,
  /\bahi\s+(adentro|mismo)\b/,
  /\ben\s+ese\b/,
  /\bde\s+nuevo\b/,
];

function hasPronounReference(text: string): boolean {
  const norm = normalize(text);
  return PRONOUN_PATTERNS.some(re => re.test(norm));
}

/**
 * Returns the input with agent-inferred fields stripped when the user's text
 * doesn't back them. Stable signature: callers pass the same context every
 * call; subsequent phases extend `ValidationOptions` without breaking sites.
 */
export function validateToolCall(
  ctx: ValidationContext,
  options: ValidationOptions = {},
): ValidationResult {
  let { input } = ctx;
  const droppedFields: string[] = [];

  if (options.validateCrop && CROP_AWARE_TOOLS.has(ctx.toolName)) {
    // "soja de segunda" no es un cultivo: es soja, y el orden lo lee el handler
    // del texto (extractCropOrderCue). Sin esto se vetaba el cultivo entero y
    // el bot preguntaba "¿Qué cultivo sembraste?".
    if (typeof input.crop === 'string') {
      const base = input.crop.replace(/\s+(?:de\s+)?(?:segunda|2da|2a|2\s*[°º]|primera|1ra|1a|1\s*[°º])\s*$/i, '').trim();
      if (base && base !== input.crop.trim()) {
        console.warn(`AI_VALIDATOR OVERRIDE crop: tool=${ctx.toolName} "${input.crop}" → "${base}"`);
        input = { ...input, crop: base };
      }
    }
    if (shouldStripCrop(input, ctx.originalText, options.recentText)) {
      input = { ...input };
      delete input.crop;
      droppedFields.push('crop');
    }
  }

  if (options.validatePlotField && !ENTITY_CREATION_TOOLS.has(ctx.toolName)) {
    if (shouldStripPlot(input, ctx, options)) {
      if (input === ctx.input) input = { ...input };
      delete input.plot;
      droppedFields.push('plot');
    }
    if (shouldStripField(input, ctx, options)) {
      if (input === ctx.input) input = { ...input };
      delete input.field;
      droppedFields.push('field');
    }
  }

  // Caravanas: el agente NUNCA reescribe un identificador. "dónde está la 12?"
  // llegó como animal_ref=0000000013 porque el modelo leyó en el historial que
  // la 12 se reemplazó por la 13 (QA ganadería 9 sep 2026): acertó de casualidad,
  // pero el mecanismo es el que la regla «copiar los dígitos tal cual» prohíbe —
  // un dígito cambiado apunta a OTRO animal. Sin flag: es regla dura.
  {
    const fixed = enforceAnimalRefsFromText(input, ctx.originalText, ctx.toolName);
    if (fixed.changed) {
      input = fixed.input;
      droppedFields.push(...fixed.dropped);
    }
  }


  // "Todos los lotes del campo" (sow_crop/harvest_crop): la frase la interpreta
  // el agente, pero sin NINGUNA palabra de totalidad en el texto el flag no se
  // sostiene y repartiría la actividad en lotes que el usuario no nombró. Sin
  // flag: es regla dura (prueba local 14 oct 2026: "Coseché en el campo 1"
  // llegó con all_plots y cosechó los dos lotes).
  if ((input.all_plots === true || input.all_plots === 'true') && !hasWholeQuantifier(ctx.originalText)) {
    console.warn(`AI_VALIDATOR DROP: tool=${ctx.toolName} all_plots sin cuantificador en el texto text="${ctx.originalText.slice(0, 120)}"`);
    input = { ...input };
    delete input.all_plots;
    droppedFields.push('all_plots');
  }
  // Personas del campo: el agente NUNCA aporta el nombre de una persona que nadie escribió (lo sacaba
  // del historial o lo inventaba). Cada palabra del nombre tiene que estar en el texto EXPANDIDO
  // (invariante 8), o sonar igual (audio: "Pérez" → "Peres"); una respuesta corta puede apoyarse en los
  // turnos recientes. Lo que no tiene respaldo se RECORTA (el modelo expande "Pérez" a "Juan Pérez": vale
  // "Pérez", y el handler lo resuelve por coincidencia parcial contra la agenda del campo); si no queda
  // nada con respaldo se descarta y el handler pregunta. Sin flag: es regla dura.
  if ((ctx.toolName === 'set_field_person' || ctx.toolName === 'list_fields') && typeof input.person === 'string' && input.person.trim()) {
    const said = isShortAnswer(ctx.originalText) ? `${ctx.originalText} ${options.recentText ?? ''}` : ctx.originalText;
    const words = normalizeEntityName(said).replace(/[.'’`´]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
    const unbacked = personSearchTokens(input.person).filter(t => !words.some(w => w === t || w.includes(t) || soundsLikeToken(w, t)));
    if (unbacked.length > 0) {
      const kept = String(input.person).split(/\s+/).filter(w => {
        const toks = personSearchTokens(w);
        return toks.length > 0 && toks.every(t => words.some(x => x === t || x.includes(t) || soundsLikeToken(x, t)));
      });
      input = { ...input };
      if (kept.length > 0) {
        console.warn(`AI_VALIDATOR OVERRIDE person: tool=${ctx.toolName} sin respaldo=[${unbacked.join(', ')}] "${input.person}" → "${kept.join(' ')}" text="${ctx.originalText.slice(0, 120)}"`);
        input.person = kept.join(' ');
      } else {
        console.warn(`AI_VALIDATOR DROP person: tool=${ctx.toolName} sin respaldo=[${unbacked.join(', ')}] person="${input.person}" text="${ctx.originalText.slice(0, 120)}"`);
        delete input.person;
        droppedFields.push('person');
      }
    }
  }
  // Producto: el agente no aporta un insumo que nadie nombró. "la última labor
  // fue una fertilización aérea" quedó guardada con «urea» (prod 9 dic 2026).
  // Sin respaldo en el texto expandido se descarta y el handler lo pregunta.
  // Una respuesta corta puede apoyarse en los turnos recientes. Regla dura.
  if ((ctx.toolName === 'log_spraying' || ctx.toolName === 'log_fertilization') && typeof input.product === 'string' && input.product.trim()) {
    const said = isShortAnswer(ctx.originalText) ? `${ctx.originalText} ${options.recentText ?? ''}` : ctx.originalText;
    if (!productStatedIn(input.product, said)) {
      console.warn(`AI_VALIDATOR DROP: tool=${ctx.toolName} product="${input.product}" sin respaldo en el texto text="${ctx.originalText.slice(0, 120)}"`);
      input = { ...input };
      delete input.product;
      delete input.product_type;
      droppedFields.push('product');
    }
  }
  // Cantidades: el agente no aporta un número que nadie escribió. "compré
  // gasoil" entró como 1 lt, "llovió" como 1 mm y "mové las vacas" con las 100
  // de un mensaje viejo (prod 7 dic 2026). Si el mensaje no trae NINGÚN número
  // —ni en letras—, toda cantidad se descarta y el handler la pregunta o la
  // deduce (grupo entero). Una respuesta corta ("sí", "dale") puede apoyarse en
  // los turnos recientes. Sin flag: es regla dura.
  {
    const said = isShortAnswer(ctx.originalText) ? `${ctx.originalText} ${options.recentText ?? ''}` : ctx.originalText;
    if (!statesAnyNumber(said)) {
      const invented = QUANTITY_KEYS.filter(k => input[k] != null && input[k] !== '');
      if (invented.length > 0) {
        console.warn(`AI_VALIDATOR DROP: tool=${ctx.toolName} ${invented.map(k => `${k}=${String(input[k])}`).join(' ')} sin ningún número en el texto text="${ctx.originalText.slice(0, 120)}"`);
        input = { ...input };
        for (const k of invented) delete input[k];
        droppedFields.push(...invented);
      }
    }
  }
  return { input, droppedFields };
}

/** Parámetros que son una CANTIDAD dicha por el usuario (no un filtro de consulta). */
const QUANTITY_KEYS = [
  'count', 'quantity', 'mm', 'amount', 'hectares', 'dose_quantity', 'unit_price', 'unit_price_ars', 'unit_price_usd',
  'price_per_kg_ars', 'price_per_kg_usd', 'yield_kg', 'yield_kg_per_ha', 'avg_weight_kg', 'total_weight_kg',
  'animals_weighed', 'animals_affected', 'new_amount', 'new_mm', 'new_quantity', 'new_hectares', 'new_unit_price',
] as const;

/**
 * Tokens numéricos del texto: cada corrida de dígitos por separado ("la 1 y
 * la 12" → 1, 12) Y la forma con separadores internos colapsados ("032 01
 * 0001234567" → 032010001234567), porque un CII se dicta con espacios.
 */
function numericTokensOf(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\d+/g)) out.add(m[0]);
  for (const m of text.matchAll(/\d[\d\s\-.]*\d/g)) {
    const compact = m[0].replace(/[\s\-.]/g, '');
    if (compact) out.add(compact);
  }
  return [...out];
}

/**
 * Una caravana está respaldada por el texto si (a) su forma normalizada (≥8
 * caracteres) aparece en el texto normalizado, o (b) su valor numérico sin
 * ceros a la izquierda coincide con algún token numérico del texto ("la 12"
 * respalda 0000000012, no 0000000013).
 */
function animalRefBackedByText(ref: string, text: string): boolean {
  const normRef = normalizeAnimalId(ref);
  if (!normRef) return true; // vacío: no hay nada que validar, que lo diga el handler
  const normText = normalizeAnimalId(text);
  if (normRef.length >= 8 && normText.includes(normRef)) return true;
  if (!/^\d+$/.test(normRef)) return normText.includes(normRef);
  const bare = normRef.replace(/^0+/, '');
  if (!bare) return normText.includes(normRef);
  const tokens = numericTokensOf(text);
  if (tokens.some(t => t.replace(/^0+/, '') === bare)) return true;
  // CII de 15 dígitos (032 + especie + NII de 10) cuando el usuario dijo solo el
  // NII: "la vaca 0000000077" y el modelo completó "032 01 0000000077". El
  // número que identifica al animal ESTÁ en el texto; el prefijo es país y
  // especie. Se vetaba y el bot contestaba "decime de qué animal" (eval oct 2026).
  if (normRef.length === 15) {
    const nii = normRef.slice(5).replace(/^0+/, '');
    return !!nii && tokens.some(t => t.replace(/^0+/, '') === nii);
  }
  return false;
}

function enforceAnimalRefsFromText(
  input: Record<string, unknown>,
  text: string,
  toolName: string,
): { input: Record<string, unknown>; changed: boolean; dropped: string[] } {
  const hasSingle = typeof input.animal_ref === 'string' && input.animal_ref.trim() !== '';
  const hasMany = Array.isArray(input.animal_refs) && input.animal_refs.length > 0;
  if (!hasSingle && !hasMany) return { input, changed: false, dropped: [] };

  // El reemplazo solo puede tomar un número que NO nombre una ubicación: en
  // "movelos al corral 2" el «2» es el corral, y las 4 caravanas del agente
  // (de la lectura anterior) se cambiaban por «2» (prod 12 oct 2026).
  const tokens = numericTokensOf(stripLocationNumbers(text));
  const soleToken = tokens.length === 1 ? tokens[0] : null;
  let out = input;
  const dropped: string[] = [];
  let changed = false;

  if (hasSingle) {
    const ref = String(input.animal_ref);
    if (!animalRefBackedByText(ref, text)) {
      out = { ...out };
      changed = true;
      if (soleToken) {
        console.warn(`AI_VALIDATOR OVERRIDE animal_ref: tool=${toolName} agent="${ref}" → texto="${soleToken}" text="${text.slice(0, 120)}"`);
        out.animal_ref = soleToken;
      } else {
        console.warn(`AI_VALIDATOR DROP animal_ref: tool=${toolName} sin respaldo="${ref}" text="${text.slice(0, 120)}"`);
        delete out.animal_ref;
        dropped.push('animal_ref');
      }
    }
  }

  if (hasMany) {
    const refs = (input.animal_refs as unknown[]).map(v => String(v));
    const kept = refs.filter(r => animalRefBackedByText(r, text));
    if (kept.length !== refs.length) {
      out = { ...out };
      changed = true;
      if (kept.length === 0 && soleToken) {
        console.warn(`AI_VALIDATOR OVERRIDE animal_refs: tool=${toolName} agent=[${refs.join(', ')}] → texto=["${soleToken}"] text="${text.slice(0, 120)}"`);
        out.animal_refs = [soleToken];
      } else {
        const removed = refs.filter(r => !kept.includes(r));
        console.warn(`AI_VALIDATOR DROP animal_refs: tool=${toolName} sin respaldo=[${removed.join(', ')}] text="${text.slice(0, 120)}"`);
        if (kept.length === 0) { delete out.animal_refs; dropped.push('animal_refs'); }
        else out.animal_refs = kept;
      }
    }
  }

  return { input: out, changed, dropped };
}

function shouldStripCrop(
  input: Record<string, unknown>,
  originalText: string,
  recentText?: string,
): boolean {
  const cropValue = input.crop;
  if (typeof cropValue !== 'string') return false;
  const trimmed = cropValue.trim();
  if (trimmed === '' || trimmed === '__last__') return false;

  // TODOS los cultivos del texto, no solo el primero: en compounds multi-cultivo
  // ("sembré soja en Norte y maíz en Sur") la versión singular validaba el
  // segundo tool contra "soja" y descartaba "maíz" como alucinación.
  // Además del mensaje actual, se consideran los cultivos que el usuario nombró
  // en turnos recientes (recentText): en el flujo "Quiero sembrar soja" →
  // "¿En qué lote?" → "Norte", el crop viene del turno anterior, no del actual.
  const cropsInText = [
    ...extractAllCropsFromText(originalText),
    ...(recentText ? extractAllCropsFromText(recentText) : []),
  ];
  if (cropsInText.length === 0) return true;
  const normTrimmed = normalize(trimmed);
  return !cropsInText.some(c => normalize(c) === normTrimmed);
}

/**
 * Strip `plot` when the agent's value isn't grounded in the user's text:
 *  - `__last__` requires an explicit pronoun in the text.
 *  - Any other value must be one of the user's known plots AND either
 *    (a) appear as a whole word in the text, OR (b) the text contains a
 *    deictic/pronoun reference ("ahí", "el otro", "el mismo", "ese lote"...).
 *
 * Rationale (SOLUCIÓN GENERALIZADA, Jun 2026): el agente resuelve plots desde
 * el contexto cuando el usuario usa un deíctico ("el otro lote", "ahí también").
 * El pronoun-expander cubre frases conocidas, pero por audio/variantes siempre
 * se le escapan algunas; cuando eso pasa, el agente igual resuelve bien por
 * contexto pero ESTE validador lo dropeaba como alucinación → el dato caía en
 * el lote equivocado (visto live: "en el otro lote sembré maíz" → maíz a Norte).
 * Regla: si el lote es REAL del usuario y hay CUALQUIER deíctico de lugar en el
 * texto, es resolución de contexto legítima, no invención → no dropear. Solo se
 * dropea un lote conocido cuando NO está en el texto Y NO hay deíctico (ahí sí
 * huele a invención pura: "gasté en sueldos" + plot fantasma).
 * Si no tenemos la lista de lotes, no podemos validar → no strip.
 */
function shouldStripPlot(
  input: Record<string, unknown>,
  ctx: ValidationContext,
  options: ValidationOptions,
): boolean {
  const plotValue = input.plot;
  if (typeof plotValue !== 'string') return false;
  const trimmed = plotValue.trim();
  if (trimmed === '') return false;

  if (trimmed === '__last__') {
    return !hasPronounReference(ctx.originalText);
  }

  if (!options.userPlots || options.userPlots.length === 0) return false;
  const isKnown = options.userPlots.some(n => normalize(n) === normalize(trimmed));
  if (!isKnown) {
    // Un lote que no existe pero el usuario ESCRIBIÓ ("lote 22") no es invención
    // del agente: se conserva y el handler dice que no existe. Dropearlo mandaba
    // la siembra al lote del contexto.
    const name = normalize(trimmed).replace(/^(?:lote|potrero)\s+/, '');
    const text = normalize(ctx.originalText);
    // "el lote 5 de novillos" es una tanda de hacienda, no un potrero.
    const herdBatch = /\blote\s+\S+\s+de\s+(?:novill|terner|vaca|vaquillon|toro)/.test(text);
    const written = !herdBatch && (wholeWordInText(`lote ${name}`, text) || wholeWordInText(`potrero ${name}`, text));
    if (written) {
      console.log(`AI_VALIDATOR KEEP (lote inexistente escrito por el usuario): plot="${trimmed}"`);
      return false;
    }
    return true; // no es un lote del usuario → invención → dropear
  }
  if (mentionedInText(trimmed, ctx.originalText, options.userPlots)) return false;
  // Respuesta corta a una pregunta del bot ("maíz" tras "¿qué cultivo sembraste
  // en el Sur?"): el lote lo dijo el usuario UN turno antes ("sembré en el
  // Sur"). Dropearlo mandaba la siembra al lote del contexto (Norte) y el
  // handler ofrecía reemplazar la soja (QA prod, 8 sep 2026). Solo turnos del
  // USUARIO (recentText) y solo si el mensaje actual es una respuesta pelada.
  if (isShortAnswer(ctx.originalText) && options.recentText && mentionedInText(trimmed, options.recentText, options.userPlots)) {
    console.log(`AI_VALIDATOR KEEP (turno anterior): plot="${trimmed}" respuesta="${ctx.originalText.slice(0, 40)}"`);
    return false;
  }
  // Cuantificador COLECTIVO ("en cada lote", "todos los lotes", "ambos"): el
  // usuario referenció todos sus lotes de una — el agente distribuyó bien y
  // strippear los nombres colapsaba las N tools en una por el dedup del
  // compound (QA agentes Ago 2026: "murieron 5 vacas en cada lote" → 1 baja).
  if (hasCollectiveReference(ctx.originalText)) return false;
  // Lote real pero no literal en el texto: aceptar si hay deíctico (contexto).
  return !hasPronounReference(ctx.originalText);
}

function shouldStripField(
  input: Record<string, unknown>,
  ctx: ValidationContext,
  options: ValidationOptions,
): boolean {
  const fieldValue = input.field;
  if (typeof fieldValue !== 'string') return false;
  const trimmed = fieldValue.trim();
  if (trimmed === '') return false;

  if (trimmed === '__last__') {
    return !hasPronounReference(ctx.originalText);
  }

  if (!options.userFields || options.userFields.length === 0) return false;
  // Misma regla generalizada que el plot: campo real + deíctico = contexto, no
  // invención. Cubre "el otro lote" donde el agente infiere también el campo.
  const isKnown = options.userFields.some(n => normalize(n) === normalize(trimmed));
  if (!isKnown) return true;
  if (mentionedInText(trimmed, ctx.originalText, options.userFields)) return false;
  if (isShortAnswer(ctx.originalText) && options.recentText && mentionedInText(trimmed, options.recentText, options.userFields)) {
    console.log(`AI_VALIDATOR KEEP (turno anterior): field="${trimmed}" respuesta="${ctx.originalText.slice(0, 40)}"`);
    return false;
  }
  if (hasCollectiveReference(ctx.originalText)) return false;
  return !hasPronounReference(ctx.originalText);
}

/** Respuesta pelada a una pregunta del bot: corta y sin verbo de acción propio. */
function isShortAnswer(text: string): boolean {
  const t = text.trim();
  // Una consulta o una acción nueva NO es una respuesta, por corta que sea:
  // "cuánto llovió esta semana" heredaba el lote de turnos anteriores y la
  // consulta salía filtrada por un lote que nadie nombró (prod 5 dic 2026).
  if (hasActionVerbOrQuery(t)) return false;
  return t.length > 0 && t.length <= 40 && t.split(/\s+/).length <= 5;
}

/**
 * Cuantificador colectivo de ubicación: "en cada lote", "en todos los lotes",
 * "en ambos (lotes)", "en los dos potreros". Es una referencia LEGÍTIMA a todos
 * los lotes/campos del usuario — el agente que distribuye la acción nombrando
 * cada lote NO está alucinando.
 */
export function hasCollectiveReference(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\b(?:en\s+)?(?:cada|todos?\s+l[oa]s|ambos|los\s+dos|las\s+dos)\s+(?:lotes?|potreros?|corrales?|campos?)\b/i.test(text);
}

/**
 * Returns true if `value` is one of the user's known names AND appears in the
 * original text (accent-insensitive, case-insensitive).
 *
 * Acepta dos formas:
 *  1. El nombre COMPLETO como palabra entera ("Lote Norte Grande" en el texto).
 *  2. Algún token significativo del nombre (≥3 letras o numérico) como palabra
 *     entera — el productor dice "fumigué el norte" y el agente resuelve el
 *     nombre canónico "Lote Norte Grande" desde su contexto; exigir el nombre
 *     completo descartaba esa resolución legítima. Tokens genéricos ("lote",
 *     "campo", "potrero", "el", "la") no cuentan.
 * Word-boundary check prevents false positives like "1B" matching "1B12".
 */
const GENERIC_NAME_TOKENS = new Set(['lote', 'campo', 'potrero', 'parcela', 'chacra', 'el', 'la', 'los', 'las', 'de', 'del', 'don', 'dona', 'san', 'santa']);

function wholeWordInText(token: string, normText: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}([^\\p{L}\\p{N}_]|$)`, 'iu');
  return re.test(normText);
}

function mentionedInText(value: string, originalText: string, knownNames: string[]): boolean {
  const normValue = normalize(value);
  const known = knownNames.find(n => normalize(n) === normValue);
  if (!known) return false;

  const normText = normalize(originalText);
  if (wholeWordInText(normValue, normText)) return true;

  // Matching parcial por token significativo del nombre canónico.
  const tokens = normValue.split(/\s+/).filter(t =>
    !GENERIC_NAME_TOKENS.has(t) && (/\d/.test(t) || t.length >= 3),
  );
  if (tokens.some(t => wholeWordInText(t, normText))) return true;

  // Número escrito ↔ dígito: «El Tres» se nombra "lote 3" (y «Lote 3», "el
  // tres"). Un número suelto no alcanza ("compré 3 bolsas"): tiene que venir
  // después de lote/potrero/el/la. Prod 12 oct 2026: "en el lote 3 apliqué
  // glifosato" → el agente eligió «El Tres» y se dropeaba la fumigación.
  const key = entityNameKey(known);
  if (/^\d+$/.test(key)) {
    const folded = normText.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(numeralFold).join(' ');
    if (new RegExp(`(?:^|\\s)(?:lote|potrero|parcela|cuadro|el|la)\\s+${key}(?:\\s|$)`).test(folded)) return true;
  }

  // Audio: "El Rehue" dictado llega como "El Regué". El nombre es REAL del
  // usuario (ya validado arriba) y una palabra del texto suena igual → es una
  // mención, no una invención. Solo tokens de 4+ letras (ver soundsLikeToken).
  const words = normText.split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 4);
  for (const t of tokens) {
    const hit = words.find(w => soundsLikeToken(w, t));
    if (hit) {
      console.log(`AI_VALIDATOR KEEP (fonético): "${hit}" ≈ "${t}" de «${known}»`);
      return true;
    }
  }
  return false;
}
