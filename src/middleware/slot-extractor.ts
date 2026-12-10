/**
 * Unified slot extractor for multi-turn parameter completion.
 *
 * When a write tool fires with required-missing slots, the handler saves a
 * PendingAction with the slots that are filled and the ones that aren't. The
 * controller intercepts the user's next message BEFORE classifying intent, runs
 * this extractor against the new text, and merges any extracted slots into the
 * pending state. When all required slots are filled, the original tool is
 * re-executed with the merged params.
 *
 * One file, one set of regexes — so a fix here propagates to every tool that
 * opts into the pending-action pattern (fertilization, spraying, expense,
 * income, sow_crop, etc.).
 */

import { detectCurrencyTerm } from '../utils/lexicon.js';
import { normalizarMonto, detectarCategoria, detectarCategoriaIngreso } from '../utils/parser.js';
import { extractCropFromText } from '../utils/crops.js';
import { stripPlotCorrectionPrefix } from './flows/field-step-helpers.js';
import { resolveFutureTime } from '../services/reminder.service.js';
import { normalizePhone, looksLikePhone } from '../utils/phone.js';
import { canonicalMassUnit } from '../utils/mass-units.js';

/** Canonical slot names. Add here when a new shared slot type is introduced. */
export type SlotName =
  | 'amount'
  | 'category'
  | 'plot'
  | 'field'
  | 'crop'
  | 'quantity'
  | 'unit'
  | 'unit_price'
  | 'product'
  | 'currency'
  | 'count'
  | 'hectares'
  | 'time'
  | 'phone'
  // Personas del campo: el apellido, el nombre completo y el rol que el bot pregunta.
  | 'lastName'
  | 'person'
  | 'role'
  // "Ya tenés a X. ¿Es el mismo?"
  | 'samePerson';

export type ExtractedSlots = Partial<Record<SlotName, unknown>>;

/**
 * Run all extractors against the given text and return whatever was found.
 * Caller decides which slots actually matter for the pending action.
 *
 * @param text Raw user message (may include conversational prefixes).
 * @param ctx Optional context for resolution (e.g. expense vs income → which
 *            category vocabulary to use).
 */
export function extractSlots(
  text: string,
  ctx: { type?: 'expense' | 'income' | 'activity' } = {},
): ExtractedSlots {
  if (!text || !text.trim()) return {};
  const out: ExtractedSlots = {};
  const stripped = stripCorrectionPrefix(text);

  const amount = extractAmount(stripped);
  if (amount != null) out.amount = amount;

  const currency = extractCurrency(stripped);
  if (currency) out.currency = currency;

  // Un mensaje que es SOLO plata ("80 lucas", "80000 pesos en total") no nombra
  // ninguna categoría: el detector por palabras devolvía «Hacienda» / «Sueldos»
  // y esa categoría inventada se pegaba al gasto que esperaba el monto.
  const onlyMoney = /^[\s$]*(?:u\$s|us\$|usd)?\s*[\d.,]+\s*(?:mil|lucas?|palos?|millones|mill[oó]n|k|m)?\s*(?:pesos?|d[oó]lares?|usd)?\s*(?:en\s+total|total|por\s+todo|c\/u|cada\s+un[oa])?\s*$/i.test(stripped);
  const cat = onlyMoney ? null : ctx.type === 'income'
    ? detectarCategoriaIngreso(stripped)
    : ctx.type === 'expense'
      ? detectarCategoria(stripped)
      : (detectarCategoriaIngreso(stripped) || detectarCategoria(stripped));
  if (cat) out.category = cat;

  const plot = extractPlotToken(stripped);
  if (plot) out.plot = plot;

  const field = extractFieldToken(stripped);
  if (field) out.field = field;

  const crop = extractCropFromText(stripped);
  if (crop) out.crop = crop;

  const qty = extractQuantityUnit(stripped);
  if (qty) {
    out.quantity = qty.quantity;
    out.unit = qty.unit;
  }

  const unitPrice = extractUnitPrice(stripped);
  if (unitPrice != null) {
    out.unit_price = unitPrice;
    // El mismo número es el precio POR UNIDAD, no el total: "a 400 mil la
    // tonelada" sobre 30 tn guardaba $400.000 en vez de $12.000.000 (FIN-5).
    // Con amount vacío, el cross-fill del pending calcula cantidad × precio.
    if (out.amount === unitPrice) delete out.amount;
  }

  const product = extractProductName(stripped);
  if (product) out.product = product;

  const hectares = extractHectares(stripped);
  if (hectares != null) out.hectares = hectares;

  const count = extractCount(stripped);
  if (count != null) out.count = count;

  const time = extractTime(stripped);
  if (time) out.time = time;

  // Teléfono: para "compartir campo X con <número>" y para la respuesta al
  // pending "¿a qué número?". Vive ACÁ y no en el handler (invariante 4).
  const phone = extractPhone(stripped);
  if (phone) out.phone = phone;

  return out;
}

