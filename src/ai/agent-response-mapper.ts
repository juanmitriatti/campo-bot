import { normalizeToKg } from '../utils/mass-units.js';
import { headCountContradictsText, headNumbersInText, detectUnsupportedCurrency, mentionsRecurrence, isSelfCorrectedNewRecord } from '../utils/lexicon.js';
import { parseAnimalId } from '../utils/animal-id.js';
import { normalizeAgentDate } from '../utils/date.js';
import type { ParseResult, ParsedExpense, ParsedIncome, ParsedCommand, Currency } from '../types/index.js';
import { EXPENSE_CATEGORY_SET, EXPENSE_CATEGORIES, INCOME_CATEGORY_SET, INCOME_CATEGORIES, INSUMO_CATEGORIES, EXPENSE_KEYWORD_MAP, type IncomeCategory } from '../constants/agro-terms.js';
import { resolveRelativeDate, resolveAllRelativeDates, TOOLS_WITH_DATE_PARAM, dateKeyForTool } from '../utils/relative-dates.js';
import { extractCropFromText } from '../utils/crops.js';
import { normalizarMonto } from '../utils/parser.js';
import { numberOnlyAppearsAsArea, isFuturePlanOnly, moneyDirection, asksForContactData, standingCropPhrase, producerStatement } from '../utils/lexicon.js';
const LABOR_TOOLS = new Set(['log_spraying', 'log_fertilization', 'log_tillage', 'log_irrigation']);
import { looksLikeNonCity } from '../middleware/pending-field-city-handler.js';

/** Tools cuyo `count` es una cantidad de ANIMALES y puede confundirse con hectáreas. */
const COUNT_TOOLS: ReadonlySet<string> = new Set(['add_livestock', 'adjust_livestock', 'record_livestock_birth', 'record_livestock_death', 'remove_livestock', 'transfer_livestock']);
import type { AgentResult } from './agent.service.js';
import { validateToolCall, type ValidationOptions } from './agent-output-validator.js';
import { buildFallbackMessage } from '../utils/fuzzy-suggest.js';
import { resolvePeriodFromText, resolvePeriodRange, QUERY_TOOLS_WITH_PERIOD, QUERY_TOOLS_WITH_RANGE } from '../utils/query-period.js';

/**
 * When the user's expense text is just a crop name with no category keyword,
 * Haiku tends to invent a category (e.g. "girasol" → "Agroquímicos"). This
 * guard detects that case so we can drop the agent's category and let the
 * handler ask the user via the picker.
 *
 * Returns true when:
 *   - originalText mentions a known crop (girasol, soja, maíz, etc.), AND
 *   - originalText does NOT mention any category keyword (gasoil, sueldos,
 *     fertilizantes, etc. — anything in EXPENSE_KEYWORD_MAP), AND
 *   - originalText does NOT mention any of the canonical expense categories
 *     directly (Sueldos, Combustible, Agroquímicos, etc.).
 *
 * Trigger example: "gasté 1 peso en girasol" → true (only crop, no category)
 * Non-trigger:     "gasté 80 mil de semilla de girasol" → false (semilla → Semillas)
 * Non-trigger:     "gasté 1 peso en sueldos" → false (sueldos is a category)
 */
function userMentionedCropButNoCategory(originalText: string | null | undefined): boolean {
  if (!originalText) return false;
  const norm = originalText.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  // Does the text contain a known crop name?
  const tokens = norm.split(/[\s,.!?;:]+/).filter(Boolean);
  const hasCrop = tokens.some(t => extractCropFromText(t) !== null);
  if (!hasCrop) return false;
  // Does the text contain ANY expense category keyword? If yes, the agent's
  // category is probably right — don't drop it.
  for (const kw of Object.keys(EXPENSE_KEYWORD_MAP)) {
    const re = new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(norm)) return false;
  }
  // Does the text contain any canonical category name directly?
  for (const cat of EXPENSE_CATEGORIES) {
    const re = new RegExp(`\\b${cat.toLowerCase()}\\b`, 'i');
    if (re.test(norm)) return false;
  }
  return true;
}

/**
 * Parse Argentine-format weight to kg.
 *   "31.320"   → 31320   (dot = thousands, 3-digit group)
 *   "31.320,5" → 31320.5 (dot = thousands, comma = decimal)
 *   "31320"    → 31320
 *   "30,5"     → 30.5
 *   "28.4"     → 28.4    (2-digit after dot: treat as decimal)
 */
/**
 * Normalize crop names that may come in English or with informal variants.
 * Idempotent: passes Spanish names through unchanged.
 */
const CROP_SYNONYMS: Record<string, string> = {
  soybean: 'soja', soybeans: 'soja', soy: 'soja', soya: 'soja',
  corn: 'maíz', maize: 'maíz', maiz: 'maíz', choclo: 'maíz', maicito: 'maíz',
  wheat: 'trigo',
  sunflower: 'girasol',
  sorghum: 'sorgo',
  barley: 'cebada',
  oat: 'avena', oats: 'avena',
  cotton: 'algodón', algodon: 'algodón',
  rye: 'centeno',
};
/**
 * Reject placeholder strings the agent sometimes emits when it doesn't know a
 * value (despite the prompt forbidding them). Treats them as if the param were
 * absent so the handler triggers its pending-action flow instead of saving
 * literal garbage like a category called "NEWCATEGORY".
 */
const PLACEHOLDER_TOKENS = new Set([
  'newcategory', 'new_category', 'new category', 'new',
  '<unknown>', 'unknown', 'desconocido', 'desconocida',
  '?', '??', '???',
  'cultivo', 'crop', 'producto', 'product',
  'categoria', 'categoría', 'category',
  'ninguna', 'ninguno', 'none', 'null', 'undefined',
  'sin definir', 'sin especificar', 'placeholder',
]);
export function isPlaceholderCategory(input: unknown): boolean {
  if (typeof input !== 'string') return false;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return true;
  return PLACEHOLDER_TOKENS.has(trimmed);
}

/**
 * Safety net for the harvest-goes-chatty case: when the agent returns no tool
 * but the message is clearly a past-tense cosecha WITH a yield, synthesize a
 * harvest_crop command. Conservative: skips questions, requires a cosecha verb +
 * a yield number. Crop/plot are optional (the handler resolves the active crop /
 * single plot). Returns null when it's not unambiguously a harvest.
 */
export function synthesizeHarvestFromText(text: string): ParseResult | null {
  if (!text || !text.trim()) return null;
  if (/\?\s*$/.test(text.trim())) return null; // a question, not a registration
  const t = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (!/\b(coseche|cosechamos|cosecho|cosechaste|trille|trillamos|levante\s+la\s+cosecha|saque\s+\d)\b/.test(t)) return null;
  // Yield: "40 qq/ha", "200 tn", "5000 kg", or "rindio 42 qq"
  const m = t.match(/(\d[\d.,]*)\s*(tn|toneladas?|qq|quintales?|kg|kilos?)\b/) || t.match(/rind\w*\s+(?:de\s+)?(\d[\d.,]*)\s*(tn|qq|kg)?/);
  if (!m) return null;
  const num = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
  if (!num || num <= 0) return null;
  const unit = (m[2] || 'kg').toLowerCase();
  const toKg = unit.startsWith('tn') || unit.startsWith('tonel') ? num * 1000
    : unit.startsWith('qq') || unit.startsWith('quint') ? num * 100
    : num;
  const perHa = /\/\s*ha\b|por\s+hect[aá]rea|qq\/ha|kg\/ha|tn\/ha/.test(t);
  const crop = extractCropFromText(text);
  const plotM = text.match(/\b(?:en|del?)\s+(?:el\s+|los\s+|la\s+)?(?:lote|potrero|parcela)\s+([^\s,.;]+(?:\s+[^\s,.;]+){0,2})/i);
  const cmd: ParsedCommand = { command: 'harvest_crop' };
  if (crop) cmd.crop = crop as string;
  if (plotM) cmd.plotName = plotM[1].trim();
  if (perHa) (cmd as Record<string, unknown>).yieldKgPerHa = Math.round(toKg);
  else (cmd as Record<string, unknown>).yieldKg = Math.round(toKg);
  return { intent: { type: 'command', data: cmd }, confidence: 0.6, aiUsed: true, source: 'ai', missingFields: [] };
}

export function normalizeCropName(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  const lower = input.trim().toLowerCase();
  return CROP_SYNONYMS[lower] || input;
}

function parseArNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.includes(',')) {
    const cleaned = s.replace(/\./g, '').replace(',', '.');
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  const dotGroups = s.split('.');
  if (dotGroups.length > 1 && dotGroups.slice(1).every(g => g.length === 3 && /^\d+$/.test(g))) {
    const n = Number(s.replace(/\./g, ''));
    return Number.isFinite(n) ? n : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Regex fallback: extract harvest loads from raw user message when the agent
 * misses them. Handles single-line formats like
 *   "Cosecha del lote X Britos 31.320 Contreras 31.487 ..."
 * Only runs when the text contains a cosecha/carga keyword. Captures (surname, weight)
 * pairs — multi-word drivers or explicit destinatarios should be handled by the
 * agent itself (this is the last-resort net for single-word surname lists).
 */
export function extractHarvestLoadsFromText(text: string): Array<{ driver_name: string; weight_kg: number }> {
  if (!text) return [];
  if (!/(cosech|cargar|se\s+carg|carga[sr])/i.test(text)) return [];

  const pairRegex = /([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)\s+((?:\d{1,3}(?:\.\d{3})+|\d+(?:[.,]\d+)?))\s*(kg|tn|toneladas?|qq|quintales?)?/g;
  const loads: Array<{ driver_name: string; weight_kg: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = pairRegex.exec(text)) !== null) {
    const name = match[1];
    if (/^(Cosecha|Lote|Campo|Soja|Ma[íi]z|Trigo|Girasol|Sorgo|Cebada|Campa[ñn]a|Don|Cargill|Acopio|Silo|Rinde|Rindieron)$/i.test(name)) continue;
    const weight = parseArNumber(match[2]);
    if (weight == null || weight <= 0) continue;
    const unit = (match[3] || '').toLowerCase();
    let weightKg = weight;
    if (unit.startsWith('t')) weightKg = weight * 1000;
    else if (unit.startsWith('q')) weightKg = weight * 100;
    else if (!unit && weight < 1000) weightKg = weight * 1000; // bare small number → assume tn
    loads.push({ driver_name: name, weight_kg: weightKg });
  }
  return loads;
}

/**
 * Convert (quantity, unit) to kg for grain/seed/fertilizer flow.
 * Argentine commercial: tn=1000, qq=100, kg=1. Returns null if can't normalize.
 */
// normalizeToKg vive en utils/mass-units.ts (fuente única: también la usa el
// stock de granos); se re-exporta acá para los importadores existentes.
export { normalizeToKg };

/** Strip accents for comparison */
function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** Accent-insensitive category match against a known set */
function matchCategory(raw: string, categories: readonly string[]): string | null {
  // Exact match first
  if (new Set(categories).has(raw)) return raw;
  // Accent-insensitive
  const norm = stripAccents(raw).toLowerCase();
  for (const cat of categories) {
    if (stripAccents(cat).toLowerCase() === norm) return cat;
  }
  return null;
}

/** Known product keywords → { category, expense_type } for fallback inference */
const PRODUCT_CATEGORY_KEYWORDS: Record<string, { category: string; expenseType: 'insumo' | 'varios' }> = {
  roundup: { category: 'Agroquímicos', expenseType: 'insumo' },
  glifosato: { category: 'Agroquímicos', expenseType: 'insumo' },
  atrazina: { category: 'Agroquímicos', expenseType: 'insumo' },
  '2,4-d': { category: 'Agroquímicos', expenseType: 'insumo' },
  '24d': { category: 'Agroquímicos', expenseType: 'insumo' },
  herbicida: { category: 'Agroquímicos', expenseType: 'insumo' },
  insecticida: { category: 'Agroquímicos', expenseType: 'insumo' },
  fungicida: { category: 'Agroquímicos', expenseType: 'insumo' },
  cipermetrina: { category: 'Agroquímicos', expenseType: 'insumo' },
  fipronil: { category: 'Agroquímicos', expenseType: 'insumo' },
  urea: { category: 'Fertilizantes', expenseType: 'insumo' },
  dap: { category: 'Fertilizantes', expenseType: 'insumo' },
  map: { category: 'Fertilizantes', expenseType: 'insumo' },
  fosfato: { category: 'Fertilizantes', expenseType: 'insumo' },
  fertilizante: { category: 'Fertilizantes', expenseType: 'insumo' },
  semilla: { category: 'Semillas', expenseType: 'insumo' },
  semillas: { category: 'Semillas', expenseType: 'insumo' },
  gasoil: { category: 'Combustible', expenseType: 'insumo' },
  nafta: { category: 'Combustible', expenseType: 'insumo' },
  diesel: { category: 'Combustible', expenseType: 'insumo' },
  combustible: { category: 'Combustible', expenseType: 'insumo' },
};

/** Infer category/expense_type from product name */
function inferFromProduct(product: string): { category: string; expenseType: 'insumo' | 'varios' } | null {
  const norm = stripAccents(product).toLowerCase();
  for (const [keyword, info] of Object.entries(PRODUCT_CATEGORY_KEYWORDS)) {
    if (norm.includes(keyword)) return info;
  }
  return null;
}

/**
 * Converts AgentResult (tool_use output) → ParseResult[] for backward compatibility
 * with the existing DomainRouter / handlers pipeline.
 */
/** Registros junto a los que un "está sembrado X" suma la siembra. */
const STANDING_CROP_SIBLINGS = new Set([
  'log_spraying', 'log_fertilization', 'log_tillage', 'log_irrigation', 'log_observation', 'log_crop_scouting',
  'add_field', 'add_plot', 'add_plots_batch', 'set_field_person',
]);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
type ToolCall = AgentResult['toolCalls'][number];

/**
 * Hechos que el usuario afirmó y el modelo no convirtió en acción: el cultivo
 * que ya está sembrado (→ `sow_crop`, marcado: la fecha no se dijo) y el
 * productor del campo (→ `set_field_person`). Todo agregado se loguea.
 */
export function addStatedFacts(calls: ToolCall[], text: string): ToolCall[] {
  if (calls.length === 0) return calls;
  const out = [...calls];
  const names = new Set(calls.map(c => c.toolName));
  const placeOf = (keys: string[]): string | null => {
    for (const c of calls) for (const k of keys) { const v = strOrNull((c.toolInput as Record<string, unknown>)[k]); if (v) return v; }
    return null;
  };

  const phrase = standingCropPhrase(text);
  const crop = phrase ? extractCropFromText(phrase) : null;
  if (crop && !names.has('sow_crop') && !names.has('harvest_crop') && calls.every(c => STANDING_CROP_SIBLINGS.has(c.toolName))) {
    const plot = placeOf(['plot', 'plotName']);
    const field = placeOf(['field', 'fieldName']);
    console.warn(`AI_MAPPER ADD: sow_crop(${crop}): el mensaje dice que ya está sembrado y el modelo no lo registró — text="${text.slice(0, 100)}"`);
    // La siembra va primero: las labores del mismo mensaje son de ese cultivo.
    out.unshift({ toolName: 'sow_crop', toolInput: { crop, ...(plot ? { plot } : {}), ...(field ? { field } : {}), stated_standing: true }, toolUseId: `server_sow_${Date.now()}` });
  }

  const producer = producerStatement(text);
  const fieldCall = calls.find(c => c.toolName === 'add_field');
  const fieldInput = (fieldCall?.toolInput ?? {}) as Record<string, unknown>;
  const producerField = strOrNull(fieldInput.field) ?? strOrNull(fieldInput.fieldName);
  if (producer && producerField && !names.has('set_field_person')) {
    console.warn(`AI_MAPPER ADD: set_field_person(${producerField}, ${producer}): el productor se dijo junto al alta del campo — text="${text.slice(0, 100)}"`);
    out.push({ toolName: 'set_field_person', toolInput: { field: producerField, person: producer }, toolUseId: `server_person_${Date.now()}` });
  }
  return out;
}

const MONEY_TOOLS = new Set([
  'log_expense', 'log_income', 'add_stock', 'add_livestock', 'remove_livestock',
  'log_harvest_costs', 'create_expense_template', 'set_budget',
]);

/** Motivo por el que el turno entero no se puede guardar, o null. */
function turnRejection(calls: Array<{ toolName: string; toolInput: unknown }>, text: string): string | null {
  if (calls.length === 0) return null;
  if (calls.some(c => c.toolName === 'edit_last_activity') && isSelfCorrectedNewRecord(text)) {
    return '🤔 Te corregiste dentro del mismo mensaje y no quiero cambiar algo que ya tenías cargado. No guardé nada: mandámelo una sola vez, con un cultivo y un lote.';
  }
  if (calls.some(c => MONEY_TOOLS.has(c.toolName)) && detectUnsupportedCurrency(text)) {
    return '💱 Solo registro *pesos o dólares*. No guardé nada: mandámelo convertido (ej: "gasté 150 mil en repuestos").';
  }
  for (const c of calls) {
    const raw = (c.toolInput as Record<string, unknown> | null)?.event_date;
    if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) && normalizeAgentDate(raw) === null) {
      const [, month, day] = raw.split('-');
      return `📅 El ${day}/${month} no existe. No guardé nada: mandámelo de nuevo con la fecha correcta.`;
    }
  }
  return null;
}

export class AgentResponseMapper {
  /** Compras/ventas de hacienda en la respuesta actual (rescate de precio solo con UNA — HAC-4). */
  private livestockPriceCallsInTurn = 0;

