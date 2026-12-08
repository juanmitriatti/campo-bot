import { mentionsAdditionalRain } from '../../utils/lexicon.js';
import type { ScoutingRow, ScoutingRenderCtx } from './scouting-renderers.js';
import type { HarvestRow, HarvestRenderCtx } from './harvest-renderers.js';
import { sowFormOffer, harvestFormOffer } from '../../forms/activity-form-offer.js';
import { reviewInForm } from '../../forms/form-first.js';
import { computeFormOptions } from '../../forms/form-options.js';
import { resolvePeriodRange, resolveDaysRange } from '../../utils/query-period.js';
import fs from 'fs';
import { AgronomyRepository, RAINFALL_REJECTED_DUPLICATE } from './agronomy.repository.js';
import { PlotDiscoveryService } from '../plots/plot-discovery.service.js';
import { CropService, detectCropFromText, formatSeasonLabel, getSeasonTypeForCrop, getCampaignStateLabel, getCampaignState, startsNewCampaign } from '../plots/crop.service.js';
import { formatPlotLocation, cap } from '../../utils/format-location.js';
import { CampaignStatsService } from './campaign-stats.service.js';
import type { CampaignRanking, CampaignRankRow, RankMetric, RankGroupBy } from './campaign-stats.service.js';
import type { CampaignStats, CampaignComparison } from './campaign-stats.service.js';
import { FeedlotService } from '../feedlot/feedlot.service.js';
import { inferCrop, getActivityLabel, formatActivityConfirmation } from './activity.service.js';
import {
  getCurrentWeather,
  getForecast,
  formatCurrentWeather,
  formatForecast,
  formatForecastDay,
  checkRainAlert,
} from '../../services/weather.js';
import { generateWeeklyReport } from '../../services/agro-report.js';
import { saveObservation, SAVE_REJECTED_FINANCIAL, SAVE_REJECTED_DUPLICATE, SAVE_REJECTED_NO_PLOT, detectObservationCategory, getCurrentWeekObservations, getCurrentWeekObservationsByPlot, getObservationsByDateRange, getObservationsByDateRangeAndPlot, deduplicateObservations } from '../../services/observations.js';
import { formatObservationResponse, formatAgroReportResponse } from '../../middleware/response-formatter.js';
import { logError } from '../../services/error-logger.js';
import { isDuplicate, recordAlert, recordDeduped } from '../../services/alert.service.js';
import { formatHistoryResponse } from './plot-query.service.js';
import { formatDateAR, toISODateAR } from '../../utils/date.js';
import { inferGrainUnit } from '../../utils/mass-units.js';
import { formatQuantityHuman, formatTn } from '../../utils/format-quantity.js';
import { exceedsYieldCeiling, yieldCeilingKgPerHa, looksLikeQuintalsAsKg } from '../../utils/yield-ceiling.js';
import { isImplausibleSprayDose } from '../../utils/value-validator.js';
import { localidadLookup, type Localidad } from '../../services/localidad-lookup.service.js';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { dismissButton } from '../../middleware/dismiss-button.js';
import { isPlaceholder } from '../../utils/guards.js';
import { userExplicitlyReferencedPlot } from '../../utils/plot-intent.js';
import { hasPlotContextSignal } from '../../utils/plot-context-signals.js';
import { computeNetWeight, resolveDeclaredWeight, loadMermaConfig, describeLoadWeight, sumNetKg, sumGrossKg } from '../../utils/grain-merma.js';
import { parseHarvestCostText } from '../../middleware/slot-extractor.js';
import { compactEntityName } from '../../utils/entity-matcher.js';
import type { GrainBalanceRow, HarvestLoadFull } from './agronomy.repository.js';

/** Número finito o null (los params del agente llegan como number | string | undefined). */
function num(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
import { validateStageCode } from './stage-code-validator.js';
import type { UserId, User, ParsedCommand, UserSettings, HandlerResponse, ActivityType, PlotDiscoveryResult, DomainEventRow } from '../../types/index.js';
import { PENDING_ALL_PLOTS_ID, type PendingActivity } from '../../middleware/pending-activities.js';
import { formatPlotListGrouped, buildPlotInteractiveGrouped } from '../../middleware/flows/field-step-helpers.js';

// --- AI intent → DB event_type normalization ---
const ACTIVITY_FILTER_MAP: Record<string, string> = {
  sow_crop: 'planting',
  harvest_crop: 'harvest',
};

/**
 * "¿va a llover mañana?" / "cómo viene el jueves": si la pregunta nombra UN día
 * que está en el pronóstico, la respuesta es ese día. Sin día (o "hoy"), null y
 * sale el clima completo.
 */
async function forecastDayAnswer(text: string | null | undefined, forecastData: unknown): Promise<string | null> {
  const said = String(text ?? '');
  // "a la mañana" es un momento del día, no el día de mañana.
  if (!said || /\b(?:a|por|de|esta)\s+la\s+ma[nñ]ana\b/i.test(said)) return null;
  const { resolveFutureDate } = await import('../../services/reminder.service.js');
  const day = resolveFutureDate(said);
  if (!day) return null;
  return formatForecastDay(forecastData, day, /llov|lluvia|llueve|agua/i.test(said));
}

export function normalizeActivityFilter(raw: string | null): string | null {
  if (!raw) return null;
  const stripped = raw.replace(/^log_/, '');
  return ACTIVITY_FILTER_MAP[stripped] ?? ACTIVITY_FILTER_MAP[raw] ?? stripped;
}

/**
 * La actividad que borraría un delete_last_activity: la última, acotada por el
 * tipo, el cultivo y el lote que nombró el usuario ("borrá la siembra de
 * girasol del lote 3"). Fuente ÚNICA para el borrado Y para la vista previa de
 * la confirmación: antes la vista previa miraba la última actividad a secas
 * (incluso borradas) y podía mostrar un registro y borrar otro (AGR-16).
 */
export async function findActivityDeleteTarget(userId: UserId, cmd: ParsedCommand) {
  const eventType = normalizeActivityFilter(cmd.activityFilter as string | null) || undefined;
  const crop = (cmd.crop as string | null) || undefined;
  let plotId: number | undefined;
  const targetPlot = (cmd.targetPlotName as string | null) || null;
  if (targetPlot) {
    const r = await new PlotDiscoveryService().resolveFromNames(userId, cmd.fieldName as string | null, targetPlot);
    if (r.plotId) plotId = r.plotId;
  }
  return new AgronomyRepository().findLastDomainEventFiltered(userId, { eventType, crop, plotId });
}

// Static province prominence (≈ 2022 census population, descending). Used ONLY
// to order ambiguous weather options so the most likely one shows first — never
// to auto-resolve. Lower index = more prominent. Unknown provinces sort last.
const PROVINCE_PROMINENCE: string[] = [
  'buenos aires', 'cordoba', 'santa fe', 'ciudad autonoma de buenos aires',
  'mendoza', 'tucuman', 'salta', 'entre rios', 'misiones', 'chaco', 'corrientes',
  'santiago del estero', 'san juan', 'jujuy', 'rio negro', 'neuquen', 'formosa',
  'chubut', 'san luis', 'catamarca', 'la rioja', 'la pampa', 'santa cruz',
  'tierra del fuego',
];
function provinceRank(provincia: string): number {
  const norm = provincia.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const i = PROVINCE_PROMINENCE.indexOf(norm);
  return i === -1 ? PROVINCE_PROMINENCE.length : i;
}
function byProvinceProminence(a: Localidad, b: Localidad): number {
  return provinceRank(a.provincia) - provinceRank(b.provincia);
}

/**
 * Coordenadas para el clima: lat/lon explícitas del campo (mapa/GPS) o centroide
 * del censo para la ciudad. null → OpenWeather recibe el string (comportamiento previo).
 */
function weatherCoords(
  city: string | null | undefined,
  field?: { latitude?: number | null; longitude?: number | null; province?: string | null } | null,
): { lat: number; lon: number } | null {
  if (field && field.latitude != null && field.longitude != null) {
    return { lat: Number(field.latitude), lon: Number(field.longitude) };
  }
  if (!city) return null;
  return localidadLookup.coordsFor(city, field?.province ?? null);
}

/**
 * Resolve a weather query to a concrete city name using localidadLookup.
 * Returns { city } when unambiguous, { options } when the user must pick among
 * several localities (homónimos / sugerencias) — surfaced as tappable buttons,
 * ordered by province prominence so the most likely shows first.
 * Falls back to user.city when no explicit city was provided.
 */
function normalizeProvince(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** Provincias (normalizadas) de los campos del usuario — para preferir su Junín. */
async function preferredProvincesFor(userId: UserId): Promise<string[]> {
  try {
    const { pool } = await import('../../config/db.js');
    const r = await pool.query(
      `SELECT DISTINCT province FROM fields WHERE user_id = $1 AND province IS NOT NULL AND deleted_at IS NULL`,
      [userId],
    );
    return r.rows.map((x: { province: string }) => normalizeProvince(x.province));
  } catch {
    return [];
  }
}

function resolveWeatherCity(
  cmd: ParsedCommand,
  user: User,
  preferredProvinces: string[] = [],
): { city: string | null; province?: string; options?: Localidad[]; rawCity?: string; optionsKind?: 'disambiguate' | 'suggestions' } {
  const rawCity = typeof cmd.city === 'string' ? cmd.city.trim() : '';
  if (!rawCity) return { city: user.city ?? null };

  const province = typeof cmd.province === 'string' ? cmd.province.trim() : '';
  const input = province ? `${rawCity}, ${province}` : rawCity;
  const result = localidadLookup.lookup(input);

  if (result.status === 'exact') {
    return { city: result.matches[0].nombre };
  }
  if (result.status === 'disambiguate') {
    // Homónimos: si UNA sola opción está en la provincia de algún campo del
    // usuario, es esa. "va a llover en Junín?" con un campo en Junín, Buenos
    // Aires no tiene por qué preguntar Mendoza (QA prod, 7 sep 2026).
    if (preferredProvinces.length > 0) {
      const own = result.matches.filter(m => preferredProvinces.includes(normalizeProvince(m.provincia)));
      if (own.length === 1) {
        console.log(`[WEATHER] "${rawCity}" ambigua → ${own[0].nombre}, ${own[0].provincia} (provincia de un campo del usuario)`);
        return { city: own[0].nombre, province: own[0].provincia };
      }
    }
    const ordered = [...result.matches].sort(byProvinceProminence).slice(0, 6);
    return { city: null, rawCity, options: ordered, optionsKind: 'disambiguate' };
  }
  if (result.status === 'suggestions' && result.matches.length > 0) {
    const ordered = [...result.matches].sort(byProvinceProminence).slice(0, 6);
    return { city: null, rawCity, options: ordered, optionsKind: 'suggestions' };
  }
  // not_found → try OpenWeather with the raw name anyway (it's tolerant)
  return { city: rawCity };
}

/**
 * Build a tappable picker for ambiguous weather cities. Each option re-fires
 * weather_full with the chosen locality + province (resolved to an exact match).
 * Uses a list (button-style menu) because homónimos differ only by province, and
 * a 20-char button title can't show "Florentino Ameghino" + provincia together;
 * the list row keeps the locality as title and the provincia as description.
 * The callback embeds a short token (callbackPayloadStore) to respect Telegram's
 * 64-byte callback_data limit.
 */
function buildWeatherCityPicker(
  rawCity: string,
  options: Localidad[],
  kind: 'disambiguate' | 'suggestions',
): HandlerResponse {
  const rows = options.map(m => {
    const token = callbackPayloadStore.set(JSON.stringify({ c: m.nombre, p: m.provincia }));
    return {
      id: `wcity_${token}`,
      title: m.nombre.slice(0, 24),
      description: m.provincia.slice(0, 72),
    };
  });
  const header = kind === 'disambiguate'
    ? `🤔 Hay varias localidades con ese nombre. ¿Cuál?`
    : `🤔 No encontré "${rawCity}" exacto. ¿Quisiste decir alguna de estas?`;
  return {
    messages: [header],
    interactive: {
      type: 'list',
      body: 'Elegí la localidad para ver el clima:',
      buttonText: 'Ver opciones',
      sections: [{ title: 'Localidades', rows }],
    },
  };
}

// --- Observation safety guard ---
// Prevents accidental persistence of questions/follow-ups as observations.

const QUESTION_STARTS = /^(?:que|qué|cuando|cuándo|donde|dónde|como|cómo|cual|cuál|cuanto|cuánto|por\s+que|por\s+qué|quien|quién)/i;
const FOLLOWUP_STARTS = /^(?:y\s|del\s|eso|ese|esa|ah[ií])/i;
// Analytical/query keywords — when present anywhere, the message is a QUERY, never an observation.
// Catches things like "Evolución del lote A1", "Promedio de cobertura", "Relacioná humedad con plagas",
// "Cantidad de monitoreos", "Resumen sanitario", "Comparar A1 vs B1", "Buscar 'orug'".
const ANALYTICAL_KEYWORDS = /\b(evoluci[oó]n|promedio|m[aá]ximo|m[aá]xima|m[ií]nimo|m[ií]nima|cantidad\b|porcentaje|relacion[aá]r?|comparar?|compar[aá]|ranking|estad[ií]stica|resumen|total\s+de|aumentando|disminuyendo|tendencia|histor[ií]al)\b/i;
// Imperative query verbs at start ("mostrame", "ver", "filtrá") — the user is asking, not registering.
const QUERY_VERB_STARTS = /^(?:mostr[aá]r?(?:me)?|ver\s|listar?(?:me)?|filtr[aá]r?(?:me)?|filtrar|buscar?(?:me)?|busc[aá](?:me)?|cont[aá](?:me)?|sum[aá](?:me)?|sac[aá](?:me)?|dame|traem?e)/i;
// Argentine agronomic terms — when present, the message is treated as an
// observation even if it's very short (e.g. "rama negra" is a known weed,
// "vaquita" is a known pest). Without this bypass the wordCount<=2 guard
// would block legitimate observations after the agent strips the verb
// (e.g. "vi rama negra" → agent sends observation="rama negra").
const STRONG_OBS_SIGNALS = /(?:observaci[oó]n|hay\s|se\s+detect|se\s+observ|presencia\s+de|se\s+ve|plaga|maleza|hongo|roya|helada|granizo|chinche|oruga|gramilla|amarill|seco|seca|sequ[ií]a|encharcam|mancha|yuyo|cardo|isoca|pulgon|pulg[oó]n|trips|bicho|clorosis|deficiencia|carencia|rama\s+negra|rama|alepo|cap[ií]n|gram[oó]n|gorgojo|vaquita|diabrotica|ara[nñ]uela|mosca\s+blanca|chicharrita|taladro|tiz[oó]n|septoria|fusarium|bacteriosis|virosis|nabo|mostaza|amaranthus|cebadilla|broca|alquiche|gata\s+peluda|nematod[oa]|esclerotinia|antracnosis|carb[oó]n)/i;

// Livestock guard: if the text looks like a livestock operation
// (category + quantity), reject as observation — the agent should have
// classified this as a livestock tool instead
const LIVESTOCK_CATEGORY_WORDS = /\b(?:vacas?|vaquillonas?|vaquillas?|terneros?|terneras?|novillos?|novillitos?|toros?|toritos?|bueyes?|hacienda|ganado)\b/i;
const LIVESTOCK_VERB_HINTS = /\b(?:agregar|agregu[eé]|a[nñ]adir|a[nñ]ad[ií]|meter|met[ií]|cargar|cargu[eé]|sumar|sum[eé]|entrar|entraron|vender|vend[ií]|sacar|saqu[eé]|salieron|mover|mov[eé]|pasar|pas[eé]|transferir|transfer[ií]|morir|muri[oó]|murieron|nacer|naci[oó]|nacieron|parir|parieron)\b/i;

function isLikelyLivestockMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!LIVESTOCK_CATEGORY_WORDS.test(trimmed)) return false;
  // Has a numeric quantity (e.g. "20 vacas") OR a livestock verb hint
  const hasNumber = /\d/.test(trimmed);
  return hasNumber || LIVESTOCK_VERB_HINTS.test(trimmed);
}

function isLikelyQuestionOrFollowUp(text: string, prefixDetected?: boolean): boolean {
  // If observation prefix was explicitly detected, NEVER block
  if (prefixDetected) return false;

  const trimmed = text.trim();

  // Question marks → ALWAYS block
  if (trimmed.includes('?') || trimmed.includes('¿')) return true;

  // Analytical/statistical keywords or imperative query verbs → ALWAYS block
  // (Catches "Evolución del lote A1", "Promedio de X", "Mostrame Y", "Filtrá Z" — these are
  // queries about scoutings, not new observations to persist.)
  if (ANALYTICAL_KEYWORDS.test(trimmed)) return true;
  if (QUERY_VERB_STARTS.test(trimmed)) return true;

  // Livestock messages are never observations — block
  if (isLikelyLivestockMessage(trimmed)) return true;

  // Strong observation signals → allow persistence (even short messages)
  if (STRONG_OBS_SIGNALS.test(trimmed)) return false;

  // Very short messages (2 words or fewer) without agro signals → block
  const wordCount = trimmed.split(/\s+/).length;
  if (wordCount <= 2) return true;

  // Starts with question words
  if (QUESTION_STARTS.test(trimmed)) return true;

  // Starts with follow-up connectors
  if (FOLLOWUP_STARTS.test(trimmed)) return true;

  return false;
}


/** Motivos de un cierre de campaña SIN cosecha (plot_crops.close_reason). Fuente única. */
const SOW_CLOSE_REASONS = [
  { key: 'perdida', title: 'Se perdió el cultivo', label: 'pérdida del cultivo', description: 'Cierro la campaña sin cosecha.' },
  { key: 'resiembra', title: 'Resiembra', label: 'resiembra', description: 'Cierro la anterior y registro la nueva.' },
  { key: 'error_de_carga', title: 'Estaba mal cargada', label: 'error de carga', description: 'La anterior fue un error.' },
] as const;

function sowCloseReasonLabel(key: unknown): string | null {
  return SOW_CLOSE_REASONS.find(r => r.key === key)?.label ?? null;
}

export class AgronomyHandler {
  private plotDiscovery = new PlotDiscoveryService();
  private cropService = new CropService();
  private campaignStatsService = new CampaignStatsService();

  constructor(private repo: AgronomyRepository) {}

  /**
   * Hybrid plot resolution: resolve → auto-assign single → ask user for multiple → block if none.
   */
  private async resolveActivityPlot(
    userId: UserId,
    resolved: PlotDiscoveryResult,
  ): Promise<
    | { type: 'resolved'; plotId: number; fieldId: number | null; plotName: string | null; fieldName: string | null }
    | { type: 'no_plots' }
    | { type: 'ask_user'; plots: Array<{ id: number; name: string; field_name: string }> }
  > {
    if (resolved.plotId) {
      this.recordPlotContext(userId, resolved.fieldId, resolved.plotId);
      return { type: 'resolved', plotId: resolved.plotId, fieldId: resolved.fieldId, plotName: resolved.plotName, fieldName: resolved.fieldName };
    }

    // Nombre ambiguo (mismo nombre en 2+ campos): preguntar SOLO por esos lotes,
    // no por TODOS los del usuario. needPlotSelection ya trae el subconjunto; le
    // pegamos el field_name real para que los botones se distingan por campo
    // ("Norte — La barrida" / "Norte — La Esperanza").
    if (resolved.needPlotSelection?.plots?.length) {
      const ids = new Set(resolved.needPlotSelection.plots.map(p => p.id));
      const all = await this.repo.findAllUserPlots(userId);
      const subset = all.filter(p => ids.has(p.id));
      if (subset.length >= 2) return { type: 'ask_user', plots: subset };
    }

    const userPlots = await this.repo.findAllUserPlots(userId);

    if (userPlots.length === 0) {
      return { type: 'no_plots' };
    }

    // Campo conocido y lote no encontrado ("Todos" contra campo 2): se vuelve a
    // preguntar por los lotes de ESE campo. Antes la re-pregunta listaba los de
    // todos los campos y la respuesta siguiente terminó en lotes de otros
    // campos (prod 13 oct 2026).
    // Solo con el campo NOMBRADO (notFound de lote): un campo heredado del
    // contexto no achica la lista.
    if (resolved.fieldName && resolved.notFound?.type === 'plot') {
      const inField = userPlots.filter(p => compactEntityName(p.field_name) === compactEntityName(resolved.fieldName!));
      if (inField.length >= 2) return { type: 'ask_user', plots: inField };
    }

    if (userPlots.length === 1) {
      const p = userPlots[0];
      const field = await this.repo.getFieldByName(userId, p.field_name);
      this.recordPlotContext(userId, field?.id ?? null, p.id);
      return {
        type: 'resolved',
        plotId: p.id,
        fieldId: field?.id ?? null,
        plotName: p.name,
        fieldName: p.field_name,
      };
    }

    return { type: 'ask_user', plots: userPlots };
  }

  /**
   * Guard anti-pisada de campaña: si el lote tiene un cultivo ACTIVO distinto
   * al que se quiere sembrar, devuelve la pregunta con botones (Sí reemplazar /
   * No cancelar) en vez de cerrar la campaña en silencio. Devuelve null cuando
   * no hay conflicto (o cuando no corresponde preguntar: bulkMode, force flag,
   * o mismo cultivo — ese caso lo dedupea startCrop).
   */
  private async buildSowReplaceGuard(
    cmd: ParsedCommand,
    plotId: number,
    fieldName: string | null,
    plotName: string | null,
    newCrop: string,
  ): Promise<HandlerResponse | null> {
    if (cmd.__forceReplaceCampaign === true) return null;
    const active = await this.cropService.getActive(plotId);
    if (!active || active.crop.toLowerCase() === newCrop.toLowerCase()) return null;
    // Ya COSECHADA: sembrar otra cosa es la campaña siguiente (trigo → soja de
    // 2da), no un reemplazo. Antes preguntaba "¿Reemplazo esa campaña?" en el
    // caso más común del calendario. startCrop la cierra y anota el orden.
    if (active.harvested_at) return null;

    // bulkMode: no se puede bloquear a mitad de un compound, pero ANTES el
    // bypass dejaba el auto-close silencioso — "sembré 10 ha de soja en 3b y
    // 130 de maíz" en UN mensaje pisaba la soja igual (el guard solo protegía
    // el caso de 2 mensajes). Ahora en compound la siembra conflictiva se
    // SALTEA con aviso: nada se destruye, el resto del compound sigue, y el
    // usuario decide aparte.
    if ((cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true) {
      const bulkLabel = formatPlotLocation(fieldName, plotName);
      console.log(`[INTERCEPT] sow-replace guard (bulk): salteo siembra de ${newCrop} en lote ${plotId} — tiene ${active.crop} activa`);
      return {
        messages: [`💡 No sembré *${cap(newCrop)}* en ${bulkLabel}: ya tiene *${cap(active.crop)}* activa. Mandame esa siembra aparte y te pregunto qué pasó con la campaña de ${active.crop.toLowerCase()}.`],
      };
    }

    // Sembrar otro cultivo NO dice qué pasó con el que estaba: cerrar no es
    // cosechar. Una sola pregunta para todos los casos, y el motivo de un
    // cierre sin cosecha queda guardado (plot_crops.close_reason).
    const plotLabel = formatPlotLocation(fieldName, plotName);
    const prev = active.crop.toLowerCase();
    const facts = [
      active.sowed_hectares ? `${Number(active.sowed_hectares).toLocaleString('es-AR')} ha` : null,
      active.start_date ? `siembra ${formatDateAR(active.start_date)}` : null,
    ].filter(Boolean).join(', ');
    const token = callbackPayloadStore.set(JSON.stringify({ ...cmd, command: 'sow_crop' }));
    console.log(`[INTERCEPT] sow-replace guard: lote ${plotId} tiene ${active.crop} activa, siembra nueva=${newCrop} — preguntando qué pasó`);
    return {
      messages: [],
      interactive: {
        type: 'list' as const,
        body: `🌱 El ${plotLabel} ya tiene una campaña de *${prev}* activa${facts ? ` (${facts})` : ''}, sin cosecha registrada.\n\nQuerés registrar *${newCrop.toLowerCase()}* en ese lote. ¿Qué pasó con la campaña de ${prev}?`,
        buttonText: 'Elegir',
        sections: [{
          title: 'Campaña anterior',
          rows: [
            { id: `sow_after_harvest_${token}`, title: 'Ya se cosechó', description: 'La cierro como cosechada. El rinde lo cargás después.' },
            ...SOW_CLOSE_REASONS.map(r => ({ id: `sow_replace_${token}_${r.key}`, title: r.title, description: r.description })),
            { id: 'sow_replace_cancel', title: 'Cancelar', description: 'No cambio ninguna campaña.' },
          ],
        }],
      },
    };
  }

  /**
   * Record the resolved field/plot into conversation_state.context_stack so the
   * NEXT message's pronoun ("ahí mismo", "ese lote", "el de antes") resolves to
   * the lote this activity actually touched. Without this, agro activities left
   * no trace and "ahí mismo" fell back to whatever the last FINANCIAL write
   * used — resolving pronouns to the wrong plot. Fire-and-forget: a context
   * write must never block or fail an activity registration. This is the single
   * chokepoint for ALL agro writes that go through resolveActivityPlot, so new
   * activity types inherit it automatically.
   */
  private recordPlotContext(userId: UserId, fieldId: number | null, plotId: number | null): void {
    if (!plotId) return;
    void (async () => {
      try {
        const { updateConversationState } = await import('../../services/expenses.js');
        await updateConversationState(userId, fieldId, plotId);
      } catch { /* non-blocking */ }
    })();
  }

  /**
   * Tailored response for "you tried to log activity X but have no plots".
   * Distinguishes between (a) no fields at all (the original case), (b) one
   * field already created, and (c) multiple fields. When the user mentioned
   * hectares in the same message, surface them in the suggested command.
   */
  private async buildNoPlotsResponse(
    userId: UserId,
    activityLabel: string,
    cmd: ParsedCommand,
  ): Promise<HandlerResponse> {
    const fields = await this.repo.getUserFields(userId);
    const haNum = cmd.hectares != null ? Number(cmd.hectares) : null;
    const haHint = haNum && haNum > 0 ? ` de ${haNum} ha` : '';

    const deferOriginal = (cmd.originalText as string | undefined)?.trim();
    // Stash de primera acción: el pipeline re-inyecta este texto solo cuando
    // exista campo+lote (wrapper de processTextMessage) — la siembra/actividad
    // inicial ya no se pierde en el rebote del onboarding.
    const deferFx = deferOriginal ? { setDeferredFirstAction: { originalText: deferOriginal } } : undefined;
    const deferNote = deferOriginal ? '\n\n_Apenas tengas el campo y el lote creados, retomo esto solo._' : '';

    if (fields.length === 0) {
      return {
        messages: [`Para registrar ${activityLabel} primero necesitás crear un campo y un lote.\n\n📍 Escribí *agregar campo [nombre]*${deferNote}`],
        interactive: {
          type: 'buttons',
          body: `Necesitás un campo para registrar ${activityLabel}.`,
          buttons: [{ id: 'cmd_agregar_campo', title: 'Crear Campo' }],
        },
        sideEffects: deferFx,
      };
    }

    if (fields.length === 1) {
      const f = fields[0];
      return {
        messages: [
          `El campo *${f.name}* todavía no tiene lotes cargados.\n\n` +
          `Creá uno con:\n📍 *agregar lote Norte en campo ${f.name}${haHint}*\n\n` +
          `Después la retomo solo.`,
        ],
        sideEffects: deferFx,
        // Botón contextual: el usuario necesita CREAR un lote, no "otra
        // actividad". Sin esto, el pipeline aplicaba las sugerencias genéricas
        // de la actividad (Reporte/Otra actividad/Lluvia) — ninguna servía.
        interactive: {
          type: 'buttons',
          body: '👇 Creá tu primer lote para continuar',
          buttons: [{ id: 'cmd_agregar_lote', title: '🌾 Crear lote' }],
        },
      };
    }

    const someFields = fields.slice(0, 3).map(f => `*${f.name}*`).join(', ');
    const more = fields.length > 3 ? '…' : '';
    return {
      messages: [
        `Tus campos (${someFields}${more}) todavía no tienen lotes cargados.\n\n` +
        `Creá uno con:\n📍 *agregar lote Norte en campo [cuál]${haHint}*\n\n` +
        `Después reintentá la ${activityLabel}.`,
      ],
      interactive: {
        type: 'buttons',
        body: '👇 Creá un lote para continuar',
        buttons: [{ id: 'cmd_agregar_lote', title: '🌾 Crear lote' }],
      },
    };
  }

  /** Suma la oferta de formulario a una pregunta (no-op si no corresponde). */
  private withFormOffer(
    response: HandlerResponse,
    offerForm: NonNullable<HandlerResponse['sideEffects']>['offerForm'],
  ): HandlerResponse {
    return offerForm ? { ...response, sideEffects: { ...response.sideEffects, offerForm } } : response;
  }

  /**
   * Build "which plot?" response for activity pending pattern.
   */
  private buildAskPlotResponse(
    activityLabel: string,
    plots: Array<{ id: number; name: string; field_name: string }>,
    cmd: ParsedCommand,
    // Con formulario ofrecido (siembra / cosecha) el selector no va: el lote se elige ahí.
    usePicker = true,
  ): HandlerResponse {
    // Hasta 10 lotes: se eligen tocando (el tap contesta el slot del pending,
    // igual que escribir el nombre). Con más, la lista escrita.
    const dose = cmd.quantity != null && cmd.quantity !== '' ? `(${String(cmd.quantity)}${cmd.unit ? ` ${String(cmd.unit)}` : ''})` : null;
    const what = [activityLabel, cmd.product ? `con ${String(cmd.product)}` : null, dose].filter(Boolean).join(' ');
    const picker = usePicker && plots.length <= 10
      ? buildPlotInteractiveGrouped(plots.map(p => ({ plotName: p.name, fieldName: p.field_name })), `${cmd.__answeredByChat === true && what ? `👍 Anotado: ${what}.\n\n` : ''}¿En qué lote?${what && cmd.__answeredByChat !== true ? ` _(${what})_` : ''}\n\nElegilo de la lista o escribime el nombre.`)
      : null;
    return {
      messages: picker ? [] : [`¿En qué lote?\n\n${formatPlotListGrouped(plots)}`],
      ...(picker ? { interactive: picker } : {}),
      suggestionKey: 'default_menu',
      sideEffects: {
        // missing:['plot'] routes the answer through the unified slot processor,
        // which strips correction prefixes ("no, en Sur") and "en"/articles — the
        // legacy path only accepted a bare token and dropped "no, en Sur" (P1-A).
        setPendingActivity: { command: cmd.command, data: { ...cmd }, missing: ['plot'], askPrompt: `¿En qué lote?\n\n${formatPlotListGrouped(plots)}` },
      },
    };
  }

  /**
   * Resolve a pending activity after the user specifies a plot.
   * Called by controllers when user answers the "which plot?" prompt.
   */
  async savePendingActivity(
    userId: UserId,
    pending: PendingActivity,
    plotId: number,
    fieldId: number | null,
    plotName: string | null,
    fieldName: string | null,
  ): Promise<HandlerResponse> {
    const plotLabel = formatPlotLocation(fieldName, plotName);
    const cmd = pending.data;

    const EVENT_TYPE_MAP: Record<string, ActivityType> = {
      log_spraying: 'spraying',
      log_fertilization: 'fertilization',
      log_tillage: 'tillage',
      log_irrigation: 'irrigation',
      sow_crop: 'planting',
      harvest_crop: 'harvest',
      log_tacto: 'tacto',
    };

    if (pending.command === 'sow_crop') {
      const crop = cmd.crop as string;
      if (isPlaceholder(crop)) {
        return { messages: ['🌱 ¿Qué cultivo sembraste? (ej: soja, maíz, trigo, girasol)'] };
      }
      const sowedHa = cmd.hectares != null ? Number(cmd.hectares) : null;
      const pendingGuard = await this.buildSowReplaceGuard(cmd as ParsedCommand, plotId, fieldName, plotName, crop);
      if (pendingGuard) return pendingGuard;
      const { cropRow, closedPrevious } = await this.cropService.startCrop(userId, plotId, crop, cmd.eventDate as Date | string | null, sowedHa);
      const label = formatSeasonLabel(cropRow.season_year, cropRow.season_type);

      await this.repo.saveDomainEvent(userId, {
        plotId,
        plotCropId: cropRow.id,
        eventType: 'planting',
        eventDate: cmd.eventDate as Date | null,
        crop,
      });

      // Acción principal PRIMERO (la siembra), el cierre de campaña previa
      // como nota integrada — antes el cierre iba primero y a veces el usuario
      // solo veía "se cerró la campaña" sin la confirmación de lo que sembró.
      let sowMsg = `🌱 *Siembra registrada*\n*${cap(crop)}* en ${plotLabel}\n📅 Campaña ${label}`;
      if (sowedHa) sowMsg += `\n📐 ${sowedHa.toLocaleString('es-AR')} ha sembradas`;
      if (closedPrevious) sowMsg += `\n📋 _Cerré la campaña anterior de ${closedPrevious.crop}._`;
      return { messages: [sowMsg] };
    }

    if (pending.command === 'harvest_crop') {
      const crop = cmd.crop as string;
      if (isPlaceholder(crop)) {
        return { messages: ['🌾 ¿Qué cultivo cosechaste? (ej: soja, maíz, trigo, girasol)'] };
      }
      const yieldKg = cmd.yieldKg != null ? Number(cmd.yieldKg) : null;
      const yieldNotes = (cmd.yieldNotes as string) || null;
      const harvested = await this.cropService.harvestCrop(plotId, crop, cmd.eventDate as Date | undefined, yieldKg, yieldNotes);

      if (!harvested) {
        const active = await this.cropService.getActive(plotId);
        if (active) {
          return { messages: [`En *${plotLabel}* hay *${active.crop}* sembrado, no ${crop}.\nSi querés cosechar ${active.crop}, escribí:\n🌾 *cosechamos ${active.crop.toLowerCase()} en el lote ${plotName}*`] };
        }
        return { messages: [`No hay cultivo activo en *${plotLabel}* para cosechar.`] };
      }

      await this.repo.saveDomainEvent(userId, {
        plotId,
        plotCropId: harvested.id,
        eventType: 'harvest',
        eventDate: cmd.eventDate as Date | null,
        crop,
      });

      const label = formatSeasonLabel(harvested.season_year, harvested.season_type);
      let msg = `🌾 *Cosecha registrada*\n*${cap(crop)}* en ${plotLabel}\n📅 Campaña ${label}`;
      msg += `\n\n💡 _¿Ya sabés cuánto rindió? Decime "rindió 8.000 kg/ha" o "sacamos 120 tn" — o pasame las cargas por camión (chofer y kilos)._`;
      msg += `\n\n🏁 _La campaña sigue abierta. Cuando termines de cargar, decime *cerrar campaña*._`;
      return { messages: [msg] };
    }

    if (pending.command === 'log_tacto') {
      let pregnantCount = typeof cmd.pregnantCount === 'number' ? cmd.pregnantCount : null;
      let openCount = typeof cmd.openCount === 'number' ? cmd.openCount : null;
      let uncertainCount = typeof cmd.uncertainCount === 'number' ? cmd.uncertainCount : null;
      let totalChecked = typeof cmd.totalChecked === 'number' ? cmd.totalChecked : null;
      if (totalChecked == null && pregnantCount != null) {
        totalChecked = (pregnantCount || 0) + (openCount || 0) + (uncertainCount || 0);
      }
      if (openCount == null && totalChecked != null && pregnantCount != null) {
        openCount = totalChecked - pregnantCount - (uncertainCount || 0);
        if (openCount < 0) openCount = 0;
      }
      const category = typeof cmd.category === 'string' ? cmd.category : null;
      await this.repo.saveDomainEvent(userId, {
        plotId,
        eventType: 'tacto',
        eventDate: cmd.eventDate as Date | null,
        quantity: totalChecked,
        product: category,
        implement: cmd.implement as string | null,
        notes: cmd.notes as string | null,
        pregnantCount,
        openCount,
        uncertainCount,
      });
      const lines: string[] = ['🩺 *Tacto* registrado'];
      lines.push(`📍 ${plotLabel}`);
      if (totalChecked != null) {
        const catLabel = category ? ` ${category}s` : '';
        lines.push(`🐄 ${totalChecked}${catLabel} revisadas`);
      }
      if (pregnantCount != null) lines.push(`✅ Preñadas: *${pregnantCount}*`);
      if (openCount != null && openCount > 0) lines.push(`❌ Vacías: *${openCount}*`);
      if (uncertainCount != null && uncertainCount > 0) lines.push(`❓ Dudosas: *${uncertainCount}*`);
      if (pregnantCount != null && totalChecked != null && totalChecked > 0) {
        const rate = Math.round((pregnantCount / totalChecked) * 100);
        lines.push(`📊 Tasa de preñez: *${rate}%*`);
      }
      if (cmd.implement) lines.push(`👨‍⚕️ Veterinario: ${cmd.implement}`);
      return { messages: [lines.join('\n')] };
    }

    // log_crop_scouting — save scouting with the resolved plot
    if (pending.command === 'log_crop_scouting') {
      const stageCode = cmd.stageCode ? String(cmd.stageCode).toUpperCase() : null;
      const weedSpecies = Array.isArray(cmd.weedSpecies) ? cmd.weedSpecies as string[] : null;
      const activeCropForScouting = await this.cropService.getActive(plotId);

      const { saveCropScouting } = await import('../../services/expenses.js');
      const saved = await saveCropScouting(userId, {
        fieldId: fieldId ?? undefined,
        plotId,
        plotCropId: activeCropForScouting?.id ?? null,
        scoutingDate: cmd.eventDate as string | undefined,
        stageCode,
        weedCoveragePct: cmd.weedCoveragePct as number | undefined,
        weedSpecies,
        pestSpecies: cmd.pestSpecies as string | undefined,
        pestSeverity: cmd.pestSeverity as number | undefined,
        pestAffectedPct: cmd.pestAffectedPct as number | undefined,
        soilMoisture: cmd.soilMoisture as number | undefined,
        emergencePct: cmd.emergencePct as number | undefined,
        plantDensityM2: cmd.plantDensityM2 as number | undefined,
        notes: cmd.notes as string | undefined,
      });

      const lines: string[] = [];
      lines.push(`🔍 *Monitoreo registrado* en *${plotLabel}*`);
      if (saved.stage_code) lines.push(`  📐 Estadio: *${saved.stage_code}*`);
      if (saved.weed_coverage_pct != null) {
        const sp = weedSpecies && weedSpecies.length ? ` (${weedSpecies.join(', ')})` : '';
        lines.push(`  🌿 Malezas: ${saved.weed_coverage_pct}%${sp}`);
      } else if (weedSpecies && weedSpecies.length) {
        lines.push(`  🌿 Malezas: ${weedSpecies.join(', ')}`);
      }
      if (saved.pest_species) {
        const sevLabels = ['', 'ausente', 'leve', 'moderada', 'alta', 'severa'];
        const sevLbl = saved.pest_severity_1_5 ? ` (${sevLabels[saved.pest_severity_1_5]} ${saved.pest_severity_1_5}/5)` : '';
        const aff = saved.pest_affected_pct != null ? `, ${saved.pest_affected_pct}% afectado` : '';
        lines.push(`  🐛 Plaga: ${saved.pest_species}${sevLbl}${aff}`);
      }
      return { messages: [lines.join('\n')] };
    }

    // log_spraying / log_fertilization / log_tillage / log_irrigation
    const eventType = EVENT_TYPE_MAP[pending.command];
    if (!eventType) {
      return { messages: ['No pude procesar esa actividad. Intentá de nuevo.'] };
    }

    const activeCrop = await this.cropService.getActive(plotId);
    const crop = inferCrop(
      cmd.crop as string | null,
      activeCrop,
      cmd.product as string | null,
    );

    await this.repo.saveDomainEvent(userId, {
      plotId,
      plotCropId: activeCrop?.id || null,
      eventType,
      eventDate: cmd.eventDate as Date | null,
      crop,
      product: cmd.product as string | null,
      productType: cmd.productType as string | null,
      quantity: cmd.quantity as number | null,
      unit: cmd.unit as string | null,
      implement: cmd.implement as string | null,
      notes: (cmd.notes as string | null | undefined) ?? null,
    });

    const confirmation = formatActivityConfirmation(eventType, plotLabel, {
      product: cmd.product as string | null,
      productType: cmd.productType as string | null,
      quantity: cmd.quantity as number | null,
      unit: cmd.unit as string | null,
      crop,
      implement: cmd.implement as string | null,
      eventDate: cmd.eventDate as Date | null,
      notes: (cmd.notes as string | null | undefined) ?? null,
    });

    return { messages: [confirmation] };
  }

  /**
   * Save a pending activity at FIELD LEVEL (plot_id = null) — used when the user
   * pivots away from the "¿en qué lote?" prompt without answering, so the record
   * isn't silently lost. Only the location-agnostic activity types
   * (spraying/fertilization/tillage/irrigation) can be saved without a plot;
   * sow/harvest/scouting/tacto genuinely need a plot, so this returns null and
   * the caller falls back to a "dejé pendiente" notice (no silent loss either way).
   */
  async savePendingActivityFieldLevel(
    userId: UserId,
    pending: PendingActivity,
  ): Promise<HandlerResponse | null> {
    const FIELD_LEVEL_TYPES: Record<string, ActivityType> = {
      log_spraying: 'spraying',
      log_fertilization: 'fertilization',
      log_tillage: 'tillage',
      log_irrigation: 'irrigation',
    };
    const eventType = FIELD_LEVEL_TYPES[pending.command];
    if (!eventType) return null; // sow/harvest/scouting/tacto need a plot
    const cmd = pending.data;
    await this.repo.saveDomainEvent(userId, {
      plotId: null,
      plotCropId: null,
      eventType,
      eventDate: cmd.eventDate as Date | null,
      crop: (cmd.crop as string) ?? null,
      product: cmd.product as string | null,
      productType: cmd.productType as string | null,
      quantity: cmd.quantity as number | null,
      unit: cmd.unit as string | null,
      implement: cmd.implement as string | null,
      notes: (cmd.notes as string | null | undefined) ?? null,
    });
    const confirmation = formatActivityConfirmation(eventType, 'sin lote', {
      product: cmd.product as string | null,
      productType: cmd.productType as string | null,
      quantity: cmd.quantity as number | null,
      unit: cmd.unit as string | null,
      crop: (cmd.crop as string) ?? null,
      implement: cmd.implement as string | null,
      eventDate: cmd.eventDate as Date | null,
      notes: (cmd.notes as string | null | undefined) ?? null,
    });
    return { messages: [confirmation] };
  }

  // --- Unified query_scoutings: filter + view dispatcher (same shape as financial_report) ---
  private async handleQueryScoutings(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const { pool } = await import('../../config/db.js');
    const { queryScoutings } = await import('../../services/expenses.js');
    const renderers = await import('./scouting-renderers.js');

    // ── 1. Multi-turn: inherit prior scouting query when agent flags it ──
    if (cmd.inherit) {
      try {
        const { rows } = await pool.query('SELECT last_scouting_query, updated_at FROM conversation_state WHERE user_id = $1', [userId]);
        const prev = rows[0]?.last_scouting_query;
        const { isFreshMultiTurnEntry } = await import('../../middleware/multi-turn-state.js');
        if (prev && typeof prev === 'object' && isFreshMultiTurnEntry(rows[0]?.updated_at)) {
          for (const [k, v] of Object.entries(prev)) if (cmd[k] == null) cmd[k] = v as never;
        }
      } catch { /* non-fatal */ }
    }

    // ── 2. Resolve scope (plot/field) ──
    // "qué malezas aparecieron" (sin nombrar lote) debe buscar en TODOS los
    // lotes, no acotarse al lote del context_stack — el filtro fantasma
    // "— lote Norte" hacía ilegible el empty-state (visto en prod Jul 2026).
    // Mismo patrón que query_plot_history/harvest/active_crop: el fallback de
    // contexto solo corre si el usuario referenció un lote (nombre/pronombre).
    const scAllowCtx = userExplicitlyReferencedPlot(cmd.originalText as string | null);
    const resolved = await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, cmd.plotName as string | null, { allowContextStackFallback: scAllowCtx });

    // ── 3. Date range (similar to financial: analytical queries default to all-history) ──
    const todayISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    const nowAR = new Date();
    const currentMonthStart = `${nowAR.getFullYear()}-${String(nowAR.getMonth() + 1).padStart(2, '0')}-01`;
    const currentMonthLastDay = new Date(nowAR.getFullYear(), nowAR.getMonth() + 1, 0).toISOString().slice(0, 10);
    let desde = (cmd.desde as string) || null;
    let hasta = (cmd.hasta as string) || null;
    let rangeLabel = '';
    let isAll = false;

    // Heuristic: when the agent sends EXACTLY current-month boundaries AND no explicit cmd.period,
    // it's almost certainly defaulting (not user-explicit). With narrowing filters present, widening
    // to all-history avoids silently dropping data from other months (e.g. "estados V" should include
    // V2 from April, not just May).
    const hasNarrowingFilter = !!(cmd.stagePrefix || cmd.stageCode || cmd.pestSpeciesQuery
      || (cmd.weedSpeciesAny as string[] | undefined)?.length
      || cmd.hasPest != null || cmd.hasWeeds != null
      || cmd.weedMinPct != null || cmd.weedMaxPct != null
      || cmd.emergenceMinPct != null || cmd.emergenceMaxPct != null
      || cmd.densityMin != null || cmd.densityMax != null
      || cmd.soilMoistureMin != null || cmd.soilMoistureMax != null
      || cmd.pestSeverityMin != null);
    const agentDefaultedToCurrentMonth = desde === currentMonthStart
      && (hasta === todayISO || hasta === currentMonthLastDay)
      && !cmd.period;
    if (hasNarrowingFilter && agentDefaultedToCurrentMonth) {
      desde = null;
      hasta = null;
    }

    if (cmd.period === 'all' || (!desde && !hasta)) {
      desde = '2000-01-01';
      hasta = todayISO;
      isAll = true;
      rangeLabel = 'Todo el historial';
    } else if (cmd.period === 'month' && !desde && !hasta) {
      desde = currentMonthStart;
      hasta = todayISO;
      rangeLabel = nowAR.toLocaleDateString('es-AR', { month: 'long', year: 'numeric' });
    } else {
      rangeLabel = `${desde || '...'} — ${hasta || todayISO}`;
    }
    if (desde && hasta && desde > hasta) {
      return { messages: [`Rango inválido: ${desde} es posterior a ${hasta}.`] };
    }

    // ── 4. Build filters ──
    const aggregateMetric = (cmd.aggregateMetric as string) || null;
    // Default sort: when picking max/min/rank, sort by the chosen metric
    const sortBy = (cmd.sort_by as string) || (cmd.view === 'max' || cmd.view === 'min' || cmd.view === 'rank' ? (aggregateMetric || 'date') : 'date');
    const sortDescDefault = cmd.view === 'min' ? false : true;
    const sortDesc = cmd.sort_desc != null ? !!cmd.sort_desc : sortDescDefault;

    const queryOpts = {
      userId: Number(userId),
      plotId: resolved.plotId ?? null,
      fieldId: resolved.fieldId ?? null,
      dateFrom: desde,
      dateTo: hasta,
      stageCode: (cmd.stageCode as string) ?? null,
      stagePrefix: (cmd.stagePrefix as string) ?? null,
      pestSpecies: (cmd.pestSpeciesQuery as string) ?? null,
      pestSeverityMin: (cmd.pestSeverityMin as number) ?? (cmd.minSeverity as number) ?? null,
      hasPest: cmd.hasPest as boolean | null | undefined,
      weedSpeciesAny: (cmd.weedSpeciesAny as string[]) ?? null,
      weedMinPct: (cmd.weedMinPct as number) ?? null,
      weedMaxPct: (cmd.weedMaxPct as number) ?? null,
      hasWeeds: cmd.hasWeeds as boolean | null | undefined,
      emergenceMinPct: (cmd.emergenceMinPct as number) ?? null,
      emergenceMaxPct: (cmd.emergenceMaxPct as number) ?? null,
      densityMin: (cmd.densityMin as number) ?? null,
      densityMax: (cmd.densityMax as number) ?? null,
      soilMoistureMin: (cmd.soilMoistureMin as number) ?? null,
      soilMoistureMax: (cmd.soilMoistureMax as number) ?? null,
      sortBy,
      sortDesc,
      limit: 100,
    };

    // ── 5. Determine view ──
    const view = (cmd.view as string)
      || (cmd.comparePlot || cmd.compareField ? 'compare'
        : aggregateMetric ? 'rank'
        : 'detail');

    // ── 6. Fetch ──
    const rows = await queryScoutings(queryOpts);

    // ── 7. Persist last query for multi-turn inheritance ──
    void this.saveScoutingQuery(userId, cmd).catch(() => {});

    const scopeBits: string[] = [];
    if (resolved.plotName) scopeBits.push(`lote ${resolved.plotName}`);
    else if (resolved.fieldName) scopeBits.push(`campo ${resolved.fieldName}`);
    if (cmd.pestSpeciesQuery) scopeBits.push(cmd.pestSpeciesQuery as string);
    if (Array.isArray(cmd.weedSpeciesAny) && (cmd.weedSpeciesAny as string[]).length > 0) scopeBits.push((cmd.weedSpeciesAny as string[]).join('/'));
    if (cmd.stageCode) scopeBits.push(cmd.stageCode as string);
    else if (cmd.stagePrefix) scopeBits.push(`estados ${cmd.stagePrefix as string}`);
    if (cmd.hasPest === true) scopeBits.push('con plagas');
    // Collapse to "=N%" when min==max, OR when min is at the hard ceiling (100% can't be exceeded)
    const isExactWeedPct =
      (cmd.weedMinPct != null && cmd.weedMaxPct != null && cmd.weedMinPct === cmd.weedMaxPct)
      || (cmd.weedMinPct != null && cmd.weedMaxPct == null && Number(cmd.weedMinPct) >= 100)
      || (cmd.weedMaxPct != null && cmd.weedMinPct == null && Number(cmd.weedMaxPct) <= 0);
    if (isExactWeedPct) {
      const v = cmd.weedMinPct != null ? cmd.weedMinPct : cmd.weedMaxPct;
      scopeBits.push(`=${v}% malezas`);
    } else {
      if (cmd.weedMinPct != null) scopeBits.push(`>${cmd.weedMinPct}% malezas`);
      if (cmd.weedMaxPct != null) scopeBits.push(`<${cmd.weedMaxPct}% malezas`);
    }
    if (cmd.emergenceMinPct != null) scopeBits.push(`emerg ≥${cmd.emergenceMinPct}%`);
    if (cmd.emergenceMaxPct != null) scopeBits.push(`emerg ≤${cmd.emergenceMaxPct}%`);
    if (cmd.soilMoistureMax != null) scopeBits.push(`hum ≤${cmd.soilMoistureMax}/5`);
    if (cmd.soilMoistureMin != null) scopeBits.push(`hum ≥${cmd.soilMoistureMin}/5`);
    const scope = scopeBits.length > 0 ? ` — ${scopeBits.join(', ')}` : '';

    const ctx: ScoutingRenderCtx = {
      rangeLabel: isAll ? 'Todo el historial' : rangeLabel,
      scope,
      isAll,
      filters: {
        plotName: resolved.plotName,
        fieldName: resolved.fieldName,
        aggregateMetric,
        sortBy,
        sortDesc,
        weedSpeciesAny: cmd.weedSpeciesAny as string[] | null,
        pestSpecies: cmd.pestSpeciesQuery as string | null,
        stageCode: cmd.stageCode as string | null,
        stagePrefix: cmd.stagePrefix as string | null,
        hasPest: cmd.hasPest as boolean | null | undefined ?? null,
        hasWeeds: cmd.hasWeeds as boolean | null | undefined ?? null,
      },
    };

    // ── 8. Dispatch ──
    if (view === 'compare') {
      const optsB = { ...queryOpts };
      if (cmd.comparePlot) {
        const rB = await this.plotDiscovery.resolveFromNames(userId, null, cmd.comparePlot as string);
        optsB.plotId = rB.plotId ?? null;
        optsB.fieldId = rB.fieldId ?? null;
      } else if (cmd.compareField) {
        const rB = await this.plotDiscovery.resolveFromNames(userId, cmd.compareField as string, null);
        optsB.fieldId = rB.fieldId ?? null;
        optsB.plotId = null;
      }
      const rowsB = await queryScoutings(optsB);
      const labelA = resolved.plotName || resolved.fieldName || 'A';
      const labelB = (cmd.comparePlot as string) || (cmd.compareField as string) || 'B';
      return renderers.renderScoutingCompare(rows as ScoutingRow[], rowsB as ScoutingRow[], labelA, labelB);
    }

    // Empty: fetch available species/stages for a proactive hint
    if (rows.length === 0) {
      const hintsRes = await queryScoutings({ userId: Number(userId), dateFrom: '2000-01-01', dateTo: todayISO, limit: 100 });
      const weeds = new Set<string>();
      const pests = new Set<string>();
      const stages = new Set<string>();
      for (const r of hintsRes) {
        for (const w of (r.weed_species || [])) weeds.add(w);
        if (r.pest_species) pests.add(r.pest_species);
        if (r.stage_code) stages.add(r.stage_code);
      }
      // Sin monitoreos con medidas, lo que SÍ se anotó de sanidad a ojo cuenta
      // como respuesta: "vi bastante isoca en el norte" y, al minuto, "cómo
      // viene la sanidad del norte" decía que no había nada.
      const seen = await pool.query(
        `SELECT o.observation_text, o.created_at, p.name AS plot_name
           FROM agro_observations o LEFT JOIN plots p ON p.id = o.plot_id
          WHERE o.user_id = $1
            AND ($2::int IS NULL OR o.plot_id = $2)
            AND ($3::int IS NULL OR o.field_id = $3 OR p.field_id = $3)
            AND o.category ~* '(sanid|plaga|malez|enferm)'
          ORDER BY o.created_at DESC LIMIT 5`,
        [userId, resolved.plotId ?? null, resolved.plotId ? null : (resolved.fieldId ?? null)],
      ).catch(() => ({ rows: [] as Array<{ observation_text: string; created_at: Date; plot_name: string | null }> }));
      if (seen.rows.length > 0) {
        const lines = seen.rows.map((o: { observation_text: string; created_at: Date; plot_name: string | null }) =>
          `• ${formatDateAR(o.created_at)} — ${String(o.observation_text).slice(0, 140)}${o.plot_name && !resolved.plotId ? ` _(${o.plot_name})_` : ''}`);
        return {
          messages: [`🔍 *Sanidad${ctx.scope}*: no tengo monitoreos con medidas, pero sí estas observaciones:\n\n${lines.join('\n')}\n\n_Para seguirla con números: "soja V3 con 15% de isoca en el lote Norte"._`],
          suggestionKey: 'report_shown',
        };
      }
      return renderers.renderEmpty(ctx, { weeds: [...weeds], pests: [...pests], stages: [...stages] });
    }

    switch (view) {
      case 'last': return renderers.renderScoutingLast(rows as ScoutingRow[], ctx, (cmd.top_n as number) || 1);
      case 'aggregate': return renderers.renderScoutingAggregate(rows as ScoutingRow[], ctx);
      case 'max': return renderers.renderScoutingExtreme(rows as ScoutingRow[], ctx, 'max');
      case 'min': return renderers.renderScoutingExtreme(rows as ScoutingRow[], ctx, 'min');
      case 'avg': return renderers.renderScoutingAvg(rows as ScoutingRow[], ctx);
      case 'rank': return renderers.renderScoutingRank(rows as ScoutingRow[], ctx, (cmd.top_n as number) || 5);
      case 'top_locations': return renderers.renderScoutingTopLocations(rows as ScoutingRow[], ctx, (cmd.group_by as 'plot' | 'field') === 'field' ? 'field' : 'plot');
      case 'detail':
      default: return renderers.renderScoutingDetail(rows as ScoutingRow[], ctx);
    }
  }

  // --- Unified query_plot_history (activities) dispatcher ---
  private async handleQueryActivities(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const { pool } = await import('../../config/db.js');
    const { queryActivities } = await import('../../services/expenses.js');
    const renderers = await import('./activity-renderers.js');

    // ── 1. Multi-turn inherit (exclude transient flags) ──
    const TRANSIENT_KEYS = new Set(['view', 'top_n', 'compareCrop', 'comparePlot', 'compareField', 'compareActivityType']);
    if (cmd.inherit) {
      try {
        const { rows } = await pool.query('SELECT last_activity_query, updated_at FROM conversation_state WHERE user_id = $1', [userId]);
        const prev = rows[0]?.last_activity_query;
        const { isFreshMultiTurnEntry } = await import('../../middleware/multi-turn-state.js');
        if (prev && typeof prev === 'object' && isFreshMultiTurnEntry(rows[0]?.updated_at)) {
          for (const [k, v] of Object.entries(prev)) {
            if (TRANSIENT_KEYS.has(k)) continue;
            if (cmd[k] == null) cmd[k] = v as never;
          }
        }
      } catch { /* non-fatal */ }
    }

    // ── 2. Resolve scope ──
    // "dónde sembré maíz?" / "última fumigación" (sin nombrar lote) deben
    // BUSCAR EN TODOS los lotes, no acotarse silenciosamente al lote del
    // context_stack (el último tocado) — si el maíz está en otro lote, scopear
    // al contexto devuelve "no hay actividades" falso. Solo usamos el fallback
    // de contexto cuando el usuario referenció un lote (nombre o pronombre).
    // Los follow-ups multi-turno ya heredan plotName arriba (cmd.inherit), así
    // que la continuidad de "y las fumigaciones?" no se rompe.
    const qaAllowCtx = userExplicitlyReferencedPlot(cmd.originalText as string | null);
    const resolved = await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, cmd.plotName as string | null, { allowContextStackFallback: qaAllowCtx });

    // ── 3. Date range (analytical → all-history default) ──
    const todayISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    const nowAR = new Date();
    const currentMonthStart = `${nowAR.getFullYear()}-${String(nowAR.getMonth() + 1).padStart(2, '0')}-01`;
    let desde = (cmd.desde as string) || null;
    let hasta = (cmd.hasta as string) || null;
    let rangeLabel = '';
    let isAll = false;

    // Heuristic: agent default to current-month with narrowing filter → widen
    const hasNarrowing = !!(cmd.activityTypes || cmd.crop || cmd.productSearch || cmd.activityFilter
      || cmd.quantityMin != null || cmd.quantityMax != null);
    const agentDefaultedMonth = desde === currentMonthStart && (hasta === todayISO) && !cmd.period;
    if (hasNarrowing && agentDefaultedMonth) { desde = null; hasta = null; }

    if (cmd.period === 'all' || (!desde && !hasta)) {
      desde = '2000-01-01'; hasta = todayISO; isAll = true; rangeLabel = 'Todo el historial';
    } else {
      rangeLabel = `${desde || '...'} — ${hasta || todayISO}`;
    }
    if (desde && hasta && desde > hasta) {
      return { messages: [`Rango inválido: ${desde} es posterior a ${hasta}.`] };
    }

    // Map legacy activityFilter → activityTypes
    const legacyMap: Record<string, string> = {
      'log_spraying': 'spraying', 'log_fertilization': 'fertilization',
      'sow_crop': 'planting', 'harvest_crop': 'harvest',
      'log_tillage': 'tillage', 'log_irrigation': 'irrigation',
      'spraying': 'spraying', 'fertilization': 'fertilization', 'planting': 'planting',
      'harvest': 'harvest', 'tillage': 'tillage', 'irrigation': 'irrigation',
    };
    let activityTypes = (cmd.activityTypes as string[]) || null;
    if (!activityTypes && cmd.activityFilter) {
      const legacy = legacyMap[cmd.activityFilter as string];
      if (legacy) activityTypes = [legacy];
    }

    const sortBy = (cmd.sort_by as 'date' | 'quantity' | 'type') || 'date';
    const sortDesc = cmd.sort_desc != null ? !!cmd.sort_desc : true;

    // ── 4. Query ──
    const rows = await queryActivities({
      userId: Number(userId),
      plotId: resolved.plotId ?? null,
      fieldId: resolved.fieldId ?? null,
      crop: (cmd.crop as string) ?? null,
      activityTypes,
      productSearch: (cmd.productSearch as string) ?? null,
      desde, hasta,
      quantityMin: (cmd.quantityMin as number) ?? null,
      quantityMax: (cmd.quantityMax as number) ?? null,
      sortBy, sortDesc, limit: 200,
    });

    // ── 5. Persist for multi-turn ──
    void this.saveActivityQuery(userId, cmd).catch(() => {});

    // ── 6. Scope label ──
    const scopeBits: string[] = [];
    if (resolved.plotName) scopeBits.push(`lote ${resolved.plotName}`);
    else if (resolved.fieldName) scopeBits.push(`campo ${resolved.fieldName}`);
    if (cmd.crop) scopeBits.push(String(cmd.crop));
    if (activityTypes && activityTypes.length > 0) {
      const labels: Record<string, string> = { planting:'siembras', spraying:'fumigaciones', fertilization:'fertilizaciones', harvest:'cosechas', tillage:'labranza', irrigation:'riegos' };
      scopeBits.push(activityTypes.map(t => labels[t] || t).join('/'));
    }
    if (cmd.productSearch) scopeBits.push(String(cmd.productSearch));
    if (cmd.quantityMin != null) scopeBits.push(`>${cmd.quantityMin}`);
    if (cmd.quantityMax != null) scopeBits.push(`<${cmd.quantityMax}`);
    const scope = scopeBits.length > 0 ? ` — ${scopeBits.join(', ')}` : '';

    const ctx: import('./activity-renderers.js').ActivityRenderCtx = {
      scope, rangeLabel: isAll ? 'Todo el historial' : rangeLabel, isAll,
      filters: {
        plotName: resolved.plotName,
        fieldName: resolved.fieldName,
        crop: cmd.crop as string | null,
        activityTypes,
        productSearch: cmd.productSearch as string | null,
        aggregateMetric: cmd.aggregateMetric as string | null,
        groupBy: cmd.group_by as string | null,
        sortDesc,
      },
    };

    // ── 7. Determine view ──
    const view = (cmd.view as string)
      || (cmd.compareCrop || cmd.comparePlot || cmd.compareField || cmd.compareActivityType ? 'compare'
        : cmd.group_by ? 'top_locations'
        : cmd.isUltimaVez ? 'last'
        : 'detail');

    // ── 8. Compare ──
    if (view === 'compare') {
      const optsB: Parameters<typeof queryActivities>[0] = {
        userId: Number(userId),
        plotId: null, fieldId: null,
        crop: (cmd.compareCrop as string) ?? (cmd.crop as string) ?? null,
        activityTypes: cmd.compareActivityType ? [cmd.compareActivityType as string] : activityTypes,
        desde, hasta, sortBy, sortDesc, limit: 200,
      };
      if (cmd.comparePlot) {
        const rB = await this.plotDiscovery.resolveFromNames(userId, null, cmd.comparePlot as string);
        optsB.plotId = rB.plotId ?? null;
        optsB.fieldId = rB.fieldId ?? null;
      } else if (cmd.compareField) {
        const rB = await this.plotDiscovery.resolveFromNames(userId, cmd.compareField as string, null);
        optsB.fieldId = rB.fieldId ?? null;
      }
      const rowsB = await queryActivities(optsB);
      const labelA = (cmd.crop as string) || (resolved.plotName as string) || (resolved.fieldName as string) || (activityTypes?.[0] as string) || 'A';
      const labelB = (cmd.compareCrop as string) || (cmd.comparePlot as string) || (cmd.compareField as string) || (cmd.compareActivityType as string) || 'B';
      return renderers.renderActivityCompare(rows as import('./activity-renderers.js').ActivityRow[], rowsB as import('./activity-renderers.js').ActivityRow[], labelA, labelB);
    }

    // ── 9. Empty + proactive hint ──
    if (rows.length === 0) {
      const allRows = await queryActivities({ userId: Number(userId), sortDesc: true, limit: 200 });
      const types = new Set<string>(); const crops = new Set<string>(); const plots = new Set<string>(); const products = new Set<string>();
      for (const r of allRows) { types.add(r.event_type); if (r.crop) crops.add(r.crop); if (r.plot_name) plots.add(r.plot_name); if (r.product) products.add(r.product); }
      return renderers.renderEmpty(ctx, { types: [...types], crops: [...crops], plots: [...plots], products: [...products] });
    }

    // ── 10. Dispatch ──
    // Helper: when scope is harvest-only, also sum kg from harvest_loads (the per-truck table)
    // so "cuántos kg de soja coseché" returns the volume even if the agent picked activity_stats.
    const augmentWithHarvestLoads = async (resp: HandlerResponse): Promise<HandlerResponse> => {
      const isHarvestScope = activityTypes && activityTypes.length === 1 && activityTypes[0] === 'harvest';
      if (!isHarvestScope) return resp;
      try {
        const eventIds = (rows as Array<{ id: number; event_type: string }>)
          .filter(r => r.event_type === 'harvest')
          .map(r => r.id);
        if (eventIds.length === 0) return resp;
        const loadRows = await pool.query(
          `SELECT COALESCE(SUM(COALESCE(net_weight_kg, weight_kg)), 0)::numeric AS total_kg, COUNT(*) AS loads
           FROM harvest_loads WHERE domain_event_id = ANY($1::int[])`,
          [eventIds],
        );
        const totalKg = Number(loadRows.rows[0]?.total_kg || 0);
        const nLoads = Number(loadRows.rows[0]?.loads || 0);
        if (totalKg <= 0) return resp;
        const tn = (totalKg / 1000).toLocaleString('es-AR', { maximumFractionDigits: 2 });
        const kgFmt = Math.round(totalKg).toLocaleString('es-AR');
        const extra = `\n\n🌾 *Total cosechado*: ${kgFmt} kg (≈ ${tn} tn) — ${nLoads} carga${nLoads === 1 ? '' : 's'}`;
        const messages = [...(resp.messages || [])];
        if (messages.length > 0) messages[messages.length - 1] = String(messages[messages.length - 1]) + extra;
        else messages.push(extra.trimStart());
        return { ...resp, messages };
      } catch {
        return resp;
      }
    };
    switch (view) {
      case 'aggregate': return augmentWithHarvestLoads(renderers.renderActivityAggregate(rows as import('./activity-renderers.js').ActivityRow[], ctx));
      case 'max': return renderers.renderActivityExtreme(rows as import('./activity-renderers.js').ActivityRow[], ctx, 'max');
      case 'min': return renderers.renderActivityExtreme(rows as import('./activity-renderers.js').ActivityRow[], ctx, 'min');
      case 'avg': return renderers.renderActivityAvg(rows as import('./activity-renderers.js').ActivityRow[], ctx);
      case 'rank': return renderers.renderActivityRank(rows as import('./activity-renderers.js').ActivityRow[], ctx, (cmd.top_n as number) || 5);
      case 'top_locations': return renderers.renderActivityTopLocations(rows as import('./activity-renderers.js').ActivityRow[], ctx);
      case 'last': return renderers.renderActivityLast(rows as import('./activity-renderers.js').ActivityRow[], ctx, (cmd.top_n as number) || (cmd.isUltimaVez ? 1 : 10));
      case 'timeline': return renderers.renderActivityTimeline(rows as import('./activity-renderers.js').ActivityRow[], ctx);
      case 'detail':
      default: return renderers.renderActivityDetail(rows as import('./activity-renderers.js').ActivityRow[], ctx);
    }
  }

  // --- Unified rainfall_report dispatcher ---
  private async handleQueryRainfall(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const { pool } = await import('../../config/db.js');
    const { queryRainfall } = await import('../../services/expenses.js');
    const renderers = await import('./rainfall-renderers.js');

    // ── 1. Inherit ──
    const TRANSIENT_KEYS = new Set(['view', 'top_n', 'compareField', 'comparePlot', 'compare_desde', 'compare_hasta']);
    if (cmd.inherit) {
      try {
        const { rows } = await pool.query('SELECT last_rainfall_query, updated_at FROM conversation_state WHERE user_id = $1', [userId]);
        const prev = rows[0]?.last_rainfall_query;
        const { isFreshMultiTurnEntry } = await import('../../middleware/multi-turn-state.js');
        if (prev && typeof prev === 'object' && isFreshMultiTurnEntry(rows[0]?.updated_at)) {
          for (const [k, v] of Object.entries(prev)) {
            if (TRANSIENT_KEYS.has(k)) continue;
            if (cmd[k] == null) cmd[k] = v as never;
          }
        }
      } catch { /* non-fatal */ }
    }

    // ── 2. Resolve scope ──
    // Una consulta no hereda filtros de la conversación: el alcance es SOLO lo
    // que el usuario nombró. Sin nombre, `resolveFromNames` caía al último lote
    // del contexto y "cuánto llovió esta semana" respondía "No hay lluvias —
    // lote Norte" (prod 5 dic 2026). Además la lluvia se guarda por CAMPO: un
    // lote nombrado solo dice de qué campo es; no se filtra por lote.
    const named = (cmd.fieldName as string | null) || (cmd.plotName as string | null);
    const found = named
      ? await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, cmd.plotName as string | null, { allowContextStackFallback: false })
      : null;
    if (!named) console.log('[INTERCEPT] rainfall query: sin campo nombrado → todos los campos (no hereda el contexto)');
    const resolved = {
      fieldId: found?.fieldId ?? null, fieldName: found?.fieldName ?? null,
      plotId: null as number | null, plotName: null as string | null,
    };

    // ── 3. Date range ──
    const todayISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    const nowAR = new Date();
    let desde = (cmd.desde as string) || null;
    let hasta = (cmd.hasta as string) || null;
    let rangeLabel = '';
    let isAll = false;
    const period = cmd.period as string | undefined;

    // Rango vía query-period.ts (fuente única). Antes esto era una copia local
    // que había divergido de la de financial: `week` era una ventana rodante de
    // 7 días y `last_week` hacía "hoy - 14" — o sea DOS semanas, incluida la
    // actual. Ahora son semana y mes calendario, igual que en el resto.
    // Precedencia preservada: all > days > period.
    const pr = period === 'all'
      ? resolvePeriodRange('all')
      : (cmd.days != null ? resolveDaysRange(Number(cmd.days)) : resolvePeriodRange(period));
    if (pr) {
      desde = pr.desde; hasta = pr.hasta; rangeLabel = pr.label; isAll = pr.isAll;
    } else if (!desde && !hasta) {
      // Default: all-history for analytical queries (no narrowing → don't default to current month)
      desde = '2000-01-01'; hasta = todayISO; isAll = true; rangeLabel = 'Todo el historial';
    } else {
      rangeLabel = `${desde || '...'} — ${hasta || todayISO}`;
    }
    if (desde && hasta && desde > hasta) {
      return { messages: [`Rango inválido: ${desde} es posterior a ${hasta}.`] };
    }

    const sortBy = (cmd.sort_by as 'date' | 'mm') || 'date';
    const sortDesc = cmd.sort_desc != null ? !!cmd.sort_desc : true;

    // ── 4. Query ──
    const rows = await queryRainfall({
      userId: Number(userId),
      fieldId: resolved.fieldId ?? null,
      plotId: resolved.plotId ?? null,
      desde, hasta,
      mmMin: (cmd.mmMin as number) ?? null,
      mmMax: (cmd.mmMax as number) ?? null,
      sortBy, sortDesc, limit: 365,
    });

    void this.saveRainfallQuery(userId, cmd).catch(() => {});

    // ── 5. Scope label ──
    const scopeBits: string[] = [];
    if (resolved.plotName) scopeBits.push(`lote ${resolved.plotName}`);
    else if (resolved.fieldName) scopeBits.push(`campo ${resolved.fieldName}`);
    if (cmd.mmMin != null) scopeBits.push(`>${cmd.mmMin}mm`);
    if (cmd.mmMax != null) scopeBits.push(`<${cmd.mmMax}mm`);
    const scope = scopeBits.length > 0 ? ` — ${scopeBits.join(', ')}` : '';

    const ctx: import('./rainfall-renderers.js').RainfallRenderCtx = {
      scope, rangeLabel: isAll ? 'Todo el historial' : rangeLabel, isAll,
      filters: {
        fieldName: resolved.fieldName,
        plotName: resolved.plotName,
        mmMin: cmd.mmMin as number | null,
        mmMax: cmd.mmMax as number | null,
        aggregateMetric: cmd.aggregateMetric as string | null,
        groupBy: cmd.group_by as string | null,
        sortDesc,
      },
    };

    const view = (cmd.view as string)
      || (cmd.compareField || cmd.comparePlot || cmd.compare_desde ? 'compare'
        : cmd.group_by ? 'top_locations'
        : 'detail');

    // ── 6. Compare ──
    if (view === 'compare') {
      let rowsB = rows;
      let labelA = (resolved.fieldName as string) || (resolved.plotName as string) || 'A';
      let labelB = 'B';
      if (cmd.compareField) {
        const rB = await this.plotDiscovery.resolveFromNames(userId, cmd.compareField as string, null);
        rowsB = await queryRainfall({ userId: Number(userId), fieldId: rB.fieldId ?? null, desde, hasta, sortBy, sortDesc, limit: 365 });
        labelB = cmd.compareField as string;
      } else if (cmd.comparePlot) {
        const rB = await this.plotDiscovery.resolveFromNames(userId, null, cmd.comparePlot as string);
        rowsB = await queryRainfall({ userId: Number(userId), plotId: rB.plotId ?? null, desde, hasta, sortBy, sortDesc, limit: 365 });
        labelB = cmd.comparePlot as string;
      } else if (cmd.compare_desde || cmd.compare_hasta) {
        rowsB = await queryRainfall({
          userId: Number(userId),
          fieldId: resolved.fieldId ?? null,
          plotId: resolved.plotId ?? null,
          desde: (cmd.compare_desde as string) ?? null,
          hasta: (cmd.compare_hasta as string) ?? null,
          sortBy, sortDesc, limit: 365,
        });
        labelA = rangeLabel;
        labelB = `${cmd.compare_desde || '...'} — ${cmd.compare_hasta || '...'}`;
      }
      return renderers.renderRainfallCompare(rows as import('./rainfall-renderers.js').RainfallRow[], rowsB as import('./rainfall-renderers.js').RainfallRow[], labelA, labelB);
    }

    // ── 7. Empty ──
    if (rows.length === 0) {
      const all = await queryRainfall({ userId: Number(userId), limit: 365 });
      const fields = new Set<string>(); const plots = new Set<string>();
      for (const r of all) { if (r.field_name) fields.add(r.field_name); if (r.plot_name) plots.add(r.plot_name); }
      return renderers.renderEmpty(ctx, { fields: [...fields], plots: [...plots] });
    }

    // ── 8. Dispatch ──
    switch (view) {
      case 'aggregate': return renderers.renderRainfallAggregate(rows as import('./rainfall-renderers.js').RainfallRow[], ctx);
      case 'max': return renderers.renderRainfallExtreme(rows as import('./rainfall-renderers.js').RainfallRow[], ctx, 'max');
      case 'min': return renderers.renderRainfallExtreme(rows as import('./rainfall-renderers.js').RainfallRow[], ctx, 'min');
      case 'avg': return renderers.renderRainfallAvg(rows as import('./rainfall-renderers.js').RainfallRow[], ctx);
      case 'rank': return renderers.renderRainfallRank(rows as import('./rainfall-renderers.js').RainfallRow[], ctx, (cmd.top_n as number) || 5);
      case 'top_locations': return renderers.renderRainfallTopLocations(rows as import('./rainfall-renderers.js').RainfallRow[], ctx);
      case 'last': return renderers.renderRainfallLast(rows as import('./rainfall-renderers.js').RainfallRow[], ctx, (cmd.top_n as number) || 1);
      case 'monthly': return renderers.renderRainfallMonthly(rows as import('./rainfall-renderers.js').RainfallRow[], ctx);
      case 'detail':
      default: return renderers.renderRainfallDetail(rows as import('./rainfall-renderers.js').RainfallRow[], ctx);
    }
  }

  private async saveRainfallQuery(userId: UserId, cmd: ParsedCommand): Promise<void> {
    const { pool } = await import('../../config/db.js');
    const KEEP = ['fieldName', 'plotName', 'period', 'desde', 'hasta', 'days', 'mmMin', 'mmMax',
      'view', 'aggregateMetric', 'sort_by', 'sort_desc', 'top_n', 'group_by'];
    const persistable: Record<string, unknown> = {};
    for (const k of KEEP) if (cmd[k] !== undefined && cmd[k] !== null) persistable[k] = cmd[k];
    await pool.query(
      `INSERT INTO conversation_state (user_id, last_rainfall_query, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET last_rainfall_query = $2::jsonb, updated_at = NOW()`,
      [userId, JSON.stringify(persistable)],
    );
  }

  private async saveActivityQuery(userId: UserId, cmd: ParsedCommand): Promise<void> {
    const { pool } = await import('../../config/db.js');
    const KEEP = ['fieldName', 'plotName', 'crop', 'period', 'desde', 'hasta',
      'activityTypes', 'activityFilter', 'productSearch',
      'quantityMin', 'quantityMax', 'isUltimaVez',
      'view', 'aggregateMetric', 'sort_by', 'sort_desc', 'top_n', 'group_by'];
    const persistable: Record<string, unknown> = {};
    for (const k of KEEP) if (cmd[k] !== undefined && cmd[k] !== null) persistable[k] = cmd[k];
    await pool.query(
      `INSERT INTO conversation_state (user_id, last_activity_query, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET last_activity_query = $2::jsonb, updated_at = NOW()`,
      [userId, JSON.stringify(persistable)],
    );
  }

  private async saveScoutingQuery(userId: UserId, cmd: ParsedCommand): Promise<void> {
    const { pool } = await import('../../config/db.js');
    const KEEP = ['fieldName', 'plotName', 'period', 'desde', 'hasta', 'stageCode', 'stagePrefix',
      'pestSpeciesQuery', 'pestSeverityMin', 'hasPest', 'weedSpeciesAny', 'weedMinPct', 'weedMaxPct', 'hasWeeds',
      'emergenceMinPct', 'emergenceMaxPct', 'densityMin', 'densityMax', 'soilMoistureMin', 'soilMoistureMax',
      'view', 'aggregateMetric', 'sort_by', 'sort_desc', 'top_n', 'group_by'];
    const persistable: Record<string, unknown> = {};
    for (const k of KEEP) if (cmd[k] !== undefined && cmd[k] !== null) persistable[k] = cmd[k];
    await pool.query(
      `INSERT INTO conversation_state (user_id, last_scouting_query, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET last_scouting_query = $2::jsonb, updated_at = NOW()`,
      [userId, JSON.stringify(persistable)],
    );
  }

  // --- Unified query_harvest_loads: filter + view dispatcher ---
  private async handleQueryHarvestLoads(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const { pool } = await import('../../config/db.js');
    const renderers = await import('./harvest-renderers.js');

    // ── 1. Multi-turn inherit ──
    if (cmd.inherit) {
      try {
        const { rows } = await pool.query('SELECT last_harvest_query FROM conversation_state WHERE user_id = $1', [userId]);
        const prev = rows[0]?.last_harvest_query;
        if (prev && typeof prev === 'object') {
          for (const [k, v] of Object.entries(prev)) if (cmd[k] == null) cmd[k] = v as never;
        }
      } catch { /* non-fatal */ }
    }

    // ── 2. Resolve scope ──
    let plotId: number | null = null;
    let fieldId: number | null = null;
    let plotName: string | null = null;
    let fieldName: string | null = null;
    // "cuánto entregué a Cargill" es una pregunta por ACOPIO (o chofer/patente),
    // no por lote: si el lote no está en el texto vino del contexto de la
    // conversación (el agente lo hereda y el validador lo conserva en mensajes
    // cortos) y acotaría la respuesta a un solo lote sin que el usuario lo
    // note (QA siembra/cosecha 9 sep 2026, "cosas a mejorar" #3).
    if ((cmd.plotName || cmd.fieldName) && (cmd.destinatario || cmd.driverName || cmd.truckPlate)) {
      const { normalizeEntityName } = await import('../../utils/entity-matcher.js');
      const normText = normalizeEntityName(String(cmd.originalText ?? ''));
      const named = [cmd.plotName, cmd.fieldName]
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        .some(n => normText.includes(normalizeEntityName(n)));
      if (!named && !userExplicitlyReferencedPlot(cmd.originalText as string | null)) {
        console.log(`[INTERCEPT] query_harvest_loads: lote/campo del contexto descartado (pregunta por acopio/chofer): plot=${cmd.plotName ?? ''} field=${cmd.fieldName ?? ''}`);
        cmd.plotName = null;
        cmd.fieldName = null;
      }
    }
    if (cmd.plotName || cmd.fieldName) {
      const resolved = await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, cmd.plotName as string | null);
      plotId = resolved.plotId ?? null;
      fieldId = resolved.fieldId ?? null;
      plotName = resolved.plotName;
      fieldName = resolved.fieldName;
    }

    // ── 3. Date range (analytical default → all-history) ──
    const todayISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    const nowAR = new Date();
    const currentMonthStart = `${nowAR.getFullYear()}-${String(nowAR.getMonth() + 1).padStart(2, '0')}-01`;
    const currentMonthLastDay = new Date(nowAR.getFullYear(), nowAR.getMonth() + 1, 0).toISOString().slice(0, 10);
    let desde = (cmd.desde as string) || null;
    let hasta = (cmd.hasta as string) || null;
    let rangeLabel = '';
    let isAll = false;

    // Heuristic: if agent set EXACTLY current-month boundaries without explicit cmd.period, widen.
    const hasNarrowingFilter = !!(cmd.driverName || cmd.destinatario || cmd.truckPlate || cmd.crop
      || cmd.weightMinKg != null || cmd.weightMaxKg != null
      || cmd.humidityMinPct != null || cmd.humidityMaxPct != null
      || cmd.proteinMinPct != null || cmd.proteinMaxPct != null
      || cmd.oilMinPct != null || cmd.oilMaxPct != null
      || cmd.glutenMinPct != null || cmd.glutenMaxPct != null
      || cmd.eventDate);
    const agentDefaultedToCurrentMonth = desde === currentMonthStart
      && (hasta === todayISO || hasta === currentMonthLastDay)
      && !cmd.period;
    if (hasNarrowingFilter && agentDefaultedToCurrentMonth) {
      desde = null;
      hasta = null;
    }

    if (cmd.period === 'all' || (!desde && !hasta && !cmd.eventDate)) {
      desde = '2000-01-01';
      hasta = todayISO;
      isAll = true;
      rangeLabel = 'Todo el historial';
    } else if (cmd.eventDate) {
      rangeLabel = String(cmd.eventDate);
    } else {
      rangeLabel = `${desde || '...'} — ${hasta || todayISO}`;
    }
    if (desde && hasta && desde > hasta) {
      return { messages: [`Rango inválido: ${desde} es posterior a ${hasta}.`] };
    }

    // ── 4. Sort defaults ──
    const aggregateMetric = (cmd.aggregateMetric as string) || null;
    const sortBy = (cmd.sort_by as string) || (cmd.view === 'max' || cmd.view === 'min' || cmd.view === 'rank' ? (aggregateMetric === 'weight_kg' ? 'weight' : aggregateMetric === 'humidity_pct' ? 'humidity' : aggregateMetric === 'protein_pct' ? 'protein' : aggregateMetric === 'oil_pct' ? 'oil' : aggregateMetric === 'gluten_pct' ? 'gluten' : 'date') : 'date');
    const sortDescDefault = cmd.view === 'min' ? false : true;
    const sortDesc = cmd.sort_desc != null ? !!cmd.sort_desc : sortDescDefault;

    // ── 4b. Saldo por acopio: entregado − vendido − retirado (migración 120) ──
    if (cmd.view === 'balance') {
      const balance = await this.repo.getGrainBalance(userId, {
        crop: (cmd.crop as string) ?? null,
        destinatario: (cmd.destinatario as string) ?? null,
      });
      const filterLabel = [cmd.crop ? ` de ${cmd.crop}` : '', cmd.destinatario ? ` en ${cmd.destinatario}` : ''].join('');
      void this.saveHarvestQuery(userId, cmd).catch(() => {});
      return { messages: [this.formatGrainBalance(balance, filterLabel)], suggestionKey: 'report_shown' };
    }

    // ── 5. Query ──
    const rows = await this.repo.queryHarvestLoads(userId, {
      withoutCtg: !!cmd.withoutCtg,
      plotId, fieldId,
      crop: (cmd.crop as string) ?? null,
      eventDate: (cmd.eventDate as string) ?? null,
      desde, hasta,
      driverName: (cmd.driverName as string) ?? null,
      destinatario: (cmd.destinatario as string) ?? null,
      truckPlate: (cmd.truckPlate as string) ?? null,
      weightMinKg: (cmd.weightMinKg as number) ?? null,
      weightMaxKg: (cmd.weightMaxKg as number) ?? null,
      humidityMinPct: (cmd.humidityMinPct as number) ?? null,
      humidityMaxPct: (cmd.humidityMaxPct as number) ?? null,
      proteinMinPct: (cmd.proteinMinPct as number) ?? null,
      proteinMaxPct: (cmd.proteinMaxPct as number) ?? null,
      oilMinPct: (cmd.oilMinPct as number) ?? null,
      oilMaxPct: (cmd.oilMaxPct as number) ?? null,
      glutenMinPct: (cmd.glutenMinPct as number) ?? null,
      glutenMaxPct: (cmd.glutenMaxPct as number) ?? null,
      sortBy, sortDesc, limit: 200,
    } as Parameters<typeof this.repo.queryHarvestLoads>[1]);

    // ── 6. Persist for multi-turn ──
    void this.saveHarvestQuery(userId, cmd).catch(() => {});

    // ── 7. Build scope ──
    const scopeBits: string[] = [];
    if (plotName) scopeBits.push(`lote ${plotName}`);
    else if (fieldName) scopeBits.push(`campo ${fieldName}`);
    if (cmd.crop) scopeBits.push(String(cmd.crop));
    if (cmd.driverName) scopeBits.push(`chofer ${cmd.driverName}`);
    if (cmd.destinatario) scopeBits.push(`→ ${cmd.destinatario}`);
    if (cmd.truckPlate) scopeBits.push(`patente ${cmd.truckPlate}`);
    if (cmd.weightMinKg != null) scopeBits.push(`>${(Number(cmd.weightMinKg) / 1000)} tn`);
    if (cmd.weightMaxKg != null) scopeBits.push(`<${(Number(cmd.weightMaxKg) / 1000)} tn`);
    if (cmd.humidityMinPct != null) scopeBits.push(`hum >${cmd.humidityMinPct}%`);
    if (cmd.humidityMaxPct != null) scopeBits.push(`hum <${cmd.humidityMaxPct}%`);
    if (cmd.proteinMinPct != null) scopeBits.push(`prot >${cmd.proteinMinPct}%`);
    if (cmd.oilMinPct != null) scopeBits.push(`aceite >${cmd.oilMinPct}%`);
    const scope = scopeBits.length > 0 ? ` — ${scopeBits.join(', ')}` : '';

    const ctx: HarvestRenderCtx = {
      rangeLabel: isAll ? 'Todo el historial' : rangeLabel,
      scope, isAll,
      filters: {
        plotName, fieldName,
        crop: cmd.crop as string | null,
        driverName: cmd.driverName as string | null,
        destinatario: cmd.destinatario as string | null,
        truckPlate: cmd.truckPlate as string | null,
        aggregateMetric,
        groupBy: cmd.group_by as string | null,
        sortDesc,
      },
    };

    // ── 8. Determine view ──
    const view = (cmd.view as string)
      || (cmd.compareCrop || cmd.compareDriver || cmd.compareDestinatario || cmd.comparePlot ? 'compare'
        : cmd.group_by ? 'top_locations'
        : 'detail');

    // "cuánta soja coseché en total" es una pregunta de PRODUCCIÓN: además de
    // los camiones, las campañas con rinde declarado y sin cargas (P2-13, QA
    // sep 2026: 130 tn de la Loma no aparecían). Solo en el agregado sin
    // filtros de logística (chofer/acopio/patente), donde la pregunta es de cargas.
    if (view === 'aggregate' && !cmd.driverName && !cmd.destinatario && !cmd.truckPlate && !cmd.withoutCtg) {
      try {
        ctx.declaredKg = await this.repo.getCampaignProductionKg(userId, {
          plotId, fieldId, crop: (cmd.crop as string) ?? null, desde, hasta,
        });
      } catch (err) { logError('agronomy', 'HARVEST_DECLARED_KG', err as Error, { userId }); }
    }

    // ── 9. Compare view ──
    if (view === 'compare') {
      const queryB = { ...arguments[0] };
      // Build B params: swap the compared dimension
      const optsB: Record<string, unknown> = {
        plotId, fieldId,
        crop: cmd.compareCrop ?? cmd.crop,
        desde, hasta,
        driverName: cmd.compareDriver ?? cmd.driverName,
        destinatario: cmd.compareDestinatario ?? cmd.destinatario,
        truckPlate: cmd.truckPlate,
        sortBy, sortDesc, limit: 200,
      };
      // If comparing by plot, resolve plot B
      if (cmd.comparePlot) {
        const rB = await this.plotDiscovery.resolveFromNames(userId, null, cmd.comparePlot as string);
        optsB.plotId = rB.plotId ?? null;
        optsB.fieldId = rB.fieldId ?? null;
        optsB.crop = cmd.crop;
      }
      const rowsB = await this.repo.queryHarvestLoads(userId, optsB as Parameters<typeof this.repo.queryHarvestLoads>[1]);
      void queryB;
      const labelA = (cmd.crop as string) || (cmd.driverName as string) || (cmd.destinatario as string) || (plotName ?? 'A');
      const labelB = (cmd.compareCrop as string) || (cmd.compareDriver as string) || (cmd.compareDestinatario as string) || (cmd.comparePlot as string) || 'B';
      return renderers.renderHarvestCompare(rows as HarvestRow[], rowsB as HarvestRow[], String(labelA), String(labelB));
    }

    // ── 10. Empty: proactive hint with available species ──
    if (rows.length === 0) {
      const hints = await this.repo.queryHarvestLoads(userId, { sortBy: 'date', sortDesc: true, limit: 200 } as Parameters<typeof this.repo.queryHarvestLoads>[1]);
      const crops = new Set<string>(); const drivers = new Set<string>(); const dests = new Set<string>(); const plots = new Set<string>();
      for (const r of hints) {
        if (r.crop) crops.add(r.crop);
        if (r.driver_name) drivers.add(r.driver_name);
        if (r.destinatario) dests.add(r.destinatario); else if (r.destination) dests.add(r.destination);
        if (r.plot_name) plots.add(r.plot_name);
      }
      return renderers.renderEmpty(ctx, { crops: [...crops], drivers: [...drivers], destinatarios: [...dests], plots: [...plots] });
    }

    // ── 11. Dispatch ──
    switch (view) {
      case 'aggregate': return renderers.renderHarvestAggregate(rows as HarvestRow[], ctx);
      case 'max': return renderers.renderHarvestExtreme(rows as HarvestRow[], ctx, 'max');
      case 'min': return renderers.renderHarvestExtreme(rows as HarvestRow[], ctx, 'min');
      case 'avg': return renderers.renderHarvestAvg(rows as HarvestRow[], ctx);
      case 'rank': return renderers.renderHarvestRank(rows as HarvestRow[], ctx, (cmd.top_n as number) || 5);
      case 'top_locations': return renderers.renderHarvestTopLocations(rows as HarvestRow[], ctx);
      case 'last': return renderers.renderHarvestLast(rows as HarvestRow[], ctx, (cmd.top_n as number) || 1);
      case 'volume': return renderers.renderHarvestVolume(rows as HarvestRow[], ctx);
      case 'detail':
      default: return renderers.renderHarvestDetail(rows as HarvestRow[], ctx);
    }
  }

  private async saveHarvestQuery(userId: UserId, cmd: ParsedCommand): Promise<void> {
    const { pool } = await import('../../config/db.js');
    const KEEP = ['fieldName', 'plotName', 'crop', 'period', 'desde', 'hasta', 'eventDate',
      'driverName', 'destinatario', 'truckPlate',
      'weightMinKg', 'weightMaxKg', 'humidityMinPct', 'humidityMaxPct',
      'proteinMinPct', 'proteinMaxPct', 'oilMinPct', 'oilMaxPct', 'glutenMinPct', 'glutenMaxPct',
      'view', 'aggregateMetric', 'sort_by', 'sort_desc', 'top_n', 'group_by'];
    const persistable: Record<string, unknown> = {};
    for (const k of KEEP) if (cmd[k] !== undefined && cmd[k] !== null) persistable[k] = cmd[k];
    await pool.query(
      `INSERT INTO conversation_state (user_id, last_harvest_query, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET last_harvest_query = $2::jsonb, updated_at = NOW()`,
      [userId, JSON.stringify(persistable)],
    );
  }

  async handleCommand(cmd: ParsedCommand, userId: UserId, user: User, settings: UserSettings): Promise<HandlerResponse> {
    switch (cmd.command) {
      // --- Conocimiento agronómico (educativo, read-only estructural) ---

      case 'agronomy_question': {
        const question = typeof cmd.question === 'string' ? cmd.question : '';
        const { agronomyKnowledgeService } = await import('../../ai/agronomy-knowledge.service.js');
        const answer = await agronomyKnowledgeService.answer(Number(userId), question);
        if (!answer) {
          return { messages: ['🌱 Esa es una buena pregunta técnica, pero ahora no puedo responderla. Para una recomendación segura, consultá a un ingeniero agrónomo de tu zona.'] };
        }
        return { messages: [answer] };
      }

      // --- Weather ---

      case 'weather_full': {
        if (!process.env.OPENWEATHER_API_KEY) {
          return { messages: ['El clima no est\u00e1 configurado todav\u00eda.'] };
        }
        const resolved = resolveWeatherCity(cmd, user, await preferredProvincesFor(userId));
        if (resolved.options) return buildWeatherCityPicker(resolved.rawCity ?? '', resolved.options, resolved.optionsKind ?? 'disambiguate');
        let weatherCity = resolved.city;
        let weatherFieldRow: { latitude?: number | null; longitude?: number | null; province?: string | null } | null =
          resolved.province ? { province: resolved.province } : null;
        // Bug W fix: fall back to user's first field with city when no explicit/profile city.
        if (!weatherCity) {
          const { pool: wpool } = await import('../../config/db.js');
          const fr = await wpool.query(`SELECT city, province, latitude, longitude FROM fields WHERE user_id=$1 AND city IS NOT NULL AND deleted_at IS NULL ORDER BY id LIMIT 1`, [userId]);
          if (fr.rows[0]?.city) { weatherCity = String(fr.rows[0].city); weatherFieldRow = fr.rows[0]; }
        }
        if (!weatherCity && !process.env.WEATHER_CITY) {
          return { messages: ['No tengo tu ubicaci\u00f3n. Escrib\u00ed algo como:\n\ud83d\udccd *estoy en Jun\u00edn*\n\nO ped\u00ed el clima de una ciudad:\n\ud83c\udf24\ufe0f *clima en Pergamino*'] };
        }
        try {
          const wcoords = weatherCoords(weatherCity, weatherFieldRow);
          const [current, forecastData] = await Promise.all([
            getCurrentWeather(weatherCity, wcoords),
            getForecast(weatherCity, 5, { coords: wcoords }),
          ]);
          const oneDay = await forecastDayAnswer(cmd.originalText as string | null, forecastData);
          if (oneDay) return { messages: [oneDay], suggestionKey: 'weather_shown' };
          let msg = formatCurrentWeather(current) + '\n\n' + formatForecast(forecastData);
          const rainAlert = checkRainAlert(forecastData, settings.rain_alert_mm);
          if (rainAlert) msg += '\n\n' + rainAlert;
          return { messages: [msg], suggestionKey: 'weather_shown' };
        } catch (e: unknown) {
          console.error('WEATHER ERROR:', (e as Error).message);
          logError('agronomy', 'WEATHER_CURRENT', e as Error, { userId });
          return { messages: ['No pude obtener el clima. Verific\u00e1 la ciudad o intent\u00e1 m\u00e1s tarde.'] };
        }
      }

      case 'weather_forecast': {
        if (!process.env.OPENWEATHER_API_KEY) {
          return { messages: ['El clima no est\u00e1 configurado todav\u00eda.'] };
        }
        const resolved = resolveWeatherCity(cmd, user, await preferredProvincesFor(userId));
        if (resolved.options) return buildWeatherCityPicker(resolved.rawCity ?? '', resolved.options, resolved.optionsKind ?? 'disambiguate');
        let fcCity = resolved.city;
        if (!fcCity) {
          const { pool: wpool } = await import('../../config/db.js');
          const fr = await wpool.query(`SELECT city FROM fields WHERE user_id=$1 AND city IS NOT NULL AND deleted_at IS NULL ORDER BY id LIMIT 1`, [userId]);
          if (fr.rows[0]?.city) fcCity = String(fr.rows[0].city);
        }
        if (!fcCity && !process.env.WEATHER_CITY) {
          return { messages: ['No tengo tu ubicaci\u00f3n. Escrib\u00ed algo como:\n\ud83d\udccd *estoy en Jun\u00edn*\n\nO ped\u00ed el clima de una ciudad:\n\ud83c\udf24\ufe0f *clima en Pergamino*'] };
        }
        try {
          const forecastData = await getForecast(fcCity, cmd.days as number, { coords: weatherCoords(fcCity) });
          let msg = formatForecast(forecastData);
          // La fuente da hasta 5 días: si pidió más, se dice (antes "clima 7 días" mostraba menos sin avisar).
          const got = forecastData.forecast?.length ?? 0;
          if (Number(cmd.days) > got && got > 0) msg += `

_El pronóstico disponible llega hasta ${got} días._`;
          const rainAlert = checkRainAlert(forecastData, settings.rain_alert_mm);
          if (rainAlert) msg += '\n\n' + rainAlert;
          return { messages: [msg], suggestionKey: 'weather_shown' };
        } catch (e: unknown) {
          console.error('WEATHER ERROR:', (e as Error).message);
          logError('agronomy', 'WEATHER_FORECAST', e as Error, { userId });
          return { messages: ['No pude obtener el pron\u00f3stico. Verific\u00e1 la ciudad o intent\u00e1 m\u00e1s tarde.'] };
        }
      }

      case 'weather_field': {
        if (!process.env.OPENWEATHER_API_KEY) {
          return { messages: ['El clima no est\u00e1 configurado todav\u00eda.'] };
        }
        const field = await this.repo.getFieldByName(userId, cmd.fieldName as string);
        const fieldCity = field?.city || user.city || null;
        if (!fieldCity) {
          return { messages: [`No tengo la ubicaci\u00f3n del lote ${cmd.fieldName}.\nEscrib\u00ed: *lote ${cmd.fieldName} est\u00e1 en [ciudad]*`] };
        }
        try {
          const fcoords = weatherCoords(fieldCity, field as { latitude?: number | null; longitude?: number | null; province?: string | null } | null);
          const [current, forecastData] = await Promise.all([
            getCurrentWeather(fieldCity, fcoords),
            getForecast(fieldCity, 5, { coords: fcoords }),
          ]);
          let msg = `\ud83d\udccd *Lote ${cmd.fieldName}* (${fieldCity})\n\n`;
          msg += formatCurrentWeather(current) + '\n\n' + formatForecast(forecastData);
          const rainAlert = checkRainAlert(forecastData, settings.rain_alert_mm);
          if (rainAlert) msg += '\n\n' + rainAlert;
          return { messages: [msg], suggestionKey: 'weather_shown' };
        } catch (e: unknown) {
          console.error('WEATHER ERROR:', (e as Error).message);
          logError('agronomy', 'WEATHER_FIELD', e as Error, { userId });
          return { messages: ['No pude obtener el clima. Verific\u00e1 la ciudad o intent\u00e1 m\u00e1s tarde.'] };
        }
      }

      case 'weather_all': {
        if (!process.env.OPENWEATHER_API_KEY) {
          return { messages: ['El clima no est\u00e1 configurado todav\u00eda.'] };
        }
        const fieldsWithCity = await this.repo.getUserFieldsWithCity(userId);
        const locations: { label: string; city: string; coords?: { lat: number; lon: number } | null }[] = [];
        const seenCities = new Set<string>();

        if (user.city) {
          locations.push({ label: '\ud83d\udccd Tu ubicaci\u00f3n', city: user.city, coords: weatherCoords(user.city) });
          seenCities.add(user.city.toLowerCase());
        }
        for (const f of fieldsWithCity) {
          if (!seenCities.has(f.city.toLowerCase())) {
            locations.push({ label: `\ud83d\udccd Lote ${f.name}`, city: f.city, coords: weatherCoords(f.city, f as { latitude?: number | null; longitude?: number | null; province?: string | null }) });
            seenCities.add(f.city.toLowerCase());
          } else {
            const existing = locations.find((l) => l.city.toLowerCase() === f.city.toLowerCase());
            if (existing) existing.label += `, ${f.name}`;
          }
        }

        if (locations.length === 0) {
          return { messages: ['No tengo ubicaciones configuradas.\n\nEscrib\u00ed:\n\ud83d\udccd *estoy en Jun\u00edn*\n\ud83d\udccd *lote 3 est\u00e1 en Pergamino*'] };
        }

        try {
          let msg = '\ud83c\udf24\ufe0f *Clima en todas tus ubicaciones*\n';
          const alerts: string[] = [];

          for (const loc of locations) {
            const current = await getCurrentWeather(loc.city, loc.coords ?? null);
            const forecast = await getForecast(loc.city, 1, { coords: loc.coords ?? null });
            msg += `\n${loc.label} \u2014 *${loc.city}*\n`;
            msg += `${current.icon} ${current.temp}\u00b0C | \ud83d\udca7${current.humidity}% | \ud83d\udca8${current.wind}km/h\n`;

            const rainAlert = checkRainAlert(forecast, settings.rain_alert_mm);
            if (rainAlert) alerts.push(`${loc.label} (${loc.city}): ${rainAlert}`);
          }

          if (alerts.length > 0) {
            msg += '\n\u26a0\ufe0f *Alertas de lluvia:*\n' + alerts.join('\n');
          }

          return { messages: [msg], suggestionKey: 'weather_shown' };
        } catch (e: unknown) {
          console.error('WEATHER ERROR:', (e as Error).message);
          logError('agronomy', 'WEATHER_ALL', e as Error, { userId });
          return { messages: ['No pude obtener el clima. Intent\u00e1 m\u00e1s tarde.'] };
        }
      }

      // --- Rainfall ---

      case 'log_rainfall': {
        let mm = cmd.mm as number;
        // "llovió" sin milímetros: se preguntan (pending) antes que el campo.
        // Antes seguía de largo y respondía "Llovieron undefinedmm".
        // El modelo a veces inventa los mm ("llovió" → 0 o 1): si el mensaje no
        // trae ningún número, ni en letras, ese valor no lo dijo el usuario.
        const rainSaid = String(cmd.originalText ?? '');
        const mmInvented = !!rainSaid && cmd.count == null && !/\d/.test(rainSaid)
          && !/\b(un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinte|veinti\w+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|medio)\b/i.test(rainSaid);
        if (mmInvented && mm != null) {
          console.log(`[INTERCEPT] log_rainfall: ${mm} mm que el mensaje no dice ("${rainSaid.slice(0, 40)}") — se preguntan`);
          mm = NaN;
        }
        if (mm == null || Number.isNaN(Number(mm))) {
          const answered = /\d+(?:[.,]\d+)?/.exec(String(cmd.count ?? ''));
          if (!answered) {
            const askMm = '🌧️ ¿Cuántos milímetros llovieron?';
            // Sin `mm`: el valor inventado no puede volver con la respuesta.
            const { count: _noCount, mm: _noMm, ...rest } = cmd as Record<string, unknown>;
            return {
              messages: [askMm],
              sideEffects: { setPendingActivity: { command: 'log_rainfall', data: { ...rest }, missing: ['count'], askPrompt: askMm } },
            };
          }
          mm = Number(answered[0].replace(',', '.'));
          cmd.mm = mm;
          delete (cmd as Record<string, unknown>).count;
        }

        // Validate mm range + date range (hardening)
        const { validateRainfallMm, validateDate } = await import('../../utils/value-validator.js');
        const mmCheck = validateRainfallMm(mm);
        if (!mmCheck.ok) return { messages: [mmCheck.reason] };
        const dateCheck = validateDate(cmd.eventDate as string ?? null, 'fecha de la lluvia');
        if (!dateCheck.ok) return { messages: [dateCheck.reason] };

        // Block if user has no fields
        const rainfallUserFields = await this.repo.getUserFields(userId);
        if (rainfallUserFields.length === 0) {
          return {
            messages: ['Para registrar lluvia primero necesitás crear un campo.\n\n📍 Escribí *agregar campo [nombre]*\nEj: *agregar campo La Esperanza*'],
            interactive: {
              type: 'buttons',
              body: 'Necesitás un campo para registrar lluvia.',
              buttons: [{ id: 'cmd_agregar_campo', title: 'Crear Campo' }],
            },
          };
        }

        // Resolve field (field-level only, no plot_id)
        let fieldId: number | null = null;
        let fieldLabel: string | null = null;

        // Check if user explicitly mentioned a field/plot name in their message
        // If no originalText, it's from a button callback — trust the field/plot name
        const originalText = ((cmd.originalText as string) || '').toLowerCase();
        const fromCallback = !cmd.originalText;
        const fieldExplicit = cmd.fieldName
          ? (fromCallback || originalText.includes((cmd.fieldName as string).toLowerCase()))
          : false;
        const plotExplicit = cmd.plotName
          ? (fromCallback || originalText.includes((cmd.plotName as string).toLowerCase()))
          : false;

        if (cmd.fieldName && fieldExplicit) {
          // User explicitly mentioned a field name (or selected via button)
          const field = await this.repo.getFieldByName(userId, cmd.fieldName as string);
          if (field) {
            fieldId = field.id;
            fieldLabel = field.name;
          } else {
            // Not a field — the agent often mis-classifies a PLOT as a field
            // ("cayeron 30mm en Norte"). Resolve it as a plot → parent field so
            // the rainfall isn't lost (rain is tracked at field level).
            const asPlot = await this.repo.findPlotByNameAcrossFields(userId, cmd.fieldName as string);
            if (asPlot.length > 0) {
              fieldId = asPlot[0].field_id;
              fieldLabel = asPlot[0].field_name;
            } else {
              return {
                messages: [`No encontré el campo *${cmd.fieldName}*.\nPara crearlo: *agregar campo ${cmd.fieldName}*`],
              };
            }
          }
        } else if (cmd.plotName && plotExplicit) {
          // "lote X" → resolve to parent field
          const plots = await this.repo.findPlotByNameAcrossFields(userId, cmd.plotName as string);
          if (plots.length > 0) {
            fieldId = plots[0].field_id;
            fieldLabel = plots[0].field_name;
          }
        } else if (rainfallUserFields.length === 1) {
          // Auto-assign single field
          const singleField = await this.repo.getFieldByName(userId, rainfallUserFields[0].name);
          if (singleField) {
            fieldId = singleField.id;
            fieldLabel = singleField.name;
          }
        } else {
          // City fallback: when the user wrote "llovió X en {place}" but
          // {place} is NOT one of their campo names, check if it matches the
          // city of exactly one campo. If yes, auto-resolve to that campo
          // instead of asking. (Real user feedback: "Llovió 3mm en el dorado"
          // when "el dorado" was a city, not a campo name.)
          const placeMatch = originalText.match(/\ben\s+(?:el|la|los|las)?\s*([\wáéíóúñü .'-]{3,40})\b/i);
          const placeRaw = placeMatch?.[1]?.trim().toLowerCase() || '';
          if (placeRaw.length >= 3) {
            const norm = (s: string) => (s || '').toLowerCase()
              .normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
            const placeNorm = norm(placeRaw);
            const fieldsWithCity = await this.repo.getUserFieldsWithCity(userId).catch(() => null);
            if (fieldsWithCity) {
              const cityMatches = fieldsWithCity.filter(f => f.city && norm(f.city).includes(placeNorm));
              if (cityMatches.length === 1) {
                const matched = await this.repo.getFieldByName(userId, cityMatches[0].name);
                if (matched) {
                  fieldId = matched.id;
                  fieldLabel = matched.name;
                }
              }
            }
          }
        }

        // If we still don't have a fieldId after auto-assign + city fallback,
        // ask the user which campo (buttons ≤3, list otherwise).
        if (!fieldId) {
          // Buttons cap at 3 on WhatsApp; switch to a list (max 10 rows) so
          // users with many campos see all options.
          const askMsg = `Llovieron *${mm}mm* 🌧️ ¿En qué campo?`;
          // Un token por teclado con mm + FECHA + campos (AGR-5). El botón
          // `rain_field_<campo>_<mm>` no llevaba la fecha ("ayer" quedaba hoy) y,
          // al ser de un solo uso por id, una segunda lluvia con los mismos mm en
          // el mismo campo se descartaba como doble tap. El one-shot es por token.
          const rainTok = callbackPayloadStore.set(JSON.stringify({
            mm, eventDate: cmd.eventDate ? String(cmd.eventDate) : null,
            another: mentionsAdditionalRain((cmd.originalText as string | null) || ''),
            fields: rainfallUserFields.slice(0, 10).map(f => f.name),
          }));
          if (rainfallUserFields.length <= 3) {
            const buttons = rainfallUserFields.map((f, i) => ({
              id: `rainfld_${rainTok}_${i}`,
              title: f.name.slice(0, 20),
            }));
            return {
              messages: [askMsg],
              interactive: { type: 'buttons' as const, body: 'Elegí el campo:', buttons },
            };
          }
          return {
            messages: [askMsg],
            interactive: {
              type: 'list' as const,
              body: askMsg,
              buttonText: 'Elegir campo',
              sections: [{
                title: 'Tus campos',
                rows: rainfallUserFields.slice(0, 10).map((f, i) => ({
                  id: `rainfld_${rainTok}_${i}`,
                  title: f.name.substring(0, 24),
                })),
              }],
            },
          };
        }

        const rainfallDate = cmd.eventDate ? String(cmd.eventDate) : null;

        // La MISMA lluvia mandada dos veces (mismo campo, día y milímetros) no se
        // suma sola: 30 mm reenviados quedaban en 60 sin que nadie lo pidiera. Se
        // pregunta. En un mensaje con varias acciones no se frena (se suma y se ve).
        const saidAnother = (cmd as Record<string, unknown>).__rainConfirmed === true
          || mentionsAdditionalRain((cmd.originalText as string | null) || '');
        if (!saidAnother && (cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode !== true) {
          const { pool } = await import('../../config/db.js');
          const { rows: sameDay } = await pool.query(
            `SELECT millimeters::float AS total, last_added_mm::float AS last FROM rainfall
              WHERE user_id = $1 AND COALESCE(field_id, 0) = COALESCE($2, 0)
                AND rainfall_date = COALESCE($3::date, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)`,
            [userId, fieldId ?? null, rainfallDate],
          );
          const prev = sameDay[0] as { total: number; last: number | null } | undefined;
          if (prev && Number(prev.last ?? prev.total) === Number(mm)) {
            const where = fieldLabel || 'tu campo';
            console.log(`[INTERCEPT] lluvia repetida: ${mm} mm ya cargados en ${where} — se pregunta antes de sumar`);
            return {
              messages: [],
              interactive: {
                type: 'buttons' as const,
                body: `🌧️ Ya tenés cargados *${mm} mm* en *${where}* para ese día (van *${prev.total} mm*). ¿Estos ${mm} mm son la misma lluvia o es otra?`,
                buttons: [
                  dismissButton('Es la misma', `👌 Listo, no la sumé. Quedan *${prev.total} mm* en ${where}.`),
                  { id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, fieldName: fieldLabel ?? cmd.fieldName, __rainConfirmed: true }))}`, title: 'Es otra lluvia' },
                ],
              },
            };
          }
        }

        const saved = await this.repo.saveRainfall(userId, mm, fieldId, rainfallDate);

        // R01 fix: dedup now accumulates (no more REJECTED). If the saved row has
        // `_accumulated`, surface the new total to the user.
        if (saved && (saved as any)._accumulated) {
          const dupLabel = fieldLabel || 'tu campo';
          const dateLabel = rainfallDate
            ? new Date(rainfallDate + 'T12:00:00').toLocaleDateString('es-AR', { day: 'numeric', month: 'long', timeZone: 'America/Argentina/Buenos_Aires' })
            : 'hoy';
          const prev = (saved as any)._previous_mm;
          const total = (saved as any).millimeters;
          return { messages: [`🌧️ *+${mm}mm* en *${dupLabel}* (${dateLabel}) — acumulado: ${prev}mm + ${mm}mm = *${total}mm*`] };
        }

        let msg = `\ud83c\udf27\ufe0f Lluvia registrada: *${mm}mm*`;
        if (fieldLabel) msg += `\n\ud83d\udccd ${fieldLabel}`;
        if (rainfallDate) {
          const dateLabel = new Date(rainfallDate + 'T12:00:00').toLocaleDateString('es-AR', { day: 'numeric', month: 'long', timeZone: 'America/Argentina/Buenos_Aires' });
          msg += `\n\ud83d\udcc5 ${dateLabel}`;
        }

        // Check cumulative daily rain threshold alert
        if (settings.rain_alerts !== false) {
          const threshold = settings.rain_alert_mm ?? 10;
          const dailyTotal = await this.repo.getDailyRainfallTotal(userId, fieldId, rainfallDate);
          if (dailyTotal >= threshold) {
            const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
            const dedupKey = `field_${fieldId ?? 0}_${rainfallDate ?? today}`;
            const dup = await isDuplicate(userId, 'rain_observed', dedupKey, 24);
            if (!dup) {
              // "ayer llovieron 30 mm" decía "Acumulado hoy" (P2-16, QA sep 2026).
              const dayLabel = rainfallDate && rainfallDate !== today
                ? `el ${new Date(rainfallDate + 'T12:00:00').toLocaleDateString('es-AR', { day: 'numeric', month: 'long', timeZone: 'America/Argentina/Buenos_Aires' })}`
                : 'hoy';
              msg += `\n\n\u26a0\ufe0f *Alerta:* Acumulado ${dayLabel} *${dailyTotal}mm* \u2265 umbral configurado (${threshold}mm)`;
              recordAlert(userId, 'rain_observed', msg, {
                fieldId,
                dedupKey,
                payload: { mm, dailyTotal, threshold, fieldLabel },
              }).catch(() => {});
            } else {
              recordDeduped(userId, 'rain_observed', dedupKey, msg).catch(() => {});
            }
          }
        }

        return { messages: [msg] };
      }

      case 'log_rainfall_batch': {
        // Batched rainfall save from a "rain_batch_<field>_<b64>" callback —
        // applies the chosen field to all queued mm/date pairs at once.
        const fieldName = cmd.fieldName as string;
        const items = (cmd.items as Array<{ mm: number; date: string | null }>) || [];
        if (!fieldName || items.length === 0) {
          return { messages: ['No pude resolver las lluvias pendientes. Probá registrarlas de nuevo.'] };
        }
        const field = await this.repo.getFieldByName(userId, fieldName);
        if (!field) {
          return { messages: [`No encontré el campo *${fieldName}*.`] };
        }
        const lines: string[] = [`🌧️ Lluvias registradas en *${field.name}*:`];
        let total = 0;
        let saved = 0;
        for (const it of items) {
          const result = await this.repo.saveRainfall(userId, it.mm, field.id, it.date);
          const dateLabel = it.date
            ? new Date(it.date + 'T12:00:00').toLocaleDateString('es-AR', { day: 'numeric', month: 'short', timeZone: 'America/Argentina/Buenos_Aires' })
            : 'hoy';
          if (result && (result as any)._accumulated) {
            const totalDay = (result as any).millimeters;
            lines.push(`  • +${it.mm}mm el ${dateLabel} → total día: ${totalDay}mm`);
            total += it.mm;
            saved += 1;
            continue;
          }
          lines.push(`  • ${it.mm}mm el ${dateLabel}`);
          total += it.mm;
          saved += 1;
        }
        if (saved > 0) lines.push(`📊 Total: *${total}mm* (${saved} registros)`);
        return { messages: [lines.join('\n')] };
      }

      case 'delete_last_rainfall': {
        const deleted = await this.repo.deleteLastRainfall(userId);
        if (!deleted) {
          return { messages: ['No hay registros de lluvia para borrar.'] };
        }
        const remaining = (deleted as { _remaining_mm?: number })._remaining_mm;
        return { messages: [`\ud83d\uddd1\ufe0f Registro de lluvia eliminado: ${deleted.millimeters}mm`
          + (remaining ? `\nEse d\u00eda en ese campo quedan *${remaining}mm* de las otras cargas.` : '')] };
      }

      // --- Edit last rainfall (May 28) ---
      case 'edit_last_rainfall': {
        const newMm = (cmd.new_mm ?? cmd.newMm ?? null) as number | null;
        let newDate = cmd.newDate as string | null;
        let newPlotName = cmd.newPlotName as string | null;
        let newFieldName = cmd.newFieldName as string | null;
        const clearLot = !!cmd.clearLot;
        // ¿A qué registro se refiere? Una fecha en la corrección puede decir CUÁL
        // lluvia ("lo de hoy fueron 25") o A DÓNDE moverla ("era de ayer"). El
        // contexto ayuda a interpretar, pero nunca alcanza para modificar un
        // registro que no se identificó sin dudas (rain-correction-target).
        let targetRowId = (cmd.__targetRainId as number | null | undefined) ?? null;
        let targetNote = '';
        if (targetRowId == null) {
          const { correctionDateRole } = await import('../../utils/lexicon.js');
          const { resolveRelativeDate } = await import('../../utils/relative-dates.js');
          const rainText = (cmd.originalText as string | null) ?? '';
          const role = correctionDateRole(rainText);
          if (role === null && newDate) {
            console.log(`[INTERCEPT] edit_last_rainfall: fecha ${newDate} que el mensaje no nombra — descartada`);
            newDate = null;
          }
          if (role === 'target' && newMm != null) {
            // «hoy» no es una fecha relativa para relative-dates (es el default):
            // acá sí importa, es justamente el registro que se nombra.
            // El día de referencia sale de la regla única (record-reference).
            const { referencedDay } = await import('../shared/record-reference.js');
            const dateISO = referencedDay(rainText, newDate);
            if (dateISO) {
              let rowsOnDate = await this.repo.getRainfallRowsOnDate(userId, dateISO);
              // Con la fecha como referencia, el campo nombrado también dice cuál.
              const namedField = newFieldName ?? null;
              if (namedField) {
                const f = await this.repo.getFieldByName(userId, namedField);
                rowsOnDate = rowsOnDate.filter(r => f && r.field_id === f.id);
              }
              const dayLabel = formatDateAR(dateISO);
              if (rowsOnDate.length === 0) {
                console.log(`[INTERCEPT] edit_last_rainfall: sin lluvia el ${dateISO}${namedField ? ` en ${namedField}` : ''} — no se modifica nada`);
                return { messages: [`No tengo ninguna lluvia cargada el ${dayLabel}${namedField ? ` en *${namedField}*` : ''}, así que no cambié nada. Si querés cargarla, decime "llovieron ${newMm} mm" con el día.`] };
              }
              if (rowsOnDate.length > 1) {
                console.log(`[INTERCEPT] edit_last_rainfall: ${rowsOnDate.length} lluvias el ${dateISO} — se pregunta cuál`);
                return {
                  messages: [],
                  interactive: {
                    type: 'buttons' as const,
                    body: `El ${dayLabel} tengo lluvia cargada en ${rowsOnDate.length} campos. ¿Cuál corrijo a *${newMm} mm*? Todavía no cambié nada.`,
                    buttons: rowsOnDate.slice(0, 3).map(r => ({
                      id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, __targetRainId: r.id }))}`,
                      title: `${r.field_name ?? 'Sin campo'} (${Number(r.millimeters)} mm)`.slice(0, 20),
                    })),
                  },
                };
              }
              targetRowId = rowsOnDate[0].id;
              targetNote = ` del ${dayLabel}${rowsOnDate[0].field_name ? ` en ${rowsOnDate[0].field_name}` : ''}`;
              console.log(`[INTERCEPT] edit_last_rainfall: "${rainText.slice(0, 40)}" → fila ${targetRowId} (${dateISO}), no la última carga`);
              // La fecha y el campo ya cumplieron su papel: no son un destino.
              newDate = null; newFieldName = null; newPlotName = null;
            }
          }
        } else {
          newDate = null; newFieldName = null; newPlotName = null;
        }
        if (newMm == null && !newDate && !newPlotName && !clearLot && !newFieldName) {
          return { messages: ['Que corregimos de la lluvia? Decime los nuevos mm, fecha, lote o campo.'] };
        }
        const last = await this.repo.getLastRainfall(userId);
        if (!last) return { messages: ['No hay lluvias registradas para editar.'] };
        // La lluvia se guarda por CAMPO (migraci\u00f3n 030): un lote solo sirve para
        // saber a qu\u00e9 campo va, y "sin lote" no cambia nada en una fila de campo.
        let newFieldId: number | undefined = undefined;
        let placeLabel: string | null = null;
        if (newPlotName) {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, newFieldName, newPlotName);
          if (!resolved.plotId) return { messages: [`No encontr\u00e9 el lote *${newPlotName}*.`] };
          newFieldId = resolved.fieldId ?? undefined;
          placeLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);
        } else if (newFieldName) {
          // AGR-10: "era en el campo X" sin lote no se aplicaba y dec\u00eda "corregida".
          const field = await this.repo.getFieldByName(userId, newFieldName);
          if (!field) return { messages: [`No encontr\u00e9 el campo *${newFieldName}*.`] };
          newFieldId = field.id;
          placeLabel = field.name;
        }
        if (newMm == null && !newDate && newFieldId === undefined) {
          return { messages: [clearLot
            ? 'La lluvia se guarda por campo, as\u00ed que no tiene lote que sacar. \u00bfQuer\u00e9s cambiar los mm, la fecha o el campo?'
            : 'Que corregimos de la lluvia? Decime los nuevos mm, fecha o campo.'] };
        }
        // AGR-6: corrige la \u00faltima CARGA (no el total acumulado del d\u00eda) y mover
        // de d\u00eda/campo suma donde ya hab\u00eda lluvia en vez de chocar el \u00edndice \u00fanico.
        const fixed = await this.repo.correctLastRainfall(userId, { newMm, newDate, newFieldId, rowId: targetRowId });
        if (!fixed) return { messages: ['No hay lluvias registradas para editar.'] };
        const parts: string[] = [];
        if (newMm != null) parts.push(`\ud83d\udca7 ${fixed.beforeMm}mm -> *${fixed.mm}mm*`);
        if (newDate) parts.push(`\ud83d\udcc5 -> ${formatDateAR(fixed.date)}`);
        if (placeLabel) parts.push(`\ud83d\udccd -> *${placeLabel}*`);
        if (fixed.total !== fixed.mm) parts.push(`Total de ese d\u00eda en el campo: *${fixed.total}mm*`);
        return { messages: [`\u270f\ufe0f Lluvia${targetNote} corregida:\n${parts.join('\n')}`] };
      }

      // --- Edit / delete observation (May 28) ---
      case 'edit_last_observation': {
        const newText = (cmd.new_text ?? cmd.newText ?? null) as string | null;
        const newDate = cmd.newDate as string | null;
        const newPlotName = cmd.newPlotName as string | null;
        const newFieldName = cmd.newFieldName as string | null;
        const clearLot = !!cmd.clearLot;
        if (!newText && !newDate && !newPlotName && !clearLot && !newFieldName) {
          return { messages: ['Que corregimos de la observacion? Decime el nuevo texto, fecha, lote o campo.'] };
        }
        const last = await this.repo.getLastObservation(userId);
        if (!last) return { messages: ['No hay observaciones para editar.'] };
        let newPlotId: number | undefined = undefined;
        let newFieldId: number | undefined = undefined;
        let newPlotLabel: string | null = null;
        if (clearLot) { newPlotLabel = '(sin lote)'; }
        else if (newPlotName) {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, newFieldName, newPlotName);
          if (!resolved.plotId) return { messages: [`No encontre el lote *${newPlotName}*.`] };
          newPlotId = resolved.plotId;
          newFieldId = resolved.fieldId ?? undefined;
          newPlotLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);
        }
        await this.repo.updateObservationFields(last.id, {
          observationText: newText,
          observationDate: newDate,
          fieldId: newFieldId,
          plotId: clearLot ? null : newPlotId,
        });
        const parts: string[] = [];
        if (newText) parts.push(`\ud83d\udcdd -> "${newText}"`);
        if (newDate) parts.push(`\ud83d\udcc5 -> ${newDate}`);
        if (newPlotLabel) parts.push(`\ud83d\udccd -> *${newPlotLabel}*`);
        return { messages: [`\u270f\ufe0f Observacion corregida:\n${parts.join('\n')}`] };
      }

      case 'delete_last_observation': {
        const last = await this.repo.getLastObservation(userId);
        if (!last) return { messages: ['No hay observaciones para borrar.'] };
        await this.repo.deleteObservation(last.id);
        const preview = last.observation_text.slice(0, 60);
        return { messages: [`\ud83d\uddd1\ufe0f Observacion eliminada: "${preview}${last.observation_text.length > 60 ? '...' : ''}"`] };
      }

      // --- Delete crop scouting (May 28) ---
      case 'delete_last_scouting': {
        const last = await this.repo.getLastScouting(userId);
        if (!last) return { messages: ['No hay monitoreos para borrar.'] };
        await this.repo.deleteScouting(last.id);
        const stage = last.stage_code ? ` ${last.stage_code}` : '';
        return { messages: [`\ud83d\uddd1\ufe0f Monitoreo eliminado${stage} (${last.scouting_date ? formatDateAR(last.scouting_date as string | Date) : 'hoy'})`] };
      }

      case 'rainfall_report': {
        // Unified dispatch: when ANY new analytical param is present, route to new handler
        const hasNewParam = cmd.view != null || cmd.mmMin != null || cmd.mmMax != null
          || cmd.aggregateMetric != null || cmd.group_by != null || cmd.sort_by != null
          || cmd.sort_desc != null || cmd.top_n != null || cmd.inherit != null
          || cmd.compareField != null || cmd.comparePlot != null || cmd.compare_desde != null
          || cmd.days != null || cmd.desde != null || cmd.hasta != null
          || cmd.plotName != null || cmd.period === 'all';
        if (hasNewParam) return this.handleQueryRainfall(cmd, userId);

        const periodLabel: Record<string, string> = {
          week: 'esta semana', month: 'este mes', year: 'este año',
          day: 'hoy', today: 'hoy',
          last_week: 'la semana pasada', last_month: 'el mes pasado',
        };
        const rawPeriod = (cmd.period as string) || 'month';
        // Normalize: day/today → week (DB doesn't have daily filter, week is closest)
        const period = (rawPeriod === 'day' || rawPeriod === 'today') ? 'week' : rawPeriod;
        const displayPeriod = periodLabel[rawPeriod] || periodLabel[period] || 'este mes';

        // Only filter by field if user explicitly mentioned it (not AI-inferred)
        const rrOriginal = ((cmd.originalText as string) || '').toLowerCase();
        const rrFromCallback = !cmd.originalText;
        const rrFieldExplicit = cmd.fieldName
          ? (rrFromCallback || rrOriginal.includes((cmd.fieldName as string).toLowerCase()))
          : false;

        if (cmd.fieldName && rrFieldExplicit) {
          const field = await this.repo.getFieldByName(userId, cmd.fieldName as string);
          let data = await this.repo.getRainfallPeriod(userId, period, field?.id || null);
          if (data.registros === 0 && field) {
            const nullData = await this.repo.getRainfallPeriod(userId, period, null);
            if (nullData.registros > 0) data = nullData;
          }
          if (data.registros === 0) {
            return { messages: [`No hay registros de lluvia en ${cmd.fieldName} (${displayPeriod}).`], suggestionKey: 'rainfall_logged' };
          }
          return { messages: [`🌧️ *Resumen de lluvias — ${cmd.fieldName}* (${displayPeriod})\n\nTotal: *${data.total}mm*\nRegistros: ${data.registros}`], suggestionKey: 'rainfall_logged' };
        }

        const allData = await this.repo.getRainfallAllLocations(userId, period);
        if (allData.length === 0) {
          return { messages: [`No hay registros de lluvia (${displayPeriod}).`], suggestionKey: 'rainfall_logged' };
        }
        let totalGlobal = 0;
        let msg = `🌧️ *Resumen de lluvias* (${displayPeriod})\n`;
        for (const row of allData) {
          const label = row.field_name || 'Sin campo';
          totalGlobal += row.total;
          msg += `\n📍 ${label}: *${row.total}mm* (${row.registros} reg.)`;
        }
        if (allData.length > 1) msg += `\n\n💧 Total: *${totalGlobal}mm*`;
        return { messages: [msg], suggestionKey: 'rainfall_logged' };
      }

      case 'rainfall_range': {
        const desde = cmd.desde as Date;
        const hasta = cmd.hasta as Date;
        const desdeStr = desde.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
        const hastaStr = hasta.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
        const data = await this.repo.getRainfallRange(userId, desde, hasta);
        if (data.registros === 0) {
          return { messages: [`No hay registros de lluvia (${desdeStr} — ${hastaStr}).`], suggestionKey: 'rainfall_logged' };
        }
        return { messages: [`🌧️ *Resumen de lluvias* (${desdeStr} — ${hastaStr})\n\nTotal: *${data.total}mm*\nRegistros: ${data.registros}`], suggestionKey: 'rainfall_logged' };
      }

      case 'compare_rainfall_months': {
        const now = new Date();
        const year = now.getFullYear();
        const [d1, d2] = await Promise.all([
          this.repo.getRainfallForMonth(userId, cmd.mes1 as number, year),
          this.repo.getRainfallForMonth(userId, cmd.mes2 as number, year),
        ]);
        const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
        const mes1Name = cmd.mes1Name as string;
        const mes2Name = cmd.mes2Name as string;
        let msg = `🌧️ *Comparación de lluvias — ${cap(mes1Name)} vs ${cap(mes2Name)}* (${year})\n\n`;
        msg += `${cap(mes1Name)}: *${d1.total}mm* (${d1.registros} reg.)\n`;
        msg += `${cap(mes2Name)}: *${d2.total}mm* (${d2.registros} reg.)\n`;
        if (d2.total > 0) {
          const diff = d1.total - d2.total;
          const sign = diff >= 0 ? '+' : '';
          const pct = Math.round((diff / d2.total) * 100);
          msg += `\nDiferencia: ${sign}${diff}mm (${sign}${pct}%)`;
        }
        return { messages: [msg], suggestionKey: 'rainfall_logged' };
      }

      case 'compare_rainfall_years': {
        const [d1, d2] = await Promise.all([
          this.repo.getRainfallForYear(userId, cmd.year1 as number),
          this.repo.getRainfallForYear(userId, cmd.year2 as number),
        ]);
        let msg = `🌧️ *Comparación de lluvias — ${cmd.year1} vs ${cmd.year2}*\n\n`;
        msg += `${cmd.year1}: *${d1.total}mm* (${d1.registros} reg.)\n`;
        msg += `${cmd.year2}: *${d2.total}mm* (${d2.registros} reg.)\n`;
        if (d2.total > 0) {
          const diff = d1.total - d2.total;
          const sign = diff >= 0 ? '+' : '';
          const pct = Math.round((diff / d2.total) * 100);
          msg += `\nDiferencia: ${sign}${diff}mm (${sign}${pct}%)`;
        }
        return { messages: [msg], suggestionKey: 'rainfall_logged' };
      }

      // --- Crops ---

      case 'sow_replace_confirm': {
        // Tap "Sí, reemplazar" del guard anti-pisada: re-corre la siembra con
        // el force flag (ahí sí startCrop cierra la campaña previa con nota).
        const stored = callbackPayloadStore.get(cmd.payload as string);
        if (!stored) {
          return { messages: ['⏰ Esa confirmación venció. Volvé a mandarme la siembra (ej: "sembré 130 ha de maíz en lote 3b").'] };
        }
        const savedCmd = JSON.parse(stored) as ParsedCommand;
        const reason = SOW_CLOSE_REASONS.find(r => r.key === cmd.reason)?.key ?? null;
        return this.handleCommand({ ...savedCmd, __forceReplaceCampaign: true, __closeReason: reason } as ParsedCommand, userId, user, settings);
      }

      case 'sow_after_harvest_confirm': {
        // Tap "Sí, ya se cosechó": la fina se marca cosechada (sin rinde, el
        // día de la siembra nueva) y la gruesa entra de 2da.
        const stored = callbackPayloadStore.get(cmd.payload as string);
        if (!stored) {
          return { messages: ['⏰ Esa confirmación venció. Volvé a mandarme la siembra (ej: "sembré soja de segunda en el lote 3").'] };
        }
        const savedCmd = JSON.parse(stored) as ParsedCommand;
        const res = await this.plotDiscovery.resolveFromNames(userId, savedCmd.fieldName as string | null, savedCmd.plotName as string | null);
        const pr = await this.resolveActivityPlot(userId, res);
        if (pr.type === 'resolved') {
          const active = await this.cropService.getActive(pr.plotId);
          if (active && !active.harvested_at) {
            const { setPlotCropHarvested } = await import('../../services/expenses.js');
            const when = toISODateAR(savedCmd.eventDate as Date | string | null) ?? toISODateAR(new Date());
            await setPlotCropHarvested(active.id, when!, null, null);
            console.log(`[INTERCEPT] sow_after_harvest: ${active.crop} (campaña ${active.id}) marcada cosechada el ${when} para sembrar de 2da`);
          }
        }
        // De segunda solo cuando es gruesa sobre fina; si no, el orden lo deduce startCrop.
        const second = getSeasonTypeForCrop(String(savedCmd.crop ?? '')) === 'gruesa' && pr.type === 'resolved'
          && (await this.cropService.getActive(pr.plotId))?.season_type === 'fina';
        return this.handleCommand({ ...savedCmd, ...(second ? { __cropOrder: 2 } : {}) } as ParsedCommand, userId, user, settings);
      }

      case 'sow_replace_cancel': {
        return { messages: ['👍 No toqué nada: la campaña activa sigue como estaba y la siembra nueva no se registró.\nSi iba en otro lote, mandámela con el nombre del lote.'] };
      }

      case 'sow_crop': {
        // Hardening: date range guard.
        {
          const { validateDate } = await import('../../utils/value-validator.js');
          const dateCheck = validateDate(cmd.eventDate as string ?? null, 'fecha de siembra');
          if (!dateCheck.ok) return { messages: [dateCheck.reason] };
        }
        if (isPlaceholder(cmd.crop)) {
          return {
            messages: ['🌱 ¿Qué cultivo sembraste? (ej: soja, maíz, trigo, girasol)'],
            sideEffects: {
              setPendingActivity: {
                command: 'sow_crop',
                data: { ...cmd, _needs: 'crop' },
                missing: ['crop'],
                askPrompt: '🌱 ¿Qué cultivo sembraste? (ej: soja, maíz, trigo, girasol)',
              },
              offerForm: sowFormOffer({ ...cmd, crop: null } as ParsedCommand, { keepPlot: true }),
            },
          };
        }
        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null
        );
        const plotResult = await this.resolveActivityPlot(userId, resolved);

        if (plotResult.type === 'no_plots') {
          return this.buildNoPlotsResponse(userId, 'siembra', cmd);
        }

        if (plotResult.type === 'ask_user') {
          return this.withFormOffer(this.buildAskPlotResponse(cmd.__answeredByChat === true && cmd.crop ? `siembra de ${String(cmd.crop).toLowerCase()}` : 'siembra', plotResult.plots, cmd, cmd.__answeredByChat === true || !sowFormOffer(cmd)), sowFormOffer(cmd));
        }

        // "soja de segunda" puede llegar dentro del nombre del cultivo: el orden
        // va a la campaña (crop_order), el cultivo queda limpio.
        const { extractCropOrderCue } = await import('../../utils/lexicon.js');
        const cropOrderCue = extractCropOrderCue(`${cmd.crop ?? ''} ${(cmd.originalText as string | null) ?? ''}`);
        const crop = String(cmd.crop).replace(/\s+(?:de\s+)?(?:segunda|2da|2a|primera|1ra|1a)\s*$/i, '').trim();
        let sowedHa = cmd.hectares != null ? Number(cmd.hectares) : null;
        if (sowedHa != null && sowedHa <= 0) {
          return { messages: ['⚠️ La superficie sembrada debe ser mayor a 0 ha.'] };
        }
        // Partial-plot language without an explicit number: "sembré la mitad del
        // lote" / "un tercio" / "el 30%". Resolve to ha from the plot area so the
        // campaign stores the real sown surface instead of silently using the
        // full lote (the live friction Juan hit).
        if (sowedHa == null) {
          const sowOriginalText = (cmd.originalText as string | null) || '';
          const { hasPartialAreaCue, resolvePartialArea } = await import('../../utils/partial-area.js');
          if (hasPartialAreaCue(sowOriginalText)) {
            try {
              const { getPlotById } = await import('../../services/expenses.js');
              const plotInfo = await getPlotById(plotResult.plotId, userId);
              const areaHa = plotInfo?.area_hectares ? Number(plotInfo.area_hectares) : null;
              const partial = resolvePartialArea(sowOriginalText, areaHa);
              if (partial != null) sowedHa = partial;
            } catch { /* non-blocking — sow without partial area */ }
          }
        }
        // Superficie sembrada mayor que la del lote: se topea al lote (con aviso en
        // la confirmación). Antes solo avisaba y guardaba 150 ha en un lote de 100,
        // y el rinde total se calculaba después sobre esas 150 (auditoría de datos,
        // nov 2026). Las tandas adicionales ya se topeaban.
        let sowCappedFrom: number | null = null;
        if (sowedHa != null && cmd.__fromForm !== true) {
          try {
            const { getPlotById: getPlotForSowCap } = await import('../../services/expenses.js');
            const plotForSowCap = await getPlotForSowCap(plotResult.plotId, userId);
            const lotHa = plotForSowCap?.area_hectares ? Number(plotForSowCap.area_hectares) : null;
            if (lotHa && sowedHa > lotHa) {
              console.warn(`[INTERCEPT] sow_crop: ${sowedHa} ha > lote de ${lotHa} ha → topeo al lote plot=${plotResult.plotId}`);
              sowCappedFrom = sowedHa;
              sowedHa = lotHa;
            }
          } catch { /* non-blocking */ }
        }
        // GUARD anti-pisada (Jul 2026): sembrar un cultivo DISTINTO en un lote
        // con campaña activa cerraba la anterior EN SILENCIO — en vivo, "y
        // sembré 130ha de maíz" heredó el lote del contexto y pisó la soja de
        // 10ha sembrada minutos antes. Ahora preguntamos con botones (regla:
        // nada de preguntas sueltas). En bulkMode no se puede bloquear → se
        // mantiene el auto-close con nota, como siempre.
        const replaceGuard = await this.buildSowReplaceGuard(cmd, plotResult.plotId, plotResult.fieldName, plotResult.plotName, crop);
        // Solo si el usuario NO nombró el lote y tiene otro para elegir: el
        // formulario no puede reemplazar una campaña (con un único lote lo
        // precargaría y lo rechazaría).
        if (replaceGuard) {
          const otherPlots = !cmd.plotName && (await computeFormOptions('sow_crop', Number(userId))).plots.length > 1;
          return otherPlots ? this.withFormOffer(replaceGuard, sowFormOffer(cmd)) : replaceGuard;
        }

        const variety = (cmd.variety as string | null | undefined) ?? null;

        // FORMULARIO que repite una siembra que ya está (mismo cultivo activo en
        // el lote): startCrop devuelve la campaña existente sin escribir y el
        // formulario contestaba "No lo pude guardar: 🌱 Siembra registrada"
        // (QA formularios, oct 2026). Si trae datos nuevos se completan; si no,
        // se dice que ya estaba. Solo formularios: en el chat una segunda
        // "sembré soja en el Norte" sigue como siempre.
        if (cmd.__fromForm === true) {
          const sameActive = await this.cropService.getActive(plotResult.plotId);
          if (sameActive && !startsNewCampaign(sameActive, toISODateAR(cmd.eventDate as Date | string | null)) && sameActive.crop.toLowerCase() === crop.toLowerCase()) {
            const sameLabel = formatPlotLocation(plotResult.fieldName, plotResult.plotName);
            const season = formatSeasonLabel(sameActive.season_year, sameActive.season_type);
            const changes: string[] = [];
            const currentHa = sameActive.sowed_hectares != null ? Number(sameActive.sowed_hectares) : null;
            const newHa = sowedHa != null && sowedHa !== currentHa ? sowedHa : null;
            const currentVariety = (sameActive as { variety?: string | null }).variety ?? null;
            const newVariety = variety && variety !== currentVariety ? variety : null;
            if (newHa != null) changes.push(`📐 ${newHa.toLocaleString('es-AR')} ha sembradas`);
            if (newVariety) changes.push(`🧬 Variedad: ${newVariety}`);
            if (changes.length === 0) {
              console.log(`[INTERCEPT] sow_crop (form) repetido sin datos nuevos: lote ${plotResult.plotId} ya tiene ${crop}`);
              return {
                messages: [`🌱 Esa siembra ya estaba registrada: *${cap(crop)}* en ${sameLabel} (campaña ${season}). No había nada nuevo para sumar.`],
                alreadyRecorded: true,
              };
            }
            await this.repo.updateCampaignSowing(sameActive.id, { sowedHectares: newHa, variety: newVariety });
            console.log(`[INTERCEPT] sow_crop (form) repetido: campaña ${sameActive.id} actualizada (${changes.length} datos)`);
            return {
              messages: [`🌱 *Siembra actualizada*\n*${cap(crop)}* en ${sameLabel}\n📅 Campaña ${season}\n${changes.join('\n')}`],
            };
          }
        }

        // Densidad ("350 mil semillas/ha"): no se modela, pero va a las notas del
        // evento para no descartarla en silencio (P2-15, QA sep 2026).
        const seedDensity = (cmd.seedDensity as string | null | undefined) ?? null;

        // Siembra PARCIAL en tandas: "sembré 40 ha de soja" un día y "sembré otras
        // 60 ha" otro. startCrop devuelve la campaña existente sin tocarla, así que
        // la segunda tanda se perdía (AGR-8). Se suma si es otro día o el mensaje
        // dice que es superficie adicional; si no, puede ser el mismo mensaje
        // reenviado y no se suma. Tope: la superficie del lote.
        if (sowedHa && sowedHa > 0 && cmd.__fromForm !== true) {
          const sameActive = await this.cropService.getActive(plotResult.plotId);
          if (sameActive && !startsNewCampaign(sameActive, toISODateAR(cmd.eventDate as Date | string | null)) && sameActive.crop.toLowerCase() === crop.toLowerCase() && sameActive.sowed_hectares != null) {
            const { mentionsAdditionalArea } = await import('../../utils/lexicon.js');
            const eventISO = toISODateAR(cmd.eventDate as Date | string | null) ?? toISODateAR(new Date());
            const startISO = toISODateAR(sameActive.start_date as Date | string | null);
            if ((startISO && eventISO !== startISO) || mentionsAdditionalArea((cmd.originalText as string | null) || '')) {
              const { getPlotById } = await import('../../services/expenses.js');
              const plotInfo = await getPlotById(plotResult.plotId, userId);
              const areaHa = plotInfo?.area_hectares ? Number(plotInfo.area_hectares) : null;
              const prevHa = Number(sameActive.sowed_hectares);
              const total = areaHa ? Math.min(prevHa + sowedHa, areaHa) : prevHa + sowedHa;
              await this.repo.updateCampaignSowing(sameActive.id, { sowedHectares: total, variety });
              await this.repo.saveDomainEvent(userId, {
                plotId: plotResult.plotId, plotCropId: sameActive.id, eventType: 'planting',
                eventDate: cmd.eventDate as Date | null, crop, product: variety,
                // Lo que SUMÓ (topeado al lote): borrar la tanda resta esto.
                quantity: total - prevHa, unit: 'ha',
                notes: seedDensity ? `densidad: ${seedDensity}` : null,
              });
              console.log(`[INTERCEPT] sow_crop tanda adicional: campaña ${sameActive.id} ${prevHa} + ${sowedHa} → ${total} ha`);
              const plotLabelAdd = formatPlotLocation(plotResult.fieldName, plotResult.plotName);
              let addMsg = `🌱 *Siembra registrada*\n*${cap(crop)}* en ${plotLabelAdd}\n📐 +${sowedHa.toLocaleString('es-AR')} ha — ya van *${total.toLocaleString('es-AR')}*${areaHa ? ` de ${areaHa.toLocaleString('es-AR')} ha` : ' ha'}`;
              if (areaHa && prevHa + sowedHa > areaHa) {
                addMsg += `\n\n⚠️ Con esta tanda se pasaba de las *${areaHa.toLocaleString('es-AR')} ha* del lote: lo dejé en el total del lote. Revisá la superficie.`;
              }
              return { messages: [addMsg] };
            }
          }
          // Mismo cultivo, misma campaña y SIN señal de superficie adicional: es el
          // mismo registro repetido o una corrección ("sembré soja en el Norte" y
          // después "sembré 60 ha de soja en el Norte"). startCrop devuelve la
          // campaña existente sin tocarla, así que antes el bot confirmaba "60 ha
          // sembradas" con las ha viejas en la base y guardaba un segundo evento
          // duplicado (auditoría de datos, nov 2026). Ahora: igual → no duplica;
          // distinta → actualiza la superficie y lo dice.
          if (sameActive && !startsNewCampaign(sameActive, toISODateAR(cmd.eventDate as Date | string | null)) && sameActive.crop.toLowerCase() === crop.toLowerCase()) {
            const { getPlotById } = await import('../../services/expenses.js');
            const plotInfo = await getPlotById(plotResult.plotId, userId);
            const areaHa = plotInfo?.area_hectares ? Number(plotInfo.area_hectares) : null;
            const newHa = areaHa ? Math.min(sowedHa, areaHa) : sowedHa;
            const prevHa = sameActive.sowed_hectares != null ? Number(sameActive.sowed_hectares) : null;
            const plotLabelRep = formatPlotLocation(plotResult.fieldName, plotResult.plotName);
            if (prevHa === newHa) {
              console.log(`[INTERCEPT] sow_crop repetida sin cambios: campaña ${sameActive.id} ya tenía ${newHa} ha — no duplico el evento`);
              return { messages: [`🌱 Esa siembra ya estaba registrada: *${cap(crop)}* en ${plotLabelRep}, 📐 ${newHa.toLocaleString('es-AR')} ha. No la dupliqué.`] };
            }
            await this.repo.updateCampaignSowing(sameActive.id, { sowedHectares: newHa, variety });
            console.log(`[INTERCEPT] sow_crop corrige superficie: campaña ${sameActive.id} ${prevHa ?? 'lote entero'} → ${newHa} ha`);
            let repMsg = `🌱 *Siembra actualizada*\n*${cap(crop)}* en ${plotLabelRep}\n📐 ${prevHa != null ? `${prevHa.toLocaleString('es-AR')} → ` : 'lote entero → '}*${newHa.toLocaleString('es-AR')} ha*\n\n_Si eran ${sowedHa.toLocaleString('es-AR')} ha MÁS, decime "otras ${sowedHa.toLocaleString('es-AR')} ha" y las sumo._`;
            if (areaHa && sowedHa > areaHa) repMsg += `\n\n⚠️ El lote tiene *${areaHa.toLocaleString('es-AR')} ha*: lo dejé en ese total.`;
            return { messages: [repMsg] };
          }
        }

        // Form-first: la siembra nueva se revisa en el formulario antes de guardar.
        {
          const review = reviewInForm(cmd, sowFormOffer({
            ...cmd, plotName: plotResult.plotName, fieldName: plotResult.fieldName, crop, hectares: sowedHa, variety,
            eventDate: toISODateAR(cmd.eventDate as Date | string | null),
          } as ParsedCommand, { keepPlot: true }));
          if (review) return review;
        }
        const forcedOrder = (cmd.__cropOrder as 1 | 2 | undefined) ?? cropOrderCue;
        const { cropRow, closedPrevious } = await this.cropService.startCrop(userId, plotResult.plotId, crop, cmd.eventDate as Date | string | null, sowedHa, variety, { cropOrder: forcedOrder, closeReason: (cmd.__closeReason as string | null) ?? null });
        const label = formatSeasonLabel(cropRow.season_year, cropRow.season_type);
        const plotLabel = formatPlotLocation(plotResult.fieldName, plotResult.plotName);

        // Save domain event for planting (variedad como producto, densidad en notas)
        await this.repo.saveDomainEvent(userId, {
          plotId: plotResult.plotId,
          plotCropId: cropRow.id,
          eventType: 'planting',
          eventDate: cmd.eventDate as Date | null,
          crop,
          product: variety,
          notes: seedDensity ? `densidad: ${seedDensity}` : null,
        });

        // Acción principal PRIMERO; el cierre de campaña previa como nota.
        const order = (cropRow as { crop_order?: number | null }).crop_order;
        let sowMsg = `🌱 *Siembra registrada*\n*${cap(crop)}${order === 2 ? ' de 2da' : ''}* en ${plotLabel}\n📅 Campaña ${label}`;
        if (sowedHa) sowMsg += `\n📐 ${sowedHa.toLocaleString('es-AR')} ha sembradas`;
        if (variety) sowMsg += `\n🧬 Variedad: ${variety}`;
        if (seedDensity) sowMsg += `\n🌱 Densidad: ${seedDensity}`;

        // Warn if sowed hectares exceed plot area
        if (sowedHa) {
          try {
            const { getPlotById } = await import('../../services/expenses.js');
            const plotInfo = await getPlotById(plotResult.plotId, userId);
            const areaHa = plotInfo?.area_hectares ? Number(plotInfo.area_hectares) : null;
            if (sowCappedFrom != null) {
              sowMsg += `\n\n⚠️ Dijiste *${sowCappedFrom.toLocaleString('es-AR')} ha* pero el lote tiene *${(areaHa ?? sowedHa).toLocaleString('es-AR')} ha*: lo dejé en el total del lote. Si la superficie del lote está mal, corregila y volvé a cargar la siembra.`;
            }
          } catch { /* non-critical */ }
        }

        if (closedPrevious) {
          sowMsg += closedPrevious.harvested_at
            ? `\n📋 _Cerré la campaña de ${closedPrevious.crop.toLowerCase()} (ya cosechada)${order === 2 ? ': esta va de segunda' : ''}. El rinde lo podés cargar cuando quieras._`
            : `\n📋 _Campaña anterior de ${closedPrevious.crop.toLowerCase()} cerrada sin cosecha${sowCloseReasonLabel(cmd.__closeReason) ? `. Motivo: ${sowCloseReasonLabel(cmd.__closeReason)}` : ''}. Queda en el historial._`;
        }
        return { messages: [sowMsg] };
      }

      case 'harvest_crop': {
        // Hardening: date range guard.
        {
          const { validateDate } = await import('../../utils/value-validator.js');
          const dateCheck = validateDate(cmd.eventDate as string ?? null, 'fecha de cosecha');
          if (!dateCheck.ok) return { messages: [dateCheck.reason] };
        }
        // Resolve plot FIRST so we can infer crop from the plot's active or
        // recently-harvested campaign before deciding to ask the user.
        // Herencia de contexto SOLO con señal (mismo criterio que gastos):
        // "coseché 3000 kg" a secas tras consultar OTRO lote heredaba ese lote
        // y escribía cosecha+rinde+botón de cierre en la campaña equivocada
        // (hermano del bug de siembra, auditoría Jul 2026). Con señal ("y
        // coseché...", "ahí") sí hereda; sin señal y 2+ lotes → pregunta.
        const harvestAllowCtx = hasPlotContextSignal(cmd.originalText as string | null);
        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null,
          { allowContextStackFallback: harvestAllowCtx }
        );
        let plotResult = await this.resolveActivityPlot(userId, resolved);

        // Per-truck loads disambiguation: when the user fires "Pedro 30tn"
        // right after harvesting, the agent emits loads[] without plot. The
        // intent is to attach to a TODAY's harvest. Prefer that over
        // last_plot_id (which could be any activity).
        const hasLoads = Array.isArray(cmd.loads) && (cmd.loads as unknown[]).length > 0;
        if (plotResult.type === 'ask_user' && hasLoads && !cmd.plotName && !cmd.fieldName) {
          const harvestsToday = await this.repo.findHarvestsToday(userId);

          if (harvestsToday.length === 1) {
            // Don't silently auto-assign — confirm with the user. Previously we
            // pegged the cargas to the only same-day cosecha without asking,
            // which created mis-attributed loads when the user actually meant
            // something else (different lot, or a sale, etc.).
            const h = harvestsToday[0];
            const cropLabel = h.crop ? ` (${h.crop})` : '';
            const loadsCount = (cmd.loads as unknown[]).length;
            // Botón que REPITE el comando con el lote, más pending para la
            // respuesta escrita. Antes era texto suelto: "sí" contestaba "no hay
            // nada pendiente" y las cargas se perdían (AGR-11, invariante 5).
            const ask = `🚛 Hoy cosechaste en *${h.plot_name}*${cropLabel} (en ${h.field_name}).\n\n¿Sumo estas ${loadsCount} carga${loadsCount > 1 ? 's' : ''} a esa cosecha?${(h as { campaign_closed?: boolean }).campaign_closed ? `
_Esa campaña ya está cerrada: las cargas se suman igual y actualizan su rinde._` : ''}`;
            return {
              messages: [],
              interactive: {
                type: 'buttons' as const,
                body: ask,
                buttons: [
                  { id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, plotName: h.plot_name, fieldName: h.field_name }))}`, title: 'Sí, sumarlas' },
                  dismissButton('No', '👌 No las sumé a ese lote. Decime a qué lote van estas cargas, o escribí *cancelar* para no cargarlas.'),
                ],
              },
              sideEffects: { setPendingActivity: { command: 'harvest_crop', data: { ...cmd }, missing: ['plot'], askPrompt: `📍 ¿A qué lote van estas cargas? (ej: ${h.plot_name})` } },
            };
          } else if (harvestsToday.length >= 2) {
            // Varias cosechas hoy: un botón por lote (repite el comando con ese
            // lote) + pending para la respuesta escrita (AGR-11).
            const ask = `🚛 Hoy cosechaste en *${harvestsToday.length} lotes*. ¿A cuál asigno estas cargas?`;
            return {
              messages: [],
              interactive: {
                type: 'buttons' as const,
                body: ask,
                buttons: harvestsToday.slice(0, 3).map(h => ({
                  id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, plotName: h.plot_name, fieldName: h.field_name }))}`,
                  title: String(h.plot_name).slice(0, 20),
                })),
              },
              sideEffects: { setPendingActivity: { command: 'harvest_crop', data: { ...cmd }, missing: ['plot'], askPrompt: '📍 ¿A qué lote van estas cargas?' } },
            };
          }
          // 0 harvests today → fall through to ask_user (existing behavior)
        }

        // Rinde sin lote después de cosechar hoy ("Rindió 500 tn" tras "Coseché
        // los tres lotes", justo lo que invita el "¿Ya sabés cuánto rindió?"):
        // se pregunta si es de ESAS cosechas, con [Repartir en los N] que lo
        // reparte por superficie (answerPendingWithSeveralPlots). Antes se
        // preguntaba "¿En qué lote?" con todos los lotes del usuario y "en
        // todos los del campo 2" no se podía repartir (prod 14 oct 2026).
        const hasYield = Number(cmd.yieldKg) > 0 || Number(cmd.yieldKgPerHa) > 0;
        if (plotResult.type === 'ask_user' && !hasLoads && hasYield && !cmd.plotName) {
          const today = await this.repo.findHarvestsToday(userId);
          const fieldName = cmd.fieldName as string | null;
          const harvested = fieldName ? today.filter(h => compactEntityName(h.field_name) === compactEntityName(fieldName)) : today;
          if (harvested.length >= 1) {
            const yieldLabel = Number(cmd.yieldKg) > 0
              ? `${(Number(cmd.yieldKg) / 1000).toLocaleString('es-AR', { maximumFractionDigits: 1 })} tn`
              : `${(Number(cmd.yieldKgPerHa) / 100).toLocaleString('es-AR', { maximumFractionDigits: 1 })} qq/ha`;
            const names = harvested.map(h => `*${h.plot_name}*`).join(', ').replace(/, ([^,]*)$/, ' y $1');
            const several = harvested.length >= 2;
            const ask = several
              ? `📊 Hoy cosechaste ${names}. ¿Las ${yieldLabel} son de todos? Si es así, ${Number(cmd.yieldKg) > 0 ? 'las reparto según la superficie de cada lote' : 'les pongo ese rinde a cada uno'}; si no, decime de qué lote.`
              : `📊 ¿Las ${yieldLabel} son de la cosecha de hoy en ${names}?`;
            const plotButtons = harvested.slice(0, several ? 9 : 1).map(h => ({
              id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, plotName: h.plot_name, fieldName: h.field_name }))}`,
              title: several ? String(h.plot_name).slice(0, 20) : 'Sí',
            }));
            console.log(`[INTERCEPT] harvest_crop rinde sin lote: ${harvested.length} cosecha(s) de hoy (${harvested.map(h => h.plot_name).join(', ')}) → pregunto si es de esas`);
            return {
              messages: [],
              // Con 3 o más lotes no entran en botones: lista con todos.
              interactive: several && plotButtons.length > 2 ? {
                type: 'list' as const,
                body: ask,
                buttonText: 'Elegir',
                sections: [{ title: 'Rinde', rows: [{ id: PENDING_ALL_PLOTS_ID, title: `Repartir en los ${harvested.length}`.slice(0, 24) }, ...plotButtons.map(b => ({ id: b.id, title: b.title.slice(0, 24) }))] }],
              } : {
                type: 'buttons' as const,
                body: ask,
                buttons: several
                  ? [{ id: PENDING_ALL_PLOTS_ID, title: `Repartir en los ${harvested.length}`.slice(0, 20) }, ...plotButtons]
                  : [...plotButtons, dismissButton('No', '👌 Entonces decime de qué lote es ese rinde, o escribí *cancelar* para no cargarlo.')],
              },
              sideEffects: {
                setPendingActivity: {
                  command: 'harvest_crop',
                  data: { ...cmd, __candidatePlots: harvested.map(h => ({ id: h.plot_id, name: h.plot_name })) },
                  missing: ['plot'],
                  askPrompt: ask,
                },
              },
            };
          }
        }

        if (plotResult.type === 'no_plots') {
          return this.buildNoPlotsResponse(userId, 'cosecha', cmd);
        }

        if (plotResult.type === 'ask_user') {
          return this.withFormOffer(this.buildAskPlotResponse('cosecha', plotResult.plots, cmd, cmd.__answeredByChat === true || !harvestFormOffer(cmd)), harvestFormOffer(cmd));
        }

        // Crop inference: when the agent didn't pass a crop, try active first,
        // then a recently-harvested-but-no-yield campaign (so "cosechamos X kg
        // en lote Y" works even when the campaign was already closed without a
        // yield, which is exactly how users follow our "cargá el rinde" hint).
        let crop = (cmd.crop as string) ?? null;
        let retroYieldOnExisting: { id: number; crop: string } | null = null;
        if (isPlaceholder(crop)) {
          const active = await this.cropService.getActive(plotResult.plotId);
          if (active) {
            crop = active.crop;
          } else {
            const recentNoYield = await this.cropService.findRecentHarvestedNoYield(plotResult.plotId);
            if (recentNoYield) {
              crop = recentNoYield.crop;
              retroYieldOnExisting = { id: recentNoYield.id, crop: recentNoYield.crop };
            }
          }
        }

        if (isPlaceholder(crop)) {
          return {
            messages: ['🌾 ¿Qué cultivo cosechaste? (ej: soja, maíz, trigo, girasol)'],
            sideEffects: {
              setPendingActivity: {
                command: 'harvest_crop',
                data: { ...cmd, _needs: 'crop' },
                missing: ['crop'],
                askPrompt: '🌾 ¿Qué cultivo cosechaste? (ej: soja, maíz, trigo, girasol)',
              },
              offerForm: harvestFormOffer(cmd, { keepPlot: true }),
            },
          };
        }
        const yieldKgRaw = cmd.yieldKg != null ? Number(cmd.yieldKg) : null;
        const yieldKgPerHa = cmd.yieldKgPerHa != null ? Number(cmd.yieldKgPerHa) : null;
        // Un rinde negativo o en cero no es un rinde: en la base había una cosecha de
        // -500 kg (auditoría de datos, nov 2026). Se pide de nuevo, nunca se guarda.
        if ((yieldKgRaw != null && !(yieldKgRaw > 0)) || (yieldKgPerHa != null && !(yieldKgPerHa > 0))) {
          console.warn(`[INTERCEPT] harvest_crop: rinde no positivo descartado (kg=${yieldKgRaw}, kg/ha=${yieldKgPerHa})`);
          return { messages: ['⚠️ El rinde tiene que ser mayor a 0. Mandame la cosecha de nuevo con el rinde correcto (ej: "rindió 42 qq/ha" o "sacamos 130 tn").'] };
        }
        let yieldNotes = (cmd.yieldNotes as string) || null;
        const plotLabel = formatPlotLocation(plotResult.fieldName, plotResult.plotName);

        // Las hectáreas cosechadas nunca pasan de lo que falta cosechar (sembradas
        // o, si no hay, las del lote): `addHarvestedHectares` ya las topeaba pero el
        // rinde se calculaba con el número crudo — "cosechamos 150 ha, 40 qq/ha" en
        // un lote de 100 ha guardaba 600 tn y 6.000 kg/ha (auditoría de datos, nov 2026).
        if (cmd.hectares != null && Number(cmd.hectares) > 0) {
          const asked = Number(cmd.hectares);
          const activeCap = await this.cropService.getActive(plotResult.plotId);
          const { getPlotById: getPlotCap } = await import('../../services/expenses.js');
          const plotCap = await getPlotCap(plotResult.plotId, userId);
          const capHa = activeCap?.sowed_hectares ? Number(activeCap.sowed_hectares)
            : (plotCap?.area_hectares ? Number(plotCap.area_hectares) : null);
          const alreadyHa = activeCap?.harvested_hectares ? Number(activeCap.harvested_hectares) : 0;
          if (capHa && asked + alreadyHa > capHa) {
            const remaining = capHa - alreadyHa;
            const allowed = remaining > 0 ? Math.min(asked, remaining) : Math.min(asked, capHa);
            const note = `ha ajustadas: dijiste ${asked}, ${remaining > 0 ? `faltaban ${remaining}` : `el lote tiene ${capHa}`}`;
            console.warn(`[INTERCEPT] harvest_crop: hectáreas ${asked} → ${allowed} (tope ${capHa}, ya cosechadas ${alreadyHa}) plot=${plotResult.plotId}`);
            (cmd as Record<string, unknown>).hectares = allowed;
            yieldNotes = yieldNotes ? `${yieldNotes} · ${note}` : note;
          }
        }

        // Resolve effective yield: if user gave rate (kg/ha), compute total; if total, use as-is.
        // When BOTH come, validate they agree (within 5% tolerance). Disagreement is almost
        // always a hallucination from the agent — bail and ask the user which one is right
        // instead of silently picking one.
        let yieldKg = yieldKgRaw;
        let computedKgPerHa: number | null = null;
        if (yieldKgPerHa != null || yieldKgRaw != null) {
          const { getPlotById: getPlotForYield } = await import('../../services/expenses.js');
          const plotForYield = await getPlotForYield(plotResult.plotId, userId);
          // Superficie SEMBRADA de la campaña activa primero: con siembra
          // parcial (40 de 60 ha), rate × área del lote inflaba la producción
          // 50% (test fuerte Ago 2026: 65 qq/ha → 390 tn en vez de 260).
          const activeForYield = await this.cropService.getActive(plotResult.plotId);
          const sowedForYield = activeForYield?.sowed_hectares ? Number(activeForYield.sowed_hectares) : null;
          // Avance parcial ("cosechamos 40 ha del Norte, rindió 42 qq/ha"): el
          // total de ESTE mensaje es rate × ha COSECHADAS, no × sembradas.
          // QA siembra/cosecha 9 sep 2026 (P0-1): 42 qq/ha × 100 ha sembradas
          // dio 420 tn en vez de 168, y de ahí salían el flete, el costo/tn y
          // el rinde por cultivo.
          const harvestedNowHa = cmd.hectares != null && Number(cmd.hectares) > 0 ? Number(cmd.hectares) : null;
          const areaHa = harvestedNowHa ?? sowedForYield ?? (plotForYield?.area_hectares ? Number(plotForYield.area_hectares) : null);

          if (yieldKgPerHa != null && yieldKgRaw != null && areaHa) {
            const impliedTotal = Math.round(yieldKgPerHa * areaHa);
            const diffPct = Math.abs(impliedTotal - yieldKgRaw) / Math.max(impliedTotal, yieldKgRaw);
            if (diffPct > 0.05) {
              return { messages: [
                `🤔 Me mandaste dos rindes distintos para *${plotLabel}* (${areaHa} ha):\n` +
                `   • Total: ${yieldKgRaw.toLocaleString('es-AR')} kg\n` +
                `   • Por hectárea: ${yieldKgPerHa.toLocaleString('es-AR')} kg/ha (= ${impliedTotal.toLocaleString('es-AR')} kg)\n\n` +
                `¿Cuál uso? Reenvialo con uno solo.`
              ] };
            }
          }

          if (yieldKgPerHa != null) {
            computedKgPerHa = yieldKgPerHa;
            yieldKg = areaHa ? Math.round(yieldKgPerHa * areaHa) : null;
            // No plot area → can't compute the total. Persist the rate in notes
            // so the yield isn't lost (the campaign report can still show it).
            if (!areaHa) {
              const rateNote = `rinde: ${yieldKgPerHa.toLocaleString('es-AR')} kg/ha (falta cargar superficie del lote)`;
              yieldNotes = yieldNotes ? `${yieldNotes} · ${rateNote}` : rateNote;
            }
          } else if (yieldKgRaw != null && areaHa) {
            computedKgPerHa = Math.round(yieldKgRaw / areaHa);
          }
        }
        // "rindió 40 kg/ha": casi siempre eran 40 qq/ha. Se pregunta antes de guardar.
        if (yieldKgPerHa != null && looksLikeQuintalsAsKg(yieldKgPerHa, crop) && cmd.__yieldConfirmed !== true) {
          console.warn(`[INTERCEPT] harvest_crop: ${yieldKgPerHa} kg/ha de ${crop} parece quintales plot=${plotResult.plotId}`);
          if ((cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true) {
            const note = `rinde no cargado: ${yieldKgPerHa} kg/ha parece ser en quintales`;
            yieldNotes = yieldNotes ? `${yieldNotes} · ${note}` : note;
            yieldKg = null;
            computedKgPerHa = null;
          } else {
            const asQq = { ...cmd, yieldKgPerHa: yieldKgPerHa * 100, yieldKg: null, __yieldConfirmed: true };
            return {
              messages: [],
              needsConfirmation: true,
              interactive: {
                type: 'buttons' as const,
                body: `⚠️ *${yieldKgPerHa} kg/ha* de ${crop} en *${plotLabel}* es muy poco. ¿Eran *${yieldKgPerHa} quintales* por hectárea?`,
                buttons: [
                  { id: `cmdtok_${callbackPayloadStore.set(JSON.stringify(asQq))}`, title: `Fueron ${yieldKgPerHa} qq/ha` },
                  { id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, __yieldConfirmed: true }))}`, title: `Sí, ${yieldKgPerHa} kg/ha` },
                  dismissButton('Corregir', '✏️ Dale, no guardé ese rinde. Mandámelo de nuevo con el número correcto.'),
                ],
              },
            };
          }
        }
        // Rinde por encima del techo del cultivo ("42 tn/ha" de soja, un kg/ha
        // tipeado como qq/ha): casi seguro un error de unidades. No se guarda sin
        // preguntar (auditoría de datos, nov 2026). Botones: confirmar o corregir.
        // En bulkMode los handlers no bloquean (invariante 7): el rinde se descarta
        // con aviso y el resto de la cosecha se guarda.
        if (computedKgPerHa != null && exceedsYieldCeiling(computedKgPerHa, crop) && cmd.__yieldConfirmed !== true) {
          const kgHa = Math.round(computedKgPerHa);
          const maxQq = Math.round(yieldCeilingKgPerHa(crop) / 100);
          console.warn(`[INTERCEPT] harvest_crop: rinde ${kgHa} kg/ha de ${crop} supera el techo (${maxQq * 100}) plot=${plotResult.plotId}`);
          if ((cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true) {
            const note = `rinde no cargado: ${kgHa.toLocaleString('es-AR')} kg/ha parece un error`;
            yieldNotes = yieldNotes ? `${yieldNotes} · ${note}` : note;
            yieldKg = null;
            computedKgPerHa = null;
          } else {
            return {
              messages: [],
              needsConfirmation: true,
              interactive: {
                type: 'buttons' as const,
                body: `⚠️ *${kgHa.toLocaleString('es-AR')} kg/ha* (${Math.round(kgHa / 100)} qq/ha) de ${crop} en *${plotLabel}* es mucho más de lo habitual (más de ${maxQq} qq/ha).\n\n¿Está bien? Si fue un error de unidades, tocá Corregir y mandame de nuevo la cosecha con el rinde correcto.`,
                buttons: [
                  { id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, __yieldConfirmed: true }))}`, title: 'Sí, es correcto' },
                  // Desde un formulario, corregir = volver a abrirlo.
                  ((cmd as Record<string, unknown>).__fromForm ? { id: 'form_open_harvest', title: 'Corregir' } : dismissButton('Corregir', '✏️ Dale, no lo guardé. Mandámelo de nuevo con el dato correcto.')),
                ],
              },
            };
          }
        }
        // Con hectáreas parciales, el rinde de ESTE mensaje se SUMA al de los
        // días anteriores (día 1: 40 ha → 168 tn; día 2: otras 60 ha → +252 tn)
        // en vez de pisarlo. Sin hectáreas ("rindió 42 qq/ha", "sacamos 130 tn")
        // sigue siendo el total de la campaña.
        const accumulateYield = cmd.hectares != null && Number(cmd.hectares) > 0 && yieldKg != null && yieldKg > 0;

        // Retroactive yield-load on a recently-harvested-but-no-yield campaign
        // (active or closed). The user said "cosechamos X kg en lote Y" without
        // a crop and we matched a no-yield campaign earlier — load the yield
        // there and return, instead of trying to register a new harvest (which
        // would fail because the campaign may already be closed).
        if (retroYieldOnExisting && yieldKg != null && yieldKg > 0) {
          const updated = await this.cropService.updateYield(retroYieldOnExisting.id, yieldKg, yieldNotes);
          if (updated) {
            const kgLabel = yieldKg.toLocaleString('es-AR');
            const perHa = computedKgPerHa ? ` (${computedKgPerHa.toLocaleString('es-AR')} kg/ha)` : '';
            return { messages: [`✅ Rinde de *${retroYieldOnExisting.crop}* cargado en *${plotLabel}*: ${kgLabel} kg${perHa}`] };
          }
        }

        // Dedup: check if there's already a harvest event for this plot today
        const rawLoads = Array.isArray(cmd.loads) ? cmd.loads as Array<{ driver_name: string; weight_kg: number; destination?: string; destinatario?: string; truck_plate?: string; humidity_pct?: number; quality_metrics?: Record<string, unknown>; gross_weight_kg?: number | null; tare_kg?: number | null; acopio_weight_kg?: number | null; carta_porte?: string | null; ctg?: string | null }> : null;
        // Un camión sin peso legible no se guarda con NaN (STK-20): se descarta y se avisa.
        const weightless = (rawLoads ?? []).filter(l => {
          const w = resolveDeclaredWeight(l) ?? Number(l.weight_kg);
          return !Number.isFinite(w) || w <= 0;
        });
        if (weightless.length > 0) {
          console.warn(`[INTERCEPT] harvest_crop: ${weightless.length} camión(es) sin peso descartado(s): ${weightless.map(l => l.driver_name).join(", ")}`);
        }
        const keptLoads = (rawLoads ?? []).filter(l => !weightless.includes(l));
        const loads = keptLoads.length > 0 ? keptLoads : null;
        const weightlessNote = weightless.length > 0
          ? `

⚠️ No guardé ${weightless.length === 1 ? "el camión" : "los camiones"} de *${weightless.map(l => l.driver_name || "sin chofer").join(", ")}*: falta el peso. Mandámelo con los kilos.`
          : "";
        // Humedad GENERAL de la cosecha (formulario, o "cosechamos al 14%" sin
        // camión): vale para los camiones que no traen la suya — entra en la
        // merma — y queda en el evento. Antes el handler no la leía y el dato se
        // pedía para descartarlo (QA formularios, oct 2026).
        const rawGeneralHumidity = (cmd.humidity_pct ?? cmd.humidityPct) as number | string | null | undefined;
        const generalHumidity = rawGeneralHumidity != null && rawGeneralHumidity !== ''
          && Number(rawGeneralHumidity) >= 0 && Number(rawGeneralHumidity) <= 50
          ? Number(rawGeneralHumidity) : null;
        if (generalHumidity != null && loads) {
          for (const l of loads) if (l.humidity_pct == null) l.humidity_pct = generalHumidity;
        }
        // El día de la cosecha es el del MENSAJE: camiones de "ayer" no se anexan a la de hoy (AGR-13).
        const existingEvent = await this.repo.findTodayHarvestEvent(userId, plotResult.plotId, toISODateAR(cmd.eventDate as Date | string | null));

        // Las dos asignaciones (evento existente y saveDomainEvent) devuelven
        // DomainEventRow. La forma con index signature de antes no lo aceptaba:
        // una interface no tiene index signature implícita.
        let savedEvent: DomainEventRow;
        let harvested: { id: number; season_year: number; season_type: string } | null = null;
        let isAppend = false;

        if (existingEvent) {
          // Validate crop matches before reusing existing event
          if (existingEvent.plot_crop_id) {
            const activeCrop = await this.cropService.getActive(plotResult.plotId);
            if (activeCrop && activeCrop.crop.toLowerCase() !== crop.toLowerCase()) {
              // Crop mismatch — be explicit about losing the loads the user sent
              // so they can re-send the right command with all the load data.
              const lostLoadsNote = loads && loads.length > 0
                ? `\n\n⚠️ Las *${loads.length} carga${loads.length > 1 ? 's' : ''}* no se guardaron. Reenvialas en un solo mensaje junto al cultivo correcto.`
                : '';
              return { messages: [`En *${plotLabel}* hay *${activeCrop.crop}* sembrado, no ${crop}.\nSi querés cosechar ${activeCrop.crop}, escribí:\n🌾 *cosechamos ${activeCrop.crop.toLowerCase()} en el lote ${plotResult.plotName}*${lostLoadsNote}`] };
            }
            if (activeCrop) harvested = activeCrop;
          }
          // Reuse existing event — just append loads
          savedEvent = existingEvent;
          isAppend = true;
        } else {
          // Form-first: la cosecha nueva se revisa en el formulario antes de guardar
          // (el formulario solo lista lotes con cultivo activo).
          if (await this.cropService.getActive(plotResult.plotId)) {
            const review = reviewInForm(cmd, harvestFormOffer({
              ...cmd, plotName: plotResult.plotName, fieldName: plotResult.fieldName,
              eventDate: toISODateAR(cmd.eventDate as Date | string | null),
            } as ParsedCommand, { keepPlot: true }));
            if (review) return review;
          }
          // Normal flow: register harvest.
          // P1-3: when the user confirmed "registrar siembra + cosecha" (button),
          // create the sow first so a named-crop harvest with no prior sow isn't
          // a dead-end.
          if ((cmd as ParsedCommand & { _autoSow?: boolean })._autoSow && crop && !(await this.cropService.getActive(plotResult.plotId))) {
            // Siembra implícita: con la fecha de la cosecha, nunca posterior a ella.
            await this.cropService.startCrop(userId, plotResult.plotId, crop, cmd.eventDate as Date | string | null, null);
            await this.repo.saveDomainEvent(userId, { plotId: plotResult.plotId, eventType: 'planting', eventDate: (cmd.eventDate as Date | null) ?? null, crop });
          }
          const harvestedResult = await this.cropService.harvestCrop(plotResult.plotId, crop, cmd.eventDate as Date | undefined, accumulateYield ? null : yieldKg, yieldNotes);

          if (!harvestedResult) {
            const active = await this.cropService.getActive(plotResult.plotId);
            const lostLoadsNote = loads && loads.length > 0
              ? `\n\n⚠️ Las *${loads.length} carga${loads.length > 1 ? 's' : ''}* no se guardaron (necesitás un cultivo activo primero). Sembrá el lote y volvé a mandar el mensaje completo con las cargas.`
              : '';
            if (active) {
              return { messages: [`En *${plotLabel}* hay *${active.crop}* sembrado, no ${crop}.\nSi querés cosechar ${active.crop}, escribí:\n🌾 *cosechamos ${active.crop.toLowerCase()} en el lote ${plotResult.plotName}*${lostLoadsNote}`] };
            }
            // No active campaign. If there's a recent no-yield campaign with
            // the same crop, treat this as a retroactive yield-load instead of
            // rejecting outright. Mirrors the no-crop path above.
            if (yieldKg != null && yieldKg > 0) {
              const recentNoYield = await this.cropService.findRecentHarvestedNoYield(plotResult.plotId);
              if (recentNoYield && recentNoYield.crop.toLowerCase() === crop.toLowerCase()) {
                const updated = await this.cropService.updateYield(recentNoYield.id, yieldKg, yieldNotes);
                if (updated) {
                  const kgLabel = yieldKg.toLocaleString('es-AR');
                  const perHa = computedKgPerHa ? ` (${computedKgPerHa.toLocaleString('es-AR')} kg/ha)` : '';
                  return { messages: [`✅ Rinde de *${recentNoYield.crop}* cargado en *${plotLabel}*: ${kgLabel} kg${perHa}`] };
                }
              }
            }
            // P1-3: instead of a dead-end, OFFER to register the sow + harvest
            // in one tap (only when a crop was named and we haven't already
            // auto-sowed this turn). Naive users just want to log "coseché maíz".
            if (crop && !(cmd as ParsedCommand & { _autoSow?: boolean })._autoSow) {
              // El comando ENTERO viaja por token (camiones, fecha, ha): el botón
              // repite exactamente esta cosecha, con la siembra adelante (AGR-7).
              const payload = callbackPayloadStore.set(JSON.stringify({
                ...cmd, command: 'harvest_crop',
                plotName: plotResult.plotName, fieldName: plotResult.fieldName, crop,
              }));
              const body = `🌾 No tengo una siembra de *${crop}* registrada en *${plotLabel}*. ¿La registro y cargo la cosecha?`;
              return {
                messages: [body],
                interactive: {
                  type: 'buttons',
                  body,
                  buttons: [
                    { id: `sowharv_${payload}`, title: 'Sí, registrar' },
                    dismissButton('No', '👌 No registré la siembra ni la cosecha. Si el cultivo o el lote eran otros, mandámelo de nuevo.'),
                  ],
                },
              };
            }
            return { messages: [`No hay cultivo activo en *${plotLabel}* para cosechar.${lostLoadsNote}`] };
          }

          harvested = harvestedResult;
          if (accumulateYield) {
            await this.cropService.addYield(harvestedResult.id, yieldKg!);
            console.log(`[HARVEST] rinde parcial acumulado: +${yieldKg} kg (${cmd.hectares} ha) pc=${harvestedResult.id} user=${userId}`);
          }

          // Save domain event for harvest. The agent may pass the kg total via
          // either `quantity` (older path) or `yieldKg` (the typical harvest schema);
          // fall back to the resolved yieldKg so the silo prompt still surfaces.
          const harvestQuantity = yieldKg ?? (cmd.quantity ? Number(cmd.quantity) : null); // el rinde calculado manda: "rindió 42 quintales" traía quantity=42 qq
          const harvestUnit = yieldKg ? 'kg' : cmd.quantity ? ((cmd.unit as string) || inferGrainUnit(Number(cmd.quantity))) : 'kg';
          savedEvent = await this.repo.saveDomainEvent(userId, {
            plotId: plotResult.plotId,
            plotCropId: harvestedResult.id,
            eventType: 'harvest',
            eventDate: cmd.eventDate as Date | null,
            crop,
            quantity: harvestQuantity,
            unit: harvestQuantity ? harvestUnit : null,
            notes: generalHumidity != null ? `humedad: ${generalHumidity.toLocaleString('es-AR')}%` : null,
          });
          // Lo que aportó ESTE día queda en su evento (migración 127): borrar o
          // corregir un día después recalcula la campaña sin perder los demás.
          if (yieldKg != null && yieldKg > 0) {
            await this.repo.recordHarvestYield(savedEvent.id, yieldKg, accumulateYield ? 'partial' : 'total');
          }
        }

        // FORMULARIO que repite la cosecha de hoy sin rinde, cargas ni hectáreas:
        // no hay nada que anexar. Antes no se escribía nada y el formulario
        // contestaba "No lo pude guardar: 🌾 Cosecha registrada".
        if (cmd.__fromForm === true && isAppend && (!loads || loads.length === 0)
            && yieldKg == null && yieldKgPerHa == null && cmd.hectares == null) {
          if (generalHumidity != null) {
            await this.repo.setDomainEventNotes(userId, savedEvent.id, `humedad: ${generalHumidity.toLocaleString('es-AR')}%`);
            return { messages: [`🌾 *Cosecha actualizada*\n*${cap(crop)}* en ${plotLabel}\n💧 Humedad: ${generalHumidity.toLocaleString('es-AR')}%`] };
          }
          console.log(`[INTERCEPT] harvest_crop (form) repetido sin datos nuevos: lote ${plotResult.plotId}`);
          return {
            messages: [`🌾 La cosecha de *${cap(crop)}* en ${plotLabel} ya estaba registrada hoy. No había nada nuevo para sumar.\n\n_Para agregar el rinde o los camiones, cargalos en el formulario o decime "rindió 8.000 kg/ha"._`],
            alreadyRecorded: true,
          };
        }

        // Rinde en el path de dedup/append: la cosecha de hoy YA existía y el
        // mensaje nuevo trae el rinde ("el maíz me dio 100tn") — persistirlo.
        // Antes se MOSTRABA en la respuesta pero no se guardaba en ningún lado:
        // plot_crops.yield_kg quedaba NULL y campaign_stats respondía
        // "Rendimiento: no registrado" 30 segundos después (visto en prod).
        if (isAppend && yieldKg != null && yieldKg > 0) {
          const appendPcId = (savedEvent.plot_crop_id as number | null) ?? harvested?.id ?? null;
          if (appendPcId) {
            // Solo para guardar las notas del rinde: el kilaje lo recalcula recordHarvestYield.
            if (yieldNotes) await this.cropService.addYield(appendPcId, 0, yieldNotes);
            await this.repo.recordHarvestYield(savedEvent.id, yieldKg, accumulateYield ? 'partial' : 'total');
          }
          // También el EVENTO (solo si estaba NULL): los gráficos del dashboard
          // leen domain_events.quantity/harvest_loads — con el rinde solo en
          // plot_crops mostraban "Aún no hay cosechas" mientras el bot listaba
          // la cosecha (visto en prod). Tres fuentes, todas consistentes.
          await this.repo.fillHarvestEventQuantity(savedEvent.id, yieldKg);
        }

        // Avance de cosecha (hectáreas cosechadas en este mensaje) y demás
        // extras comerciales — los arma buildHarvestExtras para que las dos
        // ramas (con y sin camiones) muestren lo mismo.
        const harvestPcId = (savedEvent.plot_crop_id as number | null) ?? harvested?.id ?? null;
        const hectaresHarvested = cmd.hectares != null && Number(cmd.hectares) > 0 ? Number(cmd.hectares) : null;
        if (harvestPcId && hectaresHarvested) {
          await this.cropService.addHarvestedHectares(harvestPcId, hectaresHarvested);
          // Y en el día, para descontarlas si después se borra esa cosecha (AGR-3).
          await this.repo.addHarvestEventHectares(savedEvent.id, hectaresHarvested);
        }

        // Save loads if provided
        if (loads && loads.length > 0) {
          const plotCropId = (savedEvent.plot_crop_id as number) || null;
          // Peso neto comercial por camión (grain-merma.ts, fuente única): el
          // rinde, el costo/tn y el saldo en el acopio se calculan sobre esto.
          const mermaCfg = await loadMermaConfig();
          const loadsToSave = loads.map(l => {
            const declared = resolveDeclaredWeight(l) ?? Number(l.weight_kg);
            const net = computeNetWeight(declared, l.humidity_pct, crop, mermaCfg);
            return {
              ...l,
              weight_kg: declared,
              net_weight_kg: net.netKg,
              merma_pct: net.mermaPct,
              _net: net,
            };
          });
          // `userId` y no el dueño del evento: el dedup anexa camiones al evento del
          // mismo día y lote, así que en un campo compartido los del socio se le
          // atribuirían al dueño (migración 124).
          await this.repo.saveHarvestLoads(savedEvent.id, plotCropId, loadsToSave, Number(userId));
          if (plotCropId) {
            await this.repo.updateYieldFromLoads(plotCropId);
          }

          // Build per-truck response
          const totalKg = sumGrossKg(loadsToSave);
          const totalNetKg = sumNetKg(loadsToSave);
          const loadLines = loadsToSave.map(l => {
            let line = `• ${l.driver_name} — ${describeLoadWeight(l._net, l.humidity_pct)}`;
            if (l.destinatario) line += ` → ${l.destinatario}`;
            else if (l.destination) line += ` → ${l.destination}`;
            if (l.ctg) line += ` · CTG ${l.ctg}`;
            else if (l.carta_porte) line += ` · CP ${l.carta_porte}`;
            if (l.acopio_weight_kg != null) {
              const diff = Number(l.acopio_weight_kg) - Number(l.weight_kg);
              line += ` · pesó ${Number(l.acopio_weight_kg).toLocaleString('es-AR')} en destino (${diff >= 0 ? '+' : ''}${diff.toLocaleString('es-AR')})`;
            }
            return line;
          });

          // Quality summary (if any load has metrics, surface them in the response)
          const withQuality = loads.filter(l => l.quality_metrics && Object.keys(l.quality_metrics).length > 0);
          const qualityLine = withQuality.length > 0
            ? `\n\n🏷️ *Calidad:* ${withQuality.map(l => {
                const metrics = Object.entries(l.quality_metrics!)
                  .map(([k, v]) => `${k.replace(/_pct$/, '%').replace(/_/g, ' ')}: ${v}`)
                  .join(', ');
                return `${l.driver_name} → ${metrics}`;
              }).join(' · ')}`
            : '';

          // When appending, fetch the full set of loads on the event so we can
          // show the user the running total — otherwise the second message looks
          // identical to a brand-new harvest registration and confuses them.
          let runningTotalLine = '';
          if (isAppend) {
            const allLoads = await this.repo.getHarvestLoads(savedEvent.id) as Array<{ weight_kg: number; net_weight_kg?: number | null }>;
            const fullTotalKg = sumGrossKg(allLoads);
            const fullNetKg = sumNetKg(allLoads);
            const netNote = fullNetKg !== fullTotalKg ? ` (${fullNetKg.toLocaleString('es-AR')} kg netos)` : '';
            runningTotalLine = `\n📦 *Total acumulado en esta cosecha:* ${allLoads.length} carga${allLoads.length > 1 ? 's' : ''} = ${fullTotalKg.toLocaleString('es-AR')} kg${netNote}`;
          }
          const header = isAppend
            ? `🚛 *Sumé ${loads.length} carga${loads.length > 1 ? 's' : ''} a la cosecha de hoy en ${plotLabel}:*`
            : `🚛 *${loads.length} carga${loads.length > 1 ? 's' : ''} registrada${loads.length > 1 ? 's' : ''} en ${plotLabel}:*`;
          // Average humidity if at least one load reports it
          const humidityLoads = loads.filter(l => l.humidity_pct != null);
          // Promedio PONDERADO por kilos, y solo se llama "promedio" cuando están
          // todas las cargas: con una de dos, "promedio 16%" era el dato de un camión.
          const humKg = humidityLoads.reduce((a, l) => a + Number(l.weight_kg ?? 0), 0);
          const avgHumidity = humidityLoads.length > 0
            ? Math.round((humKg > 0
              ? humidityLoads.reduce((a, l) => a + Number(l.humidity_pct) * Number(l.weight_kg ?? 0), 0) / humKg
              : humidityLoads.reduce((a, l) => a + Number(l.humidity_pct), 0) / humidityLoads.length) * 10) / 10
            : null;
          const humLine = avgHumidity == null ? ''
            : humidityLoads.length === loads.length
              ? `\n💧 *Humedad promedio:* ${avgHumidity}%`
              : `\n💧 *Humedad:* ${avgHumidity}% en ${humidityLoads.length} de ${loads.length} cargas (falta el dato de las otras)`;

          const thisBatchLabel = isAppend ? '*En este mensaje:*' : '*Total:*';
          const netTotalNote = totalNetKg !== totalKg ? ` → *${totalNetKg.toLocaleString('es-AR')} kg netos* (merma ${(totalKg - totalNetKg).toLocaleString('es-AR')} kg)` : '';
          let loadsMsg = `${header}\n${loadLines.join('\n')}\n\n📊 ${thisBatchLabel} ${totalKg.toLocaleString('es-AR')} kg${netTotalNote ? ' brutos' : ''}${netTotalNote}${runningTotalLine}${humLine}${qualityLine}`;

          if (harvested && !isAppend) {
            const label = formatSeasonLabel(harvested.season_year, harvested.season_type);
            loadsMsg += `\n📅 Campaña ${label}`;
          }

          // Extras comerciales: avance en ha, rinde vs esperado, silo propio → stock.
          const extras = await this.buildHarvestExtras(userId, harvestPcId, plotResult, crop, loadsToSave, savedEvent.id);
          if (extras.lines.length > 0) loadsMsg += `\n\n${extras.lines.join('\n')}`;
          loadsMsg += weightlessNote;

          loadsMsg += `\n\n🏁 _La campaña sigue abierta. Cuando termines de cargar, decime *cerrar campaña*._`;

          // Costo de cosechar (contratista + flete) — con botón, nunca texto suelto.
          const costOffer = await this.harvestCostOffer(userId, harvestPcId, plotLabel, cmd);
          if (costOffer) return { messages: [loadsMsg], ...costOffer };
          return { messages: [loadsMsg] };
        }

        // No loads — original behavior
        if (!harvested) {
          return { messages: [`Cosecha registrada en *${plotLabel}*.`] };
        }

        const label = formatSeasonLabel(harvested.season_year, harvested.season_type);
        // Sumar el rinde a una cosecha que ya estaba registrada no es otra cosecha.
        const onlyYield = isAppend && !!(yieldKg || computedKgPerHa);
        const inBulk = (cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true;
        let harvestMsg = `${onlyYield ? '📊 *Rinde cargado*' : '🌾 *Cosecha registrada*'}\n*${cap(crop)}* en ${plotLabel}\n📅 Campaña ${label}`;
        if (yieldKg || computedKgPerHa) {
          if (yieldKg) harvestMsg += `\n📊 Rendimiento: ${yieldKg.toLocaleString('es-AR')} kg`;
          if (computedKgPerHa) harvestMsg += yieldKg ? ` (${computedKgPerHa.toLocaleString('es-AR')} kg/ha)` : `\n📊 Rendimiento: ${computedKgPerHa.toLocaleString('es-AR')} kg/ha`;
        }
        harvestMsg += weightlessNote;
        if (generalHumidity != null) harvestMsg += `\n💧 Humedad: ${generalHumidity.toLocaleString('es-AR')}%`;

        // If plot_crop has existing loads (from prior messages), surface them so the user
        // knows the info is stored and doesn't think it got lost.
        try {
          const plotCropId = (savedEvent.plot_crop_id as number) || harvested.id || null;
          if (plotCropId) {
            const existingLoads = await this.repo.getHarvestLoadsByCampaign(plotCropId);
            if (existingLoads.length > 0) {
              const totalKg = existingLoads.reduce((sum, l) => sum + Number(l.weight_kg), 0);
              harvestMsg += `\n\n📦 *${existingLoads.length} carga${existingLoads.length > 1 ? 's' : ''} registrada${existingLoads.length > 1 ? 's' : ''}* (total: ${totalKg.toLocaleString('es-AR')} kg)\nEscribí *cargas del lote ${plotResult.plotName}* para ver el detalle.`;
            }
          }
        } catch {
          // Non-critical: swallow errors so the main harvest message still goes through
        }

        if (!yieldKg && !computedKgPerHa && !inBulk) {
          harvestMsg += `\n\n💡 _¿Ya sabés cuánto rindió? Decime "rindió 8.000 kg/ha" o "sacamos 120 tn" — o pasame las cargas por camión (chofer y kilos)._`;
        }
        {
          const extras = await this.buildHarvestExtras(userId, harvestPcId, plotResult, crop, null);
          if (extras.lines.length > 0) harvestMsg += `\n\n${extras.lines.join('\n')}`;
        }
        if (!inBulk && !onlyYield) harvestMsg += `\n\n🏁 _La campaña sigue abierta. Cuando termines de cargar, decime *cerrar campaña*._`;
        const messages = [harvestMsg];

        // If quantity provided, suggest loading grain to stock/silo. Same
        // fallback as the saveDomainEvent block above.
        const harvestQuantity = yieldKg ?? (cmd.quantity ? Number(cmd.quantity) : null); // el rinde calculado manda: "rindió 42 quintales" traía quantity=42 qq
        const harvestUnit = yieldKg ? 'kg' : cmd.quantity ? ((cmd.unit as string) || inferGrainUnit(Number(cmd.quantity))) : 'kg';
        if (harvestQuantity && harvestQuantity > 0) {
          try {
            const { FeatureGate } = await import('../billing/feature-gate.js');
            const fg = new FeatureGate();
            const hasStock = await fg.hasFeature(userId, 'stock');
            if (hasStock) {
              const warehouseName = (cmd.warehouseName as string) || undefined;
              const fmtQty = formatQuantityHuman(harvestQuantity, harvestUnit);
              messages.push(`\n📦 ¿Querés cargar *${fmtQty}* de *${crop}* al ${warehouseName ? `silo *${warehouseName}*` : 'stock'}?`);
              return {
                messages,
                interactive: {
                  type: 'buttons',
                  body: `Cargar ${fmtQty} de ${crop} al stock?`,
                  buttons: [
                    { id: `stock_grain_yes_${savedEvent.id}`, title: 'Sí, cargar' },
                    { id: `stock_grain_no_${savedEvent.id}`, title: 'No' },
                  ],
                },
                sideEffects: {
                  setPendingStockEntry: {
                    type: 'grain',
                    domainEventId: savedEvent.id,
                    crop,
                    quantity: harvestQuantity,
                    unit: harvestUnit,
                    fieldId: plotResult.fieldId || 0,
                    warehouseName: warehouseName || undefined,
                    // El costo de cosechar se ofrece después del tap (P2-12).
                    plotCropId: harvestPcId ?? undefined,
                    plotLabel,
                  },
                },
              };
            }
          } catch (stockErr) { console.error('[agronomy] Stock grain suggestion failed:', stockErr); logError('agronomy', 'STOCK_GRAIN_SUGGEST', stockErr as Error, { userId }); }
        }

        {
          const costOffer = await this.harvestCostOffer(userId, harvestPcId, plotLabel, cmd);
          if (costOffer) return { messages, ...costOffer };
        }
        return { messages };
      }

      case 'active_crop': {
        // If plot specified → show that plot's active crop detail.
        // "qué tengo sembrado?" (sin nombrar lote) es una pregunta GENERAL:
        // debe listar TODOS los cultivos, no caer al lote del context_stack
        // (el último sembrado) y mostrar uno solo. Solo usamos el fallback de
        // contexto cuando el usuario REFERENCIÓ un lote (nombre o pronombre).
        const acAllowCtx = userExplicitlyReferencedPlot(cmd.originalText as string | null);
        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null,
          { allowContextStackFallback: acAllowCtx }
        );

        if (resolved.plotId) {
          const active = await this.cropService.getActive(resolved.plotId);
          const plotLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);

          if (!active) {
            // Helpful hint so the user has a path forward — the chaos persona
            // hit "No hay campañas activas" repeated 4+ times without knowing
            // how to start one.
            return { messages: [`No hay cultivo activo en *${plotLabel}*.\n\n_Para sembrar: "sembré soja en ${resolved.plotName}" (o cambiá el cultivo)._`] };
          }

          const label = formatSeasonLabel(active.season_year, active.season_type);
          const stateEmoji = getCampaignStateLabel(active).split(' ')[0] || '🌱';
          const lines: string[] = [`${stateEmoji} *${cap(active.crop)}* — ${plotLabel}`];
          lines.push(`📅 Campaña ${label}`);

          const { getPlotById } = await import('../../services/expenses.js');
          const plotInfo = await getPlotById(resolved.plotId);
          const sowedHa = active.sowed_hectares ? Number(active.sowed_hectares) : null;
          const plotHa = plotInfo?.area_hectares ? Number(plotInfo.area_hectares) : null;
          const effectiveHa = sowedHa ?? plotHa;
          if (sowedHa && plotHa && sowedHa < plotHa) {
            lines.push(`📐 Sembradas: ${sowedHa.toLocaleString('es-AR')} ha (de ${plotHa.toLocaleString('es-AR')} ha totales)`);
          } else if (effectiveHa) {
            lines.push(`📐 Superficie: ${effectiveHa.toLocaleString('es-AR')} ha`);
          }
          if (active.start_date) {
            lines.push(`🗓️ Siembra: ${formatDateAR(active.start_date)}`);
          }
          if (active.harvested_at) {
            lines.push(`🌾 Cosecha: ${formatDateAR(active.harvested_at)}`);
          }
          if (active.yield_kg) {
            const yieldStr = Number(active.yield_kg).toLocaleString('es-AR');
            const kgPerHa = effectiveHa ? Math.round(Number(active.yield_kg) / effectiveHa) : null;
            let yieldLine = `📊 Rendimiento: ${yieldStr} kg`;
            if (kgPerHa) yieldLine += ` (${kgPerHa.toLocaleString('es-AR')} kg/ha)`;
            lines.push(yieldLine);
          }
          return { messages: [lines.join('\n')] };
        }

        // No plot specified → list all active crops, optionally filtered by crop name and/or grupo
        const rawCrop = cmd.crop as string | null;
        const cropFilter = rawCrop ? (detectCropFromText(rawCrop) || rawCrop) : null;
        const grupoFilter = cmd.grupo as string | null;
        if (cmd.fieldName && resolved.notFound?.type === 'field') {
          return { messages: [`No encontré el campo *${cmd.fieldName}*. Escribí *mis campos* para ver tus campos.`] };
        }
        // "qué hay sembrado en el campo X": sin este filtro listaba los cultivos
        // de TODOS los campos (el campo solo se usaba para auto-resolver un lote).
        const fieldFilter = cmd.fieldName && resolved.fieldName ? resolved.fieldName : null;
        const allActive = (await this.cropService.listActiveCrops(userId, cropFilter, grupoFilter))
          .filter((row) => !fieldFilter || row.field_name === fieldFilter);

        if (allActive.length === 0) {
          const filterMsg = cropFilter ? ` de *${cropFilter}*` : '';
          const grupoMsg = grupoFilter ? ` en grupo *${grupoFilter}*` : fieldFilter ? ` en *${fieldFilter}*` : '';
          return {
            messages: [`No hay campañas activas${filterMsg}${grupoMsg}.\n\n_Para sembrar: "sembré ${cropFilter || 'soja'} en lote X". Para ver historial: "historial del lote X"._`],
            suggestionKey: 'crop_empty',
          };
        }

        // Compute totals — prefer sowed_hectares, fallback to area_hectares
        let totalHa = 0;
        let totalYieldKg = 0;
        let totalActivities = 0;
        for (const row of allActive) {
          const ha = row.sowed_hectares ? Number(row.sowed_hectares) : (row.area_hectares ? Number(row.area_hectares) : 0);
          totalHa += ha;
          if (row.yield_kg) totalYieldKg += Number(row.yield_kg);
          if (row.activity_count) totalActivities += Number(row.activity_count);
        }

        // Header with summary
        const cropLabel = cropFilter ? `${cropFilter}` : 'Cultivos activos';
        const lines: string[] = [`🌱 *${cropLabel}*`];

        // Summary line (en itálica para separarla visualmente del detalle)
        const summaryParts: string[] = [];
        summaryParts.push(`${allActive.length} lote${allActive.length > 1 ? 's' : ''}`);
        if (totalHa > 0) summaryParts.push(`${totalHa.toLocaleString('es-AR')} ha`);
        lines.push(`_${summaryParts.join(' · ')}_`);

        // Default to detail when few results; regex fallback for large lists
        const acOriginal = ((cmd.originalText as string) || '').toLowerCase();
        const wantDetail = allActive.length <= 15 || /qu?[eé]?\s*(lotes|cultivos|son|hay)|en\s*qu[eé]|d[oó]nde|detalle|desglose|cu[aá]les/.test(acOriginal);

        if (wantDetail) {
          if (totalYieldKg > 0) {
            let yieldSummary = `📊 Rinde total: ${totalYieldKg.toLocaleString('es-AR')} kg`;
            if (totalHa > 0) yieldSummary += ` (${Math.round(totalYieldKg / totalHa).toLocaleString('es-AR')} kg/ha)`;
            lines.push(yieldSummary);
          }

          lines.push('');
          for (const row of allActive) {
            const label = formatSeasonLabel(row.season_year, row.season_type);
            const stateLabel = getCampaignStateLabel(row);
            const plotLabel = formatPlotLocation(row.field_name, row.plot_name);
            const sowedHa = row.sowed_hectares ? Number(row.sowed_hectares) : null;
            const plotHa = row.area_hectares ? Number(row.area_hectares) : null;
            const effectiveHa = sowedHa ?? plotHa;
            const haStr = effectiveHa ? `${effectiveHa.toLocaleString('es-AR')} ha` : '';

            // El emoji de estado (🌱 activa / 🌾 cosechada-abierta / ✅ cerrada)
            // hace de viñeta — conserva el estado sin la palabra "Activa" robótica.
            const stateEmoji = getCampaignStateLabel(row).split(' ')[0] || '🌱';
            // Línea 1: cultivo + ubicación natural. Línea 2 (indentada): ha · campaña + extras.
            let detailLine = `${stateEmoji} *${cap(row.crop)}* — ${plotLabel}`;
            const metaParts: string[] = [];
            if (haStr) metaParts.push(haStr);
            metaParts.push(`campaña ${label}`);

            if (row.yield_kg) {
              const kgPerHa = effectiveHa ? Math.round(Number(row.yield_kg) / effectiveHa) : null;
              metaParts.push(`rinde ${Number(row.yield_kg).toLocaleString('es-AR')} kg${kgPerHa ? ` (${kgPerHa.toLocaleString('es-AR')} kg/ha)` : ''}`);
            }
            if (row.last_activity_date && row.last_activity_type) {
              const { label: actLabel } = getActivityLabel(row.last_activity_type);
              metaParts.push(`últ. ${actLabel} ${formatDateAR(row.last_activity_date)}`);
            }
            detailLine += `\n   ${metaParts.join(' · ')}`;

            lines.push(detailLine);
          }
        }

        return { messages: [lines.join('\n')] };
      }

      case 'crop_history': {
        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null
        );
        if (!resolved.plotId) {
          return { messages: ['No pude identificar el lote. Escribí algo como:\n📋 *historial lote 3*'] };
        }

        const history = await this.cropService.getHistory(resolved.plotId);
        const plotLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);

        if (history.length === 0) {
          return { messages: [`No hay historial de cultivos en *${plotLabel}*.`] };
        }

        let msg = `📋 *Historial de cultivos — ${plotLabel}*\n`;
        for (const row of history) {
          const label = formatSeasonLabel(row.season_year, row.season_type);
          const stateLabel = getCampaignStateLabel(row);
          msg += `\n${stateLabel} *${row.crop}* — Campaña ${label}`;
        }
        return { messages: [msg] };
      }

      case 'close_campaign': {
        let resolved = await this.plotDiscovery.resolveFromNamesWithContext(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null
        );
        // "cerrar campaña del Uno": el agente a veces manda plot="del Uno"/"el
        // Uno" — retry con el prefijo/artículo stripeado antes de rendirse
        // (test fuerte Ago 2026: el bot listaba el lote pero no lo matcheaba).
        if (!resolved.plotId && cmd.plotName) {
          const { stripAnswerPrefix } = await import('../../utils/lexicon.js');
          const strippedName = stripAnswerPrefix(String(cmd.plotName)).replace(/^del?\s+/i, '');
          if (strippedName && strippedName !== cmd.plotName) {
            resolved = await this.plotDiscovery.resolveFromNamesWithContext(userId, cmd.fieldName as string | null, strippedName);
          }
        }
        if (!resolved.plotId) {
          return { messages: ['No pude identificar el lote. Indicá el lote de la campaña que querés cerrar.'] };
        }

        const active = await this.cropService.getActive(resolved.plotId);
        const plotLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);

        if (!active) {
          return { messages: [`No hay campaña abierta en *${plotLabel}*.`] };
        }

        // If crop specified, verify match
        if (cmd.crop && active.crop.toLowerCase() !== (cmd.crop as string).toLowerCase()) {
          return { messages: [`La campaña activa en *${plotLabel}* es de *${active.crop}*, no de ${cmd.crop}.`] };
        }

        // ¿La campaña tiene producción registrada? Cerrarla sin rinde ni cargas
        // deja las estadísticas vacías — hay que avisarlo ANTES (test de usuario
        // Ago 2026: cosechó sin cantidad, cerró, y las stats prometidas por el
        // copy salían sin números).
        let hasProduction = active.yield_kg != null && Number(active.yield_kg) > 0;
        if (!hasProduction) {
          try {
            hasProduction = (await this.repo.getHarvestLoadsByCampaign(active.id)).length > 0;
          } catch { /* best-effort: ante error asumimos que hay producción y no fricamos */ hasProduction = true; }
        }
        const emptyWarning = hasProduction ? '' : `\n\n⚠️ *Esta campaña no tiene rinde ni cargas registradas* — si la cerrás así, las estadísticas salen sin producción. Antes podés decirme *"rindió 8.000 kg/ha en ${plotLabel}"* o pasarme las cargas por camión.`;

        // Avance parcial: si el propio bot dijo "faltan 60 ha" dos mensajes
        // antes, cerrar sin avisar es incoherente (P2-10, QA sep 2026).
        let partialWarning = '';
        try {
          const doneHa = active.harvested_hectares ? Number(active.harvested_hectares) : null;
          const { getPlotById: getPlotForClose } = await import('../../services/expenses.js');
          const plotForClose = await getPlotForClose(resolved.plotId, userId);
          const totalHa = (active.sowed_hectares ? Number(active.sowed_hectares) : null) ?? (plotForClose?.area_hectares ? Number(plotForClose.area_hectares) : null);
          if (doneHa && totalHa && doneHa < totalHa) {
            partialWarning = `\n\n⚠️ *Cosechaste ${doneHa.toLocaleString('es-AR')} de ${totalHa.toLocaleString('es-AR')} ha* — faltan ${(totalHa - doneHa).toLocaleString('es-AR')} ha. Si cerrás ahora, la campaña queda con avance parcial.`;
          }
        } catch { /* best-effort */ }

        // Confirmación con botones cuando: (a) el lote vino del CONTEXTO (el
        // usuario no lo nombró — cierre destructivo por adivinanza, auditoría
        // Jul 2026), (b) la campaña no tiene producción (Ago 2026), o (c) la
        // cosecha está a medias (Sep 2026).
        if ((!cmd.plotName && !cmd.fieldName) || !hasProduction || partialWarning) {
          return {
            messages: [],
            interactive: {
              type: 'buttons' as const,
              body: `¿Cierro la campaña de *${cap(active.crop)}* en *${plotLabel}*?\n\n_Cerrarla archiva el ciclo con sus números (rinde, gastos, margen — los ves con "estadísticas de campaña") y deja el lote libre para la próxima siembra. Si te falta cargar algo, mantenela abierta._${emptyWarning}${partialWarning}`,
              buttons: [
                { id: 'campaign_close_yes_ctx', title: 'Sí, cerrar' },
                { id: 'campaign_close_no_ctx', title: 'No' },
              ],
            },
            sideEffects: {
              setPendingCampaignClose: { plotCropId: active.id, crop: active.crop, plotName: plotLabel },
            },
          };
        }

        const closed = await this.cropService.closeCampaign(active.id);
        if (!closed) {
          return { messages: ['No se pudo cerrar la campaña.'] };
        }

        const label = formatSeasonLabel(closed.season_year, closed.season_type);
        const startDate = new Date(closed.start_date);
        const endDate = new Date(closed.end_date!);
        const days = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)));
        return { messages: [`✅ Campaña de *${closed.crop}* en *${plotLabel}* cerrada.\n📅 Campaña ${label} — ${days} ${days === 1 ? 'día' : 'días'}`] };
      }

      case 'campaign_stats': {
        // view='rank': comparación ENTRE campañas ("qué lote rindió mejor",
        // "me fue mejor con soja o maíz"). No resuelve un lote puntual — barre
        // todas las campañas del usuario con una sola query agregada.
        if (cmd.view === 'rank') {
          const ranking = await this.campaignStatsService.rankCampaigns(userId, {
            metric: cmd.metric as RankMetric | undefined,
            groupBy: cmd.groupBy as RankGroupBy | undefined,
            topN: cmd.topN != null ? Number(cmd.topN) : undefined,
            seasonYear: (cmd.seasonYear as string | null) ?? null,
            crop: (cmd.crop as string | null) ?? null,
            fieldName: (cmd.fieldName as string | null) ?? null,
          });
          return { messages: [this.formatCampaignRanking(ranking)] };
        }

        const stats = await this.campaignStatsService.getCampaignStats(
          userId,
          cmd.plotName as string | null,
          cmd.fieldName as string | null,
          cmd.crop as string | null,
          cmd.seasonYear as string | null,
        );

        if (typeof stats === 'string') {
          return { messages: [stats] };
        }

        // view='yield': pregunta puntual de rinde → respuesta puntual (la ficha
        // completa para "cuánto rindió X" era un camión de datos; visto en prod).
        if (cmd.view === 'yield') {
          return { messages: [this.formatCampaignYieldShort(stats)] };
        }

        return { messages: [this.formatCampaignStats(stats)] };
      }

      case 'compare_campaigns': {
        const comparison = await this.campaignStatsService.compareCampaigns(
          userId,
          cmd.plotName as string | null,
          cmd.fieldName as string | null,
          cmd.crop as string | null,
          cmd.seasonYear1 as string | null,
          cmd.seasonYear2 as string | null,
        );

        if (typeof comparison === 'string') {
          return { messages: [comparison] };
        }

        return { messages: [this.formatCampaignComparison(comparison)] };
      }

      case 'activity_stats': {
        // Redirect to the unified handler — activity_stats becomes a view='aggregate' on activities.
        // Map legacy activityFilter to the new activityTypes shape, then dispatch.
        if (cmd.activityFilter && !cmd.activityTypes) {
          const legacyMap: Record<string, string> = {
            'log_spraying': 'spraying', 'log_fertilization': 'fertilization',
            'sow_crop': 'planting', 'harvest_crop': 'harvest',
            'log_tillage': 'tillage', 'log_irrigation': 'irrigation',
            'spraying': 'spraying', 'fertilization': 'fertilization', 'planting': 'planting',
            'harvest': 'harvest', 'tillage': 'tillage', 'irrigation': 'irrigation',
          };
          const t = legacyMap[cmd.activityFilter as string];
          if (t) cmd.activityTypes = [t];
        }
        if (cmd.view == null) cmd.view = 'aggregate';
        return this.handleQueryActivities(cmd, userId);
      }

      case '_activity_stats_legacy_disabled': {
        let statsFieldId: number | null = null;
        let statsPlotId: number | null = null;
        let statsLocationLabel: string | null = null;

        if (cmd.plotName || cmd.fieldName) {
          const resolved = await this.plotDiscovery.resolveFromNames(
            userId,
            cmd.fieldName as string | null,
            cmd.plotName as string | null,
          );
          statsFieldId = resolved.fieldId ?? null;
          statsPlotId = resolved.plotId ?? null;
          statsLocationLabel = resolved.plotName
            ? (formatPlotLocation(resolved.fieldName, resolved.plotName))
            : resolved.fieldName ?? null;
        }

        if (cmd.grupo && !statsLocationLabel) {
          statsLocationLabel = `grupo ${cmd.grupo}`;
        }

        const actFilter = normalizeActivityFilter(cmd.activityFilter as string | null);

        const rows = await this.repo.getActivityStats(userId, {
          fieldId: statsFieldId,
          plotId: statsPlotId,
          activityFilter: actFilter,
          desde: cmd.desde as string | null,
          hasta: cmd.hasta as string | null,
          grupo: cmd.grupo as string | null,
        });

        if (rows.length === 0) {
          let emptyMsg = 'No hay actividades registradas';
          if (statsLocationLabel) emptyMsg += ` en *${statsLocationLabel}*`;
          if (cmd.desde || cmd.hasta) emptyMsg += ' en el período indicado';
          emptyMsg += '.';
          return { messages: [emptyMsg] };
        }

        // Aggregate by event_type (rows may have per-plot breakdown)
        const byType = new Map<string, { count: number; earliest: string; latest: string }>();
        let totalCount = 0;
        let globalEarliest: string | null = null;
        let globalLatest: string | null = null;

        for (const row of rows) {
          totalCount += row.count;
          const existing = byType.get(row.event_type);
          if (existing) {
            existing.count += row.count;
            if (row.earliest < existing.earliest) existing.earliest = row.earliest;
            if (row.latest > existing.latest) existing.latest = row.latest;
          } else {
            byType.set(row.event_type, { count: row.count, earliest: row.earliest, latest: row.latest });
          }
          if (!globalEarliest || row.earliest < globalEarliest) globalEarliest = row.earliest;
          if (!globalLatest || row.latest > globalLatest) globalLatest = row.latest;
        }

        const lines: string[] = [];
        let title = '📊 *Resumen de actividades*';
        if (statsLocationLabel) title += ` — ${statsLocationLabel}`;
        lines.push(title);

        if (globalEarliest && globalLatest) {
          lines.push(`📅 ${formatDateAR(globalEarliest)} — ${formatDateAR(globalLatest)}`);
        }
        lines.push('');

        for (const [type, data] of byType) {
          const { emoji, label } = getActivityLabel(type);
          lines.push(`${emoji} ${label}: *${data.count}*`);
        }

        lines.push('');
        lines.push(`*Total: ${totalCount} actividades*`);

        return { messages: [lines.join('\n')] };
      }

      case 'query_harvest_loads': {
        return this.handleQueryHarvestLoads(cmd, userId);
      }

      // --- Cosecha comercial (migración 120) ---

      case 'log_harvest_costs': {
        // Entrada: tool del agente (params estructurados), tap del botón
        // (plotCropId sin montos → pregunta con pending) o respuesta libre al
        // pending (cmd.cost, texto que parsea parseHarvestCostText).
        const parsedText = typeof cmd.cost === 'string' ? parseHarvestCostText(cmd.cost) : null;
        const contractorPct = num(cmd.contractorPct) ?? parsedText?.contractorPct ?? null;
        const contractorPerHa = num(cmd.contractorPerHa) ?? parsedText?.contractorPerHa ?? null;
        const contractorTotal = num(cmd.contractorTotal) ?? parsedText?.contractorTotal ?? null;
        const freightPerTn = num(cmd.freightPerTn) ?? parsedText?.freightPerTn ?? null;
        const freightTotal = num(cmd.freightTotal) ?? parsedText?.freightTotal ?? null;
        const currency: 'ARS' | 'USD' = (cmd.currency === 'USD' || parsedText?.currency === 'USD') ? 'USD' : 'ARS';

        // Campaña objetivo: por plotCropId (botón/pending) o por lote nombrado.
        let pc: import('../../types/index.js').PlotCropRow | null = null;
        let plotLabel = '';
        let fieldId: number | null = null;
        let plotId: number | null = null;
        if (cmd.plotCropId) {
          const { pool } = await import('../../config/db.js');
          const { rows } = await pool.query(
            `SELECT pc.*, p.name AS plot_name, f.name AS field_name, f.id AS field_id
               FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
              WHERE pc.id = $1 AND f.user_id = $2`,
            [Number(cmd.plotCropId), userId],
          );
          if (rows[0]) {
            pc = rows[0];
            plotId = Number(rows[0].plot_id);
            fieldId = Number(rows[0].field_id);
            plotLabel = formatPlotLocation(rows[0].field_name, rows[0].plot_name);
          }
        } else {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, cmd.plotName as string | null,
            { allowContextStackFallback: hasPlotContextSignal(cmd.originalText as string | null) });
          const pr = await this.resolveActivityPlot(userId, resolved);
          if (pr.type === 'no_plots') return this.buildNoPlotsResponse(userId, 'costo de cosecha', cmd);
          if (pr.type === 'ask_user') return this.buildAskPlotResponse('costo de cosecha', pr.plots, cmd);
          pc = await this.cropService.getActiveOrLastHarvested(pr.plotId);
          plotId = pr.plotId; fieldId = pr.fieldId; plotLabel = formatPlotLocation(pr.fieldName, pr.plotName);
        }
        if (!pc) return { messages: [`No encontré una campaña en *${plotLabel || 'ese lote'}* para cargarle el costo de cosecha.`] };
        if (cmd.crop && String(pc.crop).toLowerCase() !== String(cmd.crop).toLowerCase()) {
          return { messages: [`La campaña de *${plotLabel}* es de *${pc.crop}*, no de ${cmd.crop}.`] };
        }

        const hasAny = [contractorPct, contractorPerHa, contractorTotal, freightPerTn, freightTotal].some(v => v != null && v > 0);
        if (!hasAny) {
          const prompt = `💵 ¿Cuánto costó cosechar *${plotLabel}*? Decime el contratista como *"8%"*, *"45.000 por ha"* o *"3.200.000 total"*, y si querés el flete: *"flete 18.000 por tn"*.`;
          return {
            messages: [prompt],
            sideEffects: {
              setPendingActivity: {
                command: 'log_harvest_costs',
                data: { plotCropId: pc.id, command: 'log_harvest_costs' },
                missing: ['cost'],
                askPrompt: prompt,
              },
            },
          };
        }

        const yieldKg = pc.yield_kg ? Number(pc.yield_kg) : 0;
        const tn = yieldKg / 1000;
        // Flete: lo que viajó en camión (neto, sin lo que fue al silo propio),
        // no el rinde declarado. Con 80,7 tn en camiones el flete salía × 420 tn
        // del rinde inflado (P2-8, QA sep 2026). Sin camiones, el rinde.
        let freightTn = tn;
        let freightBasis = '';
        try {
          const loadsForFreight = await this.repo.getHarvestLoadsByCampaign(pc.id);
          const SILO_RE = /\b(silo|bolsa|propio|galp[oó]n|casa|campo|planta propia)\b/i;
          const shipped = loadsForFreight.filter(l => !(l.destination === 'silo' || (l.destinatario && SILO_RE.test(String(l.destinatario)))));
          const shippedKg = sumNetKg(shipped as Array<{ weight_kg: number; net_weight_kg?: number | null }>);
          if (shippedKg > 0) { freightTn = shippedKg / 1000; freightBasis = ' en camión'; }
        } catch { /* best-effort: cae al rinde */ }
        const { getPlotById, saveExpense } = await import('../../services/expenses.js');
        const plot = plotId ? await getPlotById(plotId, userId) : null;
        const ha = (pc.harvested_hectares ? Number(pc.harvested_hectares) : null)
          ?? (pc.sowed_hectares ? Number(pc.sowed_hectares) : null)
          ?? (plot?.area_hectares ? Number(plot.area_hectares) : null);

        const created: string[] = [];
        const problems: string[] = [];
        const dateIso = pc.harvest_ended_at ?? pc.harvested_at ?? null;
        const expenseDate = dateIso ? new Date(dateIso as unknown as string).toISOString().slice(0, 10) : null;
        const save = async (category: 'Cosecha' | 'Flete', amount: number, cur: 'ARS' | 'USD', description: string) => {
          try {
            const { CategoryRepository } = await import('../financial/category.repository.js');
            const { CategoryService } = await import('../financial/category.service.js');
            await new CategoryService(new CategoryRepository()).match(userId, 'expense', category, 'new');
          } catch { /* la categoría es texto en expenses; el catálogo es best-effort */ }
          await saveExpense(userId, { category, description, amount: Math.round(amount), currency: cur, expenseDate, expenseType: 'varios' }, fieldId, plotId);
          created.push(`• ${category}: ${cur === 'USD' ? 'USD ' : '$'}${Math.round(amount).toLocaleString('es-AR')} — ${description}`);
          console.log(`[HARVEST] costo ${category} ${cur} ${Math.round(amount)} user=${userId} pc=${pc!.id}`);
        };

        // Contratista
        if (contractorTotal != null && contractorTotal > 0) {
          await save('Cosecha', contractorTotal, currency, `Contratista de cosecha ${pc.crop} — ${plotLabel}`);
        } else if (contractorPerHa != null && contractorPerHa > 0) {
          if (!ha) problems.push('el contratista por hectárea necesita la superficie del lote (cargala con "el lote Norte tiene 120 ha")');
          else await save('Cosecha', contractorPerHa * ha, currency, `Contratista ${currency === 'USD' ? 'USD' : '$'}${contractorPerHa.toLocaleString('es-AR')}/ha × ${ha.toLocaleString('es-AR')} ha — ${plotLabel}`);
        } else if (contractorPct != null && contractorPct > 0) {
          if (!(tn > 0)) {
            problems.push('el porcentaje del contratista necesita el rinde de la campaña');
          } else {
            const { GrainPriceService, normalizeGrainCrop } = await import('../../services/grain-price.service.js');
            const gc = normalizeGrainCrop(pc.crop);
            const board = gc && gc !== 'unsupported' ? await new GrainPriceService().getBoard().catch(() => null) : null;
            const quote = board?.quotes?.find(q => q.crop === gc) ?? null;
            const spot = quote?.spotUsd ?? null;
            if (spot && spot > 0) {
              const amount = (contractorPct / 100) * tn * spot;
              await save('Cosecha', amount, 'USD', `Contratista ${contractorPct}% de ${tn.toLocaleString('es-AR', { maximumFractionDigits: 1 })} tn a USD ${spot.toLocaleString('es-AR')}/tn (pizarra) — ${plotLabel}`);
            } else {
              const prompt = `💵 Para valuar el ${contractorPct}% de ${tn.toLocaleString('es-AR', { maximumFractionDigits: 1 })} tn necesito el precio y no tengo pizarra de ${pc.crop}. Decime el monto: *"contratista 3.200.000 total"* (o *"USD 9.000"*).`;
              return {
                messages: [prompt],
                sideEffects: { setPendingActivity: { command: 'log_harvest_costs', data: { plotCropId: pc.id, command: 'log_harvest_costs' }, missing: ['cost'], askPrompt: prompt } },
              };
            }
          }
        }

        // Flete
        if (freightTotal != null && freightTotal > 0) {
          await save('Flete', freightTotal, currency, `Flete de cosecha ${pc.crop} — ${plotLabel}`);
        } else if (freightPerTn != null && freightPerTn > 0) {
          if (!(freightTn > 0)) problems.push('el flete por tonelada necesita el rinde de la campaña o las cargas por camión');
          else await save('Flete', freightPerTn * freightTn, currency, `Flete ${currency === 'USD' ? 'USD' : '$'}${freightPerTn.toLocaleString('es-AR')}/tn × ${freightTn.toLocaleString('es-AR', { maximumFractionDigits: 1 })} tn${freightBasis} — ${plotLabel}`);
        }

        if (created.length === 0) {
          return { messages: [`⚠️ No pude cargar el costo: ${problems.join('; ') || 'no entendí los montos'}.`] };
        }
        let out = `💵 *Costo de cosecha cargado en ${plotLabel}:*\n${created.join('\n')}`;
        if (problems.length) out += `\n\n⚠️ ${problems.join('; ')}.`;
        out += `\n\n_Pedime "estadísticas de campaña" para ver el costo por tonelada actualizado._`;
        return { messages: [out], suggestionKey: 'expense_saved' };
      }

      case 'edit_harvest_load': {
        const driver = String(cmd.driverName ?? '').trim();
        if (!driver) return { messages: ['¿De qué chofer es el camión que querés corregir?'] };
        let plotId: number | null = null;
        if (cmd.plotName) {
          const r = await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, cmd.plotName as string | null);
          plotId = r.plotId ?? null;
        }
        const found = await this.repo.findRecentLoadByDriver(userId, driver, { plotId });
        if (found.length === 0) {
          return { messages: [`No encontré ningún camión de *${driver}* en los últimos 30 días${cmd.plotName ? ` en ${cmd.plotName}` : ''}.`] };
        }
        const target = found[0];
        const patch: Record<string, unknown> = {};
        const changes: string[] = [];
        if (cmd.weightKg != null && Number(cmd.weightKg) > 0) { patch.weight_kg = Number(cmd.weightKg); changes.push(`peso ${Number(target.weight_kg).toLocaleString('es-AR')} → ${Number(cmd.weightKg).toLocaleString('es-AR')} kg`); }
        if (cmd.humidityPct != null) { patch.humidity_pct = Number(cmd.humidityPct); changes.push(`humedad ${cmd.humidityPct}%`); }
        if (cmd.destinatario) { patch.destinatario = String(cmd.destinatario); changes.push(`destino → ${cmd.destinatario}`); }
        if (cmd.truckPlate) { patch.truck_plate = String(cmd.truckPlate); changes.push(`patente ${cmd.truckPlate}`); }
        if (cmd.acopioWeightKg != null) { patch.acopio_weight_kg = Number(cmd.acopioWeightKg); changes.push(`pesó ${Number(cmd.acopioWeightKg).toLocaleString('es-AR')} kg en destino`); }
        if (cmd.cartaPorte) { patch.carta_porte = String(cmd.cartaPorte); changes.push(`carta de porte ${cmd.cartaPorte}`); }
        if (cmd.ctg) { patch.ctg = String(cmd.ctg); changes.push(`CTG ${cmd.ctg}`); }
        if (changes.length === 0) return { messages: [`¿Qué corrijo del camión de *${driver}*? (kilos, humedad, destino, patente, CTG, carta de porte, peso en destino)`] };

        // Recalcular el neto con la fuente única si cambió peso o humedad.
        if (patch.weight_kg != null || patch.humidity_pct != null) {
          const net = computeNetWeight(
            Number(patch.weight_kg ?? target.weight_kg),
            (patch.humidity_pct ?? target.humidity_pct) as number | null,
            target.crop ?? null,
            await loadMermaConfig(),
          );
          patch.net_weight_kg = net.netKg;
          patch.merma_pct = net.mermaPct;
        }
        const updated = await this.repo.updateHarvestLoad(userId, target.id, patch as Partial<HarvestLoadFull>);
        if (!updated) return { messages: ['No pude actualizar esa carga.'] };
        console.log(`[HARVEST] carga ${target.id} editada (${driver}): ${changes.join(', ')} user=${userId}`);
        const where = formatPlotLocation(target.field_name ?? null, target.plot_name ?? null);
        let out = `✏️ *Camión de ${target.driver_name}* (${formatDateAR(target.event_date as string)}${where ? `, ${where}` : ''}) corregido:\n${changes.map(c => `• ${c}`).join('\n')}`;
        if (updated.net_weight_kg != null && Number(updated.net_weight_kg) !== Number(updated.weight_kg)) {
          out += `\n📊 Neto comercial: ${Number(updated.net_weight_kg).toLocaleString('es-AR')} kg (merma ${Number(updated.merma_pct).toLocaleString('es-AR')}%)`;
        }
        if (found.length > 1) {
          out += `\n\n_${driver} tiene otra carga el ${formatDateAR(found[1].event_date as string)}${found[1].plot_name ? ` en ${found[1].plot_name}` : ''}. Si era esa, decime "el camión de ${driver} del ${formatDateAR(found[1].event_date as string)}..."._`;
        }
        return { messages: [out] };
      }

      case 'set_expected_yield': {
        const kgPerHa = num(cmd.kgPerHa);
        if (kgPerHa == null || kgPerHa <= 0) return { messages: ['¿Cuánto esperás que rinda? Ej: "espero 40 qq/ha en el Norte".'] };
        const resolved = await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, cmd.plotName as string | null,
          { allowContextStackFallback: hasPlotContextSignal(cmd.originalText as string | null) });
        const pr = await this.resolveActivityPlot(userId, resolved);
        if (pr.type === 'no_plots') return this.buildNoPlotsResponse(userId, 'rinde esperado', cmd);
        if (pr.type === 'ask_user') return this.buildAskPlotResponse('rinde esperado', pr.plots, cmd);
        const pc = await this.cropService.getActiveOrLastHarvested(pr.plotId);
        const label = formatPlotLocation(pr.fieldName, pr.plotName);
        if (!pc) return { messages: [`No hay campaña en *${label}*. Sembrá primero y después me decís cuánto esperás que rinda.`] };
        if (cmd.crop && String(pc.crop).toLowerCase() !== String(cmd.crop).toLowerCase()) {
          return { messages: [`La campaña de *${label}* es de *${pc.crop}*, no de ${cmd.crop}.`] };
        }
        await this.cropService.setExpectedYield(pc.id, Math.round(kgPerHa));
        let out = `🎯 Rinde esperado de *${pc.crop}* en *${label}*: ${Math.round(kgPerHa).toLocaleString('es-AR')} kg/ha (${(kgPerHa / 100).toLocaleString('es-AR', { maximumFractionDigits: 1 })} qq/ha).`;
        if (pc.yield_kg && Number(pc.yield_kg) > 0) {
          const { getPlotById } = await import('../../services/expenses.js');
          const plot = await getPlotById(pr.plotId, userId);
          const ha = (pc.sowed_hectares ? Number(pc.sowed_hectares) : null) ?? (plot?.area_hectares ? Number(plot.area_hectares) : null);
          if (ha) {
            const actual = Math.round(Number(pc.yield_kg) / ha);
            const dev = Math.round(((actual - kgPerHa) / kgPerHa) * 100);
            out += `\n📊 Ya cosechado: ${actual.toLocaleString('es-AR')} kg/ha (${dev >= 0 ? '+' : ''}${dev}% vs esperado).`;
          }
        } else {
          out += `\n_Cuando coseches te muestro el desvío contra este número._`;
        }
        return { messages: [out] };
      }

      case 'log_grain_withdrawal': {
        const crop = cmd.crop ? String(cmd.crop) : null;
        const qty = num(cmd.quantity);
        if (!crop || isPlaceholder(crop)) return { messages: ['¿Qué grano retiraste? (soja, maíz, trigo…)'] };
        if (qty == null || qty <= 0) return { messages: [`¿Cuántas toneladas de ${crop} retiraste?`] };
        const { normalizeToKg } = await import('../../ai/agent-response-mapper.js');
        const kg = normalizeToKg(qty, (cmd.unit as string) || inferGrainUnit(qty)) ?? qty * 1000;
        const from = (cmd.destinatario as string) ?? (cmd.product as string) ?? null;
        if (!from) {
          const prompt = `📦 ¿De dónde retiraste ${qty} ${(cmd.unit as string) || inferGrainUnit(qty)} de ${crop}? (acopio o silo)`;
          return {
            messages: [prompt],
            sideEffects: { setPendingActivity: { command: 'log_grain_withdrawal', data: { ...cmd, command: 'log_grain_withdrawal' }, missing: ['product'], askPrompt: prompt } },
          };
        }
        await this.repo.saveDomainEvent(userId, {
          eventType: 'grain_withdrawal',
          eventDate: (cmd.eventDate as Date | null) ?? null,
          crop,
          product: from,
          quantity: kg,
          unit: 'kg',
          notes: cmd.reason ? String(cmd.reason) : null,
        });
        console.log(`[HARVEST] retiro ${kg} kg de ${crop} de ${from} user=${userId}`);
        const balance = await this.repo.getGrainBalance(userId, { crop, destinatario: from });
        const b = balance[0];
        let out = `📦 Retiro registrado: ${formatQuantityHuman(kg, 'kg')} de *${crop}* de *${from}*${cmd.reason ? ` (${cmd.reason})` : ''}.`;
        if (b) out += `\nSaldo en ${b.destinatario}: *${(b.balanceKg / 1000).toLocaleString('es-AR', { maximumFractionDigits: 1 })} tn* de ${crop}${b.balanceKg < 0 ? ' ⚠️ (retiraste más de lo entregado)' : ''}.`;
        return { messages: [out] };
      }

      case 'delete_harvest_loads': {
        if (!cmd.plotName) {
          return { messages: ['Necesito saber de qué lote eliminar las cargas.'] };
        }

        const delResolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null,
        );
        if (!delResolved.plotId) {
          return { messages: [`No encontré el lote *${cmd.plotName}*.`] };
        }

        // Exactamente los camiones que se mostraron en la confirmación; cada
        // borrado recalcula el rinde y saca del silo propio lo que había metido.
        const { findHarvestLoadsToDelete, deleteHarvestLoadById } = await import('../../services/expenses.js');
        const { harvestDeleteOptions } = await import('../../services/delete-target.js');
        const shownIds = (cmd as Record<string, unknown>)._loadIds as number[] | undefined;
        const ids = shownIds
          ?? (await findHarvestLoadsToDelete(userId as number, delResolved.plotId, harvestDeleteOptions(cmd))).map(r => r.id as number);
        const plotId = delResolved.plotId;
        const { withTransaction } = await import('../../config/db.js');
        const deleted: Array<Record<string, any>> = await withTransaction(async () => {
          const rows: Array<Record<string, unknown>> = [];
          for (const id of ids) {
            const row = await deleteHarvestLoadById(userId as number, id);
            if (row) rows.push(row);
          }
          console.log(`[HARVEST] ${rows.length} camión(es) borrado(s) del lote ${plotId}`);
          return rows;
        });

        if (deleted.length === 0) {
          return { messages: ['No se encontraron cargas que coincidan con los criterios para eliminar.'] };
        }

        const delTotal = deleted.reduce((sum, r) => sum + Number(r.weight_kg), 0);
        const delLines: string[] = [];
        const delLabel = formatPlotLocation(delResolved.fieldName, delResolved.plotName);
        delLines.push(`🗑️ *${deleted.length} carga${deleted.length > 1 ? 's' : ''} eliminada${deleted.length > 1 ? 's' : ''} de ${delLabel}:*`);
        for (const r of deleted) {
          let line = `• ${r.driver_name} — ${Number(r.weight_kg).toLocaleString('es-AR')} kg`;
          if (r.destinatario) line += ` → ${r.destinatario}`;
          delLines.push(line);
        }
        delLines.push('');
        delLines.push(`📊 *Total eliminado: ${delTotal.toLocaleString('es-AR')} kg*`);

        return { messages: [delLines.join('\n')] };
      }

      // --- Agronomic activities ---

      case 'log_spraying':
      case 'log_fertilization':
      case 'log_tillage':
      case 'log_irrigation': {
        // Hardening: date range guard.
        {
          const { validateDate } = await import('../../utils/value-validator.js');
          const dateCheck = validateDate(cmd.eventDate as string ?? null, 'fecha de la actividad');
          if (!dateCheck.ok) return { messages: [dateCheck.reason] };
        }
        const eventTypeMap: Record<string, ActivityType> = {
          log_spraying: 'spraying',
          log_fertilization: 'fertilization',
          log_tillage: 'tillage',
          log_irrigation: 'irrigation',
        };
        const eventType = eventTypeMap[cmd.command];
        const { label: actLabel } = getActivityLabel(eventType);

        // Required-slot guard (unified pending-action pattern). When the agent
        // fires e.g. "Fertilicé hoy" with no product/plot/quantity, we used to
        // save an empty event and hallucinate crop from active. Now we detect
        // the gap and ask the user, persisting the partial command in
        // pendingActStore so the next message merges via the SlotExtractor.
        //
        // Required-slot rules per activity type:
        //   spraying:      product + plot + quantity
        //   fertilization: product + plot + quantity
        //   tillage:       plot + (implement OR product)   (qty optional)
        //   irrigation:    plot + quantity                 (mm)
        // Formulario de labor con lo que ya dijo (prefill en nombres del dominio).
        const laborFormOffer = {
          action: 'log_activity' as const,
          prefill: {
            activityType: eventType,
            product: (cmd.product as string) ?? (cmd.implement as string) ?? null,
            quantity: (cmd.quantity as number) ?? null,
            unit: (cmd.unit as string) ?? null,
            plotName: (cmd.plotName as string) ?? null,
            fieldName: (cmd.fieldName as string) ?? null,
            eventDate: (cmd.eventDate as string) ?? null,
            notes: (cmd.notes as string) ?? null,
          },
        };
        {
          const missing: string[] = [];
          const needsProduct = cmd.command === 'log_spraying' || cmd.command === 'log_fertilization';
          // Quantity (dose) is OPTIONAL for spraying/fertilization — an agro verb
          // without an amount should register the labor event (CLAUDE.md), not
          // block. Only irrigation truly needs the mm.
          const needsQuantity = cmd.command === 'log_irrigation';
          const needsImplementOrProduct = cmd.command === 'log_tillage';
          if (needsProduct && !cmd.product) missing.push('product');
          if (needsImplementOrProduct && !cmd.implement && !cmd.product) missing.push('product');
          if (!cmd.plotName && !cmd.fieldName) missing.push('plot');
          if (needsQuantity && !cmd.quantity) missing.push('quantity');
          // Solo falta el LOTE: se pregunta con los lotes para tocar (nunca se toma
          // el del contexto: el usuario no lo nombró). Con un solo lote sigue de largo.
          if (missing.length === 1 && missing[0] === 'plot') {
            const allPlots = await this.repo.findAllUserPlots(userId);
            if (allPlots.length >= 2) {
              return this.withFormOffer(this.buildAskPlotResponse(actLabel.toLowerCase(), allPlots, cmd), laborFormOffer);
            }
            if (allPlots.length === 1) missing.length = 0;
          }
          if (missing.length > 0) {
            const askParts: string[] = [];
            if (missing.includes('product')) {
              askParts.push(needsImplementOrProduct ? '¿con qué implemento o producto?' : '¿qué producto?');
            }
            if (missing.includes('quantity')) {
              askParts.push(cmd.command === 'log_irrigation' ? '¿cuántos mm?' : '¿qué cantidad?');
            }
            if (missing.includes('plot')) askParts.push('¿en qué lote?');
            const askPrompt = `🧪 ${actLabel} — me faltan datos: ${askParts.join(' ')}`;
            return {
              messages: [askPrompt],
              sideEffects: {
                setPendingActivity: {
                  command: cmd.command,
                  data: { ...cmd },
                  missing,
                  askPrompt,
                },
                offerForm: laborFormOffer,
              },
            };
          }
        }

        // "2 tn/ha de glifosato": se pregunta antes de guardar (en un mensaje con
        // varias acciones no se frena: se guarda sin la dosis y se avisa).
        let doseNote: string | null = null;
        if (cmd.command === 'log_spraying' && cmd.__doseConfirmed !== true
            // "250 lt/ha de caldo" es volumen de aplicación, no dosis de producto.
            && !/\b(caldo|agua)\b/i.test(String(cmd.originalText ?? ''))
            && isImplausibleSprayDose(cmd.quantity as number | null, cmd.unit as string | null)) {
          const dose = `${Number(cmd.quantity).toLocaleString('es-AR')} ${cmd.unit}`;
          console.warn(`[INTERCEPT] log_spraying: dosis ${dose} poco creíble`);
          if ((cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true) {
            doseNote = `⚠️ No cargué la dosis: *${dose}* parece un error.`;
            cmd = { ...cmd, quantity: null, unit: null };
          } else {
            return {
              messages: [],
              needsConfirmation: true,
              interactive: {
                type: 'buttons' as const,
                body: `⚠️ *${dose}* es muchísimo para una fumigación. ¿Está bien? Si fue un error de unidades, tocá Corregir y mandámelo de nuevo.`,
                buttons: [
                  { id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...cmd, __doseConfirmed: true }))}`, title: 'Sí, es correcto' },
                  ((cmd as Record<string, unknown>).__fromForm ? { id: 'form_open_activity', title: 'Corregir' } : dismissButton('Corregir', '✏️ Dale, no lo guardé. Mandámelo de nuevo con el dato correcto.')),
                ],
              },
            };
          }
        }

        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null
        );
        const plotResult = await this.resolveActivityPlot(userId, resolved);

        if (plotResult.type === 'no_plots') {
          return this.buildNoPlotsResponse(userId, actLabel.toLowerCase(), cmd);
        }

        if (plotResult.type === 'ask_user') {
          return this.withFormOffer(this.buildAskPlotResponse(actLabel.toLowerCase(), plotResult.plots, cmd), laborFormOffer);
        }

        const activeCrop = await this.cropService.getActive(plotResult.plotId);
        const crop = inferCrop(
          cmd.crop as string | null,
          activeCrop,
          cmd.product as string | null,
        );

        const savedEvent = await this.repo.saveDomainEvent(userId, {
          plotId: plotResult.plotId,
          plotCropId: activeCrop?.id || null,
          eventType,
          eventDate: cmd.eventDate as Date | null,
          crop,
          product: cmd.product as string | null,
          productType: cmd.productType as string | null,
          quantity: cmd.quantity as number | null,
          unit: cmd.unit as string | null,
          implement: cmd.implement as string | null,
          // Observaciones del formulario / del chat: antes se pedían y no se
          // guardaban (QA formularios, oct 2026).
          notes: (cmd.notes as string | null | undefined) ?? null,
        });

        const plotLabel = formatPlotLocation(plotResult.fieldName, plotResult.plotName);

        let confirmation = formatActivityConfirmation(eventType, plotLabel, {
          product: cmd.product as string | null,
          productType: cmd.productType as string | null,
          quantity: cmd.quantity as number | null,
          unit: cmd.unit as string | null,
          crop,
          implement: cmd.implement as string | null,
          eventDate: cmd.eventDate as Date | null,
          notes: (cmd.notes as string | null | undefined) ?? null,
        });
        if (doseNote) confirmation += `

${doseNote}`;

        // Suggest stock deduction for spraying/fertilization with product
        if ((eventType === 'spraying' || eventType === 'fertilization') && cmd.product && savedEvent?.id) {
          try {
            const { StockDeductionService } = await import('../stock/stock-deduction.service.js');
            const deductionService = new StockDeductionService();

            // Hectáreas para la dosis: las que dijo el usuario ("fumigué 50 ha"),
            // si no las del lote.
            let plotHectares: number | undefined = cmd.hectares != null && Number(cmd.hectares) > 0 ? Number(cmd.hectares) : undefined;
            if (!plotHectares && plotResult.plotId) {
              const { getPlotById } = await import('../../services/expenses.js');
              const plotInfo = await getPlotById(plotResult.plotId, userId);
              plotHectares = plotInfo?.area_hectares ? Number(plotInfo.area_hectares) : undefined;
            }

            const dosePerHa = cmd.unit && typeof cmd.unit === 'string' && (cmd.unit as string).includes('/ha')
              ? (cmd.quantity as number) : undefined;

            // Dosis por ha SIN superficie: no se sabe el total → se pregunta
            // (cantidad 0). Antes "2 lt/ha" descontaba 2 lt en total (STK-9).
            const suggestion = await deductionService.suggestDeduction(
              userId,
              savedEvent.id,
              cmd.product as string,
              dosePerHa ? (plotHectares ? dosePerHa * plotHectares : undefined) : cmd.quantity as number | undefined,
              (cmd.unit as string || '').replace('/ha', '') || undefined,
              plotResult.fieldId || undefined,
              plotHectares,
              dosePerHa,
            );

            if (suggestion) {
              const messages = [confirmation];
              const stockMsg = suggestion.totalQuantity > 0
                ? `\n📦 Tenés ${suggestion.currentStock} ${suggestion.unit} de *${suggestion.product}* en ${suggestion.warehouseName}.\n${dosePerHa && plotHectares ? `Para esta aplicación se estiman *${suggestion.totalQuantity} ${suggestion.unit}* (${dosePerHa.toLocaleString('es-AR')} ${suggestion.unit}/ha × ${plotHectares.toLocaleString('es-AR')} ha). ¿Los descuento del stock?` : `¿Descontar *${suggestion.totalQuantity} ${suggestion.unit}*?`}`
                : `\n📦 Tenés ${suggestion.currentStock} ${suggestion.unit} de *${suggestion.product}* en ${suggestion.warehouseName}.\n¿Descontar del stock?`;
              messages.push(stockMsg);
              return {
                messages,
                interactive: {
                  type: 'buttons' as const,
                  body: messages.join('\n'),
                  buttons: [
                    { id: `stock_deduct_yes_${savedEvent.id}`, title: 'Sí, descontar' },
                    { id: `stock_deduct_no_${savedEvent.id}`, title: 'No' },
                  ],
                },
                sideEffects: {
                  setPendingStockDeduction: suggestion,
                } as any,
              };
            }
          } catch (stockErr) {
            console.error('[stock-deduction] Error suggesting deduction:', stockErr);
            logError('agronomy', 'STOCK_DEDUCTION_SUGGEST', stockErr as Error, { userId });
          }
        }

        return { messages: [confirmation] };
      }

      case 'log_tacto': {
        // Corral path: if corralName is provided, resolve via FeedlotService
        const corralName = cmd.corralName as string | null;
        let tactoPlotId: number | null = null;
        let tactoCorralId: number | null = null;
        let tactoLabel: string | null = null;

        if (corralName) {
          try {
            const feedlotService = new FeedlotService();
            const corralRef = await feedlotService.resolveCorral(userId, corralName, cmd.fieldName as string | null);
            tactoCorralId = corralRef.corralId;
            tactoLabel = `Feedlot ${corralRef.feedlotName} > ${corralRef.corralName}`;
          } catch (err: unknown) {
            return { messages: [(err as Error).message] };
          }
        } else {
          // Standard plot resolution path
          const resolved = await this.plotDiscovery.resolveFromNames(
            userId,
            cmd.fieldName as string | null,
            cmd.plotName as string | null
          );
          const plotResult = await this.resolveActivityPlot(userId, resolved);

          if (plotResult.type === 'no_plots') {
            return this.buildNoPlotsResponse(userId, 'tacto', cmd);
          }

          if (plotResult.type === 'ask_user') {
            return this.buildAskPlotResponse('tacto', plotResult.plots, cmd);
          }

          tactoPlotId = plotResult.plotId;
          tactoLabel = formatPlotLocation(plotResult.fieldName, plotResult.plotName);
        }

        // Extract counts
        let pregnantCount = typeof cmd.pregnantCount === 'number' ? cmd.pregnantCount : null;
        let openCount = typeof cmd.openCount === 'number' ? cmd.openCount : null;
        let uncertainCount = typeof cmd.uncertainCount === 'number' ? cmd.uncertainCount : null;
        let totalChecked = typeof cmd.totalChecked === 'number' ? cmd.totalChecked : null;

        // Auto-compute total from parts if not provided
        if (totalChecked == null && pregnantCount != null) {
          totalChecked = (pregnantCount || 0) + (openCount || 0) + (uncertainCount || 0);
        }

        // Auto-compute open from total - pregnant - uncertain when open not provided
        if (openCount == null && totalChecked != null && pregnantCount != null) {
          openCount = totalChecked - pregnantCount - (uncertainCount || 0);
          if (openCount < 0) openCount = 0;
        }

        const category = typeof cmd.category === 'string' ? cmd.category : null;

        await this.repo.saveDomainEvent(userId, {
          plotId: tactoPlotId,
          corralId: tactoCorralId,
          eventType: 'tacto',
          eventDate: cmd.eventDate as Date | null,
          quantity: totalChecked,
          product: category, // vaca/vaquillona stored in product field
          implement: cmd.implement as string | null,
          notes: cmd.notes as string | null,
          pregnantCount,
          openCount,
          uncertainCount,
        });

        // Build confirmation message
        const lines: string[] = ['🩺 *Tacto* registrado'];
        lines.push(`📍 ${tactoLabel}`);
        if (totalChecked != null) {
          const catLabel = category ? ` ${category}s` : '';
          lines.push(`🐄 ${totalChecked}${catLabel} revisadas`);
        }
        if (pregnantCount != null) lines.push(`✅ Preñadas: *${pregnantCount}*`);
        if (openCount != null && openCount > 0) lines.push(`❌ Vacías: *${openCount}*`);
        if (uncertainCount != null && uncertainCount > 0) lines.push(`❓ Dudosas: *${uncertainCount}*`);

        // Pregnancy rate
        if (pregnantCount != null && totalChecked != null && totalChecked > 0) {
          const rate = Math.round((pregnantCount / totalChecked) * 100);
          lines.push(`📊 Tasa de preñez: *${rate}%*`);
        }

        if (cmd.implement) lines.push(`👨‍⚕️ Veterinario: ${cmd.implement}`);
        if (cmd.notes) lines.push(`📝 ${cmd.notes}`);

        // Show date if not today
        if (cmd.eventDate) {
          const dateStr = formatDateAR(cmd.eventDate as string);
          lines.push(`📅 ${dateStr}`);
        }

        return { messages: [lines.join('\n')] };
      }

      case 'tacto_summary': {
        // Resolve optional field/plot/corral
        let summaryFieldId: number | null = null;
        let summaryPlotId: number | null = null;
        let summaryCorralId: number | null = null;
        let summaryLocationName: string | null = null;

        const summaryCorralName = cmd.corralName as string | null;

        if (summaryCorralName) {
          try {
            const feedlotService = new FeedlotService();
            const corralRef = await feedlotService.resolveCorral(userId, summaryCorralName, cmd.fieldName as string | null);
            summaryCorralId = corralRef.corralId;
            summaryFieldId = corralRef.fieldId;
            summaryLocationName = `Feedlot ${corralRef.feedlotName} > ${corralRef.corralName}`;
          } catch (err: unknown) {
            return { messages: [(err as Error).message] };
          }
        } else if (cmd.plotName || cmd.fieldName) {
          const resolved = await this.plotDiscovery.resolveFromNames(
            userId,
            cmd.fieldName as string | null,
            cmd.plotName as string | null,
          );
          summaryFieldId = resolved.fieldId ?? null;
          summaryPlotId = resolved.plotId ?? null;
          summaryLocationName = resolved.plotName ?? null;
        }

        const rows = await this.repo.getTactoSummary(userId, {
          fieldId: summaryFieldId,
          plotId: summaryPlotId,
          corralId: summaryCorralId,
          desde: cmd.desde as string | null,
          hasta: cmd.hasta as string | null,
        });

        if (rows.length === 0) {
          return { messages: ['No hay registros de tacto' + (summaryLocationName ? ` en *${summaryLocationName}*` : '') + '.'] };
        }

        // Aggregate totals across all rows
        let grandPregnant = 0;
        let grandOpen = 0;
        let grandUncertain = 0;
        let grandChecked = 0;
        let minDate: string | null = null;
        let maxDate: string | null = null;

        for (const row of rows) {
          grandPregnant += row.total_pregnant;
          grandOpen += row.total_open;
          grandUncertain += row.total_uncertain;
          grandChecked += row.total_checked;
          const d = row.event_date;
          if (!minDate || d < minDate) minDate = d;
          if (!maxDate || d > maxDate) maxDate = d;
        }

        const rate = grandChecked > 0 ? Math.round((grandPregnant / grandChecked) * 100) : 0;

        // Date label
        let dateLabel: string;
        if (cmd.desde && cmd.hasta) {
          dateLabel = `${formatDateAR(cmd.desde as string)} — ${formatDateAR(cmd.hasta as string)}`;
        } else if (minDate === maxDate) {
          dateLabel = `último tacto (${formatDateAR(minDate!)})`;
        } else {
          dateLabel = `${formatDateAR(minDate!)} — ${formatDateAR(maxDate!)}`;
        }

        // Single-location view (specific plot or corral)
        if (summaryPlotId || summaryCorralId) {
          const lines: string[] = [
            `🩺 *Tacto — ${summaryLocationName}*`,
            `📅 ${dateLabel}`,
            '',
            `🐄 ${grandChecked} revisadas`,
            `✅ Preñadas: ${grandPregnant}`,
            `❌ Vacías: ${grandOpen}`,
          ];
          if (grandUncertain > 0) lines.push(`❓ Dudosas: ${grandUncertain}`);
          lines.push(`📊 Tasa de preñez: *${rate}%*`);
          return { messages: [lines.join('\n')] };
        }

        // Global summary with per-location breakdown
        const lines: string[] = [
          '🩺 *Resumen de tacto*',
          `📅 Periodo: ${dateLabel}`,
          '',
          `🐄 ${grandChecked} vacas revisadas`,
          `✅ Preñadas: ${grandPregnant}`,
          `❌ Vacías: ${grandOpen}`,
        ];
        if (grandUncertain > 0) lines.push(`❓ Dudosas: ${grandUncertain}`);
        lines.push(`📊 Tasa de preñez: *${rate}%*`);

        // Group by location (plot or corral) for breakdown
        const locationMap = new Map<string, { checked: number; pregnant: number }>();
        for (const row of rows) {
          const key = row.corral_name
            ? `${row.feedlot_name || 'Feedlot'} > ${row.corral_name}`
            : (row.plot_name || 'Sin lote');
          const existing = locationMap.get(key) || { checked: 0, pregnant: 0 };
          existing.checked += row.total_checked;
          existing.pregnant += row.total_pregnant;
          locationMap.set(key, existing);
        }

        if (locationMap.size > 1) {
          lines.push('', '📍 *Por ubicación:*');
          for (const [name, data] of locationMap) {
            const locRate = data.checked > 0 ? Math.round((data.pregnant / data.checked) * 100) : 0;
            lines.push(`  • ${name}: ${data.checked} revisadas - ${data.pregnant} preñadas (${locRate}%)`);
          }
        }

        return { messages: [lines.join('\n')] };
      }

      case 'delete_last_activity': {
        // Find + delete the user's last activity/event. Optional filter narrows
        // by type — covers both agronomic activities (siembra/fumigación/etc.)
        // AND livestock events (health/repro/weighing/tacto) which share the
        // domain_events table.
        const delFilter = normalizeActivityFilter(cmd.activityFilter as string | null);
        const lastActivity = await findActivityDeleteTarget(userId, cmd);
        if (!lastActivity) {
          const filterDesc = delFilter ? ` de tipo ${delFilter}` : '';
          return { messages: [`No hay actividades${filterDesc} para borrar.`] };
        }
        const { deleteDomainEvent } = await import('../../services/expenses.js');
        // Operación agrupada (confirmada como tal en la vista previa): se borran
        // todos sus eventos juntos o ninguno.
        if (cmd._groupId) {
          const { groupEvents } = await import('./operation-group.js');
          const { withTransaction } = await import('../../config/db.js');
          const members = await groupEvents(userId, String(cmd._groupId));
          if (members.length > 0) {
            await withTransaction(async () => { for (const m of members) await deleteDomainEvent(m.id); });
            console.log(`[GROUP] operación ${String(cmd._groupId)} deshecha: ${members.length} eventos`);
            const plots = members.map(m => m.plot_name ?? 'sin lote').join(', ');
            return { messages: [`🗑️ Borré la operación completa: ${members.length} lotes (${plots}).`] };
          }
        }
        await deleteDomainEvent(lastActivity.id);
        const typeLabels: Record<string, string> = {
          planting: 'Siembra', spraying: 'Fumigación', fertilization: 'Fertilización',
          harvest: 'Cosecha', tillage: 'Labranza', irrigation: 'Riego',
          health_event: 'Evento sanitario', repro_event: 'Evento reproductivo',
          weighing: 'Pesaje', tacto: 'Tacto',
        };
        const typeLabel = typeLabels[lastActivity.event_type as string] || lastActivity.event_type;
        const cropPart = lastActivity.crop ? ` de ${lastActivity.crop}` : '';
        const plotPart = lastActivity.plot_name ? ` en ${lastActivity.plot_name}` : '';
        // Si era una tanda, decir con cuánto queda la campaña: así se ve si hay
        // que corregirlo (las tandas viejas no guardaban lo que sumaron).
        let leftNote = '';
        if (lastActivity.event_type === 'planting' && lastActivity.plot_crop_id) {
          const { pool } = await import('../../config/db.js');
          const { rows } = await pool.query(`SELECT sowed_hectares FROM plot_crops WHERE id = $1`, [lastActivity.plot_crop_id]);
          if (rows[0]?.sowed_hectares != null) leftNote = `\nLa campaña queda con *${Number(rows[0].sowed_hectares).toLocaleString('es-AR')} ha* sembradas.`;
        }
        // Use neutral wording — "eliminada/eliminado" depends on gender which
        // varies across types (Siembra feminine, Pesaje masculine, etc.).
        return { messages: [`🗑️ Borré: ${typeLabel}${cropPart}${plotPart}.${leftNote}`] };
      }

      case 'edit_last_activity': {
        // Normalize activity filter from AI tool enum to DB event_type
        const editFilter = normalizeActivityFilter(cmd.activityFilter as string | null);
        const editCropFilter = cmd.crop as string | null;
        const newPlotName = cmd.newPlotName as string | null;
        const newFieldName = cmd.newFieldName as string | null;
        const newCrop = cmd.newCrop as string | null;
        const newDate = cmd.newDate as string | null;
        const newQuantity = cmd.newQuantity != null ? Number(cmd.newQuantity) : null;
        const newUnit = (cmd.newUnit as string | null) || null;
        const clearLot = !!cmd.clearLot;

        // Sown-area correction ("sembré solo 20 ha, no 35" / "sembré la mitad del lote").
        // Agent param first; deterministic backstop from the raw text (the agent
        // forgets new_hectares often). A fraction-of-plot ("la mitad") is resolved
        // later once we know the target plot's area.
        const editOriginalText = (cmd.originalText as string | null) || '';
        const { extractExplicitHectares, hasPartialAreaCue, resolvePartialArea } = await import('../../utils/partial-area.js');
        let newHectares: number | null = cmd.newHectares != null ? Number(cmd.newHectares) : null;
        if (newHectares == null) newHectares = extractExplicitHectares(editOriginalText);
        const wantsPartialArea = newHectares == null && hasPartialAreaCue(editOriginalText);

        // At least one change must be specified — plot, crop, fecha, dosis, superficie, fracción, o clear_lot.
        if (!newPlotName && !newCrop && !newDate && !clearLot && (newQuantity == null || !(newQuantity > 0))
            && (newHectares == null || !(newHectares > 0)) && !wantsPartialArea) {
          return { messages: ['¿Qué corregimos? Indicá el nuevo lote, cultivo, fecha o dosis. Ej:\n✏️ *la siembra era en lote B*\n✏️ *no, era maíz*\n✏️ *no, eran 5 litros*\n✏️ *sin lote* (para sacar el lote)'] };
        }

        // Disambiguate the target by the plot the user named as the SUBJECT of
        // the correction ("la siembra del lote 1 era trigo"), not the new plot.
        let editTargetPlotId: number | undefined;
        const editTargetPlot = (cmd.targetPlotName as string | null) || null;
        if (editTargetPlot) {
          const r = await this.plotDiscovery.resolveFromNames(userId, cmd.fieldName as string | null, editTargetPlot);
          if (r.plotId) editTargetPlotId = r.plotId;
        }

        // Find last matching activity
        const lastEvent = await this.repo.findLastDomainEventFiltered(userId, {
          eventType: editFilter || undefined,
          crop: editCropFilter || undefined,
          plotId: editTargetPlotId,
        });

        if (!lastEvent) {
          const filterDesc = editFilter ? ` de tipo ${editFilter}` : '';
          const cropDesc = editCropFilter ? ` de ${editCropFilter}` : '';
          return { messages: [`No encontré actividad reciente${filterDesc}${cropDesc} para editar.`] };
        }

        // GUARD 1 — hacienda más reciente: una corrección de SOLO ubicación, sin
        // nombrar la actividad, cuando lo ÚLTIMO registrado fue hacienda casi
        // seguro se refiere a la hacienda ("en realidad deberían ir al lote
        // norte" tras cargar 30 vacas movió una siembra en prod, Ago 2026).
        const guardLabel = getActivityLabel(lastEvent.event_type).label;
        const isBarePlotEdit = !!newPlotName && !newCrop && !newDate && !clearLot
          && !(newQuantity != null && newQuantity > 0) && newHectares == null && !wantsPartialArea
          && !editFilter && !editCropFilter && !editTargetPlot;
        if (isBarePlotEdit) {
          try {
            const { pool: gpool } = await import('../../config/db.js');
            const lm = await gpool.query(
              `SELECT created_at FROM livestock_movements WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
              [userId],
            );
            const lastLivestockAt = lm.rows[0]?.created_at ? new Date(lm.rows[0].created_at as string).getTime() : 0;
            const lastActivityAt = new Date(lastEvent.created_at as unknown as string).getTime();
            if (lastLivestockAt > lastActivityAt) {
              console.log(`[INTERCEPT] edit_last_activity vetado (user ${userId}): el último registro es hacienda, más reciente que la actividad — corrección de lote redirigida`);
              return { messages: [`🐄 Lo último que registraste fue *hacienda* — si querés moverla de lote, decime:\n*"pasá las vacas al lote ${newPlotName}"*\n\nSi querías corregir la actividad «${guardLabel}», decímelo nombrándola: *"la ${guardLabel.toLowerCase()} era en el lote ${newPlotName}"*.`] };
            }
          } catch { /* best-effort: ante error de lookup no bloqueamos la edición */ }
        }

        // GUARD 2 — campaña cerrada: mover de lote una actividad que pertenece a
        // una campaña CERRADA rompe el historial (la campaña y sus números ya
        // quedaron archivados en ese lote). Se bloquea con explicación.
        const guardPlotCropId = (lastEvent as { plot_crop_id?: number | null }).plot_crop_id;
        if (newPlotName && guardPlotCropId) {
          try {
            const { pool: gpool } = await import('../../config/db.js');
            const pcRow = await gpool.query(`SELECT end_date FROM plot_crops WHERE id = $1`, [guardPlotCropId]);
            if (pcRow.rows[0]?.end_date) {
              console.log(`[INTERCEPT] edit_last_activity vetado (user ${userId}): la actividad pertenece a la campaña CERRADA ${guardPlotCropId} — no se mueve de lote`);
              return { messages: [`🔒 Esa *${guardLabel.toLowerCase()}* pertenece a una campaña ya *cerrada* — moverla de lote rompería el historial (la campaña y sus números quedaron archivados en *${lastEvent.plot_name || 'ese lote'}*). Si el problema es otro, contame qué querés corregir.`] };
            }
          } catch { /* best-effort */ }
        }

        // Resolve new plot only when one was provided. Crop-only / date-only
        // edits keep the activity on its current plot. clear_lot wins → plotId=null.
        let newPlotId: number | null = null;
        let newPlotLabel: string | null = null;
        if (clearLot) {
          newPlotId = null;
          newPlotLabel = '(sin lote)';
        } else if (newPlotName) {
          const newResolved = await this.plotDiscovery.resolveFromNames(
            userId,
            newFieldName,
            newPlotName,
          );
          if (!newResolved.plotId) {
            return { messages: [`No encontré el lote *${newPlotName}*. Revisá el nombre o escribí *mis lotes*.`] };
          }
          newPlotId = newResolved.plotId;
          newPlotLabel = formatPlotLocation(newResolved.fieldName, newResolved.plotName);
        }

        // "maíz → maíz": no había nada que corregir y se anunciaba como corregido.
        if (newCrop && lastEvent.crop && newCrop.toLowerCase() === String(lastEvent.crop).toLowerCase()
            && !newPlotName && !newFieldName && !newUnit && !clearLot && !newDate && !(newQuantity != null && newQuantity > 0)
            && newHectares == null && !wantsPartialArea) {
          console.log(`[INTERCEPT] edit_last_activity sin cambios: ya era ${newCrop}`);
          return { messages: [`Ya figuraba como *${lastEvent.crop}*, no cambié nada.`] };
        }

        // Build extra fields to update
        const extraFields: { crop?: string; eventDate?: string; quantity?: number; unit?: string } = {};
        if (newCrop) extraFields.crop = newCrop;
        if (newDate) extraFields.eventDate = newDate;
        if (newQuantity != null && newQuantity > 0) {
          extraFields.quantity = newQuantity;
          if (newUnit) extraFields.unit = newUnit;
        }

        // Update the event (plotId may be null when the user only fixed crop/date)
        await this.repo.updateDomainEventPlot(lastEvent.id, newPlotId, userId, extraFields);

        // Cantidad editada sobre una COSECHA = corrección de RINDE → sincronizar
        // plot_crops.yield_kg (campaña activa o cerrada). Sin esto, "fueron 70
        // toneladas" confirmaba pero las estadísticas seguían con el rinde
        // viejo (test fuerte Ago 2026).
        if (lastEvent.event_type === 'harvest' && newQuantity != null && newQuantity > 0) {
          const harvestPcId = (lastEvent as { plot_crop_id?: number | null }).plot_crop_id;
          if (harvestPcId) {
            try {
              const { normalizeToKg } = await import('../../ai/agent-response-mapper.js');
              const kg = normalizeToKg(newQuantity, newUnit || (lastEvent as { unit?: string | null }).unit || 'kg');
              if (kg && kg > 0) {
                // Corrige lo que aportó ESE día, no el rinde de toda la campaña:
                // "no, fueron 260 tn" sobre el segundo día de una cosecha de
                // varios días pisaba el total de la campaña (AGR-9).
                await this.repo.recordHarvestYield(lastEvent.id, kg, 'total', { replace: true });
                console.log(`[edit_last_activity] rinde del día corregido: ${kg} kg (evento ${lastEvent.id}, pc ${harvestPcId})`);
              }
            } catch { /* best-effort */ }
          }
        }

        // Resolve a fraction-of-plot ("la mitad del lote") into hectares now that
        // we know the target planting's plot and can read its area.
        let appliedHectares: number | null = (lastEvent.event_type === 'planting' && newHectares != null && newHectares > 0)
          ? newHectares
          : null;
        if (lastEvent.event_type === 'planting' && appliedHectares == null && wantsPartialArea) {
          try {
            const { getPlotById } = await import('../../services/expenses.js');
            const ev = lastEvent as { plot_id?: number | null };
            const plotInfo = ev.plot_id ? await getPlotById(ev.plot_id, userId) : null;
            const areaHa = plotInfo?.area_hectares ? Number(plotInfo.area_hectares) : null;
            appliedHectares = resolvePartialArea(editOriginalText, areaHa);
          } catch { /* non-blocking — fall through without area edit */ }
        }

        // Keep plot_crops in sync for siembra corrections — otherwise the
        // "cultivo activo" of the lote stays on the old crop/plot/superficie while
        // the event shows the new one (silent inconsistency the user sees).
        const editedPlotCropId = (lastEvent as { plot_crop_id?: number | null }).plot_crop_id;
        if (lastEvent.event_type === 'planting' && editedPlotCropId) {
          try {
            const { syncPlotCropFromEdit } = await import('../../services/expenses.js');
            await syncPlotCropFromEdit(editedPlotCropId, { crop: newCrop || null, plotId: newPlotId, sowedHectares: appliedHectares });
          } catch { /* non-blocking */ }
        }
        // Fecha corregida de una siembra o una cosecha → la campaña también
        // (start_date, año de campaña, harvested_at). AGR-15.
        if (newDate && editedPlotCropId && (lastEvent.event_type === 'planting' || lastEvent.event_type === 'harvest')) {
          const { syncCampaignDatesFromEvents } = await import('../plots/campaign-sync.js');
          await syncCampaignDatesFromEvents(editedPlotCropId);
        }

        const { label: editActLabel } = getActivityLabel(lastEvent.event_type);
        const oldPlotLabel = lastEvent.plot_name || 'sin lote';

        const editLines: string[] = [`✏️ Actividad corregida: *${editActLabel}*`];
        if (lastEvent.crop) editLines[0] += ` de *${lastEvent.crop}*`;
        if (newPlotLabel) {
          editLines.push(`📍 ${oldPlotLabel} → *${newPlotLabel}*`);
        }
        if (newCrop) editLines.push(`🌱 Cultivo: ${lastEvent.crop || '?'} → *${newCrop}*`);
        if (newDate) {
          editLines.push(`📅 Fecha: *${formatDateAR(newDate as string)}*`);
        }
        if (newQuantity != null && newQuantity > 0) {
          const oldQ = (lastEvent as { quantity?: number | null }).quantity;
          const oldU = (lastEvent as { unit?: string | null }).unit || '';
          const uLabel = newUnit || oldU;
          const qtyLabel = lastEvent.event_type === 'harvest' ? '🌾 Rinde' : '📏 Dosis';
          editLines.push(`${qtyLabel}: ${oldQ != null ? `${oldQ} ${oldU}` : '?'} → *${newQuantity} ${uLabel}*`);
        }
        if (appliedHectares != null) {
          editLines.push(`📐 Superficie sembrada: *${appliedHectares.toLocaleString('es-AR')} ha*`);
        } else if ((newHectares != null && newHectares > 0) || wantsPartialArea) {
          // User asked to fix the sown area but the target isn't a siembra (or we
          // couldn't resolve a fraction without the plot's area). Be explicit
          // instead of silently confirming an edit that didn't touch the area.
          editLines.push(`ℹ️ La superficie sembrada solo se puede corregir sobre una *siembra*. Probá: "sembré X ha en lote <nombre>".`);
        }

        return { messages: [editLines.join('\n')] };
      }

      case 'plot_activities': {
        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null
        );
        if (!resolved.plotId) {
          return { messages: ['No pude identificar el lote. Escribí algo como:\n📋 *actividades lote 3*'] };
        }

        const events = await this.repo.getDomainEventsByPlot(resolved.plotId);
        const plotLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);

        if (events.length === 0) {
          return { messages: [`No hay actividades registradas en *${plotLabel}*.`] };
        }

        let msg = `📋 *Actividades — ${plotLabel}*\n`;
        for (const ev of events) {
          const { emoji, label } = getActivityLabel(ev.event_type);
          const dateStr = formatDateAR(ev.event_date as string | Date);
          let line = `\n${emoji} *${label}* — ${dateStr}`;
          if (ev.product) line += ` — ${ev.product}`;
          if (ev.quantity && ev.unit) line += ` (${ev.quantity} ${ev.unit})`;
          if (ev.crop) line += ` — ${ev.crop}`;
          if (ev.implement) line += ` — ${ev.implement}`;
          msg += line;
        }
        return { messages: [msg], suggestionKey: 'activity_logged' };
      }

      case 'query_plot_history': {
        // Unified dispatch path: when ANY new analytical param is present, route to new handler
        const hasNewParam = cmd.view != null || cmd.activityTypes != null || cmd.productSearch != null
          || cmd.quantityMin != null || cmd.quantityMax != null || cmd.aggregateMetric != null
          || cmd.group_by != null || cmd.sort_by != null || cmd.sort_desc != null || cmd.top_n != null
          || cmd.inherit != null || cmd.compareCrop != null || cmd.comparePlot != null
          || cmd.compareField != null || cmd.compareActivityType != null;
        if (hasNewParam) return this.handleQueryActivities(cmd, userId);

        const hasFilter = !!(cmd.activityFilter || cmd.crop);
        // If no plot/field specified and no filter → ask user which lote
        // If there IS a filter (e.g. "en qué lote sembré maíz") → search all plots
        if (!cmd.plotName && !cmd.fieldName && !cmd.plotId && !hasFilter) {
          const userPlots = await this.repo.findAllUserPlots(userId);
          if (userPlots.length === 0) {
            return { messages: ['No tenés lotes creados. Primero creá un campo y un lote.'] };
          }
          if (userPlots.length === 1) {
            // Auto-select single plot
            cmd.plotName = userPlots[0].name;
          } else {
            const fieldNames = [...new Set(userPlots.map(p => p.field_name))];
            const sections = fieldNames.map(fn => ({
              title: fn,
              rows: userPlots.filter(p => p.field_name === fn).map(p => ({
                id: `cmd_historial_${p.id}`,
                title: p.name.slice(0, 24),
              })),
            }));
            return {
              messages: ['¿De qué lote querés ver el historial?'],
              interactive: { type: 'list' as const, body: 'Elegí un lote:', buttonText: 'Ver lotes', sections },
            };
          }
        }

        // If plotId provided directly (from button callback), resolve plot name
        if (cmd.plotId && !cmd.plotName) {
          const plot = await this.repo.getPlotById(cmd.plotId as number);
          if (plot) {
            cmd.plotName = plot.name;
          }
        }

        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null
        );

        // If user specified a plot but it wasn't found, tell them instead of querying unfiltered
        if (cmd.plotName && !resolved.plotId) {
          return {
            messages: [`No encontré el lote *${cmd.plotName}*. Revisá el nombre o escribí *mis lotes* para ver los que tenés.`],
          };
        }

        const timeRef = cmd.timeRef as { desde: Date; hasta: Date } | null;
        const rawFilter = cmd.activityFilter as string | null;
        const activityFilter = normalizeActivityFilter(rawFilter);
        const cropFilter = cmd.crop as string | null;
        const isBinaryQuestion = !!(cmd.isBinaryQuestion);
        const isUltimaVez = !!(cmd.isUltimaVez);
        const hasNoFilters = !timeRef && !activityFilter && !cropFilter && !isUltimaVez && !isBinaryQuestion;

        // Smart limits: binary/última→small, no filters→recent, filtered→moderate
        const limit = (isBinaryQuestion || isUltimaVez) ? 5
          : hasNoFilters ? 10
          : 20;

        const rows = await this.repo.queryPlotHistory(userId, {
          plotId: resolved.plotId ?? null,
          fieldId: resolved.fieldId ?? null,
          desde: timeRef?.desde ?? null,
          hasta: timeRef?.hasta ?? null,
          activityFilter,
          crop: cropFilter,
          limit,
        });

        const plotLabel = resolved.plotName
          ? (formatPlotLocation(resolved.fieldName, resolved.plotName))
          : 'todos los lotes';

        // Derive time label from original text
        let timeLabel = '';
        if (timeRef) {
          const lower = ((cmd.originalText as string) || '').toLowerCase();
          if (/esta\s+semana/.test(lower)) timeLabel = 'esta semana';
          else if (/este\s+mes/.test(lower)) timeLabel = 'este mes';
          else if (/\bayer\b/.test(lower)) timeLabel = 'ayer';
          else if (/\bhoy\b/.test(lower)) timeLabel = 'hoy';
          else if (/semana\s+pasada/.test(lower)) timeLabel = 'la semana pasada';
          else if (/mes\s+pasado/.test(lower)) timeLabel = 'el mes pasado';
          else {
            const matchDias = lower.match(/(?:ultimos|últimos)\s+(\d+)\s+d[ií]as?/);
            if (matchDias) timeLabel = `últimos ${matchDias[1]} días`;
            const matchSemanas = lower.match(/(?:ultimas|últimas)\s+(\d+)\s+semanas?/);
            if (matchSemanas) timeLabel = `últimas ${matchSemanas[1]} semanas`;
            const matchMes = lower.match(/en\s+(\w+)/);
            if (matchMes) timeLabel = `en ${matchMes[1]}`;
          }
        }

        const crossPlot = !resolved.plotId && !resolved.fieldId;
        const msg = formatHistoryResponse(rows, {
          plotLabel,
          timeLabel,
          isUltimaVez,
          isBinaryQuestion,
          hasNoFilters,
          activityFilter,
          crossPlot,
        });

        return { messages: [msg], suggestionKey: 'query_result' };
      }

      // --- Agro Reports ---

      case 'generate_agro_report': {
        const fieldName = cmd.fieldName as string | null;
        const plotName = cmd.plotName as string | null;
        const desde = cmd.desde as string | null;
        const hasta = cmd.hasta as string | null;
        const hasDateRange = !!(desde && hasta);

        // D03 fix: reject out-of-range dates BEFORE generating PDF.
        {
          const { validateDate } = await import('../../utils/value-validator.js');
          const desdeCheck = validateDate(desde, 'fecha desde del reporte');
          if (!desdeCheck.ok) return { messages: [desdeCheck.reason] };
          const hastaCheck = validateDate(hasta, 'fecha hasta del reporte');
          if (!hastaCheck.ok) return { messages: [hastaCheck.reason] };
        }

        // Helper to render the user's plots inline so error messages are
        // actionable instead of "escribí mis lotes".
        const formatUserPlots = async (): Promise<string> => {
          const userPlots = await this.repo.findAllUserPlots(userId);
          if (userPlots.length === 0) return '';
          return formatPlotListGrouped(userPlots);
        };

        if (!fieldName && !plotName) {
          // Auto-resolve when the user has only 1 field with plots — no need
          // to ask which one. Otherwise list available fields/plots so the
          // user can pick.
          const userFields = await this.repo.getUserFields(userId);
          if (userFields.length === 0) {
            return { messages: ['Primero creá un campo. Ejemplo:\n📍 *agregar campo Norte en Pergamino*'] };
          }
          if (userFields.length === 1) {
            const f = await this.repo.getFieldByName(userId, userFields[0].name);
            if (f) {
              // Continue execution against this single field — proceed to the
              // body below by simulating the same path.
              cmd.fieldName = f.name;
            }
          } else {
            const fieldList = userFields.map(f => `• ${f.name}`).join('\n');
            return { messages: [`Indicá el campo o lote. Tenés ${userFields.length} campos:\n${fieldList}\n\nEjemplo:\n📋 *reporte agronómico campo ${userFields[0].name}*\n📋 *reporte agronómico lote A1*\n\nTambién podés filtrar por fecha: "reporte agro de enero a marzo".`] };
          }
        }

        const effectiveFieldName = (cmd.fieldName as string | null) ?? fieldName;
        const effectivePlotName = plotName;

        let field: { id: number; name: string } | null = null;
        let filterPlotId: number | null = null;
        let filterPlotName: string | null = null;

        if (effectivePlotName) {
          const resolved = await this.plotDiscovery.resolveFromNames(userId, effectiveFieldName, effectivePlotName);

          // Multi-field ambiguity: same plot name across 2+ fields → ask which campo
          if (resolved.needPlotSelection && resolved.needPlotSelection.plots.length > 1 && !effectiveFieldName) {
            const optList = resolved.needPlotSelection.plots.map(p => `• ${p.name}`).join('\n');
            return { messages: [`Tenés varios lotes "${effectivePlotName}". ¿De qué campo?\n${optList}\n\nEjemplo:\n📋 *reporte agro lote ${effectivePlotName} en [campo]*`] };
          }

          if (!resolved.plotId || resolved.autoCreated) {
            // Fallback: AI might have put a field name in the plot slot
            const fallbackField = await this.repo.getFieldByName(userId, effectivePlotName);
            if (fallbackField) {
              field = fallbackField;
            } else {
              const plotsList = await formatUserPlots();
              const tail = plotsList ? `\n\nTus lotes:\n${plotsList}` : '';
              return { messages: [`No encontré el lote *${effectivePlotName}*.${tail}`] };
            }
          } else {
            filterPlotId = resolved.plotId;
            filterPlotName = resolved.plotName;
            field = await this.repo.getFieldByName(userId, resolved.fieldName!);
          }
        } else if (effectiveFieldName) {
          field = await this.repo.getFieldByName(userId, effectiveFieldName);
        }

        if (!field) {
          const plotsList = await formatUserPlots();
          const tail = plotsList ? `\n\nTus lotes:\n${plotsList}` : '';
          return { messages: [`No encontré el campo *${effectiveFieldName || effectivePlotName}*.${tail}`] };
        }
        try {
          // Fetch raw activities — date-range or current week (no cap)
          let rawActivities;
          if (hasDateRange) {
            rawActivities = filterPlotId
              ? await this.repo.getDomainEventsByPlotDateRange(filterPlotId, desde!, hasta!)
              : await this.repo.getDomainEventsByFieldDateRange(field.id, desde!, hasta!);
          } else {
            rawActivities = filterPlotId
              ? await this.repo.getDomainEventsByPlot(filterPlotId)
              : await (async () => {
                  const fieldPlots = await this.repo.getPlotsByField(field!.id);
                  const plotIds = new Set(fieldPlots.map(p => p.id));
                  const allEvents = await this.repo.getDomainEventsByUser(userId);
                  return allEvents.filter(ev => ev.plot_id && plotIds.has(ev.plot_id));
                })();
          }

          const report = await generateWeeklyReport(userId, field.id, filterPlotId, {
            activities: rawActivities,
            desde: desde || undefined,
            hasta: hasta || undefined,
          });
          const pdfBuffer = fs.readFileSync(report.pdfPath);

          // Build per-plot observation breakdown
          let rawObservations;
          if (hasDateRange) {
            rawObservations = filterPlotId
              ? await getObservationsByDateRangeAndPlot(filterPlotId, desde!, hasta!)
              : await getObservationsByDateRange(field.id, desde!, hasta!);
          } else {
            rawObservations = filterPlotId
              ? await getCurrentWeekObservationsByPlot(filterPlotId)
              : await getCurrentWeekObservations(field.id);
          }

          // Deduplicate observations before rendering
          const observations = deduplicateObservations(rawObservations);

          const plotMap = new Map<string, string[]>();
          for (const obs of observations) {
            const key = obs.plot_name || 'General';
            if (!plotMap.has(key)) plotMap.set(key, []);
            plotMap.get(key)!.push(obs.observation_text);
          }
          const plotSummaries = [...plotMap.entries()].map(([pName, obs]) => ({ plotName: pName, observations: obs }));

          // Format activities for text summary (no cap)
          const recentActivities = rawActivities.map(ev => ({
            label: getActivityLabel(ev.event_type).label,
            detail: ev.product || ev.crop || '',
            plotName: ev.plot_name || 'General',
          }));

          const titleScope = filterPlotName
            ? `${field.name} > ${filterPlotName}`
            : field.name;
          const richMessage = formatAgroReportResponse({
            fieldName: field.name,
            filterPlotName,
            weekNumber: report.weekNumber,
            observationCount: observations.length,
            plotSummaries,
            recentActivities,
            desde: desde || undefined,
            hasta: hasta || undefined,
          });

          const captionPeriod = hasDateRange
            ? `${desde} a ${hasta}`
            : `Semana ${report.weekNumber}`;
          return {
            messages: [richMessage],
            attachment: {
              buffer: pdfBuffer,
              filename: report.filename,
              mime: 'application/pdf',
              caption: `Reporte Agronómico — ${titleScope} — ${captionPeriod}`,
            },
            suggestionKey: 'report_shown',
          };
        } catch (err: unknown) {
          console.error('AGRO REPORT ERROR:', (err as Error).message);
          logError('agronomy', 'AGRO_REPORT', err as Error, { userId });
          return { messages: [
            'No pude generar el PDF del reporte agronómico ahora. ' +
            'Mientras lo arreglo, podés pedir info sin PDF:\n' +
            '• *resumen del campo X* — gastos/ingresos del mes\n' +
            '• *info lote X* — cultivo + actividades + observaciones\n' +
            '• *historial del lote X* — últimas actividades',
          ] };
        }
      }

      // --- Crop scouting query ---

      case 'query_scoutings': {
        return this.handleQueryScoutings(cmd, userId);
      }

      case 'query_observations': {
        return this.handleQueryObservations(cmd, userId);
      }

      // --- Crop scouting (structured monitoring) ---

      case 'log_crop_scouting': {
        const resolved = await this.plotDiscovery.resolveFromNames(
          userId,
          cmd.fieldName as string | null,
          cmd.plotName as string | null
        );

        // Plot is required for scouting (analytics depend on it)
        if (!resolved.plotId) {
          const userPlots = await this.repo.findAllUserPlots(userId);
          if (userPlots.length === 0) return this.buildNoPlotsResponse(userId, 'monitoreo', cmd);
          if (userPlots.length === 1) {
            resolved.plotId = userPlots[0].id;
            resolved.fieldName = userPlots[0].field_name;
            resolved.plotName = userPlots[0].name;
            if (!resolved.fieldId) {
              const field = await this.repo.getFieldByName(userId, userPlots[0].field_name);
              if (field) resolved.fieldId = field.id;
            }
          } else {
            return this.buildAskPlotResponse('monitoreo', userPlots, cmd);
          }
        }

        const stageCode = cmd.stageCode ? String(cmd.stageCode).toUpperCase() : null;
        const weedSpecies = Array.isArray(cmd.weedSpecies) ? cmd.weedSpecies as string[] : null;

        // Validate stage_code against crop. Non-blocking warning so the user
        // sees a typo (e.g. soja R12) but the monitoreo still saves.
        const cropForStage = (cmd.crop as string | null) || (await this.cropService.getActive(resolved.plotId))?.crop || null;
        const stageValidation = validateStageCode(cropForStage, stageCode);

        // Derive plot_crop_id from the active campaign so analytics can filter by campaign
        const activeCrop = await this.cropService.getActive(resolved.plotId);

        const { saveCropScouting } = await import('../../services/expenses.js');
        const saved = await saveCropScouting(userId, {
          fieldId: resolved.fieldId,
          plotId: resolved.plotId,
          plotCropId: activeCrop?.id ?? null,
          scoutingDate: cmd.eventDate as string | undefined,
          stageCode,
          weedCoveragePct: cmd.weedCoveragePct as number | undefined,
          weedSpecies,
          pestSpecies: cmd.pestSpecies as string | undefined,
          pestSeverity: cmd.pestSeverity as number | undefined,
          pestAffectedPct: cmd.pestAffectedPct as number | undefined,
          soilMoisture: cmd.soilMoisture as number | undefined,
          emergencePct: cmd.emergencePct as number | undefined,
          plantDensityM2: cmd.plantDensityM2 as number | undefined,
          notes: cmd.notes as string | undefined,
        });

        // Build human-readable confirmation
        const lines: string[] = [];
        const plotLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);
        lines.push(`🔍 *Monitoreo registrado* en *${plotLabel}*`);
        if (saved.stage_code) {
          lines.push(`  📐 Estadio: *${saved.stage_code}*`);
          if (!stageValidation.ok) {
            lines.push(`  ${stageValidation.warning}`);
            if (stageValidation.validRanges) lines.push(`  Estadios válidos: ${stageValidation.validRanges}`);
          }
        }
        if (saved.weed_coverage_pct != null) {
          const sp = weedSpecies && weedSpecies.length ? ` (${weedSpecies.join(', ')})` : '';
          lines.push(`  🌿 Malezas: ${saved.weed_coverage_pct}%${sp}`);
        } else if (weedSpecies && weedSpecies.length) {
          lines.push(`  🌿 Malezas: ${weedSpecies.join(', ')}`);
        }
        if (saved.pest_species) {
          const sevLabels = ['', 'ausente', 'leve', 'moderada', 'alta', 'severa'];
          const sevLbl = saved.pest_severity_1_5 ? ` (${sevLabels[saved.pest_severity_1_5]} ${saved.pest_severity_1_5}/5)` : '';
          const aff = saved.pest_affected_pct != null ? `, ${saved.pest_affected_pct}% afectado` : '';
          lines.push(`  🐛 Plaga: ${saved.pest_species}${sevLbl}${aff}`);
        }
        if (saved.soil_moisture_1_5 != null) {
          const moistLabels = ['', 'seco', 'algo seco', 'normal', 'húmedo', 'saturado'];
          lines.push(`  💧 Humedad suelo: ${moistLabels[saved.soil_moisture_1_5]} (${saved.soil_moisture_1_5}/5)`);
        }
        if (saved.emergence_pct != null) lines.push(`  🌱 Emergencia: ${saved.emergence_pct}%`);
        if (saved.plant_density_m2 != null) lines.push(`  🔢 Densidad: ${saved.plant_density_m2} pl/m²`);
        if (saved.notes) lines.push(`  📝 ${saved.notes}`);

        return { messages: [lines.join('\n')] };
      }

      // --- Observations ---

      case 'log_observation': {
        const obsFieldName = cmd.fieldName as string | null;
        const obsPlotName = cmd.plotName as string | null;
        const obsText = cmd.observation as string;
        const prefixDetected = !!(cmd as any).prefixDetected;

        if (!obsText) {
          return { messages: ['No pude detectar la observación. Ejemplo:\n🔍 *observación lote 3: hay presencia de rama negra*'] };
        }

        // Safety guard: don't persist questions or follow-ups as observations
        // Bypassed when observation prefix was explicitly detected
        if (isLikelyQuestionOrFollowUp(obsText, prefixDetected)) {
          // Livestock-looking text: point user at livestock commands directly
          if (!prefixDetected && isLikelyLivestockMessage(obsText)) {
            return {
              messages: [
                '🐄 ¿Querías registrar hacienda?\n\n' +
                'Ejemplos:\n' +
                '👉 *agregué 20 vacas al lote A1*\n' +
                '👉 *vendí 5 novillos del lote 1B*\n' +
                '👉 *cuántos animales tengo*',
              ],
              suggestionKey: 'default_menu',
            };
          }
          return {
            messages: [
              'No entendí si querías registrar una observación o consultar algo.\n\n' +
              'Podés escribir por ejemplo:\n' +
              '👉 "observación lote 3: malezas"\n\n' +
              'O preguntarme algo como:\n' +
              '👉 "qué pasó en el lote 3?"',
            ],
            suggestionKey: 'default_menu',
          };
        }

        const resolved = await this.plotDiscovery.resolveFromNames(userId, obsFieldName, obsPlotName);

        // HYBRID plot assignment: auto-assign if single plot, ask if multiple, block if none
        if (!resolved.plotId) {
          const userPlots = await this.repo.findAllUserPlots(userId);

          if (userPlots.length === 0) {
            console.log(`[HYBRID] No plots → blocking observation for user ${userId}`);
            return {
              messages: ['Primero necesitás crear un lote.\n\nEjemplo:\n👉 *agregar lote 1*'],
              suggestionKey: 'default_menu',
            };
          }

          if (userPlots.length === 1) {
            // Auto-assign: single plot, no ambiguity
            resolved.plotId = userPlots[0].id;
            resolved.fieldName = userPlots[0].field_name;
            resolved.plotName = userPlots[0].name;
            // Ensure fieldId is set
            if (!resolved.fieldId) {
              const field = await this.repo.getFieldByName(userId, userPlots[0].field_name);
              if (field) resolved.fieldId = field.id;
            }
            console.log(`[HYBRID] Auto-assigned plot_id=${resolved.plotId} (single plot) for user ${userId}`);
          } else {
            // Antes de preguntar: ¿el TEXTO nombra un lote real del usuario?
            // "el molino del Bajo pierde agua" no dice "lote", pero "Bajo" es
            // un lote — preguntar ahí es fricción inútil (barrido Ago 2026).
            {
              const { normalizeEntityName } = await import('../../utils/entity-matcher.js');
              const tokens = obsText.split(/[^\wáéíóúüñÁÉÍÓÚÜÑ]+/).filter(t => t.length >= 3);
              const hits = userPlots.filter(p =>
                tokens.some(t => normalizeEntityName(t) === normalizeEntityName(p.name)));
              if (hits.length === 1) {
                resolved.plotId = hits[0].id;
                resolved.fieldName = hits[0].field_name;
                resolved.plotName = hits[0].name;
                if (!resolved.fieldId) {
                  const f = await this.repo.getFieldByName(userId, hits[0].field_name);
                  if (f) resolved.fieldId = f.id;
                }
                console.log(`[HYBRID] observación: lote «${hits[0].name}» detectado en el texto — sin pregunta`);
              }
            }
            if (resolved.plotId) {
              // cae al save de abajo con el lote detectado
            } else {
            // Multiple plots → normally ask the user via setPendingObservation.
            // BULK MODE EXCEPTION: in compound, never block — save the
            // observation at field-level (plot_id=null) using the user's
            // first field. The post-compound bulk-plot prompt will let
            // them assign a plot retroactively if they want.
            const category = detectObservationCategory(obsText);
            if ((cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode) {
              const userFields = await this.repo.getUserFields(userId);
              const fallbackField = userFields[0];
              if (fallbackField) {
                resolved.fieldId = fallbackField.id;
                resolved.fieldName = fallbackField.name;
                resolved.plotId = null;
                resolved.plotName = null;
                console.log(`[BULK] log_observation: saving at field-level for user ${userId} (field=${fallbackField.name})`);
                // fall through to the save block below
              } else {
                // No field at all: can't save — silently skip in bulk mode.
                return { messages: ['💡 No anoté la observación (no hay campo).'], suggestionKey: 'default_menu' };
              }
            } else {
              console.log(`[HYBRID] Multiple plots (${userPlots.length}) → asking user ${userId}`);
              return {
                messages: [`¿En qué lote?\n\n${formatPlotListGrouped(userPlots)}\n\nEjemplo:\n👉 *observación lote 1: ${obsText}*`],
                suggestionKey: 'default_menu',
                sideEffects: {
                  setPendingObservation: { text: obsText, category },
                },
              };
            }
            }
          }
        }

        const category = detectObservationCategory(obsText);
        const bulkModeFlag = (cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true;

        const saved = await saveObservation(userId, {
          fieldId: resolved.fieldId,
          plotId: resolved.plotId,
          text: obsText,
          category,
          source: 'text',
          observationDate: cmd.eventDate as string | null,
          allowNoPlot: bulkModeFlag, // bulkMode → save at field-level without plot
        });

        // Typed rejection handling
        if (saved === SAVE_REJECTED_FINANCIAL) {
          return {
            messages: ['Eso parece un gasto o ingreso, no una observación agronómica.\n\nPara registrar un gasto escribí algo como:\n💰 *gasté 50mil en gasoil*'],
            suggestionKey: 'default_menu',
          };
        }
        if (saved === SAVE_REJECTED_DUPLICATE) {
          return {
            messages: ['Observación duplicada detectada'],
          };
        }
        if (saved === SAVE_REJECTED_NO_PLOT) {
          return {
            messages: ['No se pudo guardar la observación sin lote. Indicá el lote.\n\nEjemplo:\n👉 *observación lote 1: malezas*'],
            suggestionKey: 'default_menu',
          };
        }

        let locationLabel = 'General';
        if (resolved.plotName && resolved.fieldName) {
          locationLabel = formatPlotLocation(resolved.fieldName, resolved.plotName);
        } else if (resolved.fieldName) {
          locationLabel = resolved.fieldName;
        } else if (resolved.plotName) {
          locationLabel = resolved.plotName;
        }

        const message = formatObservationResponse({
          locationLabel,
          plotName: resolved.plotName,
          category,
          observationText: saved.observation_text,
        });
        // In bulkMode WITHOUT a plot, register the saved id so the post-compound
        // bulk-plot prompt can let the user assign a plot retroactively.
        if (bulkModeFlag && !resolved.plotId && resolved.fieldId && saved.id) {
          return {
            messages: [message],
            suggestionKey: 'observation_logged',
            savedRecordsWithoutPlot: [{ kind: 'observation', id: saved.id as number, fieldId: resolved.fieldId as number }],
          };
        }
        return { messages: [message], suggestionKey: 'observation_logged' };
      }

      case 'share_report': {
        const { ReportShareService } = await import('../../services/report-share.service.js');
        const reportService = new ReportShareService();

        const reportType = cmd.reportType as string;
        let result;

        if (reportType === 'campaign') {
          result = await reportService.generateCampaignPDF(
            userId,
            cmd.plotName as string | null,
            cmd.fieldName as string | null,
            cmd.crop as string | null,
          );
        } else {
          result = await reportService.generateFinancialPDF(
            userId,
            cmd.fieldName as string | null,
            cmd.period as string | null,
          );
        }

        if (typeof result === 'string') {
          return { messages: [result] };
        }

        return {
          messages: [`📄 Reporte generado: *${result.filename}*`],
          attachment: {
            buffer: result.buffer,
            filename: result.filename,
            mime: result.mime,
            caption: `📄 ${reportType === 'campaign' ? 'Campaña' : 'Reporte Financiero'} — ${result.filename}`,
          },
        };
      }

      default:
        return { messages: ['No pude procesar ese comando agronómico. Escribí *menú agro* para ver las opciones.'] };
    }
  }

  /**
   * Respuesta corta para "cuánto rindió X" (campaign_stats view='yield'):
   * solo el rinde en kg, tn y kg/ha — la ficha completa queda para
   * "cómo viene la campaña".
   */
  /**
   * query_observations — consulta directa de las notas libres (Jul 2026).
   * Antes las observaciones solo se leían indirecto (plot_info, PDF semanal):
   * el cuaderno de campo no se podía preguntar.
   */
  /**
   * query_observations unificada (Ago 2026).
   *
   * Era el único de los 8 dominios de consulta fuera de la receta: 4 params,
   * sin view, sin agregados, sin inherit y sin columna de estado multi-turno
   * (había 7 last_*_query, no 8). Respondía siempre la misma lista de 15.
   * Ahora sigue los mismos pasos que scouting/harvest/rainfall.
   */
  private async handleQueryObservations(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const { pool } = await import('../../config/db.js');
    const { sqlNormalizedName } = await import('../../utils/entity-matcher.js');
    const R = await import('./observation-renderers.js');

    // ── 1. Multi-turno: heredar la consulta previa cuando el agente lo marca ──
    if (cmd.inherit) {
      try {
        const { rows } = await pool.query('SELECT last_observation_query, updated_at FROM conversation_state WHERE user_id = $1', [userId]);
        const prev = rows[0]?.last_observation_query;
        const { isFreshMultiTurnEntry } = await import('../../middleware/multi-turn-state.js');
        if (prev && typeof prev === 'object' && isFreshMultiTurnEntry(rows[0]?.updated_at)) {
          for (const [k, v] of Object.entries(prev)) if (cmd[k] == null) cmd[k] = v as never;
        }
      } catch { /* no fatal */ }
    }

    // ── 2. Filtros ──
    const conditions: string[] = ['o.user_id = $1'];
    const params: unknown[] = [userId];
    const filterLabels: string[] = [];

    if (cmd.plotName) {
      params.push(cmd.plotName);
      conditions.push(`${sqlNormalizedName('p.name')} = ${sqlNormalizedName(`$${params.length}::text`)}`);
      filterLabels.push(`lote ${cmd.plotName}`);
    }
    if (cmd.fieldName) {
      params.push(cmd.fieldName);
      conditions.push(`${sqlNormalizedName('f.name')} = ${sqlNormalizedName(`$${params.length}::text`)}`);
      filterLabels.push(`campo ${cmd.fieldName}`);
    }
    if (cmd.category) {
      params.push(String(cmd.category).toLowerCase());
      conditions.push(`LOWER(o.category) = $${params.length}`);
      filterLabels.push(String(cmd.category));
    }
    if (cmd.search) {
      params.push(`%${String(cmd.search)}%`);
      conditions.push(`o.observation_text ILIKE $${params.length}`);
      filterLabels.push(`"${cmd.search}"`);
    }

    // ── 3. Rango de fechas (query-period.ts, igual que el resto) ──
    let rangeLabel = 'Todo el historial';
    const explicitDesde = cmd.desde as string | undefined;
    const explicitHasta = cmd.hasta as string | undefined;
    if (explicitDesde || explicitHasta) {
      if (explicitDesde) {
        params.push(explicitDesde);
        conditions.push(`o.observation_date >= $${params.length}::date`);
      }
      if (explicitHasta) {
        params.push(explicitHasta);
        conditions.push(`o.observation_date <= $${params.length}::date`);
      }
      rangeLabel = `${explicitDesde ?? '...'} — ${explicitHasta ?? 'hoy'}`;
    } else {
      const period = String(cmd.period ?? 'all');
      const obsRange = period === 'all' ? null : resolvePeriodRange(period);
      if (obsRange) {
        params.push(obsRange.desde);
        conditions.push(`o.observation_date >= $${params.length}::date`);
        params.push(obsRange.hasta);
        conditions.push(`o.observation_date <= $${params.length}::date`);
        rangeLabel = obsRange.label;
      }
    }

    const scope = filterLabels.length ? ` — ${filterLabels.join(', ')}` : '';
    const ctx: import('./observation-renderers.js').ObservationRenderCtx = { rangeLabel, scope };
    const where = conditions.join(' AND ');
    const FROM = `FROM agro_observations o
       LEFT JOIN plots p ON p.id = o.plot_id
       LEFT JOIN fields f ON f.id = COALESCE(o.field_id, p.field_id)`;

    const view = String(cmd.view ?? 'detail');
    const topN = cmd.topN != null ? Math.max(1, Math.min(50, Number(cmd.topN))) : null;

    // ── 4. Vistas agregadas ──
    if (view === 'aggregate' || view === 'top_locations') {
      const groupBy = view === 'top_locations'
        ? (cmd.groupBy === 'field' ? 'field' : 'plot')
        : String(cmd.groupBy ?? 'category');
      const BUCKET: Record<string, string> = {
        category: `COALESCE(NULLIF(o.category, ''), 'general')`,
        plot: `COALESCE(p.name, '(sin lote)')`,
        field: `COALESCE(f.name, '(sin campo)')`,
        month: `to_char(o.observation_date, 'YYYY-MM')`,
      };
      const bucket = BUCKET[groupBy] ?? BUCKET.category;
      const order = cmd.sort_by === 'date' || groupBy === 'month' ? 'bucket DESC' : 'n DESC';
      const { rows: aggRows } = await pool.query(
        `SELECT ${bucket} AS bucket, COUNT(*)::int AS n ${FROM}
         WHERE ${where} GROUP BY 1 ORDER BY ${order} ${topN ? `LIMIT ${topN}` : ''}`,
        params,
      );
      await this.persistObservationQuery(cmd, userId);
      if (aggRows.length === 0) return { messages: [R.renderObservationsEmpty(ctx)] };
      return {
        messages: [view === 'top_locations'
          ? R.renderObservationsTopLocations(aggRows, ctx)
          : R.renderObservationsAggregate(aggRows, ctx, groupBy)],
      };
    }

    // ── 5. Vistas de detalle ──
    const limit = view === 'last' ? 1 : (topN ?? 15);
    const { rows } = await pool.query(
      `SELECT o.observation_text, o.observation_date, o.category, p.name AS plot_name, f.name AS field_name
       ${FROM}
       WHERE ${where}
       ORDER BY o.observation_date ${cmd.sort_desc === false ? 'ASC' : 'DESC'}, o.id DESC
       LIMIT ${limit}`,
      params,
    );

    // ── 6. Persistir para el multi-turno ──
    await this.persistObservationQuery(cmd, userId);

    if (rows.length === 0) return { messages: [R.renderObservationsEmpty(ctx)] };
    if (view === 'last') return { messages: [R.renderObservationsLast(rows, ctx)] };
    return { messages: [R.renderObservationsDetail(rows, ctx, limit)] };
  }

  /** Guarda los filtros de la consulta para que el próximo turno pueda heredarlos. */
  private async persistObservationQuery(cmd: ParsedCommand, userId: UserId): Promise<void> {
    const { pool } = await import('../../config/db.js');
    const KEEP = ['fieldName', 'plotName', 'period', 'desde', 'hasta', 'category', 'search',
      'view', 'groupBy', 'sort_by', 'sort_desc', 'topN'];
    const persistable: Record<string, unknown> = {};
    for (const k of KEEP) if (cmd[k] !== undefined && cmd[k] !== null) persistable[k] = cmd[k];
    try {
      await pool.query(
        `INSERT INTO conversation_state (user_id, last_observation_query, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_observation_query = $2::jsonb, updated_at = NOW()`,
        [userId, JSON.stringify(persistable)],
      );
    } catch { /* no fatal: la consulta ya se respondió */ }
  }


  /**
   * Ranking entre campañas (campaign_stats view='rank'). Muestra la métrica
   * pedida como dato principal y el resto como contexto, para que la respuesta
   * conteste la pregunta sin ser un camión de datos.
   */
  private formatCampaignRanking(r: CampaignRanking): string {
    const METRIC_LABEL: Record<string, string> = {
      margin: 'Margen',
      yield_kg_ha: 'Rinde',
      cost_per_ha: 'Costo por hectárea',
      cost_per_tn: 'Costo por tonelada',
    };
    const scope = r.scopeLabel ? ` — ${r.scopeLabel}` : '';
    const unidad = r.groupBy === 'crop' ? 'cultivo' : 'lote';

    if (r.rows.length === 0) {
      const falta = r.metric === 'margin'
        ? 'gastos o ingresos cargados'
        : 'rinde y superficie cargados';
      return `📊 Todavía no puedo rankear por ${METRIC_LABEL[r.metric].toLowerCase()}${scope}.\n`
        + `Necesito campañas con ${falta}.`;
    }

    const fmt = (row: CampaignRankRow): string => {
      switch (r.metric) {
        case 'margin': return `$${Math.round(row.marginARS).toLocaleString('es-AR')}`;
        case 'yield_kg_ha': return `${row.yieldKgPerHa?.toLocaleString('es-AR')} kg/ha`;
        case 'cost_per_ha': return `$${row.costPerHaARS?.toLocaleString('es-AR')}/ha`;
        case 'cost_per_tn': return `$${row.costPerTnARS?.toLocaleString('es-AR')}/tn`;
        default: return '—';
      }
    };

    const lines = r.rows.map((row, i) => {
      const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
      const extra: string[] = [];
      if (r.metric !== 'margin') extra.push(`margen $${Math.round(row.marginARS).toLocaleString('es-AR')}`);
      if (r.metric !== 'yield_kg_ha' && row.yieldKgPerHa) extra.push(`${row.yieldKgPerHa.toLocaleString('es-AR')} kg/ha`);
      if (row.areaHa) extra.push(`${row.areaHa.toLocaleString('es-AR')} ha`);
      const ctx = extra.length ? `\n     _${extra.join(' · ')}_` : '';
      return `${medal} *${row.label}* — ${fmt(row)}${ctx}`;
    });

    const omitidas = r.skipped > 0
      ? `\n\n_${r.skipped > 1 ? 'Campañas' : 'Campaña'} sin datos suficientes para esta métrica: ${(r.skippedLabels ?? []).join(', ') || r.skipped}._`
      : '';

    return `📊 *${METRIC_LABEL[r.metric]} por ${unidad}*${scope}\n${lines.join('\n')}${omitidas}`;
  }
  // ───────────────────────── Cosecha comercial (migración 120) ─────────────────────────

  /**
   * Líneas extra de la confirmación de cosecha: avance en hectáreas, rinde
   * contra el esperado, y grano que fue al silo propio cargado al stock.
   * Best-effort: cualquier error se loguea y la confirmación principal sale igual.
   */
  private async buildHarvestExtras(
    userId: UserId,
    plotCropId: number | null,
    plotResult: { plotId: number; plotName: string | null; fieldId: number | null; fieldName: string | null },
    crop: string,
    savedLoads: Array<{ driver_name: string; destination?: string; destinatario?: string; humidity_pct?: number | null; net_weight_kg?: number | null; weight_kg: number }> | null,
    /** Cosecha del día: el grano al silo se vincula a ella y se revierte si se borra. */
    domainEventId?: number,
  ): Promise<{ lines: string[] }> {
    const lines: string[] = [];
    if (!plotCropId) return { lines };
    try {
      const { getPlotById } = await import('../../services/expenses.js');
      const pc = await this.cropService.getHistory(plotResult.plotId).then(h => h.find(r => r.id === plotCropId) ?? null);
      const plot = await getPlotById(plotResult.plotId, userId);
      const sowedHa = pc?.sowed_hectares ? Number(pc.sowed_hectares) : null;
      const totalHa = sowedHa ?? (plot?.area_hectares ? Number(plot.area_hectares) : null);
      const doneHa = pc?.harvested_hectares ? Number(pc.harvested_hectares) : null;

      // Avance de cosecha
      if (doneHa && totalHa) {
        const pct = Math.min(100, Math.round((doneHa / totalHa) * 100));
        const left = Math.max(0, totalHa - doneHa);
        lines.push(`📐 *Avance:* ${doneHa.toLocaleString('es-AR')} de ${totalHa.toLocaleString('es-AR')} ha (${pct}%)${left > 0 ? ` — faltan ${left.toLocaleString('es-AR')} ha` : ' — lote terminado'}`);
        if (pc?.yield_kg && Number(pc.yield_kg) > 0 && left > 0) {
          const partial = Math.round(Number(pc.yield_kg) / doneHa);
          lines.push(`📊 Rinde parcial: ${partial.toLocaleString('es-AR')} kg/ha sobre lo cosechado`);
        }
      } else if (doneHa) {
        lines.push(`📐 *Avance:* ${doneHa.toLocaleString('es-AR')} ha cosechadas (cargá la superficie del lote para ver el %)`);
      }

      // Rinde vs esperado (solo cuando el lote está terminado o no hay avance parcial: comparar a mitad de lote engaña)
      const expected = pc?.expected_yield_kg_per_ha ? Number(pc.expected_yield_kg_per_ha) : null;
      const yieldKg = pc?.yield_kg ? Number(pc.yield_kg) : null;
      const haForYield = (doneHa && totalHa && doneHa < totalHa) ? doneHa : totalHa;
      if (expected && yieldKg && haForYield) {
        const actual = Math.round(yieldKg / haForYield);
        const dev = Math.round(((actual - expected) / expected) * 100);
        const partialNote = (doneHa && totalHa && doneHa < totalHa) ? ' (parcial)' : '';
        lines.push(`🎯 Esperabas ${expected.toLocaleString('es-AR')} kg/ha: vas ${actual.toLocaleString('es-AR')}${partialNote}, ${dev >= 0 ? '+' : ''}${dev}%`);
      }

      // Silo propio → stock de granos (neto). Antes una carga "al silo" no
      // tocaba el stock y el silo bolsa quedaba en dos verdades.
      if (savedLoads && savedLoads.length > 0) {
        const { isOwnStorageDestination } = await import('../../utils/lexicon.js');
        const toSilo = savedLoads.filter(l => l.destination === 'silo' || isOwnStorageDestination(l.destinatario));
        if (toSilo.length > 0) {
          const { FeatureGate } = await import('../billing/feature-gate.js');
          if (await new FeatureGate().hasFeature(userId, 'stock')) {
            const kg = sumNetKg(toSilo as Array<{ weight_kg: number; net_weight_kg?: number | null }>);
            const { StockService } = await import('../stock/stock.service.js');
            const hums = toSilo.map(l => l.humidity_pct).filter((h): h is number => h != null);
            // Al galpón del campo de la cosecha. "silo bolsa" es un destino, no
            // el nombre de un galpón: antes se buscaba un depósito llamado así,
            // no existía, y el error se tragaba — el grano no entraba (STK-4).
            try {
              const { item } = await new StockService().addGrainStock(userId, crop, kg, 'kg', {
                fieldName: plotResult.fieldName ?? undefined,
                domainEventId,
                humidity: hums.length ? Math.round((hums.reduce((a, b) => a + Number(b), 0) / hums.length) * 10) / 10 : undefined,
              });
              lines.push(`📦 ${kg.toLocaleString('es-AR')} kg de ${crop} al stock (${item.name} en ${item.warehouse_name ?? 'el galpón'}: ${Number(item.current_quantity).toLocaleString('es-AR')} ${item.unit})`);
              console.log(`[HARVEST] silo propio → stock: ${kg} kg de ${crop} user=${userId}`);
            } catch (siloErr) {
              console.warn(`[INTERCEPT] silo propio → stock FALLÓ: ${(siloErr as Error).message} user=${userId}`);
              lines.push(`⚠️ No pude cargar los ${kg.toLocaleString('es-AR')} kg al stock: ${(siloErr as Error).message}`);
            }
          }
        }
      }
    } catch (err) {
      logError('agronomy', 'HARVEST_EXTRAS', err as Error, { userId, context: { plotCropId } });
    }
    return { lines };
  }

  /**
   * Botones para cargar el costo de cosechar (contratista + flete) como
   * gastos del lote. Solo con producción registrada, fuera de bulkMode y con
   * el setting encendido. La respuesta al tap entra por el interactive router
   * como log_harvest_costs sin montos → pending machine-readable (invariante 5).
   */
  private async harvestCostOffer(
    userId: UserId,
    plotCropId: number | null,
    plotLabel: string,
    cmd: ParsedCommand,
  ): Promise<Pick<HandlerResponse, 'interactive'> | null> {
    // Compartido con el pipeline (se ofrece también tras el tap de stock — P2-12).
    const { buildHarvestCostOffer } = await import('./harvest-cost-offer.js');
    return buildHarvestCostOffer(userId, plotCropId, plotLabel, { bulkMode: !!cmd._bulkMode });
  }

  private formatGrainBalance(rows: GrainBalanceRow[], filterLabel: string): string {
    if (rows.length === 0) return `📦 No tengo entregas registradas${filterLabel}. Cargalas con las cargas de cosecha ("Pérez 30.000 a Cargill").`;
    const fmtT = (kg: number) => `${(kg / 1000).toLocaleString('es-AR', { maximumFractionDigits: 1 })} tn`;
    const lines = [`📦 *Saldo de grano${filterLabel}*`];
    for (const r of rows) {
      lines.push(`\n*${r.destinatario}* — ${r.crop ?? 'grano'}`);
      lines.push(`  Entregado: ${fmtT(r.deliveredKg)} netos (${r.loads} ${r.loads === 1 ? 'camión' : 'camiones'}${r.deliveredGrossKg !== r.deliveredKg ? `, ${fmtT(r.deliveredGrossKg)} brutos` : ''})`);
      if (r.soldKg > 0) lines.push(`  Vendido: −${fmtT(r.soldKg)}`);
      if (r.withdrawnKg > 0) lines.push(`  Retirado: −${fmtT(r.withdrawnKg)}`);
      lines.push(`  *Saldo: ${fmtT(r.balanceKg)}*${r.balanceKg < 0 ? ' ⚠️ vendiste más de lo entregado' : ''}`);
    }
    lines.push('\n_Vender: "vendí 50 tn de soja a Cargill a 300 USD". Retirar: "retiré 10 tn de soja de Cargill"._');
    return lines.join('\n');
  }

  private formatCampaignYieldShort(s: CampaignStats): string {
    const header = `🌾 *Rinde ${s.crop} ${s.seasonLabel}* — ${s.plot}${s.field ? ` (${s.field})` : ''}`;
    if (!s.yield.kg && !s.yield.kgPerHa) {
      return `${header}\nTodavía no hay rinde registrado.\n_Cargalo con: "rindió X kg/ha en lote ${s.plot}" o "cosechamos X tn en ${s.plot}"._`;
    }
    const parts: string[] = [];
    if (s.yield.kg) parts.push(`${s.yield.kg.toLocaleString('es-AR')} kg (≈ ${formatTn(s.yield.kg)} tn)`);
    if (s.yield.kgPerHa) parts.push(`${s.yield.kgPerHa.toLocaleString('es-AR')} kg/ha`);
    let out = `${header}\n📊 ${parts.join(' · ')}`;
    if (s.yield.loads && s.yield.loads.length > 0) {
      out += `\n🚛 ${s.yield.loads.length} cargas`;
      if (s.yield.avgHumidity != null) out += ` · 💧 ${s.yield.avgHumidity}% hum promedio`;
    }
    out += `\n\n_Pedime "resumen de la campaña" para ver gastos, rentabilidad y monitoreos._`;
    return out;
  }

  private formatCampaignStats(s: CampaignStats): string {
    const stateMap = { active: '🌱 Activa', harvested: '🌾 Cosechada (abierta)', closed: '✅ Cerrada' };
    const lines: string[] = [];

    const orderTag = s.cropOrder === 2 ? " de 2da" : "";
    const header = `📊 *Campaña ${s.crop}${orderTag} ${s.seasonLabel}* — ${s.plot}${s.field ? ` (${s.field})` : ''}`;
    lines.push(header);
    lines.push(`Estado: ${stateMap[s.state]} | ${s.durationDays} ${s.durationDays === 1 ? 'día' : 'días'}`);
    if (s.harvest.startedAt) {
      let hLine = `🌾 Cosecha: ${s.harvest.startedAt}`;
      if (s.harvest.endedAt && s.harvest.endedAt !== s.harvest.startedAt) hLine += ` → ${s.harvest.endedAt} (${s.harvest.days} ${s.harvest.days === 1 ? 'día' : 'días'})`;
      if (s.harvest.harvestedHectares && s.areaHectares) {
        hLine += ` · ${s.harvest.harvestedHectares.toLocaleString('es-AR')} de ${s.areaHectares.toLocaleString('es-AR')} ha (${s.harvest.progressPct}%)`;
      }
      lines.push(hLine);
    }

    // Activities
    if (s.activities.total > 0) {
      const byTypeStr = Object.entries(s.activities.byType)
        .map(([type, count]) => {
          const { label } = getActivityLabel(type);
          return `${label}: ${count}`;
        })
        .join(' | ');
      lines.push(`\n*Actividades (${s.activities.total}):*\n${byTypeStr}`);
    }

    // Expenses
    if (s.expenses.count > 0) {
      const byCatStr = Object.entries(s.expenses.byCategory)
        .sort(([, a], [, b]) => b - a)
        .map(([cat, amt]) => `${cat}: $${amt.toLocaleString('es-AR')}`)
        .join(' | ');
      let expLine = `\n*Gastos:* $${s.expenses.totalARS.toLocaleString('es-AR')} ARS`;
      if (s.expenses.totalUSD > 0) expLine += ` + USD ${s.expenses.totalUSD.toLocaleString('es-AR')}`;
      lines.push(expLine);
      lines.push(byCatStr);
    }

    // Incomes
    if (s.incomes.count > 0) {
      let incLine = `\n*Ingresos:* $${s.incomes.totalARS.toLocaleString('es-AR')} ARS`;
      if (s.incomes.totalUSD > 0) incLine += ` + USD ${s.incomes.totalUSD.toLocaleString('es-AR')}`;
      lines.push(incLine);
    }

    // Yield — if recorded, show kg and kg/ha. If the campaign was harvested
    // but the user never logged the kg, surface that explicitly with a hint
    // instead of silently omitting the line (otherwise "promedio?" returns a
    // table that doesn't even mention the rinde).
    if (s.yield.kg) {
      let yieldLine = `\n*Rendimiento:* ${s.yield.kg.toLocaleString('es-AR')} kg (≈ ${formatTn(s.yield.kg)} tn)`;
      if (s.yield.kgPerHa) yieldLine += ` · ${s.yield.kgPerHa.toLocaleString('es-AR')} kg/ha`;
      if (s.yield.grossKg != null && s.yield.netKg != null && s.yield.grossKg !== s.yield.netKg) {
        yieldLine += `\n_${s.yield.grossKg.toLocaleString('es-AR')} kg brutos en camión → ${s.yield.netKg.toLocaleString('es-AR')} netos (merma ${(s.yield.grossKg - s.yield.netKg).toLocaleString('es-AR')} kg)_`;
      }
      if (s.yield.expectedKgPerHa) {
        const dev = s.yield.deviationPct ?? 0;
        yieldLine += `\n🎯 Esperado: ${s.yield.expectedKgPerHa.toLocaleString('es-AR')} kg/ha → ${dev >= 0 ? '+' : ''}${dev}%`;
      }
      lines.push(yieldLine);
    } else if (s.state === 'harvested' || s.state === 'closed') {
      lines.push(`\n*Rendimiento:* no registrado\n_Cargalo con: "rindió X kg/ha en lote ${s.plot}" o "cosechamos X tn en ${s.plot}"._`);
    }

    // Harvest loads detail
    if (s.yield.loads && s.yield.loads.length > 0) {
      lines.push(`\n🚛 *Cargas (${s.yield.loads.length}):*`);
      for (const ld of s.yield.loads) {
        let loadLine = `• ${ld.driver_name} — ${ld.weight_kg.toLocaleString('es-AR')} kg`;
        if (ld.net_weight_kg != null && ld.net_weight_kg !== ld.weight_kg) loadLine += ` → ${ld.net_weight_kg.toLocaleString('es-AR')} neto`;
        if (ld.humidity_pct != null) loadLine += ` (${ld.humidity_pct}% hum)`;
        if (ld.ctg) loadLine += ` · CTG ${ld.ctg}`;
        if (ld.destinatario) loadLine += ` → ${ld.destinatario}`;
        else if (ld.destination) loadLine += ` → ${ld.destination}`;
        lines.push(loadLine);
      }
      if (s.yield.avgHumidity != null) {
        lines.push(`💧 Humedad promedio: ${s.yield.avgHumidity}%`);
      }
      // Quality metrics (any load with metrics)
      const qLoads = s.yield.loads.filter(l => l.quality_metrics && Object.keys(l.quality_metrics).length > 0);
      if (qLoads.length > 0) {
        lines.push(`🏷️ *Calidad:*`);
        for (const ql of qLoads) {
          const metrics = Object.entries(ql.quality_metrics!)
            .map(([k, v]) => `${k.replace(/_pct$/, '%').replace(/_/g, ' ')}: ${v}`)
            .join(', ');
          lines.push(`  • ${ql.driver_name}: ${metrics}`);
        }
      }
    }

    // Profitability (only if both expenses and incomes exist)
    if (s.expenses.count > 0 || s.incomes.count > 0) {
      const sign = s.profitability.netARS >= 0 ? '+' : '';
      let profLine = `\n*Rentabilidad:*\nResultado neto: ${sign}$${s.profitability.netARS.toLocaleString('es-AR')} ARS`;
      // Con movimientos en USD, el neto ARS solo NO cuenta la historia: "vendí
      // 50 tn a 320 USD" mostraba "Resultado: $-2.000.000" (QA agentes Ago 2026).
      if (s.profitability.netUSD) {
        const signU = s.profitability.netUSD >= 0 ? '+' : '';
        profLine += ` ${signU}USD ${s.profitability.netUSD.toLocaleString('es-AR')}`;
        profLine += `\n_(los movimientos en USD se muestran aparte — no se suman al neto ARS)_`;
      }
      if (s.profitability.costPerHaARS != null) profLine += `\nCosto/ha: $${s.profitability.costPerHaARS.toLocaleString('es-AR')}`;
      if (s.profitability.incomePerHaARS != null) profLine += ` | Ingreso/ha: $${s.profitability.incomePerHaARS.toLocaleString('es-AR')}`;
      if (s.profitability.costPerTnARS != null) profLine += `\nCosto/tn: $${s.profitability.costPerTnARS.toLocaleString('es-AR')}`;
      if (s.profitability.costPerTnUSD != null) profLine += ` (USD ${s.profitability.costPerTnUSD.toLocaleString('es-AR')}/tn)`;
      if (s.profitability.incomePerTnARS != null) profLine += ` | Ingreso/tn: ${s.profitability.incomePerTnARS.toLocaleString('es-AR')}`;
      // Todo en dólares al dólar de CADA fecha: la única forma de sumar un
      // gasto en pesos de marzo con una venta en dólares de julio.
      const p = s.profitability;
      const signEq = p.netUSDEq >= 0 ? '+' : '';
      profLine += `
💵 *Todo en dólares:* ${signEq}USD ${p.netUSDEq.toLocaleString('es-AR')}`;
      if (p.netPerHaUSDEq != null) profLine += ` (${p.netPerHaUSDEq >= 0 ? '+' : ''}USD ${p.netPerHaUSDEq.toLocaleString('es-AR')}/ha)`;
      profLine += `
_Gastos USD ${p.expensesUSDEq.toLocaleString('es-AR')} · ingresos USD ${p.incomesUSDEq.toLocaleString('es-AR')}, cada peso al ${p.fxSourceLabel} de su fecha._`;
      if (p.fxMissing > 0) profLine += `
⚠️ ${p.fxMissing} movimiento${p.fxMissing === 1 ? '' : 's'} en pesos sin cotización para su fecha: no entra${p.fxMissing === 1 ? '' : 'n'} en dólares.`;
      lines.push(profLine);
      const a = s.attribution;
      const notes: string[] = [];
      if (a.preSowingCount > 0) notes.push(`${a.preSowingCount} gasto${a.preSowingCount === 1 ? '' : 's'} previo${a.preSowingCount === 1 ? '' : 's'} a la siembra (barbecho, insumos)`);
      if (a.sharedCount > 0) notes.push(`${a.sharedCount} movimiento${a.sharedCount === 1 ? '' : 's'} del campo o ventas sin lote, repartido${a.sharedCount === 1 ? '' : 's'} por ha/kg`);
      if (a.afterCloseCount > 0) notes.push(`${a.afterCloseCount} venta${a.afterCloseCount === 1 ? '' : 's'} posterior${a.afterCloseCount === 1 ? '' : 'es'} al cierre`);
      if (notes.length > 0) lines.push(`_Incluye ${notes.join('; ')}._`);
    }

    if (s.doubleCrop) {
      const d = s.doubleCrop;
      const other = `${d.otherCrop}${d.otherOrder === 2 ? ' de 2da' : ''}`;
      const sg = (n: number) => `${n >= 0 ? '+' : ''}USD ${n.toLocaleString('es-AR')}`;
      lines.push(`
🔁 *Doble cultivo:* ${other} ${sg(d.otherNetUSDEq)} + este ${sg(d.combinedNetUSDEq - d.otherNetUSDEq)} = *${sg(d.combinedNetUSDEq)}* en el lote`);
    }

    // Hacienda aparte: excluida del margen del cultivo, visible igual.
    if (s.livestockAside) {
      const la = s.livestockAside;
      const parts: string[] = [];
      if (la.expensesARS > 0) parts.push(`compras $${la.expensesARS.toLocaleString('es-AR')}`);
      if (la.expensesUSD > 0) parts.push(`compras ${la.expensesUSD.toLocaleString('es-AR')} USD`);
      if (la.incomesARS > 0) parts.push(`ventas $${la.incomesARS.toLocaleString('es-AR')}`);
      if (la.incomesUSD > 0) parts.push(`ventas ${la.incomesUSD.toLocaleString('es-AR')} USD`);
      lines.push(`\n🐄 *Hacienda (aparte):* ${parts.join(' | ')}\n_No entra en la rentabilidad del cultivo._`);
    }

    // Scouting (structured monitoring)
    if (s.scouting && s.scouting.count > 0) {
      const sevLabels = ['', 'ausente', 'leve', 'moderada', 'alta', 'severa'];
      const sLines: string[] = [`\n🔍 *Monitoreo (${s.scouting.count}):*`];
      if (s.scouting.lastStage) sLines.push(`• Estadio observado: *${s.scouting.lastStage}* (${s.scouting.lastStageDate})`);
      if (s.scouting.avgWeedPct != null) sLines.push(`• Cobertura malezas (prom): ${s.scouting.avgWeedPct}%`);
      if (s.scouting.maxPestSeverity != null) {
        const sev = sevLabels[s.scouting.maxPestSeverity];
        const sp = s.scouting.maxPestSpecies ? ` ${s.scouting.maxPestSpecies}` : '';
        sLines.push(`• Plaga máx:${sp} (${sev} ${s.scouting.maxPestSeverity}/5)`);
      }
      if (s.scouting.lastEmergencePct != null) sLines.push(`• Emergencia: ${s.scouting.lastEmergencePct}%`);
      if (s.scouting.avgPlantDensity != null) sLines.push(`• Densidad prom: ${s.scouting.avgPlantDensity} pl/m²`);
      lines.push(sLines.join('\n'));
    }

    // Observations
    if (s.observations.count > 0) {
      lines.push(`\n*Observaciones:* ${s.observations.count}`);
    }

    return lines.join('\n');
  }

  private formatCampaignComparison(c: CampaignComparison): string {
    const fmt = (n: number) => n.toLocaleString('es-AR');
    const fmtPct = (p: number | null) => {
      if (p == null) return '';
      const sign = p >= 0 ? '+' : '';
      return ` (${sign}${p}%)`;
    };

    const s1 = c.season1.stats;
    const s2 = c.season2.stats;
    const lines: string[] = [];

    lines.push(`📊 *Comparación ${c.crop}* — ${c.plot}${c.field ? ` (${c.field})` : ''}`);
    lines.push(`*${c.season1.label}* vs *${c.season2.label}*`);

    if (s1.yield.kgPerHa != null && s2.yield.kgPerHa != null) {
      lines.push(`\n🌾 Rinde: ${fmt(s1.yield.kgPerHa)} vs ${fmt(s2.yield.kgPerHa)} kg/ha${fmtPct(c.deltas.yieldKgPerHaPct)}`);
    }

    lines.push(`💸 Gastos: $${fmt(s1.expenses.totalARS)} vs $${fmt(s2.expenses.totalARS)}${fmtPct(c.deltas.expensesPct)}`);
    lines.push(`💰 Ingresos: $${fmt(s1.incomes.totalARS)} vs $${fmt(s2.incomes.totalARS)}${fmtPct(c.deltas.incomesPct)}`);

    if (s1.profitability.costPerHaARS != null && s2.profitability.costPerHaARS != null) {
      const result1 = (s1.profitability.incomePerHaARS ?? 0) - s1.profitability.costPerHaARS;
      const result2 = (s2.profitability.incomePerHaARS ?? 0) - s2.profitability.costPerHaARS;
      const sign1 = result1 >= 0 ? '+' : '';
      const sign2 = result2 >= 0 ? '+' : '';
      lines.push(`📈 Resultado/ha: ${sign1}$${fmt(result1)} vs ${sign2}$${fmt(result2)}${fmtPct(c.deltas.netPerHaPct)}`);
    }

    return lines.join('\n');
  }
}