/** Strip "perdón, era / no, era / en realidad / sí" + variants */
function stripCorrectionPrefix(text: string): string {
  const m = text.trim().match(
    /^(?:perd[oó]n,?\s+|disculp[áa],?\s+|no,?\s+|en\s+realidad,?\s+|s[ií],?\s+)?(?:eran?\s+|fue(?:ron)?\s+|era\s+)?(.+)$/i,
  );
  return m ? m[1].trim() : text.trim();
}

function extractAmount(text: string): number | null {
  // Try the canonical normalizer first (handles "4.5 palos", "800 lucas", "$50000")
  const n = normalizarMonto(text);
  if (n && n > 0) return n;
  // "80 mil en total" / "fueron 80000 por todo": la aclaración de que es el
  // total dejaba el monto sin leer y la pregunta se repetía.
  const bare = text.replace(/\b(?:en\s+total|total|por\s+todo|todo\s+junto|fueron|fue|son|eran)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  if (bare && bare !== text.trim()) {
    const m = normalizarMonto(bare);
    if (m && m > 0) return m;
  }
  return null;
}

/** Fuente única de monedas y su slang (lexicon, invariante 4): "u$s 500" quedaba en pesos (FIN-14). */
function extractCurrency(text: string): 'ARS' | 'USD' | null {
  return detectCurrencyTerm(text);
}

/**
 * Extract a plot token (e.g. "A1", "B2", "lote 3", "en A1").
 *
 * Three patterns, in order:
 *   1) Conversational correction stripped by stripPlotCorrectionPrefix
 *      ("perdón, fue en B1" → "B1")
 *   2) Explicit "lote X" or "en el lote X"
 *   3) Bare "en X" where X looks like a plot id (letter+digits, ≤6 chars).
 *      This is the common pattern when the user replies just "en A1" to a
 *      "¿en qué lote?" prompt.
 */
function extractPlotToken(text: string): string | null {
  const corrected = stripPlotCorrectionPrefix(text);
  if (corrected) {
    const m = corrected.match(/^([A-Za-z]\d{1,3}|\d{1,3})\b/);
    if (m) return m[1];
  }
  // "lote X" / "en el lote X"
  let m = text.match(/\b(?:en\s+el\s+)?lote\s+([A-Za-z0-9]{1,10})\b/i);
  if (m) return m[1];
  // Bare "en X" where X is a plot-id-shaped token (letter+number or pure number).
  // Stop short to avoid catching "en La Esperanza" (field name).
  // Un número seguido de una UNIDAD no es un lote: "en 5 hectáreas del Sur
  // tengo vaquillonas" con un "¿en qué lote?" abierto se consumía como lote
  // «5» (QA ganadería 9 sep 2026) y la carga real se perdía.
  if (/\ben\s+\d{1,3}\s*(?:ha|has|hect[aá]reas?|kg|kilos?|mm|lt|l|litros?|tn|toneladas?|bolsas?|d[ií]as?|semanas?|meses|a[ñn]os?|%)(?![a-záéíóúüñ])/i.test(text)) return null;
  m = text.match(/\ben\s+([A-Z]\d{1,3}|\d{1,3})\b/);
  if (m) return m[1];
  return null;
}

/**
 * Extract a field name token. Conservative: only when the user explicitly says
 * "campo X" or "en X" with X being a multi-word capitalized phrase.
 */
function extractFieldToken(text: string): string | null {
  // "campo La Esperanza" / "en San Martin"
  const m = text.match(/\b(?:campo|en)\s+([A-ZÁÉÍÓÚÜÑ][\wÁÉÍÓÚÜÑáéíóúüñ\s]{2,30}?)(?:[,.]|$|\s+(?:lote|el|la|los|las))/);
  if (m) return m[1].trim();
  return null;
}

/**
 * Quantity + unit: "25 toneladas", "120 kg/ha", "50 bolsas", "10 lt".
 * Returns the first match. Unit is normalized to a canonical short form.
 */
const WRITTEN_QTY_RE = /((?:(?:un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci[a-z]+|veint[a-z]+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien(?:to)?|doscient[oa]s|trescient[oa]s|cuatrocient[oa]s|quinient[oa]s|seiscient[oa]s|setecient[oa]s|ochocient[oa]s|novecient[oa]s|mil)(?:\s+y)?\s+)+)(?=(?:toneladas?|tn|kilos?|kg|litros?|lts?|lt|cc|bolsas?|qq|quintales?)\b)/i;

/** "doscientos kilos" → "200 kilos": la cantidad escrita en letras delante de una unidad. */
function digitsForWrittenQuantity(text: string): string {
  const plain = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const m = WRITTEN_QTY_RE.exec(plain);
  // "un litro y medio": la fracción no se puede leer acá; mejor nada que 1.
  if (!m || /\by\s+medi[oa]\b/.test(plain)) return text;
  const n = normalizarMonto(m[1].trim());
  if (!n || !(n > 0)) return text;
  return `${plain.slice(0, m.index)}${n} ${plain.slice(m.index + m[1].length)}`;
}

function extractQuantityUnit(rawText: string): { quantity: number; unit: string } | null {
  const text = /\d/.test(rawText) ? rawText : digitsForWrittenQuantity(rawText);
  const m = text.match(
    /(\d+(?:[.,]\d+)?)\s*(toneladas?|tn|kilos?|kg(?:\/ha)?|litros?|lts?|lt(?:\/ha)?|cc|bolsas?|qq|cabezas?|animales?|has?|hect[áa]reas?)\b/i,
  );
  if (!m) return null;
  const quantity = parseFloat(m[1].replace(',', '.'));
  const rawUnit = m[2].toLowerCase();
  const unit =
    /toneladas?|tn/.test(rawUnit) ? 'tn' :
    /kilos|kg\/ha/.test(rawUnit) ? (rawUnit.includes('ha') ? 'kg/ha' : 'kg') :
    rawUnit === 'kg' ? 'kg' :
    /litros?|lts?|^lt$|lt\/ha/.test(rawUnit) ? (rawUnit.includes('ha') ? 'lt/ha' : 'lt') :
    rawUnit === 'cc' ? 'cc' :
    /bolsas?/.test(rawUnit) ? 'bolsas' :
    rawUnit === 'qq' ? 'qq' :
    /cabezas?|animales?/.test(rawUnit) ? 'cabezas' :
    /has?|hect[áa]reas?/.test(rawUnit) ? 'ha' :
    rawUnit;
  // "2 litros por hectárea" / "150 kilos la hectárea" es una DOSIS: la unidad
  // lleva "/ha" (se guardaba "2 lt", que no es lo mismo).
  const after = text.slice((m.index ?? 0) + m[0].length);
  const perHa = /^\s*(?:por|x|la|\/)\s*(?:has?|hect[áa]reas?)\b/i.test(after);
  if (perHa && ['kg', 'lt', 'cc', 'tn', 'qq', 'bolsas'].includes(unit)) return { quantity, unit: `${unit}/ha` };
  return { quantity, unit };
}

function extractHectares(text: string): number | null {
  const m = text.match(/(\d+(?:[.,]\d+)?)\s*(?:has?|hect[áa]reas?)\b/i);
  if (!m) return null;
  return parseFloat(m[1].replace(',', '.'));
}

function extractCount(text: string): number | null {
  // "10 cabezas", "20 animales", "30 novillos" — first integer adjacent to a
  // livestock category word.
  const m = text.match(
    /(\d+)\s*(?:cabezas?|animales?|vacas?|terneros?|terneras?|vaquillonas?|novillos?|novillitos?|toros?|toritos?|bueyes?)\b/i,
  );
  if (m) return parseInt(m[1], 10);
  // Bare count reply to "¿a cuántos animales?" — "30", "los 30", "unas 40",
  // "son 50". Anchored so it only fires on a short numeric answer, never on a
  // number buried in a longer sentence.
  const bare = text.match(/^\s*(?:a\s+)?(?:los|las|unos|unas|son|eran|fueron|todas?\s+)?\s*(\d{1,6})\s*(?:animales?|cabezas?|reses?)?\s*$/i);
  if (bare) return parseInt(bare[1], 10);
  return null;
}

/**
 * Unit price: "a 900 dólares", "a 380 mil la tn", "a 1.5 palos c/u".
 * Returns the per-unit number (with normalization via normalizarMonto so "1.5
 * palos" → 1_500_000).
 */
function extractUnitPrice(text: string): number | null {
  // Form 1: "a X (palos|mil|dólares|...)" — the canonical "a 8 mil c/u" / "a 550 USD".
  // Form 2: bare "X UNIT por TN/KG/BOLSA" / "X UNIT c/u" / "X UNIT cada una" — common
  // pending-answer phrasing where the user replies just "550 USD por tonelada"
  // without the leading "a". Without this the partial-financial queue answers
  // got an empty unit_price → silent $0 saves.
  const formAt = text.match(
    /\ba\s+([\d.,]+(?:\s*(?:mil|lucas?|palos?|millones|millon))?)\s*(?:la\s+tn|la\s+tonelada|el\s+kg|c\/u|cada\s+una?|por\s+unidad|d[oó]lares?|usd|pesos?)?/i,
  );
  if (formAt) {
    const n = normalizarMonto(formAt[1]);
    if (n && n > 0) return n;
  }
  // Form 2 — must include a "por X" / "c/u" / "cada uno" qualifier so we don't
  // misread a single dollar amount (which is the TOTAL, not per-unit).
  const formBare = text.match(
    /^([\d.,]+(?:\s*(?:mil|lucas?|palos?|millones|millon))?)\s*(?:d[oó]lares?|usd|pesos?)?\s*(?:por\s+(?:tonelada|tn|kg|kilo|bolsa|unidad|cabeza|cabezas|cada\s+\w+)|c\/u|cada\s+(?:una?|kg|tonelada|bolsa|cabeza))/i,
  );
  if (formBare) {
    const n = normalizarMonto(formBare[1]);
    if (n && n > 0) return n;
  }
  // Form 3 — número + calificador per-unit en CUALQUIER posición. Cubre la
  // respuesta conversacional típica al "¿a cuánto fue la compra?": "me
  // salieron 500000 pesos cada una", "fueron 2 millones por cabeza", "las
  // pagué 480 mil c/u". Las forms 1/2 exigían "a X" o número al inicio (^) —
  // visto live: 2 audios con el precio re-preguntados hasta que el usuario
  // mandó el número pelado (Jun 2026).
  const formAnywhere = text.match(
    // "300 dólares la tonelada" / "2800 el kilo" también son por unidad (CONV-16).
    /([\d.,]+(?:\s*(?:mil|lucas?|palos?|millones|millon))?)\s*(?:d[oó]lares?|usd|pesos?)?\s*(?:c\/u|cada\s+un[oa]|por\s+cabeza|por\s+animal|por\s+unidad|la\s+unidad|por\s+(?:tonelada|tn|kg|kilo|bolsa)|(?:la|cada)\s+(?:tonelada|tn|bolsa)|el\s+(?:kg|kilo|litro|lt|quintal|qq))\b/i,
  );
  if (formAnywhere) {
    const n = normalizarMonto(formAnywhere[1]);
    if (n && n > 0) return n;
  }
  return null;
}

/**
 * Product name: "con urea", "de glifosato". Conservative — only when there's a
 * clear preposition trigger so we don't grab random words.
 */
function extractProductName(text: string): string | null {
  // "la dosis de urea que se aplicó fueron…", "dosis de glifosato: 2 lt".
  const dose = text.match(/\bdosis\s+de\s+([a-záéíóúñ][a-záéíóúñ\d.,-]{1,25}(?:\s+[a-záéíóúñ\d.,-]{2,20})?)(?=\s+(?:que|fue|fueron|son|es|era|eran|por|en|a\s+razon|aplicad|del|al)\b|\s*[:,.]|\s+\d|$)/i);
  if (dose) return dose[1].trim();
  const m = text.match(
    /\b(?:con|de|usando|aplicando)\s+([a-záéíóúñ][a-záéíóúñ\s\d.,-]{2,40}?)(?:[,.]|$|\s+(?:en|del|al|para|con))/i,
  );
  if (m) return m[1].trim();
  // "urea 200 kg/ha": el producto delante de la dosis, sin preposición.
  const lead = text.match(/^\s*([a-záéíóúñ][a-záéíóúñ\d.,-]{2,25})\s+\d+(?:[.,]\d+)?\s*(?:kg|kilos?|lts?|litros?|cc|bolsas?|tn|qq)\b/i);
  if (lead && !/^(?:fueron|eran|son|fue|era|unos|unas|como|casi|aprox\w*|dosis)$/i.test(lead[1])) return lead[1].trim();
  return null;
}

/**
 * Hora para recordatorios ("a las 14:30", "a las 3 de la tarde"). Devuelve
 * SOLO horas inequívocas en HH:MM — el caso ambiguo (1-11 sin AM/PM) NO se
 * extrae acá: el handler lo detecta vía resolveFutureTime y pregunta con
 * botones. Import dinámico no: reminder.service es liviano y sin ciclos.
 */
function extractTime(text: string): string | null {
  const r = resolveFutureTime(text);
  return r && 'time' in r ? r.time : null;
}

// ---------------------------------------------------------------------------
// Costo de cosecha (migración 120): respuesta libre al pending de
// log_harvest_costs. Un solo mensaje puede traer contratista Y flete:
//   "8%"  ·  "45.000 por ha"  ·  "3.200.000 total"  ·  "USD 9.000"
//   "flete 18.000 por tn"  ·  "8% y flete 18 mil la tonelada"
// ---------------------------------------------------------------------------

export interface HarvestCostParse {
  contractorPct: number | null;
  contractorPerHa: number | null;
  contractorTotal: number | null;
  freightPerTn: number | null;
  freightTotal: number | null;
  currency: 'ARS' | 'USD' | null;
}

export function parseHarvestCostText(text: string): HarvestCostParse {
  const out: HarvestCostParse = { contractorPct: null, contractorPerHa: null, contractorTotal: null, freightPerTn: null, freightTotal: null, currency: null };
  if (!text || !text.trim()) return out;
  const t = text.trim();
  out.currency = extractCurrency(t);

  // Separar la parte de flete del resto ("... y flete 18.000 por tn").
  const freightIdx = t.search(/\bflete\b/i);
  const contractorPart = freightIdx >= 0 ? t.slice(0, freightIdx) : t;
  const freightPart = freightIdx >= 0 ? t.slice(freightIdx) : '';

  const money = (s: string): number | null => {
    const m = s.match(/(?:\$|usd|u\$s)?\s*([\d][\d.,]*\s*(?:millones?|mill[oó]n|palos?|mil|lucas?|k)?)/i);
    if (!m) return null;
    const n = normalizarMonto(m[1]);
    return n && n > 0 ? n : null;
  };
  const PER_HA = /\b(?:por|x|\/|la|cada)\s*(?:ha|has|hect[aá]reas?)\b/i;
  const PER_TN = /\b(?:por|x|\/|la|cada)\s*(?:tn|t|ton|toneladas?)\b/i;

  // Contratista
  const pct = contractorPart.match(/(\d{1,2}(?:[.,]\d)?)\s*%/);
  if (pct) {
    out.contractorPct = parseFloat(pct[1].replace(',', '.'));
  } else if (/\d/.test(contractorPart)) {
    const amount = money(contractorPart);
    if (amount != null) {
      if (PER_HA.test(contractorPart)) out.contractorPerHa = amount;
      else if (PER_TN.test(contractorPart) && !/contratista/i.test(contractorPart)) {
        // "18.000 por tn" sin la palabra flete → es flete igual
        out.freightPerTn = amount;
      } else out.contractorTotal = amount;
    }
  }

  // Flete
  if (freightPart) {
    const amount = money(freightPart);
    if (amount != null) {
      if (PER_TN.test(freightPart)) out.freightPerTn = amount;
      else out.freightTotal = amount;
    }
  }
  return out;
}

/**
 * Teléfono argentino dentro de un texto, devuelto YA canónico
 * (`utils/phone.ts` es la fuente única de la normalización).
 *
 * Deliberadamente conservador: solo lee un número si el mensaje ES el número
 * (la respuesta típica al pending "¿a qué número?") o si viene precedido por
 * una señal de destinatario. Sin ese recaudo, "el lote 15" o "gasté 20 mil"
 * empezarían a ofrecer teléfonos a cualquier pending con este slot.
 */
export function extractPhone(text: string): string | null {
  if (!text) return null;
  const t = text.trim();

  if (looksLikePhone(t)) return normalizePhone(t);

  // "... con 11 2345 6789" / "al +54 9 236 446-9135"
  const m = t.match(/\b(?:con|a|al|para)\s+(\+?\d[\d\s().-]{7,24})/i);
  if (m) {
    const candidate = m[1].trim().replace(/[.,;]+$/, '');
    if (looksLikePhone(candidate)) return normalizePhone(candidate);
  }
  return null;
}

/**
 * Unidad de masa a la que se refiere un precio por unidad: "a 300 dólares la
 * tonelada" → 'tn', "2800 el kilo" → 'kg', "a 30 mil el quintal" → 'qq'. null si
 * el texto no ata el precio a una unidad de masa ("a 900 c/u").
 *
 * `extractUnitPrice` devuelve solo el número: sin esto, "vendí 30.000 kg" y
 * después "a 300 dólares la tonelada" multiplicaba 30.000 × 300 = USD 9.000.000
 * en vez de 30 × 300 = USD 9.000 (auditoría de datos, nov 2026).
 */
export function extractPriceMassUnit(text: string): 'tn' | 'kg' | 'qq' | null {
  const m = text.match(/\b(?:por|la|el|cada|x)\s+(tonelada|toneladas|tn|tns|ton|kilos?|kgs?|quintal(?:es)?|qq)\b/i);
  if (!m) return null;
  return canonicalMassUnit(m[1]);
}