  /**
   * Map agent result to ParseResult array.
   * - Each tool call becomes one ParseResult.
   * - If no tool calls and there's conversational text, returns a single 'unknown' ParseResult
   *   with _conversationalResponse attached.
   */
  mapToParseResults(
    result: AgentResult,
    originalText: string,
    validationOptions: ValidationOptions = {},
  ): ParseResult[] {
    if (result.toolCalls.length === 0) {
      // Harvest safety net: the agent sometimes goes chatty on a clear cosecha
      // with a yield ("coseché trigo, 40 qq/ha…") and never fires harvest_crop →
      // silent data loss (LLM variance). If the message is unambiguously a
      // harvest with a yield, synthesize the command instead of just chatting.
      const synthHarvest = synthesizeHarvestFromText(originalText);
      if (synthHarvest) {
        console.warn('[HARVEST_NET] agent went chatty on a harvest — synthesizing harvest_crop for:', originalText.slice(0, 80));
        return [synthHarvest];
      }
      if (result.conversationalText) {
        // Detect "false confirmation" hallucination: agent text claims an
        // action was performed (✅ Registré X, ✅ Anotado, ✅ Guardado,
        // 💰 Gasto registrado) but no tool actually fired → DB is unchanged
        // and the user thinks data was saved. Replace with an honest
        // message that explains the bot didn't process the action and asks
        // them to retry. Real-world example caught: user wrote "llovieron
        // 2mm en vedia", agent answered "✅ Registré 2mm en Vedia" without
        // firing log_rainfall. Subsequent "lluvia esta semana" returned
        // "no hay registros".
        const FALSE_CONFIRM_RE = /✅\s*(?:Registr|Anotad|Guardad|Listo,|Cargad|Sumad|Cosechad|Sembrad)|💰\s*(?:Gasto|Ingreso)\s+registrad|🌱\s*\w+\s+sembrad|🌾\s*\w+\s+cosechad|📥\s*Stock\s+actualizad|📤\s*Stock\s+descontad|🐄\s*Hacienda\s+(?:actualizad|descontad)/i;
        if (FALSE_CONFIRM_RE.test(result.conversationalText)) {
          console.warn(
            'AI_AGENT FALSE_CONFIRMATION: agent claimed success in text without firing a tool — replacing.',
            'msg:', originalText.substring(0, 80),
            '| text excerpt:', result.conversationalText.substring(0, 120),
          );
          return [{
            intent: { type: 'unknown', raw: originalText },
            confidence: 0.50,
            aiUsed: true,
            source: 'ai',
            missingFields: [],
            _conversationalResponse: '🤔 No alcancé a procesar tu pedido. ¿Podés reescribirlo más explícito? Ej: *"llovieron 2 mm en X"*, *"compré 50 lt de glifosato"*.',
            // Salida "no entendí": el pipeline le pega los botones de derivación.
            _fallbackUnknown: true,
          } as ParseResult & { _conversationalResponse: string; _fallbackUnknown: boolean }];
        }
        return [{
          intent: { type: 'unknown', raw: originalText },
          confidence: 0.90,
          aiUsed: true,
          source: 'ai',
          missingFields: [],
          _conversationalResponse: result.conversationalText,
        } as ParseResult & { _conversationalResponse: string }];
      }
      // Defensive fallback: agent returned NEITHER a tool call NOR text. Don't
      // leave the user with an empty response — emit a polite "didn't get it"
      // so they at least know to rephrase. Surfaced by qa-chaos persona runs
      // on ambiguous follow-ups like "y la cosecha?" / "Perfecto. Confirmó...".
      console.warn('AI_AGENT EMPTY: 0 tools + 0 text — emitting fallback for', originalText.substring(0, 80));
      // Use the fuzzy-suggest helper to upgrade the generic "no entendí"
      // into an actionable message with up to 2 example phrases close to
      // what the user typed (Levenshtein distance ≤ 1-2).
      return [{
        intent: { type: 'unknown', raw: originalText },
        confidence: 0.50,
        aiUsed: true,
        source: 'ai',
        missingFields: [],
        _conversationalResponse: buildFallbackMessage(originalText),
        _fallbackUnknown: true,
      } as ParseResult & { _conversationalResponse: string; _fallbackUnknown: boolean }];
    }

    // Filter: if agent returned log_expense alongside an agro activity, drop the expense
    // (Haiku sometimes hallucinates an expense for activity messages like "hoy sembramos soja")
    const AGRO_ACTIVITY_TOOLS = new Set([
      'sow_crop', 'harvest_crop', 'log_spraying', 'log_fertilization',
      'log_tillage', 'log_irrigation', 'log_activity', 'log_tacto',
    ]);
    let filteredCalls = result.toolCalls;
    const hasAgroActivity = filteredCalls.some(tc => AGRO_ACTIVITY_TOOLS.has(tc.toolName));
    if (hasAgroActivity) {
      // Only drop spurious expense/income calls that have NO explicit amount
      // AND no quantity*unit_price the mapper could auto-compute later.
      // Otherwise we'd drop valid compound items like "vendí 20 tn de maíz a 200 USD"
      // (no precomputed amount, but quantity=20 + unit_price=200 → mapper produces 4000).
      // Dropping these silently turns "1 expense + 1 income" into "1 expense", which
      // flips compound bulkMode=false and triggers the single-action plot prompt.
      filteredCalls = filteredCalls.filter(tc => {
        if (tc.toolName !== 'log_expense' && tc.toolName !== 'log_income') return true;
        const input = tc.toolInput as Record<string, unknown>;
        const amount = typeof input.amount === 'number' ? input.amount : 0;
        const qty = typeof input.quantity === 'number' ? input.quantity : 0;
        const unitPrice = typeof input.unit_price === 'number' ? input.unit_price : 0;
        const computable = qty > 0 && unitPrice > 0;
        const keep = amount > 0 || computable; // keep if real amount OR computable from qty*price
        if (!keep) {
          // Drop visible en logs — antes era 100% silencioso y un gasto
          // legítimo descartado era indistinguible de "nunca existió".
          console.warn(`AI_MAPPER DROP: ${tc.toolName} sin monto computable junto a actividad agro — input=${JSON.stringify(input).slice(0, 150)} text="${originalText.slice(0, 100)}"`);
        }
        return keep;
      });
      if (filteredCalls.length === 0) filteredCalls = result.toolCalls; // safety: don't drop everything
    }

    // add_stock con precio YA crea su gasto vinculado: un log_expense del mismo
    // producto en la misma respuesta lo duplicaba (STK-14, auditoría oct 2026;
    // la regla del prompt sola no alcanzaba).
    const pricedStock = filteredCalls.filter(tc => {
      const i = tc.toolInput as Record<string, unknown>;
      return tc.toolName === 'add_stock' && (Number(i.unit_price_ars) > 0 || Number(i.unit_price_usd) > 0 || Number(i.unit_price) > 0);
    });
    if (pricedStock.length > 0) {
      const stockProducts = pricedStock.map(tc => String((tc.toolInput as Record<string, unknown>).product ?? '').toLowerCase()).filter(Boolean);
      filteredCalls = filteredCalls.filter(tc => {
        if (tc.toolName !== 'log_expense') return true;
        const i = tc.toolInput as Record<string, unknown>;
        const desc = `${String(i.description ?? '')} ${String(i.product ?? '')} ${String(i.category ?? '')}`.toLowerCase();
        // Solo el MISMO producto: "y pagué el flete" sigue siendo otro gasto.
        const dup = stockProducts.some(p => desc.includes(p));
        if (dup) console.warn(`AI_MAPPER DROP: log_expense duplicado de un add_stock con precio — input=${JSON.stringify(i).slice(0, 150)} text="${originalText.slice(0, 100)}"`);
        return !dup;
      });
    }

    // Plan futuro ≠ registro (invariante 12), red del servidor: si el mensaje es
    // SOLO un plan ("el sábado fumigo el Norte", "mañana tengo que pagar el
    // flete") y el agente igual llamó tools que registran como hecho, se
    // reemplazan por un recordatorio. Registrar un plan como hecho corrompe
    // datos; el prompt solo no alcanzaba (AGR-16, auditoría oct 2026).
    const PLAN_WRITE_TOOLS = new Set([
      ...AGRO_ACTIVITY_TOOLS, 'log_expense', 'log_income', 'log_health_event',
      'log_repro_event', 'log_weighing', 'add_livestock', 'remove_livestock',
    ]);
    if (filteredCalls.length > 0
        && filteredCalls.every(tc => PLAN_WRITE_TOOLS.has(tc.toolName))
        && isFuturePlanOnly(originalText)) {
      console.warn(`AI_MAPPER OVERRIDE: plan futuro registrado como hecho (${filteredCalls.map(tc => tc.toolName).join(', ')}) → create_reminder — text="${originalText.slice(0, 100)}"`);
      filteredCalls = [{ ...filteredCalls[0], toolName: 'create_reminder', toolInput: { description: originalText } }];
    }

    // El sentido de la plata lo dicen los verbos del mensaje, no el modelo: "le
    // pagué 1 millón al de la semilla" llegó como log_income (prod 8 dic 2026) y
    // quedó un ingreso en vez del pago de una deuda. Solo con UN registro de
    // plata en el turno y un verbo inequívoco.
    {
      const moneyCalls = filteredCalls.filter(tc => tc.toolName === 'log_expense' || tc.toolName === 'log_income');
      const direction = moneyCalls.length === 1 ? moneyDirection(originalText) : null;
      const right = direction === 'out' ? 'log_expense' : direction === 'in' ? 'log_income' : null;
      if (right && moneyCalls[0].toolName !== right) {
        const wrong = moneyCalls[0];
        console.warn(`AI_MAPPER OVERRIDE: ${wrong.toolName} → ${right} (el mensaje dice que la plata ${direction === 'out' ? 'sale' : 'entra'}) — text="${originalText.slice(0, 100)}"`);
        // La categoría y los datos propios del otro sentido no se arrastran.
        const { category: _c, buyer: _b, price_status: _p, ...kept } = wrong.toolInput as Record<string, unknown>;
        filteredCalls = filteredCalls.map(tc => (tc === wrong ? { ...tc, toolName: right, toolInput: kept } : tc));
      }
    }

    // Lo que el mensaje AFIRMA y el modelo dejó afuera se suma como una acción
    // más (prod 9 dic 2026: "el cultivo que está sembrado es maíz y la última
    // labor fue una fertilización" registró solo la fertilización, y "el
    // productor es Miguel Ávila" junto al alta del campo se perdió dos veces).
    // Solo junto a otros registros del mismo mensaje: nunca convierte una
    // consulta ni una charla en un registro.
    filteredCalls = addStatedFacts(filteredCalls, originalText);

    // "el año que viene gasto 50 mil" creaba un gasto MENSUAL: sin pedir
    // repetición, un plan es un recordatorio.
    if (filteredCalls.length > 0
        && filteredCalls.every(tc => tc.toolName === 'create_expense_template')
        && isFuturePlanOnly(originalText) && !mentionsRecurrence(originalText)) {
      console.warn(`AI_MAPPER OVERRIDE: plan suelto como gasto recurrente → create_reminder — text="${originalText.slice(0, 100)}"`);
      filteredCalls = [{ ...filteredCalls[0], toolName: 'create_reminder', toolInput: { description: originalText } }];
    }

    // Lo que no se puede guardar se dice, y no se guarda nada del turno: otra
    // moneda entraba como dólares y una fecha inexistente como la de hoy.
    const rejection = turnRejection(filteredCalls, originalText);
    if (rejection) {
      console.warn(`AI_MAPPER DROP: turno rechazado (${filteredCalls.map(tc => tc.toolName).join(', ')}): ${rejection.slice(0, 60)}`);
      filteredCalls = [{ ...filteredCalls[0], toolName: 'respond_text', toolInput: { text: rejection } }];
    }

    // Texto conversacional + tools: hoy el texto se descarta (la confirmación
    // del handler ES la respuesta). Logueamos para medir cuánto contexto se
    // pierde antes de decidir si vale renderizarlo.
    if (result.conversationalText && filteredCalls.length > 0) {
      console.log(`[INTERCEPT] mapper: texto conversacional descartado junto a ${filteredCalls.length} tool(s): "${result.conversationalText.slice(0, 120)}"`);
    }

    // Multi-day dates: when the message has several relative/weekday phrases AND
    // exactly that many date-bearing calls (e.g. "61mm el lunes, 62 el martes,
    // 63 el sábado" → 3 log_rainfall), assign each call ITS OWN date in order.
    // Otherwise all calls collapsed onto the first phrase (N2).
    const allDates = resolveAllRelativeDates(originalText);
    const dateBearing = filteredCalls.filter(tc => TOOLS_WITH_DATE_PARAM.has(tc.toolName));
    const perEntryDates = allDates.length > 1 && allDates.length === dateBearing.length;
    if (perEntryDates) {
      let di = 0;
      for (const tc of filteredCalls) {
        if (TOOLS_WITH_DATE_PARAM.has(tc.toolName)) {
          (tc.toolInput as Record<string, unknown>)[dateKeyForTool(tc.toolName)] = allDates[di++];
        }
      }
    }
    applyQueryPeriodFromText(filteredCalls, originalText);

    this.livestockPriceCallsInTurn = filteredCalls.filter(tc => tc.toolName === 'add_livestock' || tc.toolName === 'remove_livestock').length;
    this.expenseCategoriesInTurn = filteredCalls.filter(tc => tc.toolName === 'log_expense')
      .map(tc => String((tc.toolInput as Record<string, unknown>).category ?? '').trim().toLowerCase());
    return filteredCalls.map(tc => this.mapToolCall(tc, originalText, validationOptions, perEntryDates));
  }

  /**
   * Coerción de TIPOS del tool_input (Jul 2026): la API de Anthropic NO valida
   * los tipos del schema — Haiku emite números donde van strings (lotes "1",
   * "2", "3" como number JSON) y strings donde van arrays. Eso reventaba
   * .trim()/.match()/.map() aguas abajo → throw → silencio (auditoría null-
   * safety). Normalizamos EN EL BORDE, una sola vez, para todos los handlers.
   */
  private coerceToolInputTypes(input: Record<string, unknown>): Record<string, unknown> {
    const out = { ...input };
    // Campos string: número → string ("agregá el lote 3" → plot: 3)
    for (const k of ['field', 'fieldName', 'plot', 'plotName', 'city', 'province', 'crop', 'corral', 'category', 'product', 'oldName', 'newName', 'description']) {
      if (typeof out[k] === 'number') {
        console.warn(`[INTERCEPT] AI_MAPPER COERCE: ${k}=${out[k]} (number→string)`);
        out[k] = String(out[k]);
      }
      // String vacío = "omitido" (Haiku a veces emite crop:"" en vez de omitir
      // el param). Si ese '' entra al pending.data, el merge no-overwrite lo
      // trata como lleno y envenena el pending desde el primer ask (eval
      // sow-crop-missing-crop, Ago 2026).
      if (typeof out[k] === 'string' && (out[k] as string).trim() === '') {
        console.warn(`[INTERCEPT] AI_MAPPER COERCE: ${k}="" (vacío → omitido)`);
        delete out[k];
      }
    }
    // plotNames: string "A1, A2 y A3" → array; elementos numéricos → strings
    if (out.plotNames != null && !Array.isArray(out.plotNames)) {
      if (typeof out.plotNames === 'string') {
        console.warn(`[INTERCEPT] AI_MAPPER COERCE: plotNames string → split`);
        out.plotNames = out.plotNames.split(/\s*(?:,|;|\sy\s)\s*/).map(x => x.trim()).filter(Boolean);
      } else {
        console.warn(`[INTERCEPT] AI_MAPPER COERCE: plotNames tipo inválido (${typeof out.plotNames}) → drop`);
        delete out.plotNames;
      }
    }
    if (Array.isArray(out.plotNames)) {
      out.plotNames = (out.plotNames as unknown[]).map(x => String(x));
    }
    // hectares como array (add_plots_batch): strings → números
    if (Array.isArray(out.hectares)) {
      out.hectares = (out.hectares as unknown[]).map(x => (typeof x === 'string' ? parseFloat(x.replace(',', '.')) : x));
    }
    // loads: si no es array, dropear con log (antes .filter reventaba y se
    // perdía el parse ENTERO del mensaje al caer al regex fallback)
    if (out.loads != null && !Array.isArray(out.loads)) {
      console.warn(`[INTERCEPT] AI_MAPPER COERCE: loads tipo inválido (${typeof out.loads}) → drop`);
      delete out.loads;
    }
    return out;
  }

  private mapToolCall(
    toolCall: AgentResult['toolCalls'][0],
    originalText: string,
    validationOptions: ValidationOptions = {},
    skipDateOverride = false,
  ): ParseResult {
    const { toolName, toolInput } = toolCall;
    // Validate agent output against the user text. Per-field rules ship behind
    // their own flags in `validationOptions`; when none are enabled this is a
    // passthrough.
    const { input: validatedInput, droppedFields } = validateToolCall(
      { toolName, input: toolInput as Record<string, unknown>, originalText },
      validationOptions,
    );
    const input = this.coerceToolInputTypes(validatedInput);
    if (droppedFields.length > 0) {
      // Cada strip tiene que ser visible en logs: el bug de "el otro lote"
      // (plot legítimo descartado como alucinación) estuvo invisible hasta
      // que un usuario lo sufrió en vivo porque los drops eran silenciosos.
      const dropped = droppedFields
        .map(f => `${f}="${String((toolInput as Record<string, unknown>)[f] ?? '')}"`)
        .join(', ');
      console.warn(`AI_VALIDATOR DROP: tool=${toolName} ${dropped} text="${originalText.slice(0, 120)}"`);
    }

    // Safety net for relative dates: agent often forgets to set event_date
    // when user says "ayer pagué...", "hace 3 días", "anteayer cargué..." etc.
    // Detect it from the user text and inject the resolved ISO date so the
    // handler doesn't default to CURRENT_DATE. Only fills when:
    //   1. Tool accepts a date param (gastos / actividades / livestock / etc.)
    //   2. Agent did NOT already set it (we never overwrite an explicit date)
    if (TOOLS_WITH_DATE_PARAM.has(toolName) && !skipDateOverride) {
      const dateKey = dateKeyForTool(toolName);
      const inputAsRec = input as Record<string, unknown>;
      // When the user text carries a relative/weekday phrase, OVERRIDE the agent's
      // date with the server-computed one. The agent is unreliable on relative and
      // named-weekday dates (it landed weekdays +1 day, computed against UTC); our
      // resolver is deterministic and AR-local. Absolute dates ("el 3 de junio")
      // aren't matched by resolveRelativeDate → the agent's value is kept.
      // skipDateOverride: a per-entry date was already assigned (multi-day msg).
      const resolved = resolveRelativeDate(originalText);
      if (resolved) inputAsRec[dateKey] = resolved;
    }

    // La fecha que manda el agente se valida acá, antes de llegar a la base: los
    // schemas piden YYYY-MM-DD pero un "05/11" se leía como 11 de mayo.
    // (due_date de los recordatorios no entra: lo resuelve reminder.service.)
    for (const key of ['event_date', 'new_date', 'filter_date', 'birth_date']) {
      const rec = input as Record<string, unknown>;
      const raw = rec[key];
      if (raw == null || raw === '') continue;
      const iso = normalizeAgentDate(raw);
      if (iso === null) {
        console.warn(`AI_MAPPER DROP: ${toolName}.${key}="${String(raw)}" no es una fecha válida`);
        delete rec[key];
      } else if (iso !== raw) {
        console.log(`AI_MAPPER OVERRIDE: ${toolName}.${key} "${String(raw)}" → ${iso}`);
        rec[key] = iso;
      }
    }

    if (toolName === 'log_expense') {
      return this.mapExpense(input, originalText);
    }

    if (toolName === 'log_income') {
      return this.mapIncome(input, originalText);
    }

    // respond_text → conversational response (same as no-tool text)
    if (toolName === 'respond_text') {
      const text = typeof input.text === 'string' ? input.text : '';
      return {
        intent: { type: 'unknown', raw: originalText },
        confidence: 0.90,
        aiUsed: true,
        source: 'ai',
        missingFields: [],
        _conversationalResponse: text,
      } as ParseResult & { _conversationalResponse: string };
    }

    // Everything else → command
    return this.mapCommand(toolName, input, originalText);
  }

  /** Categorías (crudas) de los log_expense del turno: con 2+ cada gasto se lee por separado. */
  private expenseCategoriesInTurn: string[] = [];

  private mapExpense(input: Record<string, unknown>, originalText: string): ParseResult {
    // Auto-compute amount when the agent passes quantity + unit_price instead
    // of a precomputed amount (same defensive pattern as mapIncome).
    let amount = typeof input.amount === 'number' ? input.amount : 0;
    if (
      amount <= 0 &&
      typeof input.quantity === 'number' && input.quantity > 0 &&
      typeof input.unit_price === 'number' && input.unit_price > 0
    ) {
      amount = Math.round(input.quantity * input.unit_price * 100) / 100;
    }

    if (amount > 0) {
      let rawCategory = typeof input.category === 'string' ? input.category.trim() : '';
      let categoryMatch = typeof input.category_match === 'string' ? input.category_match : undefined;
      // Reject agent-emitted placeholders before normalization (see income mapper for rationale).
      if (isPlaceholderCategory(rawCategory)) {
        rawCategory = '';
        categoryMatch = undefined;
      }
      // Reject agent-invented categories when the user only mentioned a crop
      // name. Haiku tends to associate "girasol"/"soja"/"maíz" with farming
      // and pick "Agroquímicos" or similar out of thin air — user 30 hit this
      // on 2026-05-28 ("Gaste 1 peso en girasoles" → category=Agroquímicos).
      // When this guard fires, the category picker takes over and asks the
      // user which category to use, with their own categories as options.
      if (rawCategory && userMentionedCropButNoCategory(originalText)) {
        console.warn(`[AGENT_GUARD] dropped log_expense category="${rawCategory}" — user text was crop-only (no category keyword)`);
        rawCategory = '';
        categoryMatch = undefined;
      }

      // When the agent omits both category and category_match, it means "ask the user" →
      // pass category='' and no category_match so CategoryService shows the picker buttons.
      // When category is provided, try to normalize it against known constants first.
      // Cuando el agente pone una categoría que NO existe en el enum (ej "Flete",
      // "Transporte" — Haiku inventa el producto como categoría), NO la pasamos
      // cruda (el handler la rechaza con "X no está en tu listado" y se traba el
      // gasto). Primero intentamos el enum; si falla, derivamos del keyword map
      // (flete→Otros); si tampoco, queda '' y actúa el fallback del texto / picker.
      let category = '';
      if (rawCategory) {
        const matched = matchCategory(rawCategory, EXPENSE_CATEGORIES);
        if (matched) {
          category = matched;
        } else {
          // No está en el enum. Si es un keyword conocido que mapea a una
          // categoría real (flete/transporte/seguro→Otros), derivamos —
          // antes "Flete" se pasaba crudo y el handler lo rechazaba. Si NO
          // es un keyword conocido, lo PRESERVAMOS: puede ser una categoría
          // custom del usuario ("Almuerzo") que CategoryService busca en su
          // tabla o, si no existe, muestra el picker.
          const normRaw = rawCategory.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
          let derived = '';
          for (const [kw, cat] of Object.entries(EXPENSE_KEYWORD_MAP)) {
            if (normRaw.includes(kw)) { derived = cat; break; }
          }
          // category_match='exact': el agente la vio en el catálogo del usuario
          // ("Fletes", "Seguros" propias). El mapa de palabras no la pisa (FIN-8).
          if (derived && categoryMatch === 'exact') {
            console.log(`[INTERCEPT] mapper: categoría propia "${rawCategory}" (exact) — no se pisa por "${derived}"`);
            category = rawCategory;
          } else if (derived) {
            console.log(`[INTERCEPT] mapper: categoría "${rawCategory}" del agente → "${derived}" (keyword map)`);
            category = derived;
          } else {
            category = rawCategory; // custom del usuario → preservar para lookup
          }
        }
      }
      const currency: Currency = input.currency === 'USD' ? 'USD' : 'ARS';
      // Determine expense_type: explicit from agent, or infer from category, or infer from product
      let expenseType: 'insumo' | 'varios' = 'varios';
      if (input.expense_type === 'insumo' || input.expense_type === 'varios') {
        expenseType = input.expense_type;
      } else if (INSUMO_CATEGORIES.has(category)) {
        expenseType = 'insumo';
      }

      // Fallback: infer from product name when category is Otros or expense_type is missing
      const productStr = typeof input.product === 'string' ? input.product : '';
      if (productStr && (category === 'Otros' || expenseType === 'varios')) {
        const inferred = inferFromProduct(productStr);
        if (inferred) {
          if (category === 'Otros') category = inferred.category;
          if (expenseType === 'varios') expenseType = inferred.expenseType;
        }
      }

      // When the agent left category empty (conservative on informal phrasings
      // like "sueldos del lote A1" or "semillas para el lote A2"), recover it
      // from the original text via the keyword map. Avoids triggering the
      // category-picker prompt for words that are clearly a known category.
      // Varios gastos en un mensaje: cada uno se lee por SU producto y su detalle,
      // nunca por el mensaje entero. "80 lucas en gasoil y 120 en semillas" guardaba
      // las semillas como Combustible: la primera palabra clave del mensaje ganaba
      // para los dos (prod 5 dic 2026).
      const multiExpense = this.expenseCategoriesInTurn.length >= 2;
      const ownText = `${productStr} ${typeof input.description === 'string' ? input.description : ''}`
        .toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const keywordCategory = (hay: string): string => {
        for (const [kw, cat] of Object.entries(EXPENSE_KEYWORD_MAP)) {
          if (new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hay)) return cat;
        }
        return '';
      };
      if (multiExpense && category) {
        // El agente repitió la categoría de otro gasto del mismo mensaje y el
        // detalle de ESTE dice otra cosa: gana el detalle.
        const own = keywordCategory(ownText);
        const repeated = this.expenseCategoriesInTurn.filter(c => c === rawCategory.toLowerCase()).length >= 2;
        if (own && own !== category && repeated) {
          console.warn(`AI_MAPPER OVERRIDE: log_expense categoría "${category}" repetida de otro gasto del mensaje → "${own}" (detalle: "${ownText.trim().slice(0, 40)}")`);
          category = own;
          if (INSUMO_CATEGORIES.has(own) && expenseType === 'varios') expenseType = 'insumo';
        }
      }
      if (!category) {
        const haystack = `${productStr} ${multiExpense ? (typeof input.description === 'string' ? input.description : '') : originalText}`
          .toLowerCase()
          .normalize('NFD')
          .replace(/[̀-ͯ]/g, '');
        for (const [kw, cat] of Object.entries(EXPENSE_KEYWORD_MAP)) {
          if (new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(haystack)) {
            category = cat;
            if (INSUMO_CATEGORIES.has(cat) && expenseType === 'varios') expenseType = 'insumo';
            break;
          }
        }
      }

      const data: ParsedExpense & { field?: string; plot?: string; category_match?: string } = {
        type: 'expense',
        amount,
        category,
        description: typeof input.description === 'string' ? input.description : originalText,
        currency,
        expenseType,
      };
      if (categoryMatch) data.category_match = categoryMatch;
      if (typeof input.product === 'string') data.product = input.product;
      if (typeof input.quantity === 'number') data.quantity = input.quantity;
      if (typeof input.unit === 'string') data.unit = input.unit;
      if (typeof input.unit_price === 'number') data.unit_price = input.unit_price;
      if (typeof input.field === 'string') data.field = input.field;
      if (typeof input.plot === 'string') data.plot = input.plot;
      if (typeof input.event_date === 'string') data.expenseDate = input.event_date;

      return {
        intent: { type: 'expense', data },
        confidence: 0.95,
        aiUsed: true,
        source: 'ai',
        missingFields: [],
      };
    }

    // Partial expense — agent omitted amount. Preserve quantity/unit/product/etc.
    // so the flow doesn't make the user repeat them.
    const missingFields: string[] = [];
    if (!input.amount) missingFields.push('amount');
    if (!input.category) missingFields.push('category');

    return {
      intent: {
        type: 'expense_partial',
        data: {
          type: 'expense',
          ...(amount > 0 ? { amount } : {}),
          ...(input.category ? { category: input.category as string } : {}),
          ...(input.currency === 'USD' ? { currency: 'USD' as Currency } : { currency: 'ARS' as Currency }),
          ...(typeof input.quantity === 'number' ? { quantity: input.quantity } : {}),
          ...(typeof input.unit === 'string' ? { unit: input.unit } : {}),
          ...(typeof input.unit_price === 'number' ? { unit_price: input.unit_price } : {}),
          ...(typeof input.product === 'string' ? { product: input.product } : {}),
          ...(typeof input.expense_type === 'string' ? { expense_type: input.expense_type } : {}),
          ...(typeof input.field === 'string' ? { field: input.field } : {}),
          ...(typeof input.plot === 'string' ? { plot: input.plot } : {}),
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
          // La fecha viaja en el parcial: "ayer cargué gasoil" + "50 mil" quedaba de hoy (FIN-6).
          ...(typeof input.event_date === 'string' ? { expenseDate: input.event_date } : {}),
        },
      },
      confidence: 0.60,
      aiUsed: true,
      source: 'ai',
      missingFields,
    };
  }

  private mapIncome(input: Record<string, unknown>, originalText: string): ParseResult {
    // Auto-compute amount when the agent passes quantity + unit_price instead of
    // a precomputed amount. "vendí 25 tn de maíz a 900 USD" → quantity=25,
    // unit_price=900, amount = 25 × 900 = 22500. Without this fallback the
    // handler treats it as income_partial and asks "¿Cuánto cobraste?" — the
    // exact loop the Martin QA report surfaced.
    let amount = typeof input.amount === 'number' ? input.amount : 0;
    if (
      amount <= 0 &&
      typeof input.quantity === 'number' && input.quantity > 0 &&
      typeof input.unit_price === 'number' && input.unit_price > 0
    ) {
      amount = Math.round(input.quantity * input.unit_price * 100) / 100;
    }
    // Venta "a fijar" (P1-4, QA sep 2026): la cantidad se entregó y el precio
    // se cierra después. Es un ingreso COMPLETO con monto 0, no un parcial —
    // antes pedía "¿Cuánto fue?" en loop y la venta nunca se guardaba.
    const aFijarSinMonto = amount <= 0
      && input.price_status === 'a_fijar'
      && typeof input.quantity === 'number' && input.quantity > 0;
    if (aFijarSinMonto) {
      console.log('[INTERCEPT] AI_MAPPER log_income a_fijar sin monto → ingreso con amount=0');
      amount = 0;
    }

    if (amount > 0 || aFijarSinMonto) {
      let rawCategory = typeof input.category === 'string' ? input.category.trim() : '';
      let categoryMatch = typeof input.category_match === 'string' ? input.category_match : undefined;
      // Reject agent-emitted placeholder strings ("NEWCATEGORY", "new", etc.).
      // If the agent didn't actually know the category, we want the system to
      // ask the user via CategoryService — not save a literal "NEWCATEGORY".
      if (isPlaceholderCategory(rawCategory)) {
        rawCategory = '';
        categoryMatch = undefined;
      }
      // When agent omits category → '' → CategoryService will show picker buttons.
      // When category is provided, normalize against known constants; keep original if not found.
      let category = rawCategory
        ? (matchCategory(rawCategory, INCOME_CATEGORIES) ?? rawCategory)
        : '';
      // Crop-derived fallback: if the resolved category isn't a known income
      // category (Soja/Maíz/Trigo/etc.) BUT the description / rawCategory
      // contains a crop keyword, use the crop name as the income category.
      // Fixes the trigo→"Otros" gap when the agent passes things like
      // "venta_granos" / "venta trigo" / generic descriptions.
      const cropKeywords: Record<string, string> = {
        soja: 'Soja', soya: 'Soja',
        maiz: 'Maíz', maíz: 'Maíz',
        trigo: 'Trigo',
        girasol: 'Girasol',
        sorgo: 'Sorgo',
        cebada: 'Cebada',
      };
      // Con category_match='exact' es una categoría propia del usuario: "Servicios"
      // con "soja" en el texto quedaba como Soja (FIN-8).
      if (!INCOME_CATEGORIES.includes(category as IncomeCategory) && categoryMatch !== 'exact') {
        const description = typeof input.description === 'string' ? input.description : '';
        const haystack = `${rawCategory} ${description} ${originalText}`.toLowerCase();
        for (const [kw, cropCat] of Object.entries(cropKeywords)) {
          if (new RegExp(`\\b${kw}\\b`, 'i').test(haystack)) {
            category = cropCat;
            break;
          }
        }
      }
      const currency: Currency = input.currency === 'USD' ? 'USD' : 'ARS';
      const data: ParsedIncome & { field?: string; plot?: string; category_match?: string } = {
        type: 'income',
        amount,
        category,
        description: typeof input.description === 'string' ? input.description : originalText,
        currency,
        quantity: typeof input.quantity === 'number' ? input.quantity : null,
        unit: typeof input.unit === 'string' ? input.unit : null,
        unit_price: typeof input.unit_price === 'number' ? input.unit_price : null,
      };
      if (categoryMatch) data.category_match = categoryMatch;
      if (typeof input.field === 'string') data.field = input.field;
      if (typeof input.plot === 'string') data.plot = input.plot;
      if (typeof input.event_date === 'string') data.incomeDate = input.event_date;
      // Venta de grano vinculada (migración 120): comprador y estado del precio.
      if (typeof input.buyer === 'string' && input.buyer.trim()) data.buyer = input.buyer.trim();
      if (input.price_status === 'fijado' || input.price_status === 'a_fijar') data.price_status = input.price_status;

      return {
        intent: { type: 'income', data },
        confidence: 0.95,
        aiUsed: true,
        source: 'ai',
        missingFields: [],
      };
    }

    // Partial income — agent omitted amount (most common: "vendí 2 tn de maní"
    // without a price). Keep quantity/unit/category/etc. so the flow doesn't
    // make the user repeat them.
    const missingFields: string[] = [];
    if (!input.amount) missingFields.push('amount');
    if (!input.category) missingFields.push('category');

    return {
      intent: {
        type: 'income_partial',
        data: {
          type: 'income',
          ...(amount > 0 ? { amount } : {}),
          ...(input.category ? { category: input.category as string } : {}),
          ...(input.currency === 'USD' ? { currency: 'USD' as Currency } : { currency: 'ARS' as Currency }),
          ...(typeof input.quantity === 'number' ? { quantity: input.quantity } : {}),
          ...(typeof input.unit === 'string' ? { unit: input.unit } : {}),
          ...(typeof input.unit_price === 'number' ? { unit_price: input.unit_price } : {}),
          ...(typeof input.field === 'string' ? { field: input.field } : {}),
          ...(typeof input.plot === 'string' ? { plot: input.plot } : {}),
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
          // Comprador y estado del precio viajan en el parcial: sin esto la
          // venta que esperaba el monto perdía el acopio (P1-7, QA sep 2026).
          ...(typeof input.buyer === 'string' && input.buyer.trim() ? { buyer: input.buyer.trim() } : {}),
          ...(input.price_status === 'fijado' || input.price_status === 'a_fijar' ? { price_status: input.price_status } : {}),
          ...(typeof input.event_date === 'string' ? { incomeDate: input.event_date } : {}),
        },
      },
      confidence: 0.60,
      aiUsed: true,
      source: 'ai',
      missingFields,
    };
  }

  private mapCommand(toolName: string, input: Record<string, unknown>, originalText = ''): ParseResult {
    // Rename override: "el lote X se llama Y" / "...pasa a llamarse Y" is a
    // RENAME, but Haiku maps it to add_plot (creating a duplicate lote). Catch
    // the phrasing server-side and rewrite to rename_plot before mapping.
    // Solo cuando el mensaje ENTERO es "el lote X se llama Y": sin ancla, "en
    // lote 5g tiene 2 lotes, el 1ero se llama Monte…" se convirtió en renombrar
    // «5g tiene 2 lotes, el 1ero» (prod 11 oct 2026). Varios lotes nuevos en
    // un batch nunca son un renombre.
    const batchOfMany = toolName === 'add_plots_batch'
      && Array.isArray(input.plotNames) && (input.plotNames as unknown[]).length > 1;
    if ((toolName === 'add_plot' || toolName === 'add_field' || toolName === 'add_plots_batch') && originalText && !batchOfMany) {
      const rn = originalText.match(/^\s*(?:el\s+)?lote\s+([^,.;]+?)\s+(?:ahora\s+)?(?:se\s+llama|pasa\s+a\s+llamarse)\s+([^,.;]+?)\s*[.!]?\s*$/i);
      if (rn) {
        const oldName = rn[1].trim();
        const newName = rn[2].trim().replace(/^lote\s+/i, '');
        if (oldName && newName && oldName.toLowerCase() !== newName.toLowerCase()) {
          console.log(`AI_MAPPER OVERRIDE ${toolName} → rename_plot: "${oldName}" → "${newName}"`);
          return {
            intent: { type: 'command', data: { command: 'rename_plot', oldName, newName, fieldName: null } },
            confidence: 0.95, aiUsed: true, source: 'ai', missingFields: [],
          } as ParseResult;
        }
      }
    }

    const cmd: ParsedCommand = { command: toolName };

    // Reject obviously-not-a-plot/field tokens that the agent sometimes
    // extracts from filler words ("porfa", "x si acaso", "che", etc.).
    // Without this, the handler returns "No encontré el lote *porfa*" and
    // the user has to repeat themselves. Only filters single-word tokens
    // ≤4 chars that are common discourse markers — proper plot names like
    // "X1" or "AB" are kept (single letter + digit).
    const FILLER_TOKENS = new Set([
      'x', 'che', 'eh', 'ah', 'si', 'sí', 'no', 'va', 'va.', 'porfa', 'pls',
      'plis', 'porfis', 'dale', 'ok', 'okey', 'okay', 'tmb', 'pq', 'q',
      'gracias', 'graciax', 'graxias', 'thanks', 'lo', 'la', 'lo', 'me', 'te',
      'mira', 'mire', 'fijate', 'acaso',
    ]);
    const isFiller = (s: unknown): boolean => {
      if (typeof s !== 'string') return false;
      const norm = s.trim().toLowerCase();
      if (norm.length === 0) return true;
      // Keep alphanumerics with at least one digit (real plot codes like "1A", "X1")
      if (/\d/.test(norm)) return false;
      return norm.length <= 4 && FILLER_TOKENS.has(norm);
    };

    // Map field/plot names (tool schema uses 'field'/'plot', handlers expect 'fieldName'/'plotName')
    if (input.field != null && !isFiller(input.field)) cmd.fieldName = input.field;
    if (input.fieldName != null && !isFiller(input.fieldName)) cmd.fieldName = input.fieldName;
    if (input.plot != null && !isFiller(input.plot)) cmd.plotName = input.plot;
    if (input.plotName != null && !isFiller(input.plotName)) cmd.plotName = input.plotName;
    if (input.plotNames != null) cmd.plotNames = input.plotNames;
    if (input.city != null) cmd.city = input.city;
    if (input.province != null) cmd.province = input.province;
    if (input.hectares != null) cmd.hectares = input.hectares;
    // Siembra: variedad y densidad no se guardaban en ningún lado (P2-15, QA sep 2026).
    if (typeof input.variety === 'string' && input.variety.trim()) cmd.variety = input.variety.trim();
    if (typeof input.seed_density === 'string' && input.seed_density.trim()) cmd.seedDensity = input.seed_density.trim();
    if (input.oldName != null) cmd.oldName = input.oldName;
    if (input.newName != null) cmd.newName = input.newName;
    if (input.entityKeyword != null) cmd.entityKeyword = input.entityKeyword;

    // agronomy_question: `question` no está en el mapeo genérico (mismo caso
    // que los recordatorios) — sin esto llega vacío al handler.
    if (toolName === 'agronomy_question' && typeof input.question === 'string') {
      cmd.question = input.question;
    }

    // Recordatorios (create/list/complete_reminder): description/due_date/cancel
    // no estaban en el mapeo genérico y llegaban vacíos al handler aunque el
    // agente los emitiera perfecto.
    if (toolName === 'create_reminder' || toolName === 'complete_reminder') {
      if (typeof input.description === 'string') cmd.description = input.description;
      if (typeof input.due_date === 'string') cmd.due_date = input.due_date;
      if (typeof input.due_time === 'string') cmd.due_time = input.due_time;
      if (typeof input.cancel === 'boolean') cmd.cancel = input.cancel;
    }

    // Name+city recovery for "(tengo otro) campo en <city> que se llama <name>"
    // — Haiku often drops the name and/or city for this phrasing, so the field
    // is never created and a follow-up "agregá lotes al campo <name>" fails.
    if (toolName === 'add_field' && originalText) {
      if (!cmd.fieldName) {
        const mn = originalText.match(/(?:que\s+)?se\s+llama\s+(?:el\s+|la\s+)?([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9][A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9.'\s-]*?)\s*[?.!]*$/i);
        if (mn) cmd.fieldName = mn[1].trim().replace(/^(?:campo|lote)\s+/i, '');
      }
      if (!cmd.city) {
        const mc = originalText.match(/\ben\s+([A-Za-zÁÉÍÓÚÜÑáéíóúüñ][A-Za-zÁÉÍÓÚÜÑáéíóúüñ.'\s-]*?)\s+que\s+se\s+llama\b/i);
        if (mc) cmd.city = mc[1].trim();
      }
    }

    // City recovery net for field creation: Haiku reliably extracts the city
    // for "agregá/doy de alta el campo X en Y" but often DROPS it for "cargá el
    // campo X en Y". When we have a field name, no city, and a single-clause
    // message ending in "...en <lugar>", recover the locality (the handler still
    // validates it via localidadLookup, so a bad guess just becomes a re-ask).
    if (toolName === 'add_field' && !cmd.city && cmd.fieldName && originalText && !/[,]/.test(originalText)) {
      const m = originalText.match(/\ben\s+([A-Za-zÁÉÍÓÚÜÑáéíóúüñ][A-Za-zÁÉÍÓÚÜÑáéíóúüñ.'\s-]*?)\s*[?.!¡¿]*$/);
      if (m) {
        const cand = m[1].trim();
        // Una localidad es una frase corta: el resto de un mensaje largo ("…en el
        // primero tengo dos lotes La Esperanza y Los Teros…") no lo es, y se
        // mostraba como ubicación pendiente del campo (prod 12 oct 2026).
        if (cand.length >= 3 && cand.toLowerCase() !== String(cmd.fieldName).toLowerCase()) {
          if (cand.split(/\s+/).length <= 5 && !looksLikeNonCity(cand)) {
            cmd.city = cand;
          } else {
            console.log(`AI_MAPPER DROP add_field city recovery: «${cand.slice(0, 60)}» no tiene forma de localidad`);
          }
        }
      }
    }

    // Activity fields
    if (input.product != null) cmd.product = input.product;
    if (input.product_type != null) cmd.productType = input.product_type;
    if (input.quantity != null) cmd.quantity = input.quantity;
    if (input.unit != null) cmd.unit = input.unit;
    if (input.crop != null) cmd.crop = normalizeCropName(input.crop);
    if (input.event_date != null) cmd.eventDate = input.event_date;

    // Observation
    if (input.observation != null) cmd.observation = input.observation;

    // Report fields
    if (input.period != null) cmd.period = input.period;
    if (input.search != null) cmd.search = input.search;
    if (input.date_range != null) cmd.date_range = input.date_range;
    if (input.timeRef != null) cmd.timeRef = input.timeRef;
    if (input.activityFilter != null) cmd.activityFilter = input.activityFilter;
    if (input.isUltimaVez != null) cmd.isUltimaVez = input.isUltimaVez;
    if (input.isBinaryQuestion != null) cmd.isBinaryQuestion = input.isBinaryQuestion;
    if (input.desde != null) cmd.desde = input.desde;
    if (input.hasta != null) cmd.hasta = input.hasta;
    if (input.days != null) cmd.days = input.days;
    if (input.category != null) cmd.category = input.category;
    if (input.type != null) cmd.reportType = input.type;
    if (input.report_type != null) cmd.reportType = input.report_type;
    if (input.season != null) cmd.season = input.season;
    if (input.include_activities != null) cmd.include_activities = input.include_activities;
    if (input.activity_filter != null) cmd.activity_filter = input.activity_filter;

    // financial_report: extended params (view dispatch, thresholds, multi-turn, etc.)
    // These were silently dropped before, causing every analytical query to fall back to aggregate.
    if (input.view != null) cmd.view = input.view;
    if (input.amount_min != null) cmd.amount_min = input.amount_min;
    if (input.amount_max != null) cmd.amount_max = input.amount_max;
    if (input.currency != null) cmd.currency = input.currency;
    if (input.exclude_categories != null) cmd.exclude_categories = input.exclude_categories;
    if (input.categories != null) cmd.categories = input.categories;
    if (input.description_search != null) cmd.description_search = input.description_search;
    if (input.sort_by != null) cmd.sort_by = input.sort_by;
    if (input.sort_desc != null) cmd.sort_desc = input.sort_desc;
    if (input.top_n != null) cmd.top_n = input.top_n;
    if (input.group_by != null) cmd.group_by = input.group_by;
    if (input.inherit != null) cmd.inherit = input.inherit;
    if (input.compare_desde != null) cmd.compare_desde = input.compare_desde;
    if (input.compare_hasta != null) cmd.compare_hasta = input.compare_hasta;
    if (input.compare_category != null) { cmd.compare_category = input.compare_category; cmd.compareCategory = input.compare_category; }

    // query_scoutings: structured scouting filters + view dispatch (same shape as financial_report)
    if (input.stage_prefix != null) cmd.stagePrefix = input.stage_prefix;
    if (input.pest_species != null) cmd.pestSpeciesQuery = input.pest_species;
    if (input.pest_severity_min != null) cmd.pestSeverityMin = input.pest_severity_min;
    if (input.has_pest != null) cmd.hasPest = input.has_pest;
    if (input.weed_species_any != null) cmd.weedSpeciesAny = input.weed_species_any;
    if (input.weed_min_pct != null) cmd.weedMinPct = input.weed_min_pct;
    if (input.weed_max_pct != null) cmd.weedMaxPct = input.weed_max_pct;
    if (input.has_weeds != null) cmd.hasWeeds = input.has_weeds;
    if (input.emergence_min_pct != null) cmd.emergenceMinPct = input.emergence_min_pct;
    if (input.emergence_max_pct != null) cmd.emergenceMaxPct = input.emergence_max_pct;
    if (input.density_min != null) cmd.densityMin = input.density_min;
    if (input.density_max != null) cmd.densityMax = input.density_max;
    if (input.soil_moisture_min != null) cmd.soilMoistureMin = input.soil_moisture_min;
    if (input.soil_moisture_max != null) cmd.soilMoistureMax = input.soil_moisture_max;
    if (input.aggregate_metric != null) cmd.aggregateMetric = input.aggregate_metric;
    if (input.compare_plot != null) { cmd.compare_plot = input.compare_plot; cmd.comparePlot = input.compare_plot; }
    if (input.compare_field != null) { cmd.compare_field = input.compare_field; cmd.compareField = input.compare_field; }

    // query_harvest_loads: unified harvest filter + view dispatch
    if (input.driver_name != null) cmd.driverName = input.driver_name;
    if (input.destinatario != null) cmd.destinatario = input.destinatario;
    if (input.truck_plate != null) cmd.truckPlate = input.truck_plate;
    if (input.weight_min_kg != null) cmd.weightMinKg = input.weight_min_kg;
    if (input.weight_max_kg != null) cmd.weightMaxKg = input.weight_max_kg;
    if (input.humidity_min_pct != null) cmd.humidityMinPct = input.humidity_min_pct;
    if (input.humidity_max_pct != null) cmd.humidityMaxPct = input.humidity_max_pct;
    if (input.protein_min_pct != null) cmd.proteinMinPct = input.protein_min_pct;
    if (input.protein_max_pct != null) cmd.proteinMaxPct = input.protein_max_pct;
    if (input.oil_min_pct != null) cmd.oilMinPct = input.oil_min_pct;
    if (input.oil_max_pct != null) cmd.oilMaxPct = input.oil_max_pct;
    if (input.gluten_min_pct != null) cmd.glutenMinPct = input.gluten_min_pct;
    if (input.gluten_max_pct != null) cmd.glutenMaxPct = input.gluten_max_pct;
    if (input.event_date != null && toolName === 'query_harvest_loads') cmd.eventDate = input.event_date;
    if (input.compare_crop != null) cmd.compareCrop = input.compare_crop;
    if (input.compare_driver != null) cmd.compareDriver = input.compare_driver;
    if (input.compare_destinatario != null) cmd.compareDestinatario = input.compare_destinatario;

    // check_stock unified filters
    if (input.warehouse != null && toolName === 'check_stock') cmd.warehouseName = input.warehouse;
    if (input.low_stock_only != null) cmd.lowStockOnly = input.low_stock_only;
    if (input.quantity_min != null) cmd.quantityMin = input.quantity_min;
    if (input.quantity_max != null) cmd.quantityMax = input.quantity_max;
    if (input.has_min_stock != null) cmd.hasMinStock = input.has_min_stock;
    if (input.compare_warehouse != null) cmd.compareWarehouse = input.compare_warehouse;
    if (input.compare_product != null) cmd.compareProduct = input.compare_product;

    // set_livestock_price (precio tardio de hacienda — el handler auto-resuelve
    // el movimiento sin precio; category/currency ya se mapean arriba)
    if (toolName === 'set_livestock_price') {
      if (input.unit_price != null) (cmd as Record<string, unknown>).unit_price = input.unit_price;
      if (input.kind != null) (cmd as Record<string, unknown>).kind = input.kind;
    }

    // list_livestock unified filters
    if (input.in_feedlot != null) cmd.inFeedlot = input.in_feedlot;
    if (input.weight_min_kg != null && toolName === 'list_livestock') cmd.weightMinKg = input.weight_min_kg;
    if (input.weight_max_kg != null && toolName === 'list_livestock') cmd.weightMaxKg = input.weight_max_kg;
    if (input.count_min != null) cmd.countMin = input.count_min;
    if (input.count_max != null) cmd.countMax = input.count_max;
    if (input.compare_corral != null) cmd.compareCorral = input.compare_corral;

    // query_plot_history (activities) unified filters
    if (input.activity_types != null) cmd.activityTypes = input.activity_types;
    if (input.product_search != null && toolName === 'query_plot_history') cmd.productSearch = input.product_search;
    if (input.quantity_min != null && toolName === 'query_plot_history') cmd.quantityMin = input.quantity_min;
    if (input.quantity_max != null && toolName === 'query_plot_history') cmd.quantityMax = input.quantity_max;
    if (input.compare_activity_type != null) cmd.compareActivityType = input.compare_activity_type;

    // rainfall_report unified filters
    if (input.mm_min != null) cmd.mmMin = input.mm_min;
    if (input.mm_max != null) cmd.mmMax = input.mm_max;
    if (input.days != null && toolName === 'rainfall_report') cmd.days = input.days;

    // Rainfall: quantity → mm (handler expects cmd.mm)
    if (toolName === 'log_rainfall' && input.quantity != null) {
      cmd.mm = input.quantity;
    }

    // Stock
    if (input.warehouse != null) cmd.warehouseName = input.warehouse;
    if (input.reason != null) cmd.reason = input.reason;
    if (input.name != null && !cmd.product) cmd.warehouseName = input.name; // create_warehouse: name → warehouseName
    // El número que el texto pone delante de "vacas" es una cantidad, no un precio.
    for (const key of ['unit_price_ars', 'unit_price_usd'] as const) {
      if (input[key] == null) continue;
      // Con count igual a ese número ("500 terneros a 500 dólares") es un precio real.
      if (COUNT_TOOLS.has(toolName) && Number(input.count) !== Number(input[key]) && headNumbersInText(originalText).includes(Number(input[key]))) {
        console.warn(`AI_MAPPER DROP: ${toolName}.${key}=${String(input[key])} es la cantidad de animales del texto, no un precio`);
        continue;
      }
      cmd[key] = input[key];
    }

    // Livestock price recovery: "vendí 8 vacas a 900 USD" / "compré 5 toros a
    // 1.2 palos" — Haiku only sets unit_price_* when "cada uno/una" is explicit,
    // so the natural "a $X" silently dropped the linked income/expense. Recover
    // it as the per-head price (matches the explicit "cada una" behaviour).
    //
    // HAC-4 (auditoría oct 2026): solo con forma de PLATA. "a 30 días", "a 180
    // kilos promedio" o "a 2800 el kilo" (precio por kg, otro campo) se tomaban
    // como precio por cabeza; y en un compuesto compra + venta, las dos llamadas
    // se llevaban el mismo "a N" (la venta heredaba el precio de la compra).
    if ((toolName === 'add_livestock' || toolName === 'remove_livestock')
        && cmd.unit_price_ars == null && cmd.unit_price_usd == null && originalText
        && this.livestockPriceCallsInTurn <= 1) {
      const m = originalText.match(/\ba\s+(?:\$|us\$)?\s*([\d][\d.,]*\s*(?:millones?|millon|palos?|palo|mil|lucas|luca)?)\s*(usd|u\$s|d[oó]lares?|d[oó]lar)?(?!\s*(?:d[ií]as?|semanas?|meses?|a[ñn]os?|kg|kilos?|el\s+(?:kg|kilo)|por\s+(?:kg|kilo)|x\s*kg|ha\b|has\b|hect|tn|toneladas?|cabezas?\b|%|lt|litros?|qq))/i);
      if (m && /\$|usd|u\$s|d[oó]lar|mill|palo|mil|luca|\d{4,}/i.test(m[0])) {
        const amt = normalizarMonto(m[1]);
        if (amt && amt > 0) {
          if (m[2]) cmd.unit_price_usd = amt; else cmd.unit_price_ars = amt;
        }
      }
    }

    // Sharing
    if (input.phone != null) cmd.phone = input.phone;
    if (input.code != null) cmd.code = input.code;
    if (input.member != null) { cmd.memberName = input.member; cmd.phone = input.member; }

    // Documents
    if (input.documentId != null) cmd.documentId = input.documentId;
    if (input.expenseId != null) cmd.expenseId = input.expenseId;
    if (input.context != null) cmd.context = input.context;

    // Campaign / harvest yield
    if (input.yield_kg != null) cmd.yieldKg = input.yield_kg;
    if (input.yield_kg_per_ha != null) cmd.yieldKgPerHa = input.yield_kg_per_ha;
    if (input.yield_notes != null) cmd.yieldNotes = input.yield_notes;
    // Harvest yield backfill: the agent often puts the total in quantity+unit
    // ("coseché maíz, 200 tn" → quantity:200, unit:'tn') instead of yield_kg, so
    // the yield was never persisted. Convert quantity→kg into the right field.
    if (toolName === 'harvest_crop' && cmd.yieldKg == null && cmd.yieldKgPerHa == null && input.quantity != null) {
      const u = String(input.unit ?? '').toLowerCase();
      const perHa = /\/\s*ha\b/.test(u) || /por\s*hect/.test(u);
      const kg = normalizeToKg(Number(input.quantity), u.replace(/\s*\/\s*ha\b/, '').trim() || 'kg');
      if (kg != null && kg > 0) {
        if (perHa) cmd.yieldKgPerHa = kg; else cmd.yieldKg = kg;
      }
    }
    if (input.season_year != null) cmd.seasonYear = input.season_year;
    if (input.season_year_1 != null) cmd.seasonYear1 = input.season_year_1;
    if (input.season_year_2 != null) cmd.seasonYear2 = input.season_year_2;
    // Ranking entre campañas (campaign_stats view='rank'). Sin este mapeo
    // explícito los params llegan en snake_case y el handler los lee undefined
    // — el genérico no los copia (invariante 2).
    if (input.movement_type != null) cmd.movementType = input.movement_type;
    if (input.group_by != null) cmd.groupBy = input.group_by;
    if (input.metric != null) cmd.metric = input.metric;
    if (input.top_n != null) cmd.topN = input.top_n;

    // Edit activity / expense / income / observation / rainfall
    if (input.new_plot != null) cmd.newPlotName = input.new_plot;
    if (input.new_field != null) cmd.newFieldName = input.new_field;
    if (input.new_crop != null) cmd.newCrop = input.new_crop;
    if (input.new_date != null) cmd.newDate = input.new_date;
    if (input.new_hectares != null) cmd.newHectares = input.new_hectares; // edit_last_activity: corregir superficie sembrada
    if (input.new_amount != null) cmd.newAmount = input.new_amount;
    // Fijar el precio de una venta "a fijar" (FIN-16).
    if (typeof input.new_unit_price === 'number' && input.new_unit_price > 0) cmd.newUnitPrice = input.new_unit_price;
    if (input.price_status === 'fijado' || input.price_status === 'a_fijar') cmd.priceStatus = input.price_status;
    if (input.new_category != null) cmd.newCategory = input.new_category;
    if (input.new_text != null) cmd.newText = input.new_text;       // edit_last_observation
    if (input.new_mm != null) cmd.newMm = input.new_mm;             // edit_last_rainfall
    if (input.activity_filter != null && (toolName === 'edit_last_activity' || toolName === 'delete_last_activity')) cmd.activityFilter = input.activity_filter;
    // Target plot of the record being edited/deleted (distinct from new_plot).
    if (input.target_plot != null && (toolName === 'edit_last_activity' || toolName === 'delete_last_activity')) cmd.targetPlotName = input.target_plot;
    if (input.category_filter != null) cmd.categoryFilter = input.category_filter;
    if (input.clear_lot != null) cmd.clearLot = input.clear_lot;
    // Filter fields for delete_specific / edit_specific
    if (input.filter_amount != null) cmd.filterAmount = input.filter_amount;
    if (input.filter_category != null) cmd.filterCategory = input.filter_category;
    if (input.filter_date != null) cmd.filterDate = input.filter_date;

    // Livestock
    if (input.count != null) {
      // "En 5 hectáreas de ese lote tengo vacas" → count=5 (prod, 8 sep 2026).
      // Si el número aparece en el texto SOLO como superficie, no es una
      // cantidad de animales: se dropea y el handler pregunta cuántas.
      if (COUNT_TOOLS.has(toolName) && headCountContradictsText(originalText, Number(input.count))) {
        console.warn(`AI_MAPPER DROP: ${toolName} count=${String(input.count)} no está escrito (el texto dice ${headNumbersInText(originalText).join(', ')}) — text="${originalText.slice(0, 100)}"`);
      } else if (COUNT_TOOLS.has(toolName) && numberOnlyAppearsAsArea(originalText, Number(input.count))) {
        console.warn(`AI_MAPPER DROP: ${toolName} count=${String(input.count)} es una SUPERFICIE en el texto, no una cantidad — text="${originalText.slice(0, 100)}"`);
      } else {
        cmd.count = input.count;
      }
    }
    if (input.breed != null) cmd.breed = input.breed;
    if (input.avg_weight_kg != null) cmd.avg_weight_kg = input.avg_weight_kg;
    if (input.total_weight_kg != null) cmd.total_weight_kg = input.total_weight_kg;
    if (input.unit_price_ars != null) cmd.unit_price_ars = input.unit_price_ars;
    if (input.unit_price_usd != null) cmd.unit_price_usd = input.unit_price_usd;
    if (input.price_per_kg_ars != null) cmd.price_per_kg_ars = input.price_per_kg_ars;
    if (input.price_per_kg_usd != null) cmd.price_per_kg_usd = input.price_per_kg_usd;
    if (input.is_purchase != null) cmd.isPurchase = input.is_purchase;
    if (input.is_sale != null) cmd.isSale = input.is_sale;
    // is_purchase / is_sale DETERMINÍSTICO desde el verbo — Haiku se olvida de
    // setear el flag y el handler no pregunta el precio (visto live: "compré 20
    // vacas para el Norte" → add_livestock SIN is_purchase → no preguntó precio).
    // El verbo manda; no dependemos de que el agente lo marque.
    if (toolName === 'add_livestock' && cmd.isPurchase == null && originalText
        && /\b(compr[eé]|adquir[íi]|merqu[eé])\b/i.test(originalText.normalize('NFD').replace(/[̀-ͯ]/g, ''))) {
      cmd.isPurchase = true;
    }
    if (toolName === 'remove_livestock' && cmd.isSale == null && originalText
        && /\b(vend[íi]|remat[eé])\b/i.test(originalText.normalize('NFD').replace(/[̀-ͯ]/g, ''))) {
      cmd.isSale = true;
    }
    if (input.source_field != null) cmd.sourceField = input.source_field;
    if (input.source_plot != null) cmd.sourcePlot = input.source_plot;
    if (input.source_corral != null) cmd.sourceCorral = input.source_corral;
    if (input.dest_field != null) cmd.destField = input.dest_field;
    if (input.dest_plot != null) cmd.destPlot = input.dest_plot;
    if (input.dest_corral != null) cmd.destCorral = input.dest_corral;
    if (input.dest_category != null) cmd.destCategory = input.dest_category;
    if (input.corral != null) cmd.corralName = String(input.corral);

    // Animal individual (caravana / RFID). El copiador genérico no cubre
    // ninguno de estos: sin este bloque las tools nuevas llegan al handler sin
    // la caravana y preguntan por algo que el usuario ya dijo.
    if (input.rfid != null) cmd.rfid = String(input.rfid);
    if (input.visual_tag != null) cmd.visualTag = String(input.visual_tag);
    if (input.animal_ref != null) cmd.animalRef = String(input.animal_ref);
    if (input.new_rfid != null) cmd.newRfid = String(input.new_rfid);
    if (input.new_visual_tag != null) cmd.newVisualTag = String(input.new_visual_tag);
    // Haiku 5.5 manda la caravana ELECTRÓNICA (10 o 15 dígitos) como "visual":
    // el reemplazo se guardaba como visual y la vieja quedaba vigente. El número
    // decide el tipo, no el nombre del parámetro.
    for (const [visual, electronic] of [['visualTag', 'rfid'], ['newVisualTag', 'newRfid']] as const) {
      const value = cmd[visual];
      // Si el usuario dijo «visual» se respeta: la cinta visual trae el mismo número.
      if (typeof value === 'string' && !cmd[electronic] && parseAnimalId(value).idType === 'rfid'
          && !/\bvisual\b/i.test(String(cmd.originalText ?? originalText ?? ''))) {
        console.log(`AI_MAPPER OVERRIDE ${visual} → ${electronic}: «${value}» es una caravana electrónica`);
        cmd[electronic] = value;
        delete cmd[visual];
      }
    }
    if (input.birth_date != null) cmd.birthDate = String(input.birth_date);
    if (input.sex != null) cmd.sex = String(input.sex);
    if (input.origin != null) cmd.origin = String(input.origin);
    if (input.status != null) cmd.status = String(input.status);
    if (input.identified != null) cmd.identified = input.identified;
    if (input.movement_id != null) cmd.movementId = String(input.movement_id);
    // Las caravanas llegan como array; se normalizan a string[] para que el
    // handler no tenga que adivinar la forma.
    if (Array.isArray(input.animal_refs)) {
      cmd.animalRefs = (input.animal_refs as unknown[]).map((v) => String(v));
    }

    // Grupo (sociedad)
    if (input.grupo != null) cmd.grupo = input.grupo;
    // set_field_person: el PRODUCTOR AGROPECUARIO de un campo (único rol visible, roles.ts). El rol nunca viaja:
    // el handler asigna siempre 'productor'. `remove` va a OTRO comando (unlink_field_person) para que pase por
    // la confirmación de los borrados. Pedir cargar contacto (teléfono, CUIT, email) abre el formulario: el modelo
    // no los ve ni los anota.
    if (toolName === 'set_field_person') {
      if (typeof input.person === 'string' && input.person.trim()) cmd.person = input.person.trim();
      if (input.remove === true || input.remove === 'true') cmd.command = 'unlink_field_person';
      else if (asksForContactData(originalText)) cmd.contactForm = true;
    }
    // list_fields: los campos de una persona (dueño/apoderado/productor)
    if (toolName === 'list_fields' && typeof input.person === 'string' && input.person.trim()) {
      cmd.person = input.person.trim();
    }
    // list_plots: solo lo que está sin sembrar
    if (input.unsown === true || input.unsown === 'true') cmd.unsown = true;
    // sow_crop / harvest_crop en todos los lotes del campo: el pipeline lo
    // reparte (expandAllPlots en message-pipeline).
    if (input.all_plots === true || input.all_plots === 'true') cmd.allPlots = true;

    // Feedlot
    if (input.capacity != null) cmd.capacity = input.capacity;
    if (input.name != null && !cmd.fieldName && !cmd.warehouseName) cmd.feedlotName = input.name;

    // Tacto (pregnancy check)
    if (input.total_checked != null) cmd.totalChecked = input.total_checked;
    if (input.pregnant_count != null) cmd.pregnantCount = input.pregnant_count;
    if (input.open_count != null) cmd.openCount = input.open_count;
    if (input.uncertain_count != null) cmd.uncertainCount = input.uncertain_count;
    if (input.veterinarian != null) cmd.implement = input.veterinarian;
    if (input.notes != null) cmd.notes = input.notes;
    // El detalle de una labor ("aérea, con el avión de la cooperativa"): el
    // modelo a veces lo manda como `description`, que nadie leía.
    if (cmd.notes == null && LABOR_TOOLS.has(toolName) && typeof input.description === 'string' && input.description.trim()) {
      cmd.notes = input.description.trim().slice(0, 300);
    }
    if (input.stated_standing === true) cmd.__statedStanding = true;

    // Health events
    if (input.health_type != null) cmd.healthType = input.health_type;
    if (input.disease_or_vaccine != null) cmd.diseaseOrVaccine = input.disease_or_vaccine;
    if (input.animals_affected != null) cmd.animalsAffected = input.animals_affected;
    if (input.dose_quantity != null) cmd.doseQuantity = input.dose_quantity;
    if (input.dose_unit != null) cmd.doseUnit = input.dose_unit;

    // Repro events
    if (input.repro_type != null) cmd.reproType = input.repro_type;
    if (input.sire_info != null) cmd.sireInfo = input.sire_info;
    if (input.method != null) cmd.method = input.method;

    // Weighing
    if (input.animals_weighed != null) cmd.animalsWeighed = input.animals_weighed;

    // Crop scouting query filters
    if (input.min_severity != null) cmd.minSeverity = input.min_severity;
    if (input.desde != null) cmd.desde = input.desde;
    if (input.hasta != null) cmd.hasta = input.hasta;

    // Crop scouting (structured monitoring)
    if (input.stage_code != null) cmd.stageCode = input.stage_code;
    if (input.weed_coverage_pct != null) cmd.weedCoveragePct = input.weed_coverage_pct;
    if (input.weed_species != null) cmd.weedSpecies = input.weed_species;
    if (input.pest_species != null) cmd.pestSpecies = input.pest_species;
    if (input.pest_severity_1_5 != null) cmd.pestSeverity = input.pest_severity_1_5;
    if (input.pest_affected_pct != null) cmd.pestAffectedPct = input.pest_affected_pct;
    if (input.soil_moisture_1_5 != null) cmd.soilMoisture = input.soil_moisture_1_5;
    if (input.emergence_pct != null) cmd.emergencePct = input.emergence_pct;
    if (input.plant_density_m2 != null) cmd.plantDensityM2 = input.plant_density_m2;

    // Harvest loads. Defensive filter: drop loads whose driver_name is an
    // article / filler word ("el", "la", "los", "che", "rindió") — the agent
    // sometimes mis-segments "El 11D rindió 4500 kg/ha" as driver="El",
    // weight=11000. A real driver name is a proper noun (capitalised
    // person's name), not a function word.
    if (input.loads != null) {
      const ARTICLES_FILLERS = new Set(['el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas',
        'che', 'boludo', 'rindió', 'rinde', 'rendimiento', 'cosecha', 'lote',
        'campo', 'mi', 'tu', 'ese', 'esa']);
      const filtered = (input.loads as Array<{ driver_name?: string }>).filter(l => {
        const name = (l?.driver_name || '').trim().toLowerCase();
        return name.length > 1 && !ARTICLES_FILLERS.has(name);
      });
      if (filtered.length > 0) cmd.loads = filtered;

      // Humedad contagiada: el agente copia el "al 13.5" de UN camión a los
      // hermanos. Determinístico: si el texto menciona MENOS humedades que las
      // cargas que la traen, conservarla solo en el camión cuyo nombre precede
      // más cerca a cada mención; el resto se limpia con log (invariante 1).
      if (Array.isArray(cmd.loads) && (cmd.loads as Array<{ driver_name?: string; humidity_pct?: number | null }>).length > 1 && originalText) {
        const loadsArr = cmd.loads as Array<{ driver_name?: string; humidity_pct?: number | null }>;
        const withHum = loadsArr.filter(l => l.humidity_pct != null);
        const mentions = [...originalText.matchAll(/(?:al?\s+)?(\d{1,2}(?:[.,]\d)?)\s*(?:%|\bde\s+humedad\b|\bhum\b)/gi)];
        if (withHum.length > mentions.length && mentions.length >= 1) {
          const lower = originalText.toLowerCase();
          const keep = new Set<number>();
          for (const m of mentions) {
            const pos = m.index ?? 0;
            let best = -1; let bestIdx = -1;
            loadsArr.forEach((l, i) => {
              const dn = (l.driver_name || '').toLowerCase();
              if (!dn) return;
              const dp = lower.lastIndexOf(dn, pos);
              if (dp >= 0 && dp > best) { best = dp; bestIdx = i; }
            });
            if (bestIdx >= 0) keep.add(bestIdx);
          }
          loadsArr.forEach((l, i) => {
            if (l.humidity_pct != null && !keep.has(i)) {
              console.warn(`[INTERCEPT] AI_MAPPER humedad contagiada limpiada: ${l.driver_name} (${l.humidity_pct}%) — el texto solo la menciona para otro camión`);
              l.humidity_pct = null;
            }
          });
        }
      }
    }
    if (input.driver_name != null) cmd.driverName = input.driver_name;
    if (input.destinatario != null) cmd.destinatario = input.destinatario;
    if (input.driver_names != null) cmd.driverNames = input.driver_names;
    if (input.only_without_destination != null) cmd.onlyWithoutDestination = input.only_without_destination;
    // Cosecha comercial (migración 120). Mapeo explícito: el genérico no copia
    // snake_case y el handler los leería undefined (invariante 2).
    if (input.without_ctg != null) cmd.withoutCtg = !!input.without_ctg;
    if (input.contractor_pct != null) cmd.contractorPct = input.contractor_pct;
    if (input.contractor_per_ha != null) cmd.contractorPerHa = input.contractor_per_ha;
    if (input.contractor_total != null) cmd.contractorTotal = input.contractor_total;
    if (input.freight_per_tn != null) cmd.freightPerTn = input.freight_per_tn;
    if (input.freight_total != null) cmd.freightTotal = input.freight_total;
    if (input.kg_per_ha != null) cmd.kgPerHa = input.kg_per_ha;
    if (toolName === 'edit_harvest_load') {
      if (input.weight_kg != null) cmd.weightKg = input.weight_kg;
      if (input.humidity_pct != null) cmd.humidityPct = input.humidity_pct;
    }
    if (input.acopio_weight_kg != null) cmd.acopioWeightKg = input.acopio_weight_kg;
    if (input.carta_porte != null) cmd.cartaPorte = input.carta_porte;
    if (input.ctg != null) cmd.ctg = input.ctg;

    // Safety net for harvest_crop: if AI missed loads[] but the raw text has a
    // `Nombre Número` list (common when user sends a single-line message), parse
    // them with a regex and inject so the handler persists them.
    if (toolName === 'harvest_crop'
        && (!Array.isArray(cmd.loads) || (cmd.loads as unknown[]).length === 0)
        && originalText) {
      const fallbackLoads = extractHarvestLoadsFromText(originalText);
      if (fallbackLoads.length > 0) {
        cmd.loads = fallbackLoads;
      }
    }

    // Expense templates (recurring)
    if (input.template_id != null) cmd.templateId = input.template_id;
    if (input.recurrence_type != null) cmd.recurrenceType = input.recurrence_type;
    if (input.recurrence_day != null) cmd.recurrenceDay = input.recurrence_day;
    if (toolName.includes('expense_template')) {
      if (input.name != null) cmd.name = input.name;
      if (input.amount != null) cmd.amount = input.amount;
      if (input.currency != null) cmd.currency = input.currency;
      if (input.description != null) cmd.description = input.description;
    }

    return {
      intent: { type: 'command', data: cmd },
      confidence: 0.95,
      aiUsed: true,
      source: 'ai',
      missingFields: [],
    };
  }
}

/**
 * Red de seguridad de fechas para CONSULTAS (Ago 2026).
 *
 * El pipeline ya resolvía fechas relativas server-side para las 22 tools de
 * ESCRITURA (relative-dates.ts + TOOLS_WITH_DATE_PARAM). Para las de consulta
 * no había nada: "¿qué fumigué la semana pasada?" dejaba el cálculo entero en
 * el modelo. Es la misma clase de error que en escrituras obligó a que
 * relative-dates SOBREESCRIBA lo que dice el agente.
 *
 * Reglas:
 *   - Si el agente ya mandó `desde`/`hasta`, no se toca (dio un rango explícito,
 *     probablemente porque el usuario dio fechas concretas).
 *   - Si el texto tiene una frase de período inequívoca, gana sobre el `period`
 *     que haya puesto el agente — determinístico > inferido.
 *   - Todo cambio se loguea (invariante 1).
 */
function applyQueryPeriodFromText(
  calls: Array<{ toolName: string; toolInput: Record<string, unknown> }>,
  originalText: string,
): void {
  const relevant = calls.filter(
    tc => QUERY_TOOLS_WITH_PERIOD.has(tc.toolName) || QUERY_TOOLS_WITH_RANGE.has(tc.toolName),
  );
  if (relevant.length === 0) return;

  const fromText = resolvePeriodFromText(originalText);
  if (!fromText) return;

  for (const tc of relevant) {
    const input = tc.toolInput;

    // Rango explícito del agente → respetarlo.
    if (input.desde != null || input.hasta != null) {
      console.log(`[INTERCEPT] QUERY_PERIOD skip: ${tc.toolName} ya trae desde/hasta del agente`);
      continue;
    }

    if (fromText.kind === 'period' && QUERY_TOOLS_WITH_PERIOD.has(tc.toolName)) {
      if (input.period === fromText.period) continue;
      const before = input.period ?? '(sin period)';
      input.period = fromText.period;
      console.log(`[INTERCEPT] QUERY_PERIOD ${tc.toolName}: ${before} → ${fromText.period} (del texto)`);
      continue;
    }

    // Rango crudo, o una tool que no tiene `period` y necesita desde/hasta.
    const range = fromText.kind === 'range'
      ? { desde: fromText.desde, hasta: fromText.hasta, label: fromText.label }
      : resolvePeriodRange(fromText.period);
    if (!range) continue;

    const before = input.period ?? '(sin period)';
    input.desde = range.desde;
    input.hasta = range.hasta;
    if (input.period != null) delete input.period;
    console.log(`[INTERCEPT] QUERY_PERIOD ${tc.toolName}: ${before} → ${range.desde}..${range.hasta} (${range.label})`);
  }
}
