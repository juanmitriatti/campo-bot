/**
 * message-pipeline — núcleo compartido de procesamiento de mensajes para los 3
 * canales (whatsapp / telegram / test-bot).
 *
 * Antes de este módulo, cada controller duplicaba ~900 líneas de pipeline de
 * texto + ~400 de manejo de botones, y los fixes aterrizaban en un canal pero
 * no en los otros (ej: telegram manejaba setPendingCampaignClose tras re-rutear
 * un pending y test-bot no; test-bot tenía try/catch sobre processPendingAction
 * y telegram no; solo whatsapp inyectaba la memoria de follow-up). Este módulo
 * es LA única implementación; los controllers conservan únicamente lo
 * específico del canal: parseo del webhook, auth/gating, audio, documentos y
 * render de los BotResponseItem al transporte.
 *
 * Reglas:
 *  - TODO side-effect de un HandlerResponse se aplica vía applySideEffects().
 *    NUNCA apliques un setPending* a mano en un branch — esa era la fuente de
 *    las inconsistencias entre canales.
 *  - Los stores pending viven acá como singletons únicos. El código específico
 *    de canal (fotos de documentos, audio) debe importar ESTOS stores, no crear
 *    los suyos.
 */

import { DESTRUCTIVE_COMMANDS } from '../domain/destructive-commands.js';
import { headsLabel } from '../domain/livestock/livestock.types.js';
import { formatMoney } from '../utils/format-money.js';
import { resolveDeleteTarget } from './delete-target.js';
import { logError } from './error-logger.js';
import type { PendingActivity } from '../middleware/pending-activities.js';
import { IntentClassifier, READ_ONLY_TRIVIAL_COMMANDS, EXPIRED_ALLOWED_COMMANDS } from './intent-classifier.js';
import { DomainRouter } from '../domain/router.js';
import { CompoundExecutor } from '../domain/compound-executor.js';
import { InteractiveRouter } from '../domain/interactive/interactive.router.js';
import { FinancialHandler } from '../domain/financial/financial.handler.js';
import { FinancialService } from '../domain/financial/financial.service.js';
import { LivestockRepository } from '../domain/livestock/livestock.repository.js';
import { extractCountCorrection, isNewHerdStatement } from '../utils/self-correction.js';
import { headNumbersInText, statesTotalAmount } from '../utils/lexicon.js';
import { FinancialRepository } from '../domain/financial/financial.repository.js';
import { AgronomyHandler } from '../domain/agronomy/agronomy.handler.js';
import { AgronomyRepository } from '../domain/agronomy/agronomy.repository.js';
import { SystemHandler } from '../domain/system/system.handler.js';
import { UserRepository } from '../domain/users/user.repository.js';
import { formatQuantityHuman } from '../utils/format-quantity.js';
import { isPlotAnswerToFlow } from '../utils/plot-intent.js';
import { isAffirmation, looksLikeNewActionOrQuery, hasActionVerbOrQuery, looksLikeLivestockCount, isReadOnlyQuery, isContentlessMessage, wantsFieldLevelSave } from '../middleware/conversation-guards.js';
import { extractFieldRestatement } from '../middleware/flows/field-step-helpers.js';
import { isNewActionInterrupt } from '../middleware/pending-action-processor.js';
import { PendingTransactionStore, resolveReplacedPending, isCompletePending, describeCard } from '../middleware/pending-transactions.js';
import { PendingObservationStore } from '../middleware/pending-observations.js';
import { PendingActivityStore, PENDING_ALL_PLOTS_ID } from '../middleware/pending-activities.js';
import { TypedPendingStore, clearAllTypedStores } from '../middleware/typed-pending-store.js';
import { compactEntityName, findEquivalentName } from '../utils/entity-matcher.js';
import { isOneShotCallback, consumeOnce, repeatedTapMessage, restoreConsumed } from '../middleware/one-shot-callbacks.js';
import { flushCallbackState } from '../middleware/callback-persistence.js';
import { DISMISS_PREFIX, readDismiss } from '../middleware/dismiss-button.js';
import { ANSWER_PREFIX, answerButton, readAnswer } from '../middleware/answer-button.js';
import { priceQuestion } from '../domain/livestock/entry-reply.js';
import { DEBT_PREFIX, PAYMENT_PREFIX, addPayment, readPaymentTap, setPaymentCondition } from '../domain/financial/payment.service.js';
import { GROUP_CONFIRM_PREFIX, groupConfirmation, groupKind, readGroupPlan, recordGroupYield, runAsGroup } from '../domain/agronomy/operation-group.js';
import { runWithCallbackOwner, callbackPayloadStore } from '../middleware/callback-payload-store.js';
import { isFieldOwner } from '../domain/shared/field-access.js';
import { tipEngine } from './tip-engine.js';
import { PendingFieldCityStore } from '../middleware/pending-field-city.js';
import { PendingPlotAreaStore } from '../middleware/pending-plot-area.js';
import { PendingFieldLocationStore } from '../middleware/pending-field-location.js';
import { PendingDocumentStore } from '../middleware/pending-documents.js';
import { PendingDocumentUploadStore } from '../middleware/pending-document-upload.js';
import type { DocumentUploadIntent } from '../middleware/pending-document-upload.js';
import { handlePendingCity } from '../middleware/pending-field-city-handler.js';
import { handlePendingPlotArea, storePlotAreaSideEffects } from '../middleware/pending-plot-area-handler.js';
import { LearningService } from '../domain/learning/learning.service.js';
import { ContextResolver } from '../domain/learning/context-resolver.js';
import { FeatureGate } from '../domain/billing/feature-gate.js';
import { getSetting, getSettingNumber, getSettingBool } from './settings.service.js';
import { pool, withTransaction } from '../config/db.js';
import { ConversationStateRepository } from '../middleware/conversation-state.repository.js';
import { ConversationEngine, buildTimeoutMessage, isOtherItemCorrectionOrDelete } from '../middleware/conversation-engine.js';
import { ConversationLogger, runConversationTurn, currentTurn } from '../middleware/conversation-logger.js';
import { FlowRegistry } from '../middleware/flows/flow-registry.js';
import { expenseFlow } from '../middleware/flows/expense.flow.js';
import { incomeFlow } from '../middleware/flows/income.flow.js';
import { fieldFlow } from '../middleware/flows/field.flow.js';
import { rainfallFlow } from '../middleware/flows/rainfall.flow.js';
import { activityFlow } from '../middleware/flows/activity.flow.js';
import { EntityValidator } from './entity-validator.js';
import {
  getSuggestions, resolveSuggestionKey, buildSuggestion, parseSuggestionPolicy, CATALOG_BUTTON_IDS,
} from '../middleware/contextual-suggestions.js';
import { recordSuggestionEvent, countShownToday } from '../middleware/suggestion-metrics.js';
import { enrichWithContext } from '../middleware/context-reuse.js';
import { updateConversationMiniMemory } from './expenses.js';
import { ConversationObserver } from '../middleware/conversation-observer.js';
import { IntentExtractor } from '../ai/intent-extractor.js';
import { PromptBuilder } from '../ai/prompt-builder.js';
import { IntentValidator } from '../ai/intent-validator.js';
import { UserContextService } from '../ai/user-context.service.js';
import { ConversationHistoryService } from '../ai/conversation-history.service.js';
import { ConversationalFallbackService } from '../ai/conversational-fallback.service.js';
import { FewShotService } from '../ai/few-shot.service.js';
import { AgentService } from '../ai/agent.service.js';
import { AgentPromptBuilder } from '../ai/agent-prompt-builder.js';
import { AgentResponseMapper } from '../ai/agent-response-mapper.js';
import { formatPlotListGrouped } from '../middleware/flows/field-step-helpers.js';
import { isLikelyQuestion } from '../utils/guards.js';
import { extractCropFromText } from '../utils/crops.js';
import { saveObservation, SAVE_REJECTED_DUPLICATE } from './observations.js';
import { PlotDiscoveryService } from '../domain/plots/plot-discovery.service.js';
import { formatObservationResponse } from '../middleware/response-formatter.js';
import { unknownFallbackItem } from '../middleware/unknown-fallback.js';
import { recoverRegistration, isBareNumber, isContextFreeFragment } from '../middleware/orphan-question.js';
import { asksExternalFavor, extractHeadCountCorrection } from '../utils/lexicon.js';
import { dismissButton } from '../middleware/dismiss-button.js';
import { pendingCampaignCloseStore } from '../middleware/pending-campaign-close.js';
import {
  conversationLockStore,
  isConversationLockActive,
  bumpConversationLock,
  resetConversationLock,
  CLARIFICATION_HINT,
  LOCK_RELEASED_SUFFIX,
} from '../middleware/conversation-lock-store.js';
import type { ParsedExpense, ParsedIncome, HandlerResponse, Intent, FlowState, ParseResult, InteractiveButton, InteractiveListSection, UserId, PendingTransaction, ParsedCommand } from '../types/index.js';
import { appendFormOffer } from '../forms/form-offer.js';
import { partialMoneyFormOffer } from '../forms/activity-form-offer.js';
import { markFormFirst, markFormFirstAs, isReviewOffer, unsentReview, amendUnsentReview } from '../forms/form-first.js';
import { resolveRecordReference, referencedDay } from '../domain/shared/record-reference.js';
import {
  MONEY_BATCH_PREFIX, MONEY_BATCH_EDIT_PREFIX, MONEY_BATCH_PICK_PREFIX, isPreparableBatch, isMoneyRecord, preparedScope,
  moneyBatchConfirmation, moneyBatchPicker, readMoneyBatch, splitMoneyBatch,
} from '../domain/financial/money-batch.js';
import { describeAction } from '../domain/action-label.js';
import { moneyContinuation } from '../domain/financial/money-continuation.js';
import { activityContinuation, answersLaborQuestion } from '../domain/agronomy/activity-continuation.js';
import { ApplicationOrderHandler, ORDER_LABOR_BUTTON_RE } from '../domain/application-orders/application-order.handler.js';
import { applicationOrderService, type OrderLaborKind } from '../domain/application-orders/application-order.service.js';
import { getTodayISO, formatDateAR } from '../utils/date.js';
import { offerLivestockBatch } from '../forms/livestock-batch-offer.js';
import { formSessionService } from './form-session.service.js';
import {
  formConversationStore, handleFormText, handleFormTap, type FormConversationDeps,
} from '../forms/conversation/form-conversation.service.js';

// ============================================================
// Grafo de servicios — UNA sola instancia compartida por los 3 canales.
// (Antes cada controller instanciaba su propia copia de todo, incluido el
// cache de UserContextService — tres caches fríos para el mismo usuario.)
// ============================================================

export const financialRepository = new FinancialRepository();
export const financialService = new FinancialService(financialRepository);
export const userRepository = new UserRepository();
export const financialHandler = new FinancialHandler(financialService);
export const agronomyRepository = new AgronomyRepository();
export const agronomyHandler = new AgronomyHandler(agronomyRepository);
export const systemHandler = new SystemHandler(userRepository, financialService);
export const featureGate = new FeatureGate();
export const domainRouter = new DomainRouter(financialHandler, agronomyHandler, systemHandler, featureGate);
export const interactiveRouter = new InteractiveRouter();

const entityValidator = new EntityValidator();
export const userContextService = new UserContextService(entityValidator);
const promptBuilder = new PromptBuilder();
const intentValidator = new IntentValidator();
const conversationHistoryService = new ConversationHistoryService();
const fewShotService = new FewShotService();
const intentExtractor = new IntentExtractor(promptBuilder, intentValidator, userContextService, userRepository, conversationHistoryService, fewShotService);
const agentPromptBuilder = new AgentPromptBuilder();
const agentService = new AgentService(agentPromptBuilder, userContextService, userRepository, conversationHistoryService, fewShotService);
const agentResponseMapper = new AgentResponseMapper();
export const intentClassifier = new IntentClassifier(undefined, undefined, intentExtractor, agentService, agentResponseMapper, userContextService);
export const conversationalFallback = new ConversationalFallbackService(userRepository);

export const plotDiscovery = new PlotDiscoveryService();
export const learningService = new LearningService();
export const contextResolver = new ContextResolver();

const flowRegistry = new FlowRegistry();
flowRegistry.register(expenseFlow);
flowRegistry.register(incomeFlow);
flowRegistry.register(fieldFlow);
flowRegistry.register(rainfallFlow);
flowRegistry.register(activityFlow);

const conversationStateRepo = new ConversationStateRepository();
export const conversationObserver = new ConversationObserver();
export const conversationEngine = new ConversationEngine(conversationStateRepo, flowRegistry, conversationObserver);
export const conversationLogger = new ConversationLogger();

// ============================================================
// Stores pending — singletons únicos, claveados por phone con prefijo de
// canal (wa: número real, tg: tg_<chatId>, testbot: testbot_<userId>) así
// no hay colisión entre canales.
// ============================================================

export const pendingStore = new PendingTransactionStore();
export const pendingObsStore = new PendingObservationStore();
export const pendingActStore = new PendingActivityStore();
export const pendingCityStore = new PendingFieldCityStore();
export const pendingPlotAreaStore = new PendingPlotAreaStore();
export const pendingFieldLocationStore = new PendingFieldLocationStore();
// Antes: Maps pelados sin TTL ni persistencia. Un restart de Railway vaciaba
// el store y el tap "Sí, descontar" confirmaba un descuento que nunca ocurrió
// (bug "📤 Stock descontado." falso). Ahora: contrato único TypedPendingStore
// (TTL 30 min + espejo en pending_states + hidratación al inicio del mensaje).
export const pendingStockEntryStore = new TypedPendingStore<Record<string, unknown>>('stock_entry');
export const pendingStockDeductionStore = new TypedPendingStore<Record<string, unknown>>('stock_deduction');
export const pendingDocumentStore = new PendingDocumentStore();
export const pendingDocUploadStore = new PendingDocumentUploadStore();
export { pendingCampaignCloseStore };
// Primera acción diferida del onboarding: el "gasté 50 mil en gasoil" que
// rebotó por no tener campos/lotes se guarda acá y se re-inyecta solo cuando
// el usuario termina de crear campo+lote (ver wrapper de processTextMessage).
export const deferredFirstActionStore = new TypedPendingStore<{ originalText: string }>('deferred_first_action');
// "¿En qué categoría va?" abierta: si el usuario ESCRIBE la categoría en vez
// de tocar el botón, se toma como respuesta (antes iba al agente sin contexto).
export const pendingCategoryStore = new TypedPendingStore<{ kind: 'exp' | 'inc'; token: string }>('category_pick');
// Gasto/ingreso de un flujo que el usuario dejó a medias: borrador de 24 h.
export const flowDraftStore = new TypedPendingStore<{ id: string; ctx: any }>('flow_draft', 24 * 60 * 60 * 1000);
// Confirmación de borrado de campo/lote: el botón "Confirmar" lleva el NOMBRE
// adentro y quedaba vivo para siempre — un botón de ayer volvía a borrar el
// campo que el usuario había restaurado (auditoría oct 2026, CAM-6). Ahora el
// tap solo vale si coincide con la confirmación pendiente, y la consume.
export const pendingDeleteConfirmStore = new TypedPendingStore<{ kind: 'field' | 'plot'; fieldName: string | null; plotName?: string | null }>('delete_confirm');

/**
 * Botones y toques de un solo uso del usuario, desde la base (migración 144).
 * Se llama al entrar cada mensaje y cada toque: después de un deploy el botón
 * sigue sirviendo y un segundo toque sigue sin repetir la operación.
 */
export async function hydrateCallbackState(userId: ChannelContext['userId']): Promise<void> {
  restoreConsumed(userId as never, await callbackPayloadStore.hydrate(userId as never));
}

export async function hydratePendingStores(phone: string): Promise<void> {
  // TODOS los stores se hidratan — antes solo 4 de 11 persistían y un restart
  // de Railway perdía plot-area/field-location/stock/documentos/campaign-close
  // en vuelo (con el bug estrella del tap "Sí, descontar" confirmando un
  // descuento que nunca ocurrió).
  await Promise.all([
    pendingStore.hydrate(phone),
    pendingObsStore.hydrate(phone),
    pendingActStore.hydrate(phone),
    pendingCityStore.hydrate(phone),
    pendingPlotAreaStore.hydrate(phone),
    pendingFieldLocationStore.hydrate(phone),
    pendingStockEntryStore.hydrate(phone),
    pendingStockDeductionStore.hydrate(phone),
    pendingDocumentStore.hydrate(phone),
    pendingDocUploadStore.hydrate(phone),
    pendingCampaignCloseStore.hydrate(phone),
    deferredFirstActionStore.hydrate(phone),
    flowDraftStore.hydrate(phone),
    pendingCategoryStore.hydrate(phone),
    pendingDeleteConfirmStore.hydrate(phone),
    conversationLockStore.hydrate(phone),
    formConversationStore.hydrate(phone),
  ]);
}

/**
 * Limpia TODO el estado conversacional volátil de un usuario: los stores
 * legacy con clase propia, todos los TypedPendingStore (via registro — el
 * conversation_lock y el deferred quedaron fuera del reset del eval por
 * mantener una lista manual) y las filas de pending_states como cinturón
 * final. Lo usa el /reset del test-bot; cualquier flujo futuro de "borrar
 * estado del usuario" debe pasar por acá, no por una lista propia.
 */
export async function clearAllUserPendingState(phone: string): Promise<void> {
  pendingStore.clearAll(phone);
  flowDraftStore.clear(phone);
  pendingObsStore.clear(phone);
  pendingActStore.clear(phone);
  pendingCityStore.clear(phone);
  pendingPlotAreaStore.clear(phone);
  pendingFieldLocationStore.clear(phone);
  pendingDocumentStore.clear(phone);
  pendingDocUploadStore.clear(phone);
  clearAllTypedStores(phone);
  await pool.query(`DELETE FROM pending_states WHERE key = $1`, [phone]);
}

// ============================================================
// Tipos
// ============================================================

export interface BotResponseItem {
  type: 'text' | 'interactive';
  text?: string;
  interactive?: {
    type: 'buttons' | 'list' | 'flow';
    body: string;
    buttons?: InteractiveButton[];
    buttonText?: string;
    sections?: InteractiveListSection[];
    // Solo WhatsApp Flows (form-offer). Telegram/testbot ignoran este tipo.
    flow?: {
      flowId: string;
      flowToken: string;
      cta: string;
      // Solo 'draft' o ausente: un Flow publicado va SIN la clave `mode`
      // (Meta rechaza `mode: "published"`). Ver form-offer.ts + sendFlow.
      mode?: 'draft';
      data: Record<string, unknown>;
    };
    /** Flow que reemplazó a una pregunta: texto a mandar si el canal no puede enviarlo. */
    fallbackText?: string;
  };
}

export type ChannelName = 'whatsapp' | 'telegram' | 'testbot';

export interface ChannelContext {
  channel: ChannelName;
  phone: string;
  userId: UserId;
  user: any;
  settings: any;
  startTime: number;
  /**
   * Branches de botones específicos del canal (doc_* en telegram/whatsapp).
   * Devuelve null cuando el callback no es del canal → sigue el pipeline común.
   */
  handleDocCallback?: (callbackId: string, ctx: ChannelContext) => Promise<BotResponseItem[] | null>;
}

// ============================================================
// Helpers
// ============================================================

/** Tope del cuerpo de un mensaje con botones o lista en WhatsApp (1024). */
const INTERACTIVE_BODY_MAX = 1000;

/**
 * Una pregunta = UN mensaje. El texto que precede a una botonera se funde en el
 * cuerpo de la botonera: antes salían dos burbujas ("¿En qué lote lo
 * registramos?" y enseguida "¿En qué lote?" con la lista; "¿Confirmamos?" y
 * "¿Creamos el campo?"). Si el cuerpo de la botonera es solo una muletilla que
 * repite la pregunta del texto, se descarta. Devuelve null si no entra en el
 * tope del canal: ahí se manda en dos, como antes.
 */
export function foldIntoInteractiveBody(text: string, body: string): string | null {
  const t = text.trim();
  const b = (body ?? '').trim();
  if (!t) return null;
  if (b.includes(t)) return b;
  if (!b || t.includes(b)) return t.length <= INTERACTIVE_BODY_MAX ? t : null;
  const lastLine = t.split('\n').filter(l => l.trim()).pop() ?? '';
  const textAsks = lastLine.includes('?');
  const bodyIsFiller = b.length <= 40 && !b.includes('\n') && /[?:]\s*$/.test(b);
  const merged = textAsks && bodyIsFiller ? t : `${t}\n\n${b}`;
  return merged.length <= INTERACTIVE_BODY_MAX ? merged : null;
}

/**
 * Lo mismo que hace collectResponse, pero sobre la respuesta YA armada: muchos
 * caminos juntan a mano un texto y una botonera (flujos, correcciones, "no
 * entendí"). Cada texto pegado a la botonera que lo sigue se funde con ella; se
 * repite hacia atrás mientras la botonera ya contenga el texto anterior.
 */
export function mergePromptItems(items: BotResponseItem[]): BotResponseItem[] {
  const out: BotResponseItem[] = [];
  for (const item of items) {
    const kind = item.interactive?.type;
    if (item.type === 'interactive' && item.interactive && (kind === 'buttons' || kind === 'list')) {
      let body = item.interactive.body ?? '';
      let first = true;
      for (;;) {
        const prev = out[out.length - 1];
        if (!prev || prev.type !== 'text' || !prev.text || (prev as { _attachment?: unknown })._attachment) break;
        // Después del primer texto solo se absorben los que la botonera ya repite.
        if (!first && !body.includes(prev.text.trim())) break;
        const merged = foldIntoInteractiveBody(prev.text, body);
        if (merged == null) break;
        out.pop();
        body = merged;
        first = false;
      }
      out.push(body === item.interactive.body ? item : { ...item, interactive: { ...item.interactive, body } });
    } else {
      out.push(item);
    }
  }
  return out;
}

export function collectResponse(response: HandlerResponse): BotResponseItem[] {
  const items: BotResponseItem[] = [];

  // Avoid double-rendering: many handlers put the SAME text in both messages[]
  // and interactive.body (confirmations, plot prompts) — render the interactive
  // once and skip the duplicate plain message.
  const interactiveBody = response.interactive?.body?.trim();
  for (const msg of response.messages) {
    if (interactiveBody && msg.trim() === interactiveBody) continue;
    items.push({ type: 'text', text: msg });
  }

  if (response.attachment) {
    // Texto legible + binario adjunto (_attachment) para que el renderer del
    // canal pueda mandar el documento real (telegram/whatsapp). El test-bot
    // descarta _attachment antes del res.json. Antes test-bot perdía el binario
    // y telegram usaba un marker propio — unificado.
    items.push({ type: 'text', text: `[Archivo adjunto: ${response.attachment.filename}]`, ...({ _attachment: response.attachment } as object) });
  }

  // El último texto se funde con la botonera que lo sigue (una sola burbuja).
  // Con un adjunto en el medio no: el orden texto → archivo → botones manda.
  const foldBody = (body: string): string => {
    const last = items[items.length - 1];
    if (response.attachment || !last || last.type !== 'text' || !last.text) return body;
    const merged = foldIntoInteractiveBody(last.text, body);
    if (merged == null) return body;
    items.pop();
    return merged;
  };

  if (response.interactive) {
    if (response.interactive.type === 'buttons') {
      items.push({
        type: 'interactive',
        interactive: { type: 'buttons', body: foldBody(response.interactive.body), buttons: response.interactive.buttons },
      });
    } else if (response.interactive.type === 'list') {
      items.push({
        type: 'interactive',
        interactive: {
          type: 'list',
          body: foldBody(response.interactive.body),
          buttonText: response.interactive.buttonText,
          sections: response.interactive.sections,
        },
      });
    }
  }

  // Contextual suggestions (only if no interactive already). `suggestion` viene
  // ya resuelta por attachSuggestion (política del admin + gate de plan); el
  // camino por `suggestionKey` queda para call-sites que no pasan por ahí.
  if (!response.interactive) {
    const suggestion = response.suggestion
      ?? (response.suggestionKey ? getSuggestions(response.suggestionKey) : null);
    if (suggestion && suggestion.type === 'buttons') {
      items.push({
        type: 'interactive',
        interactive: { type: 'buttons', body: foldBody(suggestion.body), buttons: suggestion.buttons },
      });
    }
  }

  return items;
}

export function interactiveButtons(body: string, buttons: InteractiveButton[]): BotResponseItem {
  return { type: 'interactive', interactive: { type: 'buttons', body, buttons } };
}

// ─── Sugerencias post-acción ("¿Y ahora?") ────────────────────────────
// Política editable desde /admin (grupo bot) sin deploy: kill switch, tope
// diario, claves apagadas y overrides de ternas. Se lee con el cache de
// settings (5 min).
async function loadSuggestionPolicy() {
  return parseSuggestionPolicy({
    enabled: await getSettingBool('SUGGESTIONS_ENABLED'),
    maxPerDay: await getSettingNumber('SUGGESTIONS_MAX_PER_DAY'),
    disabledKeys: (await getSetting('SUGGESTIONS_DISABLED_KEYS')) as string | null,
    overridesJson: (await getSetting('SUGGESTIONS_OVERRIDES')) as string | null,
  });
}

/**
 * Resuelve la sugerencia de una respuesta y la deja en `response.suggestion`
 * (o en nada). Un solo apéndice por respuesta: si hay oferta de formulario,
 * el formulario gana. Registra el envío en suggestion_events (antes no había
 * forma de saber si alguien las tocaba).
 */
async function attachSuggestion(
  response: HandlerResponse,
  userId: UserId,
  channel: string | null | undefined,
  command?: string | null,
): Promise<void> {
  const key = resolveSuggestionKey(command ?? '', response.suggestionKey);
  response.suggestionKey = undefined; // el render sale de response.suggestion
  response.suggestion = undefined;
  if (!key || response.interactive) return;
  if (response.sideEffects?.offerForm || response.sideEffects?.resumeForm) {
    console.log(`[SUGGEST] ${key} omitida: la oferta de formulario gana`);
    return;
  }
  try {
    const policy = await loadSuggestionPolicy();
    const message = await buildSuggestion({
      key,
      policy,
      hasFeature: f => featureGate.hasFeature(userId, f as never),
      shownToday: () => countShownToday(userId),
    });
    if (!message) return;
    response.suggestion = message;
    recordSuggestionEvent({ userId, channel, event: 'shown', suggestionKey: key });
  } catch (err) {
    console.warn('[SUGGEST] fallo resolviendo la sugerencia (sigo sin ella):', (err as Error).message);
  }
}

/**
 * Confirmación de un comando destructivo, con preview de lo que se va a
 * borrar. La usan el camino de texto Y el de botones: "↩️ Borrar último" en
 * una sugerencia de ayer borraba el gasto de hoy sin preguntar (6 sep 2026).
 */
async function askDestructiveConfirmation(original: ParsedCommand, userId: UserId, phone: string): Promise<BotResponseItem[]> {
  // Copia: los botones devuelven SIEMPRE el mismo objeto y acá se le fija el
  // objetivo — un tap de otro usuario pisaba el de éste.
  const cmd = { ...original } as ParsedCommand;
  const actionLabels: Record<string, string> = {
    delete_last: 'eliminar el último gasto',
    delete_last_expense: 'eliminar el último gasto',
    delete_last_income: 'eliminar el último ingreso',
    delete_specific: 'eliminar un registro',
    delete_specific_expense: 'eliminar ese gasto',
    delete_specific_income: 'eliminar ese ingreso',
    delete_last_activity: 'eliminar la última actividad',
    delete_last_observation: 'eliminar la última observación',
    delete_last_rainfall: 'eliminar la última lluvia',
    delete_last_scouting: 'eliminar el último monitoreo',
    revert_livestock_movement: 'revertir este movimiento de hacienda',
    delete_harvest_loads: 'eliminar estas cargas',
    unlink_field_person: 'quitar a esta persona del campo',
  };
  const label = actionLabels[cmd.command] || 'realizar esta acción';
  // Preview del objetivo: QUÉ se va a borrar. El registro "de recién" puede
  // haber fallado en silencio y el último real ser uno de hace días.
  const target = await resolveDeleteTarget(cmd, userId).catch((err: unknown) => {
    console.warn('[delete-preview] no pude armar la vista previa:', (err as Error).message);
    return { status: 'unknown' as const };
  });
  if (target.status === 'none') {
    console.log(`[INTERCEPT] ${cmd.command}: nada que borrar — no se pide confirmación`);
    pendingStore.clear(phone);
    // Con varias coincidencias (quitar a una persona) se ofrecen botones que vuelven a entrar al mismo comando.
    if (target.buttons?.length) return [interactiveButtons(target.message, target.buttons.slice(0, 3))];
    return [{ type: 'text', text: target.message }];
  }
  const preview = target.status === 'found' ? target.line : '';
  // Si se sabe QUÉ es (una siembra, una fumigación), la pregunta lo nombra.
  const question = target.status === 'found' && target.what
    ? `¿Confirmás ${target.verb ?? 'eliminar'} ${target.what}?`
    : `¿Seguro que querés ${label}?`;
  // Gasto e ingreso se borran en forma lógica: se ofrece «Deshacer» después.
  const undoable = target.status === 'found' && /^(Gasto|Ingreso):/.test(target.key);
  (cmd as Record<string, unknown>)._targetKey = target.status === 'found' ? target.key : null;
  pendingStore.set(phone, {
    type: 'expense',
    data: { type: 'expense', amount: 0, category: '', description: '', currency: 'ARS' },
    fieldId: null, fieldName: null, plotId: null, plotName: null,
    timestamp: Date.now(),
    _destructiveCommand: cmd,
  } as any);
  return [interactiveButtons(
    `${question}${preview ? `\n\n${preview}` : ''}${undoable || cmd.command === 'revert_livestock_movement' || cmd.command === 'unlink_field_person' ? '' : '\nEsto no se puede deshacer.'}`,
    [
      { id: `confirm_destructive_${cmd.command}`, title: 'Confirmar' },
      { id: 'cancel_destructive', title: 'Cancelar' },
    ],
  )];
}

/**
 * Un gasto o ingreso que salió de la tarjeta agrupada para corregirse: sigue
 * el camino de un registro solo, SIEMPRE con revisión (formulario si el canal
 * lo tiene; si no, la tarjeta "¿Confirmo?", que acepta correcciones escritas).
 */
async function singleMoneyItems(
  result: ParseResult, text: string, ctx: ChannelContext, userId: UserId, phone: string,
  user: ChannelContext['user'], settings: ChannelContext['settings'], opts: { confirmed?: boolean } = {},
): Promise<BotResponseItem[]> {
  const income = (result.intent as { type?: string }).type === 'income';
  const data = (result.intent as { data: Record<string, unknown> }).data;
  // `confirmed`: ya se confirmó en la tarjeta → se guarda sin otra revisión.
  const forced = { ...settings, confirm_before_save: !opts.confirmed } as typeof settings;
  const run = () => income
    ? financialHandler.handleIncome(userId, data as never, text, forced as never, data.field as string | undefined, data.plot as string | undefined)
    : financialHandler.handleExpense(userId, data as never, text, forced as never, user as never, data.field as string | undefined, data.plot as string | undefined);
  const formFirst = !opts.confirmed && await markFormFirstAs(income ? 'log_income' : 'log_expense', data, ctx.channel);
  let response = await run();
  if (formFirst && isReviewOffer(response)) {
    const review = await reviewFormItems(response, ctx);
    if (review) return review;
    delete data.__formFirst;
    response = await run();
  }
  if (response.sideEffects?.startFlow) {
    const { state, data: flowData } = response.sideEffects.startFlow;
    const flowResult = await conversationEngine.startFlow(userId, state, flowData);
    if (flowResult.nextContext) await conversationEngine.setFlowContext(userId, flowResult.nextContext);
    const items = collectResponse(response);
    items.push(...collectResponse(flowResult.response));
    await appendFormOffer(items, response, ctx);
    return items;
  }
  applySideEffects(response.sideEffects, phone);
  return collectResponse(response);
}

/**
 * Una acción que no es plata (siembra, labor, alta de hacienda…) que sale de
 * la tarjeta agrupada. `confirmed`: quedó sola y se confirmó → se registra.
 * Para corregirla: si tiene formulario, sale el formulario cargado; si no, se
 * saca de la lista y se pide de nuevo (nunca se guarda algo que el usuario
 * marcó como mal).
 */
async function singleActionItems(
  result: ParseResult, ctx: ChannelContext, userId: UserId, phone: string,
  user: ChannelContext['user'], settings: ChannelContext['settings'], opts: { confirmed?: boolean } = {},
): Promise<BotResponseItem[]> {
  const cmd = (result.intent as { data: ParsedCommand }).data;
  const label = describeAction(String(cmd.command), cmd as unknown as Record<string, unknown>) ?? 'ese registro';
  if (!opts.confirmed && !(await markFormFirst(cmd, ctx.channel))) {
    console.log(`[INTERCEPT] tarjeta de varios registros: «${label}» sale de la lista sin guardarse (no tiene formulario)`);
    return [{ type: 'text', text: `✏️ Saqué *${label}* de la lista y no lo guardé. Mandámelo de nuevo como corresponde.` }];
  }
  const response = await domainRouter.routeCommand(cmd, userId, user, settings);
  if (!response) return [{ type: 'text', text: `No pude procesar *${label}*. Mandámelo de nuevo.` }];
  if (isReviewOffer(response)) {
    const review = await reviewFormItems(response, ctx);
    if (review) return review;
  }
  applySideEffects(response.sideEffects, phone);
  const items = collectResponse(response);
  await appendFormOffer(items, response, ctx);
  return items;
}

/** La oferta de revisión (form-first) hecha ítems; null si el formulario no salió. */
async function reviewFormItems(response: HandlerResponse, ctx: ChannelContext): Promise<BotResponseItem[] | null> {
  const items: BotResponseItem[] = [];
  await appendFormOffer(items, response, ctx);
  return items.some(i => i.type === 'interactive') ? items : null;
}

/**
 * Ejecuta un borrado confirmado (botón o "sí"). Si lo que ahora se borraría ya
 * no es lo que se mostró, se vuelve a preguntar.
 */
async function executeDestructive(
  cmd: ParsedCommand, userId: UserId, phone: string, user: ChannelContext['user'], settings: ChannelContext['settings'],
): Promise<BotResponseItem[] | null> {
  const shown = (cmd as Record<string, unknown>)._targetKey as string | null | undefined;
  if (shown) {
    const now = await resolveDeleteTarget(cmd, userId);
    if (now.status !== 'found' || now.key !== shown) {
      console.log(`[INTERCEPT] ${cmd.command}: el objetivo cambió desde la confirmación (${shown} → ${now.status === 'found' ? now.key : now.status}) — se vuelve a preguntar`);
      return [{ type: 'text', text: '⚠️ Eso cambió desde que te pregunté: no borré nada.' }, ...(await askDestructiveConfirmation(cmd, userId, phone))];
    }
  }
  const response = await domainRouter.routeCommand(cmd, userId, user, settings);
  if (!response) return null;
  const items = collectResponse(response);
  const money = /^(Gasto|Ingreso):(\d+)$/.exec(shown ?? '');
  if (money && response.messages?.[0]?.startsWith('🗑️')) {
    const token = callbackPayloadStore.set(JSON.stringify({ kind: money[1], id: Number(money[2]) }));
    items.push(interactiveButtons('¿Te equivocaste?', [{ id: `undo_del_${token}`, title: 'Deshacer' }]));
  }
  return items;
}

/** «Deshacer» del registro que el cron guardó solo: del autor y hasta 48 h. */
async function undoAutoSaved(kind: 'expense' | 'income', id: number, userId: UserId): Promise<BotResponseItem[]> {
  const table = kind === 'income' ? 'incomes' : 'expenses';
  const noun = kind === 'income' ? 'ingreso' : 'gasto';
  const { rows } = await pool.query(
    `UPDATE ${table} SET deleted_at = NOW()
      WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND created_at > NOW() - INTERVAL '48 hours'
      RETURNING amount, currency, category`,
    [id, userId],
  );
  console.log(`[INTERCEPT] deshacer ${noun} auto-guardado ${id}: ${rows.length ? 'borrado' : 'ya no está o es viejo'}`);
  if (!rows.length) return [{ type: 'text', text: `Ese ${noun} ya no está para deshacer. No cambié nada.` }];
  const r = rows[0] as { amount: string; currency: string; category: string };
  const money = r.currency === 'USD' ? `US$ ${Number(r.amount).toLocaleString('es-AR')}` : `$${Number(r.amount).toLocaleString('es-AR')}`;
  return [{ type: 'text', text: `↩️ Listo, borré el ${noun}: ${r.category} ${money}.` }];
}

/** «Deshacer» de un gasto o ingreso borrado: solo del autor y una sola vez. */
async function undoDelete(token: string, userId: UserId): Promise<BotResponseItem[]> {
  const raw = callbackPayloadStore.get(token);
  const payload = raw ? JSON.parse(raw) as { kind?: string; id?: number } : null;
  if (!payload?.id) return [STALE_BUTTON_ITEM];
  const table = payload.kind === 'Ingreso' ? 'incomes' : 'expenses';
  const noun = table === 'incomes' ? 'ingreso' : 'gasto';
  // Se recupera y se revisa que siga teniendo dónde estar: si el lote o el
  // campo se borraron mientras tanto, el registro vuelve sin esa ubicación y se
  // dice (antes volvía apuntando a un lote que ya no existía).
  const restored = await withTransaction(async () => {
    const { rows } = await pool.query(
      `UPDATE ${table} SET deleted_at = NULL WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL
       RETURNING id, amount::float AS amount, currency, category, plot_id, field_id`,
      [payload.id, userId],
    );
    const row = rows[0] as { id: number; amount: number; currency: string; category: string | null; plot_id: number | null; field_id: number | null } | undefined;
    if (!row) return null;
    const { rows: loc } = await pool.query(
      `SELECT (SELECT name FROM plots WHERE id = $1 AND deleted_at IS NOT NULL) AS gone_plot,
              (SELECT name FROM fields WHERE id = $2 AND deleted_at IS NOT NULL) AS gone_field`,
      [row.plot_id, row.field_id],
    );
    const gone = loc[0] as { gone_plot: string | null; gone_field: string | null };
    if (gone.gone_plot || gone.gone_field) {
      await pool.query(
        `UPDATE ${table} SET plot_id = CASE WHEN $2 THEN NULL ELSE plot_id END,
                              field_id = CASE WHEN $3 THEN NULL ELSE field_id END WHERE id = $1`,
        [row.id, !!gone.gone_plot || !!gone.gone_field, !!gone.gone_field],
      );
    }
    return { row, gone };
  });
  console.log(`[INTERCEPT] deshacer borrado de ${noun} ${payload.id}: ${restored ? 'restaurado' : 'ya estaba'}`);
  if (!restored) return [{ type: 'text', text: `Ese ${noun} ya estaba recuperado. No cambié nada.` }];
  const { row, gone } = restored;
  const money = `${row.currency === 'USD' ? 'US$ ' : '$'}${row.amount.toLocaleString('es-AR')}`;
  const lost = gone.gone_field ? `el campo *${gone.gone_field}*` : gone.gone_plot ? `el lote *${gone.gone_plot}*` : null;
  return [{
    type: 'text',
    text: `↩️ Listo, recuperé el ${noun}: *${row.category ?? 'Sin categoría'}* · ${money}.`
      + (lost ? `\n⚠️ Mientras tanto se borró ${lost}: el ${noun} quedó sin esa ubicación. Decime dónde va si querés asignarlo.` : ''),
  }];
}

/**
 * Cierra la pregunta de precio de una compra/venta de hacienda sin precio
 * («Sin precio», "no sé todavía"): dice qué quedó registrado y que no hay
 * gasto, y sigue con lo que estaba en cola. El precio se completa después
 * nombrando la categoría (set_livestock_price).
 */
async function closePriceQuestion(userId: UserId, phone: string, asking: PendingActivity): Promise<BotResponseItem[]> {
  pendingActStore.clear(phone);
  const [next, ...rest] = asking.nextInQueue ?? [];
  console.log(`[INTERCEPT] «Sin precio»: pregunta de precio cerrada (en cola: ${rest.length + (next ? 1 : 0)})`);
  const { describeCancelled } = await import('../middleware/pending-activity-pivot.js');
  const what = await describeCancelled(userId, asking as never).catch(() => 'La operación *ya está registrada*; queda sin precio.');
  const done = `👍 ${what}\nTodavía no registré ningún gasto ni ingreso por eso. Cuando lo sepas, mandalo así: «las vacas salieron 900 mil cada una».`;
  if (!next) return [{ type: 'text', text: done }];
  pendingActStore.set(phone, { ...next, timestamp: Date.now(), ...(rest.length ? { nextInQueue: rest } : {}) } as PendingActivity);
  return [
    { type: 'text', text: done },
    next.command === 'set_livestock_price'
      ? interactiveButtons(String(next.askPrompt), [{ id: 'lv_price_skip', title: 'Sin precio' }])
      : { type: 'text', text: String(next.askPrompt) },
  ];
}

/**
 * "¿A cuánto?" de un gasto o ingreso con cantidad (10 bolsas, 30 tn) contestado
 * con un monto que no dice si es el total o por unidad → pregunta con las dos
 * lecturas. null cuando no hay duda (una sola unidad, "en total", "c/u"…).
 */
function ambiguousAmountQuestion(
  text: string,
  pendingAct: import('../middleware/pending-activities.js').PendingActivity,
  extracted: Record<string, unknown>,
): BotResponseItem | null {
  if (pendingAct.command !== 'log_expense' && pendingAct.command !== 'log_income') return null;
  if (!(pendingAct.missing ?? []).includes('amount')) return null;
  const data = (pendingAct.data ?? {}) as Record<string, unknown>;
  const qty = Number(data.quantity);
  const amount = Number(extracted.amount);
  if (!(qty > 1) || !(amount > 0) || extracted.unit_price != null || statesTotalAmount(text)) return null;
  const currency = (extracted.currency ?? data.currency) === 'USD' ? 'USD' : 'ARS';
  const money = (n: number) => `${currency === 'USD' ? 'US$ ' : '$'}${n.toLocaleString('es-AR')}`;
  const unit = String(data.unit ?? 'unidad').replace(/s$/, '') || 'unidad';
  const suffix = currency === 'USD' ? ' dólares' : '';
  return interactiveButtons(
    `💰 ¿Los *${money(amount)}* son el total o por ${unit}?\n\n• Total: ${qty.toLocaleString('es-AR')} ${String(data.unit ?? 'unidades')} = *${money(amount)}*\n• Por ${unit}: ${qty.toLocaleString('es-AR')} × ${money(amount)} = *${money(Math.round(qty * amount * 100) / 100)}*`,
    [
      answerButton('Es el total', `${amount}${suffix} en total`, pendingAct.command),
      answerButton(`Es por ${unit}`, `${amount}${suffix} c/u`, pendingAct.command),
    ],
  );
}

export function isCancelIntent(text: string): boolean {
  const lower = text.toLowerCase().trim();
  if (['cancelar', 'cancel', 'salir', 'no', 'parar', 'basta', 'chau', 'terminar'].includes(lower)) {
    return true;
  }
  if (/^no\s*(quiero|gracias|,?\s*gracias)$/i.test(lower)) {
    return true;
  }
  return false;
}

export function buildNoFieldsBlockItems(actionLabel: string): BotResponseItem[] {
  return [
    { type: 'text', text: `Para ${actionLabel} primero necesitás crear un campo.\n\n📍 Escribí *agregar campo [nombre]*` },
    interactiveButtons(`Necesitás un campo para ${actionLabel}.`, [
      { id: 'cmd_agregar_campo', title: 'Crear Campo' },
    ]),
  ];
}

export function buildNoPlotBlockItems(actionLabel: string, fieldName: string): BotResponseItem[] {
  return [
    { type: 'text', text: `Para ${actionLabel} necesitás al menos un lote.\n\n📍 Escribí *agregar lote [nombre] en campo ${fieldName}*` },
    interactiveButtons(`Necesitás un lote para ${actionLabel}.`, [
      { id: 'cmd_agregar_lote', title: 'Crear Lote' },
    ]),
  ];
}

export async function hasNoPrerequisites(userId: UserId): Promise<{ blocked: boolean; items?: BotResponseItem[] }> {
  const fields = await financialService.getUserFields(userId);
  if (fields.length === 0) {
    return { blocked: true, items: buildNoFieldsBlockItems('registrar') };
  }
  const allPlots = await financialService.findAllUserPlots(userId);
  if (allPlots.length === 0) {
    return { blocked: true, items: buildNoPlotBlockItems('registrar', fields[0].name) };
  }
  return { blocked: false };
}

export { DESTRUCTIVE_COMMANDS };

export const SAFE_INTERRUPTION_COMMANDS = new Set([
  'list_fields', 'list_plots', 'field_info', 'help', 'menu', 'support',
  'weather_full', 'financial_report', 'monthly_report', 'weekly_report', 'rainfall_report',
  'greeting', 'thanks', 'dollar',
]);

// ============================================================
// applySideEffects — punto ÚNICO de aplicación de side-effects.
//
// Históricamente cada branch de cada controller aplicaba a mano el subconjunto
// de setPending* que su autor recordaba en ese momento; los 5 bugs de "botón
// que no responde" / "pending perdido" de Jun 2026 salieron de ahí. Esta
// función aplica TODOS los side-effects de un HandlerResponse de una vez.
// startFlow queda afuera (es control de flujo, lo maneja cada call-site).
// ============================================================

export interface AppliedSideEffects {
  /** Prompt de hectáreas si el handler seteó setPendingPlotArea (append al final). */
  plotAreaPrompt: string | null;
  /** Pending de confirmación reemplazado (solo cuando había setPending). */
  replacedPending: PendingTransaction | null;
}

export function applySideEffects(
  sideEffects: HandlerResponse['sideEffects'] | undefined | null,
  phone: string,
): AppliedSideEffects {
  const out: AppliedSideEffects = { plotAreaPrompt: null, replacedPending: null };
  if (!sideEffects) return out;
  const fx = sideEffects as Record<string, any>;

  if (fx.setPending) {
    out.replacedPending = pendingStore.set(phone, fx.setPending);
  }
  if (fx.setPendingObservation) {
    const obs = fx.setPendingObservation;
    pendingObsStore.set(phone, { text: obs.text, category: obs.category, timestamp: Date.now() });
  }
  if (fx.setPendingActivity) {
    const act = fx.setPendingActivity;
    // Un handler que RE-pregunta el mismo comando no conoce la cola serial: si
    // no la trae, se conserva la del pending que reemplaza. Antes una respuesta
    // inválida al primer ítem borraba la cola entera (CONV-8).
    const prev = pendingActStore.get(phone);
    const keepQueue = !act.nextInQueue && prev?.command === act.command && Array.isArray(prev?.nextInQueue) && prev.nextInQueue.length > 0;
    if (keepQueue) console.log(`[INTERCEPT] setPendingActivity sin cola sobre ${act.command}: conservo ${prev!.nextInQueue!.length} en cola`);
    pendingActStore.set(phone, {
      command: act.command,
      data: act.data,
      timestamp: Date.now(),
      missing: act.missing,
      askPrompt: act.askPrompt,
      nextInQueue: keepQueue ? prev!.nextInQueue : act.nextInQueue,
      attempts: act.attempts,
      lastRejected: act.lastRejected,
    });
  }
  if (fx.closePendingActivity && !fx.setPendingActivity && pendingActStore.get(phone)?.command === fx.closePendingActivity) {
    pendingActStore.clear(phone);
    console.log(`[INTERCEPT] pregunta de ${fx.closePendingActivity} cerrada: la contestó un botón`);
  }
  if (fx.setPendingFieldCity) {
    pendingCityStore.set(phone, { fieldName: fx.setPendingFieldCity.fieldName, timestamp: Date.now() });
  }
  if (fx.setPendingStockEntry) {
    pendingStockEntryStore.set(phone, fx.setPendingStockEntry as Record<string, unknown>);
  }
  if (fx.setPendingStockDeduction) {
    pendingStockDeductionStore.set(phone, fx.setPendingStockDeduction as Record<string, unknown>);
  }
  if (fx.setPendingFieldLocation) {
    const loc = fx.setPendingFieldLocation;
    pendingFieldLocationStore.set(phone, { fieldId: loc.fieldId, fieldName: loc.fieldName });
  }
  if (fx.setPendingCampaignClose) {
    pendingCampaignCloseStore.set(phone, fx.setPendingCampaignClose);
  }
  if (fx.setDeferredFirstAction?.originalText) {
    deferredFirstActionStore.set(phone, { originalText: fx.setDeferredFirstAction.originalText });
    console.log(`[deferred-first-action] stashed for ${phone}: "${fx.setDeferredFirstAction.originalText.slice(0, 80)}"`);
  }
  if (fx.setPendingDeleteConfirm) {
    pendingDeleteConfirmStore.set(phone, fx.setPendingDeleteConfirm);
  }
  if (fx.setFieldDuplicate) {
    const dup = fx.setFieldDuplicate;
    pendingStore.set(phone, {
      type: 'expense', data: { type: 'expense', amount: 0, category: '', description: '', currency: 'ARS' },
      fieldId: null, fieldName: null, plotId: null, plotName: null,
      timestamp: Date.now(), _fieldDuplicate: dup,
    } as any);
  }
  out.plotAreaPrompt = storePlotAreaSideEffects(phone, pendingPlotAreaStore, sideEffects) ?? null;

  return out;
}

/**
 * Pregunta de monto / categoría faltante, con el formulario si corresponde: el
 * usuario no tiene que pedirlo (antes este camino nunca lo ofrecía).
 */
async function partialMoneyReply(
  ctx: ChannelContext,
  plan: { command: string; data: Record<string, unknown>; missing: string[]; askPrompt: string },
  action: 'log_expense' | 'log_income',
): Promise<BotResponseItem[]> {
  const items: BotResponseItem[] = [{ type: 'text', text: plan.askPrompt }];
  const offerForm = partialMoneyFormOffer(action, plan.data);
  if (offerForm) {
    await appendFormOffer(items, {
      messages: [plan.askPrompt],
      sideEffects: { setPendingActivity: { command: plan.command, data: plan.data, missing: plan.missing, askPrompt: plan.askPrompt }, offerForm },
    } as HandlerResponse, ctx);
  }
  return items;
}

/** Registros que valen a nivel campo: ahí un nombre de campo es respuesta. */
const PLOT_OPTIONAL_COMMANDS = new Set(['log_expense', 'log_income', 'log_rainfall', 'log_observation']);

/**
 * Revisa la respuesta a "¿en qué lote?". Un campo de UN lote se traduce a ese
 * lote (muta `data`). Devuelve el texto de re-pregunta, 'escalate' o null
 * (seguir). Un lote inexistente solo se frena acá si hay cola detrás: con una
 * sola acción, el handler ofrece crearlo.
 */
async function checkPlotAnswer(
  userId: UserId,
  phone: string,
  pending: PendingActivity,
  data: Record<string, unknown>,
): Promise<string | null> {
  const { slotToCmdKeys } = await import('../middleware/pending-action-processor.js');
  const { classifyPlotAnswer } = await import('../middleware/pending-plot-answer.js');
  const keys = slotToCmdKeys('plot' as never) as string[];
  const before = (pending.data ?? {}) as Record<string, unknown>;
  const key = [...keys, 'fieldName'].find(k => typeof data[k] === 'string' && data[k] && data[k] !== before[k]);
  if (!key) return null;
  const value = String(data[key]);
  const answer = await classifyPlotAnswer(Number(userId), value);
  if (answer.kind === 'plot') return null;

  if (answer.kind === 'field' && answer.plots.length === 1) {
    console.log(`[INTERCEPT] «${value}» es un campo de un lote → ${answer.plots[0]}`);
    for (const k of keys) data[k] = answer.plots[0];
    data.fieldName = answer.field;
    return null;
  }
  const queued = (pending.nextInQueue?.length ?? 0) > 0 || before._fromQueue === true;
  if (answer.kind === 'unknown' && !queued) return null;

  const attempts = (pending.attempts ?? 0) + 1;
  console.log(`[INTERCEPT] respuesta de lote «${value}» (${answer.kind}) para ${pending.command} — re-pregunto, attempts=${attempts}`);
  if (attempts >= 3) return 'escalate';
  const ask = answer.kind === 'field'
    ? `📍 ¿Qué lote de *${answer.field}*? ${answer.plots.join(', ')}`
    : `🤔 No encontré el lote «${value}». Si es nuevo, escribí *cancelar*, crealo y cargalo de nuevo.\n\n${pending.askPrompt ?? '¿En qué lote?'}`;
  pendingActStore.set(phone, {
    ...pending,
    attempts,
    timestamp: Date.now(),
    data: answer.kind === 'field' ? { ...before, fieldName: answer.field } : before,
  });
  return ask;
}

// ============================================================
// commitFinancialFlowFieldLevel
// ============================================================

/**
 * P0-2/P0-3: when an expense/income flow is parked at the OPTIONAL plot step, its
 * amount+category are already captured. Save it at FIELD LEVEL (plot_id=null) via
 * executeConfirm instead of silently dropping the record when the user pivots or
 * explicitly says "sin lote". Returns the confirmation items, or [] when the flow
 * is not a financial flow waiting on the plot.
 */
export async function commitFinancialFlowFieldLevel(
  userId: UserId,
  flowCtx: any,
  phone: string,
): Promise<BotResponseItem[]> {
  const origin = flowCtx.originFlow ?? flowCtx.state;
  if (!['expense_flow', 'income_flow'].includes(origin)) return [];
  // Commit when the record is already complete: either waiting on the OPTIONAL
  // plot, or sitting at the confirmation step. Both lose the record on pivot.
  const step = conversationEngine.getCurrentStepField(flowCtx);
  const atPlot = step === 'plotName';
  const atConfirm = flowCtx.state === 'confirming';
  // También en los pasos OPCIONALES posteriores ("¿Algún detalle?", cantidad):
  // monto y categoría ya están, y una consulta o acción nueva descartaba el
  // gasto completo sin avisar (CONV-6, auditoría oct 2026).
  const d = (flowCtx.data ?? {}) as Record<string, unknown>;
  const hasCore = d.amount != null && !!d.category && (d.category !== '__NEW_CATEGORY__' || !!d.categoryNewName);
  const atOptionalTail = hasCore && (step === 'description' || step === 'quantity');
  if (!atPlot && !atConfirm && !atOptionalTail) return [];
  const result = await conversationEngine.executeConfirm(userId, flowCtx);
  applySideEffects(result.response.sideEffects, phone);
  const kind = origin === 'income_flow' ? 'ingreso' : 'gasto';
  if (result.response.saveFailed) {
    return [{ type: 'text', text: `⚠️ No pude guardar el ${kind} que estaba cargando. Mandámelo de nuevo.` }];
  }
  const note = flowCtx.data?.plotName
    ? `💡 Guardé el ${kind} antes de seguir.`
    : `💡 Guardé el ${kind} a nivel campo (sin lote).`;
  return [{ type: 'text', text: note }, ...collectResponse(result.response)];
}

/**
 * Un gasto/ingreso que estaba en un flujo y el usuario dejó (cambió de tema,
 * abrió un formulario, no contestó a tiempo) NO se guarda solo: queda como
 * BORRADOR 24 h y se le dice, con botones para retomarlo, guardarlo sin lote o
 * descartarlo. Antes se guardaba a nivel campo sin que nadie lo confirmara.
 * Devuelve [] cuando el flujo no tenía un registro completo.
 */
export async function parkFlowAsDraft(userId: UserId, flowCtx: any, phone: string): Promise<BotResponseItem[]> {
  const origin = flowCtx.originFlow ?? flowCtx.state;
  if (!['expense_flow', 'income_flow'].includes(origin)) return [];
  const d = (flowCtx.data ?? {}) as Record<string, unknown>;
  const hasCore = d.amount != null && !!d.category && (d.category !== '__NEW_CATEGORY__' || !!d.categoryNewName);
  if (!hasCore) return [];
  const id = Math.random().toString(36).slice(2, 10);
  flowDraftStore.set(phone, { id, ctx: flowCtx });
  const kind = origin === 'income_flow' ? 'ingreso' : 'gasto';
  const raw = d.amount as { amount?: number; currency?: string } | number;
  const amount = Number(typeof raw === 'object' && raw ? raw.amount : raw);
  const currency = (typeof raw === 'object' && raw ? raw.currency : (d.currency as string)) ?? 'ARS';
  const category = d.category === '__NEW_CATEGORY__' ? String(d.categoryNewName) : String(d.category);
  const place = d.fieldName ? ` · ${String(d.fieldName)}` : '';
  console.log(`[INTERCEPT] flujo ${origin} abandonado: queda como borrador ${id} (user=${userId}) — NO se guardó`);
  return [interactiveButtons(
    `⏸️ Dejé *sin registrar* el ${kind} de *${category}* — ${formatMoney(Number.isFinite(amount) ? amount : 0, currency)}${place}.\nQueda guardado como borrador hasta mañana.`,
    [
      { id: `flowdraft_resume_${id}`, title: 'Retomar' },
      { id: `flowdraft_save_${id}`, title: 'Guardar sin lote' },
      { id: `flowdraft_drop_${id}`, title: 'Descartar' },
    ],
  )];
}

/** Botones del borrador de un flujo abandonado. */
async function handleFlowDraftTap(callbackId: string, ctx: ChannelContext): Promise<BotResponseItem[] | null> {
  const m = callbackId.match(/^flowdraft_(resume|save|drop)_([a-z0-9]+)$/);
  if (!m) return null;
  const { userId, phone } = ctx;
  const draft = flowDraftStore.get(phone);
  if (!draft || draft.id !== m[2]) {
    return [{ type: 'text', text: 'ℹ️ Ese borrador ya no está: lo retomaste, lo guardaste o lo descartaste. No hice ningún cambio.' }];
  }
  flowDraftStore.clear(phone);
  if (m[1] === 'drop') {
    console.log(`[INTERCEPT] borrador ${draft.id} descartado por el usuario (user=${userId})`);
    return [{ type: 'text', text: '🗑️ Borrador descartado: no se guardó nada.' }];
  }
  if (m[1] === 'save') {
    const items = await commitFinancialFlowFieldLevel(userId, draft.ctx, phone);
    return items.length > 0 ? items : [{ type: 'text', text: '⚠️ No pude guardar ese borrador. Mandámelo de nuevo.' }];
  }
  // Retomar: el flujo vuelve a estar abierto en el paso donde había quedado.
  // Vuelve a correr el reloj del flujo (mismo plazo que uno recién abierto).
  const nowIso = new Date().toISOString();
  const fresh = { ...draft.ctx, startedAt: nowIso, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  await conversationEngine.setFlowContext(userId, fresh);
  const prompt = await conversationEngine.getCurrentStepPrompt(fresh, userId);
  return prompt ? collectResponse(prompt) : [{ type: 'text', text: '↩️ Retomamos. ¿En qué lote va?' }];
}

/**
 * Cierre de cada turno para las tarjetas "¿Confirmo?": avisa si una quedó
 * esperando porque llegó otra, vuelve a mostrar la que esperaba cuando se cerró
 * la actual, y pone el id de la tarjeta en sus botones.
 */
async function finishCards(items: BotResponseItem[], phone: string): Promise<BotResponseItem[]> {
  const out = [...items];
  const parked = pendingStore.takeParkNotice(phone);
  if (parked) {
    out.unshift({ type: 'text', text: `⏳ Quedó esperando tu confirmación: *${describeCard(parked)}*. No lo guardé; te lo vuelvo a mostrar cuando termines con este.` });
  }
  if (pendingStore.takeResurfaced(phone)) {
    const waiting = pendingStore.get(phone);
    if (waiting && isCompletePending(waiting as any)) {
      const { renderPendingCard } = await import('../domain/financial/financial.handler.js');
      out.push(...collectResponse(renderPendingCard(waiting as any)));
      pendingStore.touch(phone);
    }
  }
  // ¿Salió un selector de categoría en este turno? Queda esperando la respuesta
  // escrita. Si el turno no lo mostró, la pregunta deja de esperar texto (los
  // botones siguen sirviendo).
  let categoryAsked: { kind: 'exp' | 'inc'; token: string } | null = null;
  for (const item of out) {
    const ids = [
      ...(item.interactive?.buttons ?? []).map(b => b.id),
      ...((item.interactive as { sections?: Array<{ rows: Array<{ id: string }> }> } | undefined)?.sections ?? []).flatMap(sec => sec.rows.map(r => r.id)),
    ];
    const hit = ids.map(id => id.match(/^cat_pick_(exp|inc)_([A-Za-z0-9_-]{8})_/)).find(Boolean);
    if (hit) categoryAsked = { kind: hit[1] as 'exp' | 'inc', token: hit[2] };
  }
  if (categoryAsked) pendingCategoryStore.set(phone, categoryAsked);
  else if (pendingCategoryStore.get(phone)) pendingCategoryStore.clear(phone);

  // Si en este turno salió la tarjeta actual (re-mostrada), sigue esperando respuesta.
  if (out.some(i => i.interactive?.type === 'buttons' && (i.interactive.buttons ?? []).some(b => b.id === 'confirm_pending' || b.id === 'confirm_pending' + pendingStore.buttonSuffix(phone)))) {
    pendingStore.touch(phone);
  }
  pendingStore.endTurn(phone);
  const suffix = pendingStore.buttonSuffix(phone);
  if (!suffix) return out;
  return out.map((item) => {
    const buttons = item.interactive?.type === 'buttons' ? item.interactive.buttons : null;
    if (!buttons?.some(b => b.id === 'confirm_pending' || b.id === 'cancel_pending')) return item;
    return {
      ...item,
      interactive: {
        ...item.interactive!,
        buttons: buttons.map(b => (b.id === 'confirm_pending' || b.id === 'cancel_pending' ? { ...b, id: `${b.id}${suffix}` } : b)),
      },
    } as BotResponseItem;
  });
}

// ============================================================
// Formulario conversacional (WhatsApp sin Flows) — dependencias del pipeline
// ============================================================

/** ¿Hay otro colector abierto (flow / pending / tarjeta / ciudad / hectáreas)? */
async function hasOpenCollector(ctx: ChannelContext): Promise<boolean> {
  return Boolean(
    pendingActStore.get(ctx.phone)
    || pendingStore.get(ctx.phone)
    || pendingCityStore.get(ctx.phone)
    || pendingPlotAreaStore.get(ctx.phone)
    || (await conversationEngine.getFlowContext(ctx.userId)).state !== 'idle',
  );
}

/**
 * Un TAP que abre un formulario conversacional (picker `form_open_*`) con otro
 * colector abierto: misma política de pivot que el texto (el texto la aplica
 * en las ramas de flow y de pending). Se guarda lo completo o se avisa, y se
 * cierra — nunca dos preguntas abiertas.
 */
async function resolveCollectorsBeforeForm(ctx: ChannelContext): Promise<BotResponseItem[]> {
  const notes: BotResponseItem[] = [];
  const flowCtx = await conversationEngine.getFlowContext(ctx.userId);
  if (flowCtx.state !== 'idle') {
    notes.push(...(await parkFlowAsDraft(ctx.userId, flowCtx, ctx.phone)));
    await conversationEngine.clearFlow(ctx.userId);
    console.log(`[INTERCEPT] flow ${flowCtx.state} cerrado: el usuario abrió un formulario`);
  }
  const pendingAct = pendingActStore.get(ctx.phone);
  if (pendingAct) {
    const { flushPendingActivityOnPivot } = await import('../middleware/pending-activity-pivot.js');
    const pivotNotes = await flushPendingActivityOnPivot(ctx.userId, pendingAct, agronomyHandler);
    pendingActStore.clear(ctx.phone);
    notes.push(...pivotNotes.map(t => ({ type: 'text' as const, text: t })));
    console.log(`[INTERCEPT] pending ${pendingAct.command} resuelto: el usuario abrió un formulario`);
  }
  return notes;
}

function formConversationDeps(ctx: ChannelContext): FormConversationDeps {
  return {
    collectResponse,
    processRest: (text: string) => processTextMessageInner(text, ctx),
    parseCommandOnly: (text: string) => intentClassifier.parseCommandOnly(text) as { command: string } | null,
    readOnlyCommands: new Set([...READ_ONLY_TRIVIAL_COMMANDS, ...SAFE_INTERRUPTION_COMMANDS]),
    hasOtherCollector: () => hasOpenCollector(ctx),
  };
}

// ============================================================
// processTextMessage — EL pipeline de texto canónico
// ============================================================

/**
 * Wrapper exportado: corre el pipeline y, si hay una PRIMERA ACCIÓN DIFERIDA
 * (un write que rebotó por "no tenés campos/lotes" durante el onboarding) y el
 * usuario YA tiene campo+lote, la re-inyecta automáticamente — antes el gasto
 * inicial se descartaba y el usuario tenía que re-tipearlo de memoria tras
 * crear campo y lote (fricción de primer uso detectada en la auditoría Jul 2026).
 */
export async function processTextMessage(
  text: string,
  ctx: ChannelContext,
): Promise<BotResponseItem[]> {
  // Los tokens de botón que se creen en este turno quedan atados a este
  // usuario (ver middleware/callback-payload-store.ts).
  return runWithCallbackOwner(ctx.userId, async () => {
    await hydrateCallbackState(ctx.userId);
    try { return await processTextMessageWithReplay(text, ctx); }
    finally { await flushCallbackState(); }
  });
}

/**
 * Procesa el mensaje y garantiza que el turno quede en el historial que lee el
 * agente. Los caminos que ya loguean (agente, comando, compound…) no cambian;
 * los que no (respuesta a un pending, flows, ofertas de crear) se loguean acá
 * con lo que respondió el bot y los comandos que ejecutó el router. Sin esto el
 * agente veía la pregunta sin contestar y repetía la operación (prod 12 oct
 * 2026: 50 vacas y $40M registrados dos veces).
 */
async function processTextMessageLogged(text: string, ctx: ChannelContext): Promise<BotResponseItem[]> {
  const startTime = Date.now();
  let commands: string[] = [];
  let logged = true;
  const items = await runConversationTurn(async () => {
    const out = await processTextMessageInner(text, ctx);
    const turn = currentTurn();
    logged = turn?.logged ?? true;
    commands = turn ? [...turn.commands] : [];
    return out;
  });
  if (!logged) {
    const response = items
      .map((i) => i.text ?? i.interactive?.body ?? null)
      .filter((t): t is string => typeof t === 'string' && t.length > 0)
      .join('\n\n');
    if (response) {
      const toolCalls = commands.length ? commands.map((toolName) => ({ toolName })) : null;
      conversationLogger.log(
        ctx.userId, ctx.phone, text, response, 'deterministic', commands[commands.length - 1] ?? null,
        null, null, false, Date.now() - startTime, items.some((i) => i.type === 'interactive'), null,
        toolCalls, null, ctx.channel,
      ).catch(() => {});
    }
  }
  return items;
}

async function processTextMessageWithReplay(
  text: string,
  ctx: ChannelContext,
): Promise<BotResponseItem[]> {
  // "cancelar" también descarta la primera acción diferida: antes quedaba
  // guardada y se re-inyectaba sola al crear el campo (CONV-19).
  if (isCancelIntent(text) && deferredFirstActionStore.get(ctx.phone)) {
    console.log(`[INTERCEPT] cancelar descarta la acción diferida: "${deferredFirstActionStore.get(ctx.phone)!.originalText.slice(0, 60)}"`);
    deferredFirstActionStore.clear(ctx.phone);
  }
  let items = await processTextMessageLogged(text, ctx);

  // Mensajes proactivos que quedaron guardados por la ventana de 24 h de
  // WhatsApp (resúmenes, recordatorios, alertas): el usuario acaba de escribir,
  // la ventana está abierta — se entregan con su respuesta (CRN-2). Van ANTES
  // de la botonera final (saludo → avisos → botones): al final quedaban debajo
  // de los botones y los enterraban.
  let deferredNotices: BotResponseItem[] = [];
  try {
    const { takeDeferredMessages } = await import('./proactive-delivery.js');
    const pendingMsgs = await takeDeferredMessages(Number(ctx.userId));
    if (pendingMsgs.length > 0) {
      deferredNotices = [
        { type: 'text', text: `📬 Mientras no estabas te quedó ${pendingMsgs.length === 1 ? 'este aviso' : `${pendingMsgs.length} avisos`}:` },
        ...pendingMsgs.map(m => ({ type: 'text' as const, text: m.message })),
      ];
    }
  } catch (err) {
    console.warn(`[proactive] entrega de diferidos falló para user ${ctx.userId}: ${(err as Error).message}`);
  }
  items = await finishCards(items, ctx.phone);
  if (deferredNotices.length > 0) {
    const last = items[items.length - 1];
    const tail = last?.type === 'interactive' ? [last] : [];
    const head = tail.length ? items.slice(0, -1) : items;
    items = [...mergePromptItems(head), ...deferredNotices, ...tail];
  } else {
    items = mergePromptItems(items);
  }

  try {
    const stash = deferredFirstActionStore.get(ctx.phone);
    if (stash?.originalText && stash.originalText !== text) {
      const { rows } = await pool.query(
        `SELECT COUNT(DISTINCT f.id)::int AS fields, COUNT(p.id)::int AS plots
         FROM fields f
         LEFT JOIN plots p ON p.field_id = f.id AND p.deleted_at IS NULL
         WHERE f.user_id = $1 AND f.deleted_at IS NULL`,
        [ctx.userId],
      );
      // El replay ESPERA su turno (fricción del primer usuario, Jul 2026): si
      // el mensaje que creó campo+lotes dejó una pregunta abierta (cola de
      // hectáreas "¿cuántas ha tiene Norte?", localidad del campo, confirm,
      // flow), replayar en el mismo turno mezcla dos conversaciones — el
      // usuario recibía la pregunta de ha Y el "🔁 Retomo..." juntos, y su
      // respuesta era ambigua. El stash se conserva y el wrapper re-chequea en
      // CADA mensaje: apenas se despeja la última pregunta, retoma solo.
      const openQuestion = Boolean(
        pendingPlotAreaStore.get(ctx.phone)
        || pendingActStore.get(ctx.phone)
        || pendingStore.get(ctx.phone)
        || pendingObsStore.get(ctx.phone)
        || pendingCityStore.get(ctx.phone)
        // getFlowContext SIEMPRE devuelve objeto — 'idle' significa sin flow.
        || (await conversationEngine.getFlowContext(ctx.userId)).state !== 'idle',
      );
      if (openQuestion) {
        console.log(`[deferred-first-action] replay postponed for ${ctx.phone}: pregunta abierta`);
      } else if (rows[0].fields >= 1 && rows[0].plots >= 1) {
        // Consumir ANTES del replay: si el replay volviera a bloquear, se
        // re-stashea solo; y nunca puede loopear (una re-entrada por mensaje).
        deferredFirstActionStore.clear(ctx.phone);
        console.log(`[deferred-first-action] replaying for ${ctx.phone}: "${stash.originalText.slice(0, 80)}"`);
        items.push({ type: 'text', text: `🔁 *Retomo lo que me habías pedido:*
_"${stash.originalText}"_` });
        const replayed = await processTextMessageLogged(stash.originalText, ctx);
        items.push(...mergePromptItems(replayed));
      }
    }
  } catch (err) {
    // La acción diferida es best-effort: jamás rompe el mensaje actual.
    console.warn('[deferred-first-action] replay failed:', (err as Error).message);
  }

  return items;
}

/**
 * Si el usuario tiene la prueba vencida y lo que mandó no está permitido,
 * devuelve la respuesta de "tu prueba terminó"; si no, null.
 */
async function trialExpiredReply(
  userId: ChannelContext['userId'],
  isAllowed: () => boolean,
  logDetail: string,
): Promise<BotResponseItem[] | null> {
  const { getUserAccessMode, trialExpiredCopy } = await import('./access-gate.service.js');
  if (await getUserAccessMode(Number(userId)) !== 'trial_expired_readonly') return null;
  if (isAllowed()) return null;
  console.log(`[TRIAL_EXPIRED] user=${userId} bloqueado en el borde del pipeline ${logDetail}`);
  return [{ type: 'text', text: await trialExpiredCopy() }];
}

/**
 * Cuenta bloqueada desde /admin (suspended/disabled) o dada de baja: el bot no
 * la atiende. Antes el bloqueo cortaba el login web y los proactivos, pero el
 * bot le seguía contestando y guardando (oct 2026). Se lee de la base, no de
 * ctx.user, para que bloquear valga desde el mensaje siguiente.
 */
export async function blockedAccountReply(userId: ChannelContext['userId'], logDetail: string): Promise<BotResponseItem[] | null> {
  const { rows } = await pool.query(`SELECT status FROM users WHERE id = $1`, [userId]);
  const { isAccountBlocked } = await import('../domain/auth/auth.types.js');
  if (!isAccountBlocked(rows[0]?.status)) return null;
  console.log(`[INTERCEPT] [BLOCKED] user=${userId} (${rows[0]?.status}) no se atiende ${logDetail}`);
  let base = 'https://miagro.app';
  let supportLine = '';
  try {
    const { getSetting } = await import('./settings.service.js');
    const publicUrl = await getSetting('PUBLIC_URL');
    if (publicUrl && /^https?:\/\//.test(publicUrl)) base = publicUrl.replace(/\/$/, '');
    const { getSupportLine } = await import('./support-contact.js');
    supportLine = await getSupportLine();
  } catch { /* sin datos de contacto: el aviso sale igual */ }
  return [{
    type: 'text',
    text: '🔒 Tu cuenta está bloqueada y *no guardé* lo que me mandaste.\n\n' +
      `Si es por un pago pendiente, entrá a ${base}/ingresar y renovalo desde *Mi cuenta*.\n` +
      'Si creés que es un error, escribinos' + (supportLine ? `:\n${supportLine}` : ' a soporte.'),
  }];
}

async function processTextMessageInner(
  text: string,
  ctx: ChannelContext,
): Promise<BotResponseItem[]> {
  const { userId, user, settings, phone, startTime } = ctx;
  console.log(`[${ctx.channel}] TEXT:`, text);

  {
    const blocked = await blockedAccountReply(userId, `text="${text.slice(0, 80)}"`);
    if (blocked) return blocked;
  }

  // Contentless message (empty / only emojis or punctuation) → gentle hint
  // instead of a blank reply or a full greeting.
  if (isContentlessMessage(text)) {
    return [{ type: 'text', text: '🤔 No te entendí. Contame qué querés hacer — ej: *gasté 50 mil en gasoil*, *sembré soja en el lote 1*, o escribí *menú*.' }];
  }

  // Track last activity
  pool.query('UPDATE users SET last_message_at = NOW() WHERE id = $1', [userId]).catch(() => {});

  // Prueba vencida: el corte vivía solo en el STEP 0 del clasificador, y las
  // preguntas abiertas, los flujos y el formulario se procesan ANTES de
  // clasificar — contestar una pregunta abierta antes del vencimiento seguía
  // guardando (auditoría oct 2026, AIS-6). Mismo criterio que el clasificador:
  // solo pasan los comandos triviales permitidos con la prueba vencida.
  {
    const expired = await trialExpiredReply(userId, () => {
      const cmd = intentClassifier.parseCommandOnly(text) as { command?: string } | null;
      return !!cmd?.command && EXPIRED_ALLOWED_COMMANDS.has(cmd.command);
    }, `text="${text.slice(0, 80)}"`);
    if (expired) {
      conversationLogger.log(userId, phone, text, expired[0].text ?? null, 'trial_expired', null, null, null, false, Date.now() - startTime, false, 0, null, null, ctx.channel).catch(() => {});
      return expired;
    }
  }

  // --- "¿En qué categoría va?" contestada por TEXTO ---
  {
    const catQ = pendingCategoryStore.get(phone);
    const payload = catQ ? callbackPayloadStore.get(catQ.token) : null;
    const answer = text.trim();
    if (catQ && payload && isCancelIntent(answer)) {
      pendingCategoryStore.clear(phone);
      console.log(`[INTERCEPT] cancelar con el selector de categoría abierto: user=${userId}`);
      return [{ type: 'text', text: `❌ Cancelado: el ${catQ.kind === 'inc' ? 'ingreso' : 'gasto'} no se guardó.` }];
    }
    if (catQ && payload && answer.length <= 40 && answer.split(/\s+/).length <= 4 && !/\d/.test(answer)
        && !looksLikeNewActionOrQuery(answer) && !isSmallTalk(answer) && !intentClassifier.parseCommandOnly(answer)) {
      pendingCategoryStore.clear(phone);
      const kind = catQ.kind === 'inc' ? 'income' : 'expense';
      const { CategoryRepository } = await import('../domain/financial/category.repository.js');
      const existing = await new CategoryRepository().findByName(userId as number, kind, answer);
      console.log(`[INTERCEPT] categoría escrita «${answer}» contesta el selector (${existing ? 'existente' : 'nueva'}) user=${userId}`);
      if (existing) return handleInteractiveReplyInner(`cat_pick_${catQ.kind}_${catQ.token}_${existing.id}`, ctx);
      const response = await financialHandler.resumeCreateCategory(userId, answer, { kind, payload });
      applySideEffects(response.sideEffects, phone);
      return collectResponse(response);
    }
  }

  // Log message received for analytics
  const sessionId = `${ctx.channel}_${userId}_${new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })}`;
  conversationObserver.logMessageReceived(userId, { phone, messageType: 'text', messageLength: text.length }, sessionId);

  // --- Check awaiting_new_category_name (inline category creation) ---
  {
    const rawState = await pool.query(
      `SELECT flow_state, flow_data, updated_at FROM conversation_state WHERE user_id = $1`,
      [userId],
    );
    if (rawState.rows[0]?.flow_state === 'awaiting_new_category_name') {
      const flowData = rawState.rows[0].flow_data as { kind: 'expense' | 'income'; payload: string };
      const label = flowData.kind === 'income' ? 'ingreso' : 'gasto';
      if (isCancelIntent(text)) {
        await conversationEngine.clearFlow(userId);
        return [{ type: 'text', text: '❌ Operación cancelada.' }];
      }
      // Sin vencimiento, cualquier mensaje días después se tomaba como nombre (CONV-1).
      const ageMs = Date.now() - new Date(rawState.rows[0].updated_at).getTime();
      if (ageMs > 30 * 60_000) {
        console.log(`[INTERCEPT] awaiting_new_category_name vencido (${Math.round(ageMs / 60_000)} min) — no se usa como nombre`);
        await conversationEngine.clearFlow(userId);
      } else if (looksLikeNewActionOrQuery(text) || isSmallTalk(text)) {
        // Una acción o consulta NO es el nombre: se procesa normal y se avisa
        // que el registro quedó sin guardar. Antes "sembré soja en el Sur" se
        // creaba como categoría y la siembra se perdía (CONV-1).
        console.log(`[INTERCEPT] awaiting_new_category_name: "${text.slice(0, 50)}" es otra cosa, no el nombre — se procesa aparte`);
        await conversationEngine.clearFlow(userId);
        const rest = await processTextMessageInner(text, ctx);
        return [...rest, { type: 'text', text: `ℹ️ El ${label} que esperaba el nombre de la categoría quedó *sin guardar*. Mandámelo de nuevo cuando quieras.` }];
      } else if (text.trim().length > 60) {
        // Nombre largo: se re-pregunta SIN perder el registro (CONV-14).
        return [{ type: 'text', text: `El nombre tiene que tener hasta 60 caracteres. ¿Cómo se llama la categoría? (o *cancelar*)` }];
      } else {
        await conversationEngine.clearFlow(userId);
        const response = await financialHandler.resumeCreateCategory(userId, text, flowData);
        applySideEffects(response.sideEffects, phone);
        return collectResponse(response);
      }
    }
  }

  // --- Formulario conversacional abierto (WhatsApp sin Flows) ---
  // Prioridad: formulario > flow > pending > tarjeta > agente. Un solo colector
  // activo por usuario: si DESPUÉS de abrir el formulario arrancó otro colector
  // (un tap viejo que abrió un flow, por ejemplo), gana el más nuevo y el
  // formulario queda estacionado con aviso (nunca dos preguntas abiertas).
  {
    const formPtr = formConversationStore.get(phone);
    if (formPtr) {
      const flowNow = await conversationEngine.getFlowContext(userId);
      const flowStarted = flowNow.state !== 'idle' && flowNow.startedAt ? new Date(flowNow.startedAt).getTime() : 0;
      const actNow = pendingActStore.get(phone);
      const newerCollector = flowStarted > formPtr.timestamp || (actNow && actNow.timestamp > formPtr.timestamp);
      if (newerCollector) {
        formConversationStore.clear(phone);
        await formSessionService.setConversationStatus(formPtr.token, Number(userId), 'parked');
        console.log(`[INTERCEPT] formulario ${formPtr.action} estacionado: hay un colector más nuevo abierto`);
        const rest = await processTextMessageInner(text, ctx);
        return [{ type: 'text', text: '💡 Dejé el formulario a medio cargar. Escribí *retomar* cuando quieras seguir.' }, ...rest];
      }
      const formItems = await handleFormText(text, ctx, formConversationDeps(ctx));
      if (formItems) {
        conversationLogger.log(userId, phone, text, formItems[0]?.text ?? formItems[0]?.interactive?.body ?? null, 'command', `form_conversation:${formPtr.action}`, null, null, false, Date.now() - startTime, formItems.some(i => i.type === 'interactive'), null, null, null, ctx.channel).catch(() => {});
        return formItems;
      }
    }
  }

  // --- Check active conversation flow ---
  const flowCtx = await conversationEngine.getFlowContext(userId);

  if (flowCtx.state !== 'idle') {
    if (conversationEngine.isExpired(flowCtx)) {
      const notifyEnabled = (await getSettingBool('FLOW_TIMEOUT_NOTIFICATION_ENABLED')) ?? true;
      const expiredFlowState = flowCtx.originFlow ?? flowCtx.state;
      // Flujo vencido + mensaje nuevo: el registro completo (monto y categoría)
      // se guarda a nivel campo y el mensaje se PROCESA. Antes se descartaban
      // los dos y solo se avisaba el vencimiento (CONV-20).
      const committed = await parkFlowAsDraft(userId, flowCtx, phone);
      await conversationEngine.clearFlow(userId);
      if (committed.length > 0 || !isCancelIntent(text)) {
        console.log(`[INTERCEPT] flujo ${expiredFlowState} vencido: ${committed.length > 0 ? 'guardado a nivel campo y ' : ''}proceso el mensaje nuevo`);
        const rest = await processTextMessageInner(text, ctx);
        const note: BotResponseItem[] = committed.length > 0 ? committed
          : notifyEnabled ? [{ type: 'text', text: buildTimeoutMessage(expiredFlowState) }] : [];
        return [...note, ...rest];
      }
      if (notifyEnabled) {
        return [{ type: 'text', text: buildTimeoutMessage(expiredFlowState) }];
      }
      // Notification disabled — fall through to normal processing
    } else {
      // FlowGuard: validate state consistency
      const guardResult = await conversationEngine.validateFlowState(userId, flowCtx);
      if (guardResult) {
        return collectResponse(guardResult.response);
      }

      // Cancel/back detection
      if (isCancelIntent(text)) {
        await conversationEngine.clearFlow(userId);
        const menuResponse = await systemHandler.handleCommand({ command: 'menu' }, userId, user, settings);
        return [
          { type: 'text', text: '❌ Operación cancelada.' },
          ...collectResponse(menuResponse),
        ];
      }
      const lower = text.toLowerCase().trim();
      if (['volver', 'atras', 'atrás', 'back'].includes(lower) && flowCtx.step > 0) {
        const result = await conversationEngine.goBack(userId, flowCtx);
        if (result.nextContext) await conversationEngine.setFlowContext(userId, result.nextContext);
        return collectResponse(result.response);
      }

      // P0-1: an affirmation ("si/dale/ok/listo") while the flow is awaiting the
      // OPTIONAL plot ("¿en qué lote?") means "register at field level" — same as
      // tapping Confirmar. Without this, "si" reached the global confirm handler,
      // got "no hay nada pendiente", and the record was silently dropped.
      if (conversationEngine.getCurrentStepField(flowCtx) === 'plotName' && isAffirmation(text)) {
        const result = await conversationEngine.executeConfirm(userId, flowCtx);
        applySideEffects(result.response.sideEffects, phone);
        return collectResponse(result.response);
      }

      // P0-3: explicit "sin lote / no importa / a nivel campo" at the plot step →
      // save at field level instead of looping the plot question forever (which
      // silently dropped the income/expense). Same effect as tapping Confirmar.
      if (conversationEngine.getCurrentStepField(flowCtx) === 'plotName' && wantsFieldLevelSave(text)) {
        const items = await commitFinancialFlowFieldLevel(userId, flowCtx, phone);
        if (items.length > 0) return items;
      }

      // P0-3: a clearly-different NEW action or query mid-flow ("va a llover?",
      // "cómo vamos?", "vendí 10 novillos") abandons the flow and gets processed
      // normally — instead of the "estás en medio de un registro" nudge that
      // bricked clima/reportes/queries until the user typed "cancelar". A plot
      // answer ("lote A") is exempt — that's the flow's expected input.
      // Consulta read-only con el gasto/ingreso esperando confirmación (o el
      // lote opcional): se responde y el flow vuelve a preguntar. Antes se
      // guardaba solo y "¿Confirmás?" no confirmaba nada (QA sep 2026).
      {
        const origin = (flowCtx as { originFlow?: string }).originFlow ?? flowCtx.state;
        const awaitsConfirm = ['expense_flow', 'income_flow'].includes(origin)
          && (flowCtx.state === 'confirming' || conversationEngine.getCurrentStepField(flowCtx) === 'plotName');
        if (awaitsConfirm && !isPlotAnswerToFlow(flowCtx.state, text) && isReadOnlyQuery(text) && !intentClassifier.detectsFinancialIntent(text)) {
          console.log(`[INTERCEPT] consulta read-only con flow ${origin} esperando confirmación: respondo y re-pregunto`);
          await conversationEngine.clearFlow(userId);
          const rest = await processTextMessageInner(text, ctx);
          await conversationEngine.setFlowContext(userId, flowCtx);
          const reprompt = await conversationEngine.getCurrentStepPrompt(flowCtx, userId);
          return reprompt ? [...rest, ...collectResponse(reprompt)] : rest;
        }
      }

      if (!isPlotAnswerToFlow(flowCtx.state, text) && (looksLikeNewActionOrQuery(text) || isOtherItemCorrectionOrDelete(text))) {
        // P0-2: a complete expense/income parked at the plot step must NOT be lost
        // just because the user pivoted to another action/query. Commit it at
        // field level first, then process the pivot. (P1-B: also abandon for a
        // correction/delete of a DIFFERENT item so the flow doesn't eat it.)
        const committed = await parkFlowAsDraft(userId, flowCtx, phone);
        await conversationEngine.clearFlow(userId);
        if (committed.length > 0) {
          const rest = await processTextMessageInner(text, ctx);
          return [...committed, ...rest];
        }
        // fall through to normal processing below
      } else {

      // Re-enunciado del alta dentro del field_flow ("hola quiero agregar otro
      // campo que se llama X" / "Agregar campo X en Y"): es la respuesta a la
      // pregunta abierta, no una interrupción. El saludo inicial hacía que se
      // tratara como greeting → re-prompt, y el nombre nuevo se perdía (prod,
      // 6 sep 2026). El engine sabe tomar nombre + localidad en cualquier paso.
      if (flowCtx.state === 'field_flow' && extractFieldRestatement(text)) {
        console.log(`[FLOW] field_flow re-enunciado desde el pipeline: "${text.slice(0, 60)}"`);
        const result = await conversationEngine.processFlowMessage(userId, text, flowCtx);
        if (result.nextContext) {
          await conversationEngine.setFlowContext(userId, result.nextContext);
        } else {
          await conversationEngine.clearFlow(userId);
        }
        applySideEffects(result.response.sideEffects, phone);
        return collectResponse(result.response);
      }

      // Smart interruption: check if the user typed a known command mid-flow
      const interruptCmd = intentClassifier.parseCommandOnly(text);
      // During field_flow name step, suppress ONLY field_info
      // (prevents "Campo Norte" from matching field_info, but allows "mis campos" → list_fields)
      const isFlowNameStep = flowCtx.state === 'field_flow' && flowCtx.step === 0;
      // "sí / dale / confirmar" con el flow esperando la confirmación ES la
      // respuesta al flow: como comando trivial cerraba el flow y contestaba
      // "No hay nada pendiente" (CAM-16, alta de campo que nunca se creaba).
      const confirmsFlow = flowCtx.state === 'confirming' && interruptCmd?.command === 'confirm';
      const effectiveCmd = ((isFlowNameStep && interruptCmd?.command === 'field_info') || confirmsFlow) ? null : interruptCmd;
      if (effectiveCmd && SAFE_INTERRUPTION_COMMANDS.has(effectiveCmd.command)) {
        // Greetings/thanks mid-flow → just re-prompt (avoid confusing mixed response)
        if (effectiveCmd.command === 'greeting' || effectiveCmd.command === 'thanks') {
          const reprompt = await conversationEngine.getCurrentStepPrompt(flowCtx, userId);
          if (reprompt) return collectResponse(reprompt);
          return [];
        }
        // Read-only command → execute without canceling the flow, then re-prompt
        const cmdItems: BotResponseItem[] = [];
        const cmdResponse = await domainRouter.routeCommand(effectiveCmd, userId, user, settings);
        if (cmdResponse) cmdItems.push(...collectResponse(cmdResponse));
        const reprompt = await conversationEngine.getCurrentStepPrompt(flowCtx, userId);
        if (reprompt) cmdItems.push(...collectResponse(reprompt));
        return cmdItems;
      }

      // Question detection: questions mid-flow get a gentle nudge + re-prompt
      if (isLikelyQuestion(text)) {
        const reprompt = await conversationEngine.getCurrentStepPrompt(flowCtx, userId);
        const items: BotResponseItem[] = [
          { type: 'text', text: 'Estás en medio de un registro. Escribí *cancelar* si querés salir y preguntar.' },
        ];
        if (reprompt) items.push(...collectResponse(reprompt));
        return items;
      }

      // Intent-first interruption: any non-safe command OR financial intent cancels the flow
      // — UNLESS the flow is asking for a plot and the user answered with one
      // ("lote A"), in which case it's the answer, not an interruption.
      if (!isPlotAnswerToFlow(flowCtx.state, text) && (effectiveCmd || intentClassifier.detectsFinancialIntent(text))) {
        // Lo completo queda como borrador (no se guarda solo ni se pierde).
        const committed = await parkFlowAsDraft(userId, flowCtx, phone);
        await conversationEngine.clearFlow(userId);
        if (committed.length > 0) {
          const rest = await processTextMessageInner(text, ctx);
          return [...committed, ...rest];
        }
        // Fall through to normal intent processing below
      } else {
        // No intent detected → process within active flow
        const result = await conversationEngine.processFlowMessage(userId, text, flowCtx);
        if (result.nextContext) {
          await conversationEngine.setFlowContext(userId, result.nextContext);
        } else {
          await conversationEngine.clearFlow(userId);
        }
        applySideEffects(result.response.sideEffects, phone);
        return collectResponse(result.response);
      }
      } // end P0-3 else (message was not a new action/query)
    }
  }

  // --- Check pending field city assignment ---
  const pendingCity = pendingCityStore.get(phone);
  if (pendingCity) {
    if (isCancelIntent(text)) {
      pendingCityStore.clear(phone);
      return [{ type: 'text', text: '👍 Podés asignar la ubicación después.' }];
    }
    const cityResult = await handlePendingCity(text, pendingCity, userId, financialService);
    if (cityResult.clearPending) pendingCityStore.clear(phone);
    if (cityResult.escaped) {
      // Pivot: el mensaje NO era una ciudad — procesarlo de verdad además de
      // avisar (antes "gasté 200 mil en semilla" moría acá y el usuario creía
      // que se registró). El pending ya se limpió → sin recursión infinita.
      console.log(`[INTERCEPT] pending-city pivot: "${text.slice(0, 60)}" — mensaje sigue al pipeline`);
      const rest = await processTextMessageInner(text, ctx);
      return [
        ...cityResult.messages.map(msg => ({ type: 'text' as const, text: msg })),
        ...rest,
      ];
    }
    return cityResult.messages.map(msg => ({ type: 'text' as const, text: msg }));
  }

  // --- Check pending plot area assignment ---
  const plotAreaResult = await handlePendingPlotArea(text, phone, pendingPlotAreaStore, financialService, Number(userId));
  if (plotAreaResult.handled) {
    return plotAreaResult.messages.map(msg => ({ type: 'text' as const, text: msg }));
  }

  // --- Check pending stock deduction quantity ---
  // Blindado (Jul 2026): este branch era el ÚNICO pending sin escape de pivot
  // y con tres fallas juntas — se comía cualquier mensaje ("gasté 80 mil en
  // gasoil" → perdido), extraía los dígitos iniciales de una frase ajena y los
  // descontaba como litros (corrupción), y cancelaba por SUBSTRING "no"
  // ("vendí 10 NOvillos" → cancelado). Reglas nuevas:
  //   - Solo una respuesta NUMÉRICA PURA ("3", "3,5", "20 lt") descuenta.
  //   - Cancel estricto via isCancelIntent (no substrings).
  //   - Cualquier otro texto = pivot: se difiere el descuento CON aviso y el
  //     mensaje sigue al pipeline (no se pierde).
  const pendingDeduction = pendingStockDeductionStore.get(phone) as Record<string, unknown> | undefined;
  if (pendingDeduction && (pendingDeduction as any).awaitingQuantity) {
    const bareQty = text.trim().match(/^([\d]+(?:[.,]\d+)?)\s*(?:lt|l|litros?|kg|kilos?|un|unidades?)?\s*$/i);
    const qty = bareQty ? parseFloat(bareQty[1].replace(',', '.')) : NaN;
    if (!isNaN(qty) && qty > 0) {
      try {
        (pendingDeduction as any).totalQuantity = qty;
        (pendingDeduction as any).awaitingQuantity = false;
        const { StockDeductionService } = await import('../domain/stock/stock-deduction.service.js');
        const deductionService = new StockDeductionService();
        const { item } = await deductionService.applyDeduction(userId, pendingDeduction as any);
        pendingStockDeductionStore.delete(phone);
        return [{ type: 'text', text: `📤 Stock descontado: *${item.name}* → ${item.current_quantity} ${item.unit}` }];
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al descontar stock';
        pendingStockDeductionStore.delete(phone);
        return [{ type: 'text', text: `❌ ${msg}` }];
      }
    }
    if (isCancelIntent(text)) {
      pendingStockDeductionStore.delete(phone);
      return [{ type: 'text', text: '👍 OK, no se descontó del stock.' }];
    }
    // Pivot: liberar el mensaje al pipeline y avisar que el descuento quedó sin hacer.
    pendingStockDeductionStore.delete(phone);
    console.log(`[INTERCEPT] stock-deduction pivot: "${text.slice(0, 60)}" — descuento diferido, mensaje sigue al pipeline`);
    const pivotItems = await (async () => {
      const rest = await processTextMessageInner(text, ctx);
      return rest;
    })();
    return [
      { type: 'text' as const, text: `💡 Dejé sin descontar el stock de *${pendingDeduction.product ?? 'ese producto'}* — si lo usaste, decime después: _"descontá X ${pendingDeduction.unit || 'lt'} de ${pendingDeduction.product ?? '<producto>'}"_.` },
      ...pivotItems,
    ];
  }

  // --- Check pending observation (plot disambiguation) ---
  const pendingObs = pendingObsStore.get(phone);
  if (pendingObs) {
    if (isCancelIntent(text)) {
      pendingObsStore.clear(phone);
      return [{ type: 'text', text: '❌ Observacion cancelada.' }];
    }
    // Escape hatch: if the message looks like a known command, clear pending and fall through
    const obsInterruptCmd = intentClassifier.parseCommandOnly(text);
    if (obsInterruptCmd || intentClassifier.detectsFinancialIntent(text) || looksLikeNewActionOrQuery(text)) {
      pendingObsStore.clear(phone);
      // Fall through to normal processing below
    } else {
      if (/^\s*(?:general|ninguno|sin\s+lote|todo\s+el\s+campo)\s*$/i.test(text)) {
        pendingObsStore.clear(phone);
        const savedGeneral = await saveObservation(userId, {
          fieldId: null, plotId: null, text: pendingObs.text, category: pendingObs.category, source: 'text',
        });
        if (savedGeneral && savedGeneral !== SAVE_REJECTED_DUPLICATE && !(savedGeneral as any)._rejected) {
          return [{ type: 'text', text: '📝 Observación guardada como *general* (sin lote).' }];
        }
        return [{ type: 'text', text: 'No se pudo guardar la observación. Intentá de nuevo.' }];
      }
      const obsResolved = await plotDiscovery.resolveExisting(userId, text);
      if (obsResolved.plotId) {
        pendingObsStore.clear(phone);
        const saved = await saveObservation(userId, {
          fieldId: obsResolved.fieldId,
          plotId: obsResolved.plotId,
          text: pendingObs.text,
          category: pendingObs.category,
          source: 'text',
        });

        if (saved === SAVE_REJECTED_DUPLICATE) {
          return [{ type: 'text', text: 'Observacion duplicada detectada' }];
        } else if (saved && !(saved as any)._rejected) {
          let locationLabel = 'General';
          if (obsResolved.plotName && obsResolved.fieldName) {
            locationLabel = `${obsResolved.fieldName} > ${obsResolved.plotName}`;
          } else if (obsResolved.plotName) {
            locationLabel = obsResolved.plotName;
          }
          const message = formatObservationResponse({
            locationLabel,
            plotName: obsResolved.plotName,
            category: pendingObs.category as any,
            observationText: saved.observation_text,
          });
          const response: HandlerResponse = { messages: [message], suggestionKey: 'observation_logged' };
          return collectResponse(response);
        }
        return [{ type: 'text', text: 'No se pudo guardar la observacion. Intenta de nuevo.' }];
      }

      // Escalera (invariante 6): a la tercera respuesta que no es un lote, la
      // observación se guarda como general en vez de repetir la pregunta para
      // siempre (CONV-17).
      const obsAttempts = ((pendingObs as { attempts?: number }).attempts ?? 0) + 1;
      if (obsAttempts >= 3) {
        pendingObsStore.clear(phone);
        console.log(`[INTERCEPT] observación sin lote tras ${obsAttempts} intentos — se guarda como general`);
        const savedGeneral = await saveObservation(userId, {
          fieldId: null, plotId: null, text: pendingObs.text, category: pendingObs.category, source: 'text',
        });
        if (savedGeneral && savedGeneral !== SAVE_REJECTED_DUPLICATE && !(savedGeneral as any)._rejected) {
          return [{ type: 'text', text: '📝 La guardé como observación *general* (sin lote). Si era de un lote, decime "la observación era del lote X".' }];
        }
        return [{ type: 'text', text: 'No se pudo guardar la observación. Intentá de nuevo.' }];
      }
      pendingObsStore.set(phone, { ...pendingObs, attempts: obsAttempts } as typeof pendingObs);
      const userPlots = await agronomyRepository.findAllUserPlots(userId);
      return [{ type: 'text', text: `No encontré ese lote. ¿En qué lote? (o *general*)\n\n${formatPlotListGrouped(userPlots)}` }];
    }
  }

  // --- Check pending activity (plot disambiguation for agro activities) ---
  const pendingAct = pendingActStore.get(phone);
  if (pendingAct) {
    if (isCancelIntent(text)) {
      pendingActStore.clear(phone);
      // El mensaje dice QUÉ se canceló y qué quedó registrado igual, también
      // de lo que esperaba en cola: "Cancelado" a secas no decía si la venta
      // sin precio seguía guardada (FIN-35, CONV-15).
      const queue = Array.isArray(pendingAct.nextInQueue) ? pendingAct.nextInQueue : [];
      const { describeCancelled } = await import('../middleware/pending-activity-pivot.js');
      const lines: string[] = [];
      for (const p of [pendingAct, ...queue]) {
        try { lines.push(await describeCancelled(userId, p as never)); }
        catch { lines.push('Lo que te estaba preguntando: *no se guardó*.'); }
      }
      console.log(`[INTERCEPT] cancelar: ${pendingAct.command}${queue.length ? ` + ${queue.length} en cola` : ''} — se cierra todo`);
      return [{
        type: 'text',
        text: lines.length === 1
          ? `❌ Cancelado. ${lines[0]}`
          : `❌ Cancelé las ${lines.length} preguntas que tenía abiertas:\n${lines.map(l => `• ${l}`).join('\n')}`,
      }];
    }
    // Saludo o "gracias" con una pregunta abierta: se contesta y se re-pregunta,
    // sin gastar la escalera. Antes cada "hola" contaba como intento fallido y
    // terminaba escalando (y borrando) la pregunta (CONV-18).
    if (isSmallTalk(text)) {
      console.log(`[INTERCEPT] small talk con pending abierto (${pendingAct.command}) — re-pregunto sin contar intento`);
      return [{ type: 'text', text: `👋 ${pendingAct.askPrompt || '¿Me contestás lo que te pregunté?'}` }];
    }
    // Salida diferida (ronda 3, Jul 2026): "después te digo" NO es cancelar ni
    // una respuesta al slot. Antes el NON_ANSWER_RE del processor correctamente
    // no la consumía… y el bot re-preguntaba lo mismo sin registrar la
    // intención del usuario. Ahora: ack + el pending sigue vivo con TTL
    // renovado (30 min). Si expira, el dato queda sin cargar — decisión del
    // usuario, no un silencio nuestro.
    {
      const { isDeferralIntent } = await import('../utils/lexicon.js');
      if (isDeferralIntent(text) && pendingAct.command === 'set_livestock_price') {
        console.log(`[INTERCEPT] «${text.slice(0, 40)}» con la pregunta de precio abierta: queda sin precio`);
        return closePriceQuestion(userId, phone, pendingAct);
      }
      if (isDeferralIntent(text)) {
        console.log(`[INTERCEPT] deferral during pending(${pendingAct.command}): "${text.slice(0, 60)}" — pending se mantiene`);
        pendingActStore.set(phone, { ...pendingAct, timestamp: Date.now() });
        return [{ type: 'text', text: '👍 Dale, queda pendiente. Cuando lo tengas mandámelo y lo completo — o escribí *cancelar* si preferís dejarlo.' }];
      }
    }
    // "movelos al corral 2" contestando "¿A qué lote o corral muevo los N?" de
    // una lectura de caravanas: el verbo repite la pregunta. Sin esto escapaba
    // como acción nueva, el agente rearmaba las caravanas desde el historial y
    // el pending se perdía (prod 12 oct 2026). Se contesta con el destino solo.
    if (pendingAct.command === 'animal_batch_move') {
      const { extractMoveDestinationAnswer } = await import('../utils/lexicon.js');
      const dest = extractMoveDestinationAnswer(text);
      if (dest) {
        console.log(`[INTERCEPT] "${text.slice(0, 60)}" contesta pending(animal_batch_move) → destino «${dest}»`);
        return processTextMessageInner(dest, ctx);
      }
    }
    // Una asignación de productor completa ("el campo X lo trabaja Y") nunca es la respuesta a una pregunta
    // abierta: la reemplaza, avisando, y se procesa.
    {
      const { isFieldPersonAssignment } = await import('../utils/lexicon.js');
      if (isFieldPersonAssignment(text)) {
        console.log(`[INTERCEPT] asignación de productor nueva con pending(${pendingAct.command}) abierto: lo reemplaza`);
        let notes: string[];
        if (pendingAct.command === 'set_field_person') {
          const d = (pendingAct.data ?? {}) as Record<string, unknown>;
          const who = String(d.person ?? d.businessName ?? [d.firstName, d.lastName].filter(Boolean).join(' ')).trim();
          const where = String(d.fieldName ?? '').trim();
          notes = [`↩️ Dejé sin hacer lo anterior${who ? ` (anotar a *${who}*${where ? ` en *${where}*` : ''})` : where ? ` (el productor de *${where}*)` : ''}.`];
        } else {
          const { flushPendingActivityOnPivot } = await import('../middleware/pending-activity-pivot.js');
          notes = await flushPendingActivityOnPivot(userId, pendingAct, agronomyHandler);
        }
        pendingActStore.clear(phone);
        const rest = await processTextMessageInner(text, ctx);
        await carryQueueForward(ctx, pendingAct.nextInQueue ?? [], rest, `pivot desde ${pendingAct.command}`);
        return [...notes.map(t => ({ type: 'text' as const, text: t })), ...rest];
      }
    }
    const actInterruptCmd = intentClassifier.parseCommandOnly(text);
    // Guard: if the pending is for a financial action (log_income/log_expense)
    // and it's WAITING for amount/price/quantity, the user's reply WILL look
    // like a financial intent ("550 USD por tonelada"). Don't escape — let
    // the pending-action processor merge the slots. Without this guard the
    // pending gets silently cleared and the partial saves as $0.
    // Generalizado (QA agentes Ago 2026): CUALQUIER pending esperando un slot
    // numérico (count/quantity/hectares/amount/…) — no solo los financieros.
    // "las 95" contestando "¿A cuántos animales?" escapaba por
    // detectsFinancialIntent al agente, que inventaba el conteo.
    const expectsFinancialSlot = pendingAct.missing
      && pendingAct.missing.some(s => s === 'amount' || s === 'quantity' || s === 'unit_price' || s === 'unit' || s === 'count' || s === 'hectares');
    // Respuesta CORTA a cualquier pending con missing[] ("en el Tres" al
    // "¿en qué lote?"): usar el escape estricto — isReadOnlyQuery/financial
    // la ruteaba como consulta y el gasto se guardaba sin lote (barrido de
    // agentes Ago 2026). Un pivot real trae verbo o pregunta y escapa igual.
    const shortSlotAnswer = (pendingAct.missing?.length ?? 0) > 0 && text.trim().length <= 40;
    // A NEW action with its own verb or a query escapes even a financial-slot
    // pending — only a BARE answer like "800 USD" should fill the slot.
    // When waiting for a financial slot, the answer is EXPECTED to be
    // money-shaped (and may contain unit words like "por cabeza"). Use the
    // stricter escape (real verb/query only) so a bare price answer fills the
    // slot instead of escaping to the agent and corrupting the last income.
    const strictEscape = expectsFinancialSlot || shortSlotAnswer;
    // isNewActionInterrupt SIEMPRE escapa (también en modo estricto): un
    // comando de ESCRITURA parseado por regex ("llovieron 15mm en X") es un
    // pivot real — el pending de precio se lo comía y la lluvia nunca se
    // registraba (test de fuego Ago 2026). El flush del pivot preserva o
    // avisa por el pending actual.
    // Un comando trivial de solo lectura ("mis recordatorios", "mis campos",
    // "menú") nunca es la respuesta a un slot, por corto que sea: el modo
    // estricto (respuesta ≤40 chars) se lo comía como hora/lote/cantidad.
    const isReadOnlyTrivial = !!actInterruptCmd && READ_ONLY_TRIVIAL_COMMANDS.has(actInterruptCmd.command as string);
    // Cantidad + animal ("en 5 hectáreas del Sur tengo vaquillonas") es un alta
    // de hacienda, no la respuesta a un slot de UBICACIÓN: con el "¿en qué
    // lote?" de otra alta abierto se consumía como lote «5» y las 20
    // vaquillonas se perdían (QA ganadería 9 sep 2026). En un slot financiero
    // NO aplica: "500000 por cabeza" es un precio, y la heurística lo excluye
    // igual — ver looksLikeLivestockCount.
    // "tengo 7 vacas en el 5g" con "¿a cuánto fue?" abierta es un alta nueva,
    // no un precio de 7 (nov 2026).
    // Un número pegado al animal ("7 vacas en el Sur", "son 7 vacas") sin
    // señal de plata ni marca de corrección es otro grupo, con o sin verbo.
    const newHerd = pendingAct.command === 'set_livestock_price' && isNewHerdStatement(text);
    if (newHerd) console.log('[INTERCEPT] alta nueva con la pregunta de precio abierta: no se toma como precio');
    const livestockPivot = newHerd || (!expectsFinancialSlot && looksLikeLivestockCount(text));
    // "la dosis de urea que se aplicó fueron 200 kilos por hectárea" con "¿qué
    // producto?" abierta ES la respuesta: el "que se aplicó" la hacía pasar por
    // consulta y la labor quedaba sin cerrar (prod 9 dic 2026).
    const answersLabor = answersLaborQuestion(pendingAct, text);
    if (answersLabor) console.log(`[INTERCEPT] respuesta a la pregunta de la labor (${pendingAct.command}): "${text.slice(0, 50)}" trae el dato que falta, no es una consulta`);
    const escapePending = !answersLabor && ((strictEscape ? (hasActionVerbOrQuery(text) || livestockPivot) : looksLikeNewActionOrQuery(text))
      || isOtherItemCorrectionOrDelete(text)
      || isNewActionInterrupt(actInterruptCmd)
      || isReadOnlyTrivial
      || (!strictEscape && intentClassifier.detectsFinancialIntent(text)));
    if (escapePending) {
      // Una consulta read-only NO mata un pending recuperable (con missing[]):
      // se responde la consulta y se vuelve a preguntar el slot — paridad con
      // los taps de botones, que nunca tocaban el pending. Sin esto, "cuánta
      // hacienda tengo" en medio del "¿a cuánto fue la compra?" borraba el
      // pending de precio y la respuesta posterior iba al agente a ciegas.
      if ((isReadOnlyQuery(text) || isReadOnlyTrivial) && pendingAct.missing && pendingAct.missing.length > 0) {
        console.log(`[INTERCEPT] read-only query during pending(${pendingAct.command}) — answering + keeping pending`);
        pendingActStore.clear(phone);
        const rest = await processTextMessageInner(text, ctx);
        // Restaurar solo si la consulta no instaló un pending nuevo.
        if (!pendingActStore.get(phone)) {
          pendingActStore.set(phone, { ...pendingAct, timestamp: Date.now() });
          if (pendingAct.askPrompt) rest.push({ type: 'text', text: pendingAct.askPrompt });
        }
        return rest;
      }
      // P0: don't silently drop the pending activity on pivot — save field-level
      // where possible, else tell the user it's deferred. Then process the pivot.
      // Si el mensaje nuevo RE-ENUNCIA la misma actividad ("Sembré soja en el
      // campo 2" con la siembra de soja sin lote), la reemplaza: avisar "dejé
      // pendiente la siembra" y volver a preguntar el lote en la misma
      // respuesta confundía (prod 12 oct 2026).
      const { mentionsRegistrationOf } = await import('../utils/lexicon.js');
      const pendingCrop = (pendingAct.data as Record<string, unknown> | undefined)?.crop;
      const textCrop = extractCropFromText(text);
      const restated = mentionsRegistrationOf(pendingAct.command, text)
        && !(typeof pendingCrop === 'string' && textCrop && extractCropFromText(pendingCrop) !== textCrop);
      let pivotNotes: string[] = [];
      if (restated) {
        console.log(`[INTERCEPT] pivot re-enuncia ${pendingAct.command}: el mensaje nuevo reemplaza el pending (sin aviso)`);
      } else {
        const { flushPendingActivityOnPivot } = await import('../middleware/pending-activity-pivot.js');
        pivotNotes = await flushPendingActivityOnPivot(userId, pendingAct, agronomyHandler);
      }
      pendingActStore.clear(phone);
      const queued = pendingAct.nextInQueue ?? [];
      if (restated) {
        // El agente recibe lo que ya se sabía de la actividad (campo, cultivo…):
        // borrado el pending, "Todos los lotes coseché" le llegaba sin el campo
        // 2 y cosechó los lotes de los 3 campos (prod 13 oct 2026). Mismo
        // mecanismo que el rescate: tag inline (el validador acepta lo que
        // aportamos) + hint.
        const known = Object.fromEntries(
          Object.entries(pendingAct.data ?? {}).filter(([k, v]) => v != null && v !== '' && !k.startsWith('_') && !['command', 'originalText', 'allPlots'].includes(k)),
        );
        const contextTag = `[contexto: venía registrando ${pendingAct.command} con ${JSON.stringify(known)}; faltaba ${(pendingAct.missing ?? []).join(', ')}]`;
        pendingEscalationHints.set(phone,
          `CONTEXTO DE LA ACTIVIDAD EN CURSO: el usuario estaba registrando ${pendingAct.command} y el bot le preguntó ${(pendingAct.missing ?? []).join(', ')}. ` +
          `Este mensaje la re-enuncia: usá los datos del tag [contexto] que el mensaje no contradiga (si nombra otro campo/lote/cultivo, gana el mensaje).`);
        // Sin nada sabido no hay contexto que pasar: el mensaje va solo. Con el
        // tag vacío ("venía registrando harvest_crop con {}; faltaba plot") el
        // modelo preguntaba el lote por texto en vez de llamar la tool, y el
        // formulario no salía (prod 29 nov 2026, "Cosechamos").
        const hasContext = Object.keys(known).length > 0;
        if (!hasContext) pendingEscalationHints.delete(phone);
        console.log(`[INTERCEPT] pivot re-enuncia ${pendingAct.command}: ${hasContext ? `va al agente con el contexto ${JSON.stringify(known).slice(0, 120)}` : 'sin contexto que pasar, va el mensaje solo'}`);
        const ranBefore = currentTurn()?.commands.length ?? null;
        let rest = await processTextMessageInner(hasContext ? `${text} ${contextTag}` : text, ctx);
        pendingEscalationHints.delete(phone); // si el turno no llegó al agente, que no quede para el próximo
        // Red del servidor (invariante 5): si el agente contestó con texto suelto
        // —no corrió ningún comando ni quedó pregunta abierta— esa pregunta es
        // huérfana. Vuelve a preguntar el handler de la actividad, que deja su
        // pending y ofrece el formulario.
        const ranNothing = ranBefore !== null && (currentTurn()?.commands.length ?? 0) === ranBefore;
        if (ranNothing && !pendingActStore.get(phone) && rest.every(i => i.type === 'text')) {
          const again = await domainRouter.routeCommand(
            { ...(pendingAct.data ?? {}), command: pendingAct.command, originalText: text } as ParsedCommand, userId, user, settings);
          if (again?.sideEffects?.setPendingActivity && !again.sideEffects.startFlow) {
            console.log(`[INTERCEPT] pivot re-enuncia ${pendingAct.command}: el agente contestó con texto suelto — pregunta el handler`);
            applySideEffects(again.sideEffects, phone);
            rest = collectResponse(again);
            await appendFormOffer(rest, again, ctx);
          }
        }
        await carryQueueForward(ctx, queued, rest, `pivot desde ${pendingAct.command}`);
        return rest;
      }
      if (pivotNotes.length > 0 || queued.length > 0) {
        const rest = await processTextMessageInner(text, ctx);
        await carryQueueForward(ctx, queued, rest, `pivot desde ${pendingAct.command}`);
        return [...pivotNotes.map(t => ({ type: 'text' as const, text: t })), ...rest];
      }
      // Fall through to normal processing
    } else if (pendingAct.missing && pendingAct.missing.length > 0) {
      // C3 fix: a QUANTITY correction ("no, perdón, eran 8") during a livestock
      // price-pending must correct the movement count — NOT be parsed as a
      // price. Without this it fell into the slot-merge below, found no valid
      // unit_price in "eran 8", and silently re-asked the price, leaving the
      // inventory at the wrong (uncorrected) count.
      const lvMovementId = (pendingAct.data as Record<string, unknown> | undefined)?.movementId;
      if (pendingAct.command === 'set_livestock_price' && lvMovementId) {
        const { rows: mvRows } = await pool.query(
          `SELECT m.count, g.category::text AS category FROM livestock_movements m
             LEFT JOIN livestock_groups g ON g.id = COALESCE(m.dest_group_id, m.source_group_id)
            WHERE m.id = $1 AND m.user_id = $2`,
          [lvMovementId, userId],
        );
        // Qué es este mensaje para la pregunta de precio lo decide UNA regla
        // (price-question.ts), no condiciones sueltas acá.
        const { classifyPriceAnswer } = await import('../domain/livestock/price-question.js');
        const answer = classifyPriceAnswer(text, mvRows[0] as { count: number; category: string | null } | undefined);
        console.log(`[INTERCEPT] pregunta de precio de hacienda: "${text.slice(0, 30)}" → ${answer.kind}`);
        if (answer.kind === 'other_category') {
          // No es la respuesta a esta pregunta: se procesa aparte y la pregunta sigue abierta.
          pendingActStore.clear(phone);
          const rest = await processTextMessageInner(text, ctx);
          if (!pendingActStore.get(phone)) {
            pendingActStore.set(phone, { ...pendingAct, timestamp: Date.now() });
            if (pendingAct.askPrompt) rest.push({ type: 'text', text: pendingAct.askPrompt });
          }
          return rest;
        }
        const newCount = answer.kind === 'count_correction' ? answer.count : null;
        if (newCount != null) {
          const corr = await new LivestockRepository().correctUnpricedMovementCount(userId, String(lvMovementId), newCount);
          if (corr && typeof corr === 'object' && 'insufficient' in corr) {
            console.log(`[INTERCEPT] livestock count correction rechazada: ${newCount} > ${corr.insufficient} disponibles (movement=${lvMovementId})`);
            const ask = pendingAct.askPrompt || '💰 ¿A cuánto fue? (precio por cabeza)';
            return [{ type: 'text', text: `⚠️ No puedo dejar la venta en ${newCount}: el grupo tenía ${corr.insufficient}. No cambié nada.

${ask}` }];
          }
          if (corr && corr !== 'not_found' && corr !== 'already_priced') {
            console.log(`[INTERCEPT] livestock count correction during price-pending: movement=${lvMovementId} ${corr.oldCount}→${corr.newCount} (${corr.category})`);
            const verb = corr.movementType === 'entrada' ? 'compra' : 'venta';
            // La pregunta nombra la cantidad: se rearma con la nueva y queda así en el pending.
            const mode = (pendingAct.data as Record<string, unknown> | undefined)?.price_mode;
            const ask = corr.movementType === 'entrada' && !(pendingAct.missing ?? []).includes('quantity')
              ? priceQuestion({ count: corr.newCount, category: corr.category, priceAsk: mode === 'kg' || mode === 'total' ? mode : 'head' })
              : (pendingAct.askPrompt || '💰 ¿A cuánto fue? (precio por cabeza)');
            pendingActStore.set(phone, { ...pendingAct, askPrompt: ask, timestamp: Date.now() });
            const msg = `✏️ Corregí la ${verb}: *${corr.oldCount} → ${headsLabel(corr.newCount, corr.category)}*.\n\n${ask}`;
            // Keep the price-pending intact (still need the price for the new
            // count). Observability via the [INTERCEPT] log above; the response
            // is returned to the user so this is not a silent mute.
            return [{ type: 'text', text: msg }];
          }
        }
      }
      // Unified multi-slot completion: run the SlotExtractor against the new
      // message and merge any newly-extracted slots into pending.data. If all
      // required slots are filled → re-execute. Otherwise → ask for what's
      // still missing. Works for log_fertilization, log_spraying, log_income,
      // log_expense, sow_crop, etc. — wherever the handler set `missing`.
      const severalPlots = await answerPendingWithSeveralPlots(text, ctx, pendingAct);
      if (severalPlots) return severalPlots;
      const { processPendingAction } = await import('../middleware/pending-action-processor.js');
      let result;
      try {
        result = processPendingAction(text, pendingAct);
      } catch (err) {
        console.error('[pending-processor] threw:', (err as Error).message);
        pendingActStore.clear(phone);
        return [{ type: 'text', text: 'No pude interpretar tu respuesta. Probá de nuevo o escribí *cancelar*.' }];
      }
      // Monto pelado sobre VARIAS unidades ("80 lucas" para 10 bolsas): puede ser
      // el total o el precio de cada una. No se adivina: los dos botones contestan
      // la misma pregunta con la lectura escrita sin ambigüedad.
      const scopeAsk = ambiguousAmountQuestion(text, pendingAct, result.extracted as Record<string, unknown>);
      if (scopeAsk) {
        console.log(`[INTERCEPT] pending ${pendingAct.command}: monto sin decir si es total o por unidad — se pregunta`);
        pendingActStore.set(phone, { ...pendingAct, timestamp: Date.now() });
        return [scopeAsk];
      }
      // "¿En qué lote?" contestado con un CAMPO o con algo que no existe: se
      // resuelve antes de re-rutear, sin soltar la pregunta ni la cola.
      if (result.next === null && pendingAct.missing?.includes('plot')
          && !PLOT_OPTIONAL_COMMANDS.has(pendingAct.command)) {
        const reask = await checkPlotAnswer(userId, phone, pendingAct, result.finalData as Record<string, unknown>);
        if (reask === 'escalate') return escalatePendingToAgent(text, ctx, pendingAct);
        if (reask) return [{ type: 'text', text: reask }];
      }
      // Un campo o un lote no es un cultivo: "tres bonetes" se registraba como
      // siembra del cultivo «Tres bonetes».
      if (result.next === null && pendingAct.missing?.includes('crop')) {
        const crop = (result.finalData as Record<string, unknown>).crop;
        const { isOwnPlaceName } = await import('../middleware/pending-plot-answer.js');
        if (typeof crop === 'string' && await isOwnPlaceName(Number(userId), crop)) {
          const attempts = (pendingAct.attempts ?? 0) + 1;
          console.log(`[INTERCEPT] «${crop}» es un campo/lote, no un cultivo (${pendingAct.command}) attempts=${attempts}`);
          if (attempts >= 3) return escalatePendingToAgent(text, ctx, pendingAct);
          pendingActStore.set(phone, { ...pendingAct, attempts, timestamp: Date.now() });
          return [{ type: 'text', text: `🤔 «${crop}» es uno de tus campos o lotes. ¿Qué *cultivo*? (ej: soja, maíz, trigo)` }];
        }
      }
      // Avanzó (dijo el producto o la dosis) y solo falta el LUGAR: vuelve a
      // preguntar el handler, que confirma lo anotado y manda los lotes para
      // tocar. Antes salía un "Me falta el lote. ¿Me lo decís?" pelado.
      if (result.next) {
        const got = result.extracted as Record<string, unknown>;
        const progressed = got.product != null || got.crop != null || (got.quantity != null && got.unit != null);
        const onlyPlace = result.stillMissing.length > 0 && result.stillMissing.every(s => s === 'plot' || s === 'field');
        if (progressed && onlyPlace && MULTI_PLOT_COMMANDS.has(pendingAct.command)) {
          console.log(`[INTERCEPT] pending ${pendingAct.command}: avanzó (${Object.keys(got).join(', ')}) y falta el lugar — pregunta el handler`);
          result = { ...result, next: null };
        }
      }
      if (result.next === null) {
        // All required slots filled → re-route the command. Use the
        // processor's finalData (already merged + overwrites applied like
        // currency) rather than re-merging from the stale pending.data.
        pendingActStore.clear(phone);
        const merged = { ...result.finalData } as ParsedCommand;
        // El usuario eligió contestar por chat: lo que falte se le sigue
        // preguntando por chat, sin mandarle otro formulario.
        (merged as Record<string, unknown>).__answeredByChat = true;
        delete (merged as Record<string, unknown>)._needs;
        // Carry the pending's command into merged so routeCommand can dispatch.
        // Partial intents (income_partial / expense_partial) never put a
        // `command` in `data` — it lives only on the pending itself. Without
        // this, every multi-turn financial completion routed to undefined →
        // "No pude completar el registro" + silent data drop.
        if (!(merged as Record<string, unknown>).command) {
          (merged as Record<string, unknown>).command = pendingAct.command;
        }
        // El texto de ESTA respuesta, para handlers que interpretan su forma
        // ("a 2800 el kilo" es precio por kg, no por cabeza — HAC-2).
        (merged as Record<string, unknown>)._answerText = text;
        // P0: a financial pending with queued siblings re-routes in bulkMode so
        // income/expense SAVE at field-level instead of asking "¿en qué lote?".
        // That plot-ask spawned a parallel pending that desynced the serial queue
        // and lost BOTH sales. Field-level + the post-loop bulk-plot prompt is the
        // designed multi-item UX.
        const mergedCommand = (merged as Record<string, unknown>).command;
        const queueBulk = (mergedCommand === 'log_income' || mergedCommand === 'log_expense')
          && ((Array.isArray(pendingAct.nextInQueue) && pendingAct.nextInQueue.length > 0)
              || (pendingAct.data as Record<string, unknown>)?._fromQueue === true);
        const routed = await domainRouter.routeCommand(merged, userId, user, settings, queueBulk);
        const cmdResult = routed ?? { messages: ['No pude completar el registro. Probá de nuevo.'] };

        // El registro FALLÓ (❌) y el handler no dejó otra pregunta: antes se
        // pasaba al siguiente de la cola y este se perdía en silencio.
        const fx = cmdResult.sideEffects as Record<string, unknown> | undefined;
        if (String(cmdResult.messages?.[0] ?? '').startsWith('❌') && !fx?.setPendingActivity && !fx?.startFlow
            && !('interactive' in cmdResult && cmdResult.interactive)) {
          const attempts = (pendingAct.attempts ?? 0) + 1;
          console.log(`[INTERCEPT] pending fallido: ${pendingAct.command} attempts=${attempts} — se conserva la pregunta`);
          if (attempts >= 2) return escalatePendingToAgent(text, ctx, pendingAct);
          pendingActStore.set(phone, { ...pendingAct, attempts, timestamp: Date.now() });
          return [
            ...collectResponse(cmdResult),
            { type: 'text', text: `${pendingAct.askPrompt ?? 'Decime el dato que falta.'}\n\n_O escribí *cancelar*._` },
          ];
        }

        // ─── ESCALERA DE ESCALAMIENTO: no-progreso tras re-ruteo (Jul 2026) ───
        // El handler consumió la respuesta pero re-pidió slots del MISMO comando
        // (ej: contestó "5b" y el lote 5b no existe). Tres defectos corregidos:
        // (a) DESENVENENAR: el handler re-setea el pending con el valor NO
        //     resuelto todavía en data (plot="otro lote") → el cálculo de slots
        //     vacíos lo veía "lleno" y ni una respuesta VÁLIDA posterior podía
        //     llenarlo — loop infinito visto en prod ("Me falta el lote" x3);
        // (b) RAZÓN: el re-ask no decía POR QUÉ la respuesta anterior no sirvió;
        // (c) INTENTOS: attempts viaja en el pending → loop-breaker corta en 2
        //     y escala al agente con contexto (nivel 3).
        let rejectionNote: string | null = null;
        {
          const reSet = (cmdResult.sideEffects as Record<string, any> | undefined)?.setPendingActivity;
          if (reSet && reSet.command === pendingAct.command && Array.isArray(reSet.missing) && reSet.missing.length > 0) {
            const { slotToCmdKeys, SLOT_LABEL } = await import('../middleware/pending-action-processor.js');
            const rejectedSlot = reSet.missing.find((s: string) =>
              slotToCmdKeys(s as never).some((k) => (merged as Record<string, unknown>)[k] != null));
            if (rejectedSlot) {
              const attemptedValue = String(
                slotToCmdKeys(rejectedSlot as never)
                  .map((k) => (merged as Record<string, unknown>)[k])
                  .find((v) => v != null) ?? '',
              );
              // (a) limpiar los valores no resueltos del pending re-seteado
              for (const s of reSet.missing) {
                for (const k of slotToCmdKeys(s as never)) delete (reSet.data as Record<string, unknown>)[k];
              }
              reSet.attempts = (pendingAct.attempts ?? 0) + 1;
              reSet.lastRejected = { slot: rejectedSlot, value: attemptedValue };
              console.log(`[INTERCEPT] pending no-progress: ${pendingAct.command} slot=${rejectedSlot} value="${attemptedValue.slice(0, 40)}" attempts=${reSet.attempts}`);
              // Nivel 3: al 2do fallo NUNCA repetir la pregunta — escalar al agente.
              if (reSet.attempts >= 2) {
                return escalatePendingToAgent(text, ctx, { ...pendingAct, lastRejected: reSet.lastRejected });
              }
              // (b) Nivel 1: la razón antecede al re-ask del handler
              const label = (SLOT_LABEL as Record<string, string>)[rejectedSlot] ?? rejectedSlot;
              const lookupSlots = new Set(['plot', 'field', 'crop', 'product']);
              rejectionNote = lookupSlots.has(rejectedSlot)
                ? `🤔 No encontré ${label} «${attemptedValue}».`
                : `🤔 No pude usar «${attemptedValue}» como ${label}.`;
              if (rejectedSlot === 'plot') {
                rejectionNote += ` Si es un lote nuevo, decime *"crear lote ${attemptedValue}"* y lo cargamos.`;
              } else if (rejectedSlot === 'field') {
                rejectionNote += ` Si es un campo nuevo, decime *"agregar campo ${attemptedValue}"*.`;
              }
            }
          }
        }

        const { advanceQueueAfterCompletion } = await import('../middleware/pending-queue-advancer.js');
        const advanced = advanceQueueAfterCompletion(pendingActStore, phone, pendingAct, cmdResult);
        // Forward ALL sideEffects from the re-routed command (incl. setPending
        // confirmation, setPendingCampaignClose — telegram had campaign close
        // here and test-bot didn't; unified now).
        applySideEffects(cmdResult.sideEffects, phone);
        const items = collectResponse(cmdResult);
        // El re-ruteo puede abrir un flow ("¿En qué lote lo registramos?"): sin
        // arrancarlo acá la pregunta quedaba huérfana y la venta se perdía (CONV-7).
        if (cmdResult.sideEffects?.startFlow) {
          const { state, data } = cmdResult.sideEffects.startFlow;
          const flowResult = await conversationEngine.startFlow(userId, state, data);
          if (flowResult.nextContext) await conversationEngine.setFlowContext(userId, flowResult.nextContext);
          items.push(...collectResponse(flowResult.response));
        }
        if (rejectionNote) items.unshift({ type: 'text', text: rejectionNote });
        if (advanced.askPrompt) items.push({ type: 'text', text: advanced.askPrompt });
        return items;
      }
      // Still missing slots → update pending state, re-ask. Loop-breaker: si ya
      // re-preguntamos 2 veces sin progreso (la respuesta no llenó nada), la
      // tercera NO es la misma pregunta — escala al agente con contexto.
      if ((result.next.attempts ?? 0) >= 2) {
        return escalatePendingToAgent(text, ctx, pendingAct);
      }
      pendingActStore.set(phone, result.next);
      return [{ type: 'text', text: result.next.askPrompt || 'Me falta algún dato. ¿Me lo pasás?' }];
    } else if (pendingAct.data._needs === 'crop') {
      const crop = extractCropFromText(text);
      if (crop) {
        pendingActStore.clear(phone);
        const merged = { ...pendingAct.data, crop } as unknown as ParsedCommand;
        delete (merged as Record<string, unknown>)._needs;
        if (!(merged as Record<string, unknown>).command) {
          (merged as Record<string, unknown>).command = pendingAct.command;
        }
        const result = await agronomyHandler.handleCommand(merged, userId, user, settings);
        applySideEffects(result.sideEffects, phone);
        return collectResponse(result);
      }
      return [{ type: 'text', text: `No reconocí ese cultivo. ¿Qué cultivo? (ej: soja, maíz, trigo, girasol)` }];
    } else {
      const actResolved = await plotDiscovery.resolveExisting(userId, text);
      if (actResolved.plotId) {
        pendingActStore.clear(phone);
        const result = await agronomyHandler.savePendingActivity(
          userId, pendingAct, actResolved.plotId,
          actResolved.fieldId, actResolved.plotName, actResolved.fieldName,
        );
        applySideEffects(result.sideEffects, phone);
        return collectResponse(result);
      }
      const userPlots = await agronomyRepository.findAllUserPlots(userId);
      return [{ type: 'text', text: `No encontré ese lote. ¿En qué lote?\n\n${formatPlotListGrouped(userPlots)}` }];
    }
  }

  // --- Check pending confirmation ---
  const pending = pendingStore.get(phone);
  // La tarjeta es "lo que el bot acaba de preguntar" solo si se mostró en el
  // turno anterior: recién ahí un texto suelto se lee como respuesta a ella.
  const cardAwaiting = pendingStore.isAwaitingReply(phone);

  // --- Pending correction intercept (category / amount mid-confirmation) ---
  // Before sending to the classifier: if there's a pending gasto/ingreso and
  // the user's text is a category or amount correction ("no, era en sueldos"
  // / "no, eran 75 mil"), patch the pending in-place and re-render the
  // confirmation. Without this the message falls through to the agent which
  // is sometimes inconsistent (CR02: it asked for a plot instead of fixing
  // the category).
  if (pending && cardAwaiting && (pending.type === 'expense' || pending.type === 'income')) {
    const { tryApplyPendingCorrection } = await import('../middleware/pending-correction-interceptor.js');
    const corr = tryApplyPendingCorrection(text, pending as any);
    if (corr.applied) {
      const resolved = await resolvePendingCorrection(corr, pending as unknown as Record<string, unknown>, userId);
      if (resolved.reject) {
        return [{ type: 'text', text: resolved.reject }, ...collectResponse((await import('../domain/financial/financial.handler.js')).renderPendingCard(pending as any))];
      }
      pendingStore.update(phone, corr.updatedPending as any);
      conversationLogger.log(userId, phone, text, corr.body!, 'command', 'correction_applied', null, null, false, Date.now() - startTime, true, 1.0, null, null, ctx.channel).catch(() => {});
      return [
        { type: 'interactive', interactive: { type: 'buttons', body: corr.body!, buttons: corr.buttons! } } as BotResponseItem,
      ];
    }
  }

  // Una CONSULTA read-only con la tarjeta "¿Confirmo?" abierta se responde y
  // la tarjeta se vuelve a mostrar: el registro sigue esperando su
  // confirmación. Antes se auto-guardaba ("Guardé el gasto antes de seguir") y
  // la pregunta no confirmaba nada (QA siembra/cosecha 9 sep 2026). Un WRITE
  // nuevo sigue guardando el anterior con aviso — perderlo sería peor.
  if (pending && cardAwaiting && isCompletePending(pending as any) && !intentClassifier.detectsFinancialIntent(text)) {
    const trivialCmd = intentClassifier.parseCommandOnly(text);
    // "ok" / "listo" con la tarjeta abierta: se vuelve a mostrar para que la
    // confirme con el botón. Antes contestaba "👍" sin guardar nada y el usuario
    // creía que había quedado registrado (FIN-32).
    if (trivialCmd?.command === 'ack') {
      console.log(`[INTERCEPT] acuse "${text.slice(0, 20)}" con tarjeta ${(pending as any).type} abierta — re-muestro la tarjeta`);
      const { renderPendingCard } = await import('../domain/financial/financial.handler.js');
      return collectResponse(renderPendingCard(pending as any));
    }
    // Un comentario libre ("era para la sembradora") es el DETALLE de lo que se
    // está confirmando: se agrega y la tarjeta se re-muestra. Antes el gasto se
    // guardaba solo y el comentario se perdía (FIN-36).
    // Borde por lookahead: \b no ve borde después de "é"/"á" ("qué observaciones").
    const looksLikeAsk = /\?|^\s*¿|^\s*(?:qu[eé]|cu[aá]nt\w*|c[oó]mo|d[oó]nde|cu[aá]ndo|cu[aá]l\w*|qui[eé]n|mostr\w*|ver|list\w*|dame|pasame|decime|va\s+a|hay|anot\w*|registr\w*|cargu?\w*)(?=\s|$)/i.test(text);
    if (!trivialCmd && !looksLikeAsk && !looksLikeNewActionOrQuery(text) && !isReadOnlyQuery(text) && !isSmallTalk(text)
        && text.trim().split(/\s+/).length >= 2 && text.trim().length <= 120 && !/\d/.test(text)) {
      const d = ((pending as any).data ?? {}) as Record<string, unknown>;
      const prevDesc = String(d.description ?? '').trim();
      const updated = { ...(pending as any), data: { ...d, description: prevDesc ? `${prevDesc} — ${text.trim()}` : text.trim() } };
      pendingStore.update(phone, updated);
      console.log(`[INTERCEPT] comentario con tarjeta ${(pending as any).type} abierta → detalle: "${text.slice(0, 40)}"`);
      const { renderPendingCard } = await import('../domain/financial/financial.handler.js');
      return [{ type: 'text', text: '📝 Lo agregué como detalle.' }, ...collectResponse(renderPendingCard(updated))];
    }
    // Una consulta se responde y la tarjeta sigue esperando, sin volver a
    // mostrarse (nov 2026): no se guarda ni se pierde, y sus botones siguen
    // sirviendo porque cada tarjeta tiene su id.
    if (isReadOnlyQuery(text) || (!!trivialCmd && READ_ONLY_TRIVIAL_COMMANDS.has(trivialCmd.command as string))) {
      console.log(`[INTERCEPT] consulta con confirmación pendiente (${(pending as any).type}): respondo; la tarjeta sigue esperando`);
    }
  }

  // P0: a COMPLETE pending gasto/ingreso (auto-resolved plot → awaiting confirm)
  // must not be lost when the user pivots to a different-domain ACTION without
  // confirming. Auto-commit it first, then process the pivot. (A pivot to a NEW
  // financial action is left to the replaced-pending path, which keeps the
  // "guardé el anterior y registro el nuevo" UX.)
  // Ninguna acción nueva confirma lo anterior (nov 2026): antes un registro de
  // otro dominio con la tarjeta abierta la guardaba sola ("Guardé el gasto antes
  // de seguir"). Ahora la tarjeta queda esperando su confirmación y el mensaje
  // nuevo se procesa aparte.
  if (pending && isCompletePending(pending as any)
      && ((looksLikeNewActionOrQuery(text) && !intentClassifier.detectsFinancialIntent(text))
          || isOtherItemCorrectionOrDelete(text))) {
    console.log(`[INTERCEPT] acción nueva con tarjeta ${(pending as any).type} abierta: NO se guarda sola, sigue esperando confirmación`);
  }

  const lowConfidenceThreshold = (await getSettingNumber('CONFIDENCE_LOW_CONFIRM')) ?? 0.70;
  const unknownFallbackThreshold = (await getSettingNumber('CONFIDENCE_UNKNOWN_FALLBACK')) ?? 0.50;

  // Follow-up enrichment: detecta referencias a la conversación anterior y trae
  // memoria (plot/field/activity/time). El resultado se inyecta más abajo en el
  // command data — antes SOLO whatsapp lo hacía; unificado para los 3 canales.
  const enriched = await enrichWithContext(text, userId);

  // Classify intent. El hint de escalamiento (nivel 3 de la escalera) tiene
  // prioridad: lleva el pending completo + instrucción de rescate al agente.
  const escalationHint = pendingEscalationHints.get(phone) ?? null;
  if (escalationHint) pendingEscalationHints.delete(phone);
  const lockActive = await isConversationLockActive(phone);
  // Cuando hay una tarjeta de confirmación pendiente (confirm card de un gasto/ingreso),
  // el lock cede para que "confirmar"/"cancelar" lleguen a su handler determinístico
  // (paridad con "pendings activos ganan"). Sin esto, el "sí" iba al agente y la
  // transacción confirmada-por-texto quedaba sin procesar.
  if (lockActive && pending) {
    console.log(`[CONV-LOCK] yield (pending tx activa) phone=${phone} pendingType=${(pending as any).type}`);
  }
  // Un número pelado sin ninguna pregunta abierta no es un registro: "120" se
  // cargaba como 120 mm de lluvia (orphan-question.ts). Sin llamar al modelo.
  // Tampoco vale como respuesta a una pregunta ESCRITA por el modelo (lock
  // conversacional): esa pregunta no dejó nada abierto que el número complete.
  if (isBareNumber(text) && !escalationHint && !pending && !pendingActStore.get(phone)) {
    const reply = `🤔 *${text.trim()}*… ¿de qué? No tengo ninguna pregunta abierta. Contame qué querés registrar: _"llovieron ${text.trim()} mm"_, _"gasté ${text.trim()} mil en gasoil"_.`;
    console.log(`[INTERCEPT] número suelto sin pregunta abierta: "${text.trim()}" — no se registra nada`);
    conversationLogger.log(userId, phone, text, reply, 'unknown', 'bare_number', null, null, false, Date.now() - startTime, true, null, null, null, ctx.channel).catch(() => {});
    return [unknownFallbackItem(text, reply)];
  }
  let parseResult: ParseResult = await intentClassifier.classify(text, userId, settings, {
    pendingHint: escalationHint ?? pendingActStore.get(phone)?.askPrompt ?? null,
    clarificationHint: (lockActive && !pending) ? CLARIFICATION_HINT : null,
  });
  // El modelo contestó con una pregunta escrita a un registro reconocible: la
  // pregunta la hace el handler de ese dominio (pending + formulario), nunca
  // un texto suelto (invariante 5, orphan-question.ts).
  if ((parseResult as any)._conversationalResponse && !escalationHint && !pendingActStore.get(phone) && !pending) {
    const recovered = recoverRegistration(text, String((parseResult as any)._conversationalResponse));
    if (recovered) {
      console.log(`[INTERCEPT] pregunta suelta del agente a un registro (${recovered.name}) → la hace el sistema: "${text.slice(0, 50)}"`);
      parseResult = { ...parseResult, intent: recovered.intent, _conversationalResponse: undefined } as unknown as ParseResult;
    }
  }
  // Una corrección de cantidad de hacienda ("me equivoqué, las vaquillonas eran
  // 45") es UNA acción: corregir. El modelo a veces la arma como "saco 50 y
  // cargo 45": la baja corría y el grupo quedaba en cero (prod 7 dic 2026).
  // Queda solo la corrección, con la categoría que entendió el modelo.
  {
    const headFix = extractHeadCountCorrection(text);
    const all = ((parseResult as any)._compoundResults as ParseResult[] | undefined) ?? [parseResult];
    const cmds = all.map(r => (r.intent.type === 'command' ? (r.intent.data as unknown as Record<string, unknown>) : null))
      .filter((c): c is Record<string, unknown> => !!c && typeof c.category === 'string' && /livestock/.test(String(c.command)));
    const base = cmds.find(c => c.command === 'add_livestock') ?? cmds[0];
    if (headFix != null && base && (all.length > 1 || base.command !== 'add_livestock')) {
      console.log(`[INTERCEPT] corrección de cantidad con ${all.length} acción(es) del agente (${cmds.map(c => c.command).join(', ')}) → una sola: corregir ${String(base.category)} a ${headFix}`);
      parseResult = {
        ...all[0],
        intent: { type: 'command', data: { command: 'add_livestock', category: base.category, count: headFix, plotName: base.plotName ?? null, corralName: base.corralName ?? null } },
        _compoundResults: undefined,
      } as unknown as ParseResult;
    }
  }
  // Una dosis dicha después de la labor la COMPLETA ("la dosis fueron 200
  // kilos por hectárea" tras una fertilización sin dosis). No depende de qué
  // herramienta eligió el modelo (activity-continuation.ts).
  if (!pending && !pendingActStore.get(phone)) {
    const doseFix = await activityContinuation(userId, text);
    if (doseFix) {
      parseResult = { ...parseResult, intent: { type: 'command', data: doseFix }, _compoundResults: undefined, _conversationalResponse: undefined } as unknown as ParseResult;
    }
  }
  const { intent: rawIntent, aiUsed, confidence } = parseResult;
  const agentMode = (parseResult as any)._agentMode as string | undefined;
  const toolCallsData = (parseResult as any)._toolCalls as object[] | undefined;

  // Handle conversational response from Agent. El agente respondió una aclaración
  // sin ejecutar acción → entrar/bump el lock conversacional (modo pegajoso). Al
  // tope de turnos, libera y ofrece el menú para no atrapar al usuario.
  if ((parseResult as any)._conversationalResponse) {
    let convResponse = (parseResult as any)._conversationalResponse as string;
    const { released } = await bumpConversationLock(phone);
    if (released) convResponse += `\n\n${LOCK_RELEASED_SUFFIX}`;
    conversationLogger.log(userId, phone, text, convResponse, 'conversational', null, null, null, true, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    const convItems: BotResponseItem[] = [{ type: 'text', text: convResponse }];
    // Salida "no entendí" (agente vacío, confirmación falsa) o lock agotado:
    // nunca texto pelado que pide "escribí menú" — botones de derivación.
    // Ídem cuando el modelo PREGUNTA a un fragmento sin contexto ("norte"): los
    // botones dan por dónde seguir; la pregunta sola no deja nada abierto.
    const looseQuestion = /\?/.test(convResponse) && isContextFreeFragment(text);
    if ((parseResult as any)._fallbackUnknown || released || looseQuestion) convItems.push(unknownFallbackItem(text));
    return convItems;
  }

  // Llegamos acá → el turno NO fue conversacional: hubo una acción/comando real.
  // Si veníamos en lock, reseteamos el contador (progreso) y seguimos en lock.
  resetConversationLock(phone);

  // --- Handle compound actions from Agent (multiple tool calls) ---
  let compoundResults = (parseResult as any)._compoundResults as ParseResult[] | undefined;
  const expandedAll = await expandAllPlots(compoundResults && compoundResults.length > 1 ? compoundResults : [parseResult], userId);
  if (expandedAll) compoundResults = expandedAll.results;
  const truncatedFlag = (parseResult as any)._truncated === true;
  // Varias altas de hacienda sin lote → un formulario, antes de partirlas en cola.
  if (compoundResults && compoundResults.length > 1 && await featureGate.hasFeature(userId, 'livestock')) {
    const batch = await offerLivestockBatch(compoundResults, ctx, text);
    if (batch) {
      if (batch.pending) applySideEffects({ setPendingActivity: batch.pending } as never, phone);
      conversationLogger.log(userId, phone, text, batch.items.map(i => i.text ?? i.interactive?.body ?? '').join(' '), 'pending', 'add_livestock_batch', null, null, aiUsed, Date.now() - startTime, true, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
      return batch.items;
    }
  }
  // Una misma actividad sobre todos los lotes de un campo es UNA operación:
  // primero se confirma (qué lotes, qué cultivo, cuántas ha) y recién ahí se
  // registra. Mezclada con otras acciones no se frena (invariante 7).
  if (expandedAll && compoundResults && groupKind(compoundResults)) {
    const ask = await groupConfirmation(userId, {
      command: String((compoundResults[0].intent as { data: Record<string, unknown> }).data.command),
      results: compoundResults, notes: expandedAll.notes, text,
    });
    if (ask) {
      conversationLogger.log(userId, phone, text, ask.body, 'pending', 'operation_group_confirm', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
      return [{ type: 'interactive', interactive: ask } as BotResponseItem];
    }
  }
  // Varios gastos / ingresos en un mensaje: se preparan y se muestran juntos;
  // se guardan recién con «Confirmar todo» (money-batch.ts). Solo con la
  // confirmación activada y cuando TODO el mensaje es plata.
  // `PREPARED_BATCH_SCOPE` (grupo bot): 'money' = solo cuando todo es plata;
  // 'all' = cualquier mensaje cuyas acciones se puedan mostrar (siembras,
  // labores, hacienda, stock, lluvia…): interpretar → preparar → persistir.
  if (settings?.confirm_before_save && !expandedAll && isPreparableBatch(compoundResults, await preparedScope())) {
    const ask = moneyBatchConfirmation({ results: compoundResults!, text });
    conversationLogger.log(userId, phone, text, ask.body, 'pending', 'money_batch_confirm', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return [{ type: 'interactive', interactive: ask } as BotResponseItem];
  }
  if (compoundResults && compoundResults.length > 1) {
    const executor = new CompoundExecutor(domainRouter, financialHandler);
    const { value: result } = await runAsGroup(userId, expandedAll ? compoundResults : [], () => executor.execute(compoundResults!, userId, user, settings, text));
    // Return whenever the compound produced ANY output — text OR interactive.
    // Guarding on messages.length alone let interactive-only compounds (e.g. a
    // pure multi-category livestock add "N vacas y M terneros", whose handlers
    // return buttons with no text) fall through to the single-action path,
    // which re-executed parseResults[0] a SECOND time → silent herd
    // double-counting (the first group entered twice). lastInteractive is
    // populated by the executor for exactly this case.
    if (result && (result.messages.length > 0 || result.lastInteractive)) {
      if (truncatedFlag) {
        result.messages.push('⚠️ El mensaje era largo y se cortó. Si te quedaron acciones sin registrar, repetilas en un mensaje aparte.');
      }
      const items = await compoundResultItems(result, userId, phone);
      // Cómo se repartió un rinde total entre los lotes (expandAllPlots).
      for (const note of [...(expandedAll?.notes ?? [])].reverse()) items.unshift({ type: 'text', text: note });
      // "Coseché todos los lotes": una sola respuesta con los lotes y el paso que sigue.
      if (expandedAll) groupHarvestMessages(items, expandedAll.results);
      // Observability: when a compound ends with ONLY an interactive (buttons/list)
      // and no text messages, fall back to the interactive body so the row isn't
      // logged with an empty response_text — otherwise it's indistinguishable from
      // a true mute in any log review (parity with the other log sites).
      conversationLogger.log(userId, phone, text, result.messages.join('\n\n') || result.lastInteractive?.body || null, 'command', 'compound', null, null, aiUsed, Date.now() - startTime, !!result.lastInteractive, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
      return items;
    }
  }

  // Log intent for analytics
  const intentCommand = rawIntent.type === 'command' ? rawIntent.data.command : null;
  conversationObserver.logIntentDetected(userId, rawIntent.type, intentCommand, confidence, parseResult.source, { aiUsed, missingFields: parseResult.missingFields.length > 0 ? parseResult.missingFields : undefined });

  // Enrich with learned vocabulary
  const intent: Intent = await contextResolver.enrichIntent(userId, text, rawIntent);

  // If follow-up detected and we have memory, inject context into command data
  // (antes solo whatsapp — unificado).
  if (enriched.enriched && enriched.memory && intent.type === 'command') {
    const mem = enriched.memory;
    const data = intent.data as Record<string, unknown>;
    if (!data.plotName && mem.plotName) data.plotName = mem.plotName;
    if (!data.fieldName && mem.fieldName) data.fieldName = mem.fieldName;
    if (!data.activityFilter && mem.lastActivityType) data.activityFilter = mem.lastActivityType;
    if (!data.timeRef && mem.lastTimeReference) {
      data._inheritedTimeLabel = mem.lastTimeReference;
    }
  }

  // Handle confirm/cancel for pending
  if (intent.type === 'command' && intent.data.command === 'confirm') {
    if (!pending) {
      return [{ type: 'text', text: 'No hay nada pendiente para confirmar.' }];
    }
    // Confirmación DESTRUCTIVA por texto ("sí, confirmo" tras el "¿Seguro que
    // querés eliminar...?"): rutear el comando destructivo, igual que el
    // botón. Antes caía a handleConfirm (que no sabe de borrados) → "👍 Listo"
    // sin borrar nada — éxito fantasma (test de fuego Ago 2026).
    const destructive = (pending as unknown as Record<string, unknown>)._destructiveCommand;
    if (destructive) {
      pendingStore.clear(phone);
      const deleted = await executeDestructive(destructive as ParsedCommand, userId, phone, user, settings);
      if (deleted) {
        conversationLogger.log(userId, phone, text, deleted[0]?.text ?? null, 'command', 'confirm_destructive', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
        return deleted;
      }
      return [{ type: 'text', text: '⚠️ Esa confirmación ya venció — *no borré nada*. Si querés borrarlo, pedímelo de nuevo.' }];
    }
    const dupReply = nonFinancialPendingReply(pending);
    if (dupReply) return dupReply;
    // Un "sí" suelto cuando la tarjeta NO es lo último que se mostró (hubo
    // otros mensajes en el medio) no confirma a ciegas: se vuelve a mostrar.
    if (!cardAwaiting && isCompletePending(pending as any)) {
      console.log(`[INTERCEPT] "${text.slice(0, 20)}" con una tarjeta ${pending.type} que no es lo último mostrado — la re-muestro en vez de confirmar`);
      pendingStore.touch(phone);
      const { renderPendingCard } = await import('../domain/financial/financial.handler.js');
      return collectResponse(renderPendingCard(pending as any));
    }
    pendingStore.clear(phone);
    const response = await financialHandler.handleConfirm(userId, pending, settings, user);
    applySideEffects(response.sideEffects, phone);
    // Tips: la confirmación bypasea routeCommand — disparar acá con el comando
    // equivalente para que el flujo con confirm ON también enseñe capacidades.
    await appendTipAfterConfirm(pending, response, userId, user);
    conversationLogger.log(userId, phone, text, response.messages[0] ?? response.interactive?.body ?? null, 'command', 'confirm', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return collectResponse(response);
  }
  if (intent.type === 'command' && intent.data.command === 'cancel') {
    const { clearMultiTurnState } = await import('../middleware/multi-turn-state.js');
    await clearMultiTurnState(userId);
    if (!pending) {
      return [{ type: 'text', text: 'Listo, contexto limpio. ¿Qué hacemos?' }];
    }
    pendingStore.clear(phone);
    conversationLogger.log(userId, phone, text, 'Operacion cancelada.', 'command', 'cancel', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return [{ type: 'text', text: '❌ Operación cancelada.' }];
  }

  // --- Phase 3: trial expired (access-gate blocked AI / writes) ---
  if (intent.type === 'trial_expired') {
    const { trialExpiredCopy } = await import('./access-gate.service.js');
    const reply = await trialExpiredCopy();
    conversationLogger.log(userId, phone, text, reply, 'trial_expired', null, null, null, aiUsed, Date.now() - startTime, false, 0, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return [{ type: 'text', text: reply }];
  }

  // --- Phase 2: regex fallback refused to parse a complex intent ---
  if (intent.type === 'fallback_blocked') {
    const { fallbackBlockedCopy } = await import('./intent-safety.js');
    let reply = fallbackBlockedCopy(intent.reason, intent.attemptedCommand);
    // En los momentos de FALLA es cuando el usuario quiere soporte — la línea
    // se muestra acá (y en los catch de los controllers), no en el camino feliz.
    if (intent.reason === 'ai_error') {
      try {
        const { getSupportLine } = await import('./support-contact.js');
        const support = await getSupportLine();
        if (support) reply += `\n\n${support}`;
      } catch { /* sin línea de soporte */ }
    }
    conversationLogger.log(userId, phone, text, reply, 'fallback_blocked', intent.attemptedCommand ?? null, null, null, aiUsed, Date.now() - startTime, false, 0, toolCallsData, agentMode, ctx.channel).catch(() => {});
    // Los flows y comandos triviales andan sin IA: ofrecerlos en vez de "probá
    // de nuevo" a secas (oct 2026).
    return [{ type: 'text', text: reply }, unknownFallbackItem(text, 'Mientras tanto, sin IA:')];
  }

  // --- Partial parse → slot-extractor pending ---
  if (intent.type === 'expense_partial') {
    { const prereq = await hasNoPrerequisites(userId); if (prereq.blocked) return prereq.items!; }
    const hasExpenses = await featureGate.hasFeature(userId, 'expenses');
    if (!hasExpenses) {
      return [{ type: 'text', text: '🔒 El registro de gastos no esta disponible en tu plan actual.\n\nEscribi *plan* para ver las opciones.' }];
    }
    const { planExpensePartialPending } = await import('../middleware/financial-partial-pending.js');
    const planExp = planExpensePartialPending(intent.data as any);
    pendingActStore.set(phone, {
      command: planExp.command,
      data: planExp.data,
      timestamp: Date.now(),
      missing: planExp.missing,
      askPrompt: planExp.askPrompt,
    });
    conversationLogger.log(userId, phone, text, planExp.askPrompt, 'pending', 'expense_partial', null, 0, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return partialMoneyReply(ctx, planExp, 'log_expense');
  }

  if (intent.type === 'income_partial') {
    { const prereq = await hasNoPrerequisites(userId); if (prereq.blocked) return prereq.items!; }
    const hasIncomes = await featureGate.hasFeature(userId, 'incomes');
    if (!hasIncomes) {
      return [{ type: 'text', text: '🔒 El registro de ingresos no esta disponible en tu plan actual.\n\nEscribi *plan* para ver las opciones.' }];
    }
    const { planIncomePartialPending } = await import('../middleware/financial-partial-pending.js');
    const planInc = planIncomePartialPending(intent.data as any);
    pendingActStore.set(phone, {
      command: planInc.command,
      data: planInc.data,
      timestamp: Date.now(),
      missing: planInc.missing,
      askPrompt: planInc.askPrompt,
    });
    conversationLogger.log(userId, phone, text, planInc.askPrompt, 'pending', 'income_partial', null, 0, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return partialMoneyReply(ctx, planInc, 'log_income');
  }

  // --- Ambiguous → disambiguation buttons ---
  if (intent.type === 'ambiguous') {
    const buttons = intent.candidates.slice(0, 3).map((c, i) => ({
      id: `disambig_${i}`,
      title: c.label.slice(0, 20),
    }));
    conversationLogger.log(userId, phone, text, 'Disambiguation', 'ambiguous', null, null, null, aiUsed, Date.now() - startTime, true, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return [interactiveButtons('¿Qué querés hacer?', buttons)];
  }

  // --- Route commands ---
  if (intent.type === 'command') {
    // Start flow commands → launch flow directly
    if (intent.data.command === 'start_expense_flow') {
      { const prereq = await hasNoPrerequisites(userId); if (prereq.blocked) return prereq.items!; }
      const result = await conversationEngine.startFlow(userId, 'expense_flow' as FlowState);
      if (result.nextContext) await conversationEngine.setFlowContext(userId, result.nextContext);
      return collectResponse(result.response);
    }
    if (intent.data.command === 'start_income_flow') {
      { const prereq = await hasNoPrerequisites(userId); if (prereq.blocked) return prereq.items!; }
      const hasIncomes = await featureGate.hasFeature(userId, 'incomes');
      if (!hasIncomes) {
        return [{ type: 'text', text: '🔒 El registro de ingresos no esta disponible en tu plan actual.\n\nEscribi *plan* para ver las opciones.' }];
      }
      const result = await conversationEngine.startFlow(userId, 'income_flow' as FlowState);
      if (result.nextContext) await conversationEngine.setFlowContext(userId, result.nextContext);
      return collectResponse(result.response);
    }

    // Document upload intent ("quiero cargar una factura") → pending doc upload
    // (antes solo telegram/whatsapp — unificado; en test-bot el pending queda
    // seteado pero no hay path de fotos, inocuo).
    if (intent.data.command === 'start_document_upload') {
      const hasDocuments = await featureGate.hasFeature(userId, 'documents');
      if (!hasDocuments) {
        return [{ type: 'text', text: '🔒 El procesamiento de documentos no está disponible en tu plan actual.\n\nEscribí *plan* para ver las opciones.' }];
      }
      const docType = (intent.data.documentType as DocumentUploadIntent) || 'factura';
      const label = docType === 'factura' ? '🧾 factura' : docType === 'remito' ? '📋 remito' : '🎫 ticket';
      pendingDocUploadStore.set(phone, { intent: docType, timestamp: Date.now() });
      conversationLogger.log(userId, phone, text, `Start document upload: ${docType}`, 'command', 'start_document_upload', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
      return [{ type: 'text', text: `Enviame la foto o PDF del ${label} y lo proceso.` }];
    }

    // "el gasto de ayer eran 90 mil" / "borrá la siembra del lunes": el día dice
    // CUÁL registro. Se identifica antes de corregir o borrar; sin registro ese
    // día no se toca nada y con varios se pregunta (record-reference.ts).
    {
      // Corrección sin día nombrado con un formulario de revisión sin enviar:
      // ese registro todavía no existe; no se toca el anterior.
      if (!referencedDay(text)) {
        // El formulario sin enviar es el borrador: lo que el mensaje trae lo completa.
        const amended = await amendUnsentReview(intent.data, Number(userId), text);
        if (amended) {
          const amendedItems: BotResponseItem[] = [];
          await appendFormOffer(amendedItems, amended, ctx);
          if (amendedItems.some(i => i.type === 'interactive')) {
            conversationLogger.log(userId, phone, text, amendedItems[0].interactive?.body ?? null, 'command', `${intent.data.command} (completa el formulario)`, null, null, aiUsed, Date.now() - startTime, true, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
            return amendedItems;
          }
        }
        const unsent = await unsentReview(intent.data, Number(userId));
        if (unsent) {
          conversationLogger.log(userId, phone, text, unsent, 'command', `${intent.data.command} (formulario sin enviar)`, null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
          return [{ type: 'text', text: unsent }];
        }
      }
      const referenceReply = await resolveRecordReference(intent.data, userId, text);
      if (referenceReply) {
        conversationLogger.log(userId, phone, text, referenceReply.messages[0] ?? referenceReply.interactive?.body ?? null, 'command', `${intent.data.command} (referencia)`, null, null, aiUsed, Date.now() - startTime, !!referenceReply.interactive, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
        return collectResponse(referenceReply);
      }
    }
    if (DESTRUCTIVE_COMMANDS.has(intent.data.command)) {
      return askDestructiveConfirmation({ ...intent.data, originalText: (intent.data.originalText as string | undefined) ?? text }, userId, phone);
    }

    // "sacame un turno con el veterinario": eso el bot no lo hace. El modelo lo
    // anotaba como recordatorio sin decirlo; ahora se dice y el recordatorio se
    // ofrece con un botón.
    if (intent.data.command === 'create_reminder' && !(intent.data as Record<string, unknown>).__offered && asksExternalFavor(text)) {
      const token = callbackPayloadStore.set(JSON.stringify({ ...intent.data, originalText: text, __offered: true }));
      const body = '🙋 Eso todavía no lo hago: no puedo hacer gestiones por vos fuera de MiAgro. Lo que sí puedo es *recordártelo* para que no se te pase.';
      console.log(`[INTERCEPT] create_reminder por un pedido de gestión externa: se aclara y se ofrece ("${text.slice(0, 40)}")`);
      conversationLogger.log(userId, phone, text, body, 'command', 'create_reminder (ofrecido)', null, null, aiUsed, Date.now() - startTime, true, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
      return [interactiveButtons(body, [
        { id: `cmdtok_${token}`, title: 'Sí, recordámelo' },
        dismissButton('No hace falta', '👌 Listo, no anoté nada.'),
      ])];
    }

    // Attach original text so handlers can check if fields were explicitly mentioned
    intent.data.originalText = text;

    // Form-first (siembra, cosecha, alta de hacienda): el handler no guarda,
    // manda el formulario cargado para revisar (forms/form-first.ts).
    const formFirst = await markFormFirst(intent.data, ctx.channel);
    let response = await domainRouter.routeCommand(intent.data, userId, user, settings);
    if (formFirst && isReviewOffer(response)) {
      const reviewItems: BotResponseItem[] = [];
      await appendFormOffer(reviewItems, response!, ctx);
      if (reviewItems.some(i => i.type === 'interactive')) {
        conversationLogger.log(userId, phone, text, reviewItems[0].interactive?.body ?? null, 'command', `${intent.data.command} (formulario)`, null, null, aiUsed, Date.now() - startTime, true, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
        return reviewItems;
      }
      // El formulario no salió: se guarda directo, como siempre (nunca silencio).
      console.log(`[FORM] [INTERCEPT] form-first sin formulario disponible (${intent.data.command}): se registra directo`);
      delete (intent.data as Record<string, unknown>).__formFirst;
      response = await domainRouter.routeCommand(intent.data, userId, user, settings);
    }
    if (response) {
      // Una oferta/retoma de formulario viene sin mensaje propio: el ítem lo
      // arma appendFormOffer ("formulario de gasto", "retomar").
      const formOnly = !!(response.sideEffects?.offerForm || response.sideEffects?.resumeForm);
      if (response.messages.length === 0 && !response.attachment && !response.interactive && !formOnly) {
        response.messages = ['No pude procesar ese comando. Escribi *ayuda* para ver las opciones.'];
      }
      response.suggestionKey = resolveSuggestionKey(intent.data.command, response.suggestionKey);
      // Start a flow if the handler requested it (e.g. add_field_city → field_flow)
      if (response.sideEffects?.startFlow) {
        const { state, data } = response.sideEffects.startFlow;
        let flowData = data;
        if (state === 'field_flow') {
          flowData = data ?? {};
          flowData._channel = ctx.channel;
          flowData._channelId = phone;
        }
        const flowResult = await conversationEngine.startFlow(userId, state, flowData);
        if (flowResult.nextContext) {
          await conversationEngine.setFlowContext(userId, flowResult.nextContext);
        }
        // El flujo guiado y el formulario conviven: la pregunta del flujo va
        // primero y el botón del form al final (gasto/ingreso, Sep 2026).
        const flowItems = collectResponse(flowResult.response);
        await appendFormOffer(flowItems, response, ctx);
        return flowItems;
      }
      const applied = applySideEffects(response.sideEffects, phone);
      learningService.learnFromMessage(userId, text, intent, aiUsed).catch(() => {});
      conversationObserver.logCommandExecuted(userId, intent.data.command, { aiUsed, confidence });
      updateConversationMiniMemory(userId, {
        lastIntent: intent.data.command,
        lastActivityType: (intent.data.activityFilter as string) ?? (intent.data.activityType as string) ?? null,
        lastQueryType: intent.data.command.startsWith('query_') ? intent.data.command : null,
        lastTimeReference: (intent.data.timeLabel as string) ?? null,
      }).catch(() => {});
      conversationLogger.log(userId, phone, text, response.messages[0] ?? response.interactive?.body ?? null, 'command', intent.data.command, null, null, aiUsed, Date.now() - startTime, !!response.interactive, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
      // Con una pregunta abierta (hectáreas pendientes O un setPendingActivity
      // preguntando slots), sin botones de sugerencia — "¿Y ahora?" después de
      // "¿qué producto? ¿en qué lote?" competía con la pregunta (visto en prod).
      const leavesOpenQuestion = Boolean(
        applied.plotAreaPrompt
        || (response.sideEffects as Record<string, unknown> | undefined)?.setPendingActivity,
      );
      if (leavesOpenQuestion) response.suggestionKey = undefined;
      else await attachSuggestion(response, userId, ctx.channel, intent.data.command);
      const items = collectResponse(response);
      if (applied.plotAreaPrompt) items.push({ type: 'text', text: applied.plotAreaPrompt });
      await appendFormOffer(items, response, ctx);
      return items;
    }
    // routeCommand devolvió null: comando no registrado en ningún *_COMMANDS
    // set (o tool alucinada por el agente, ej. edit_last_livestock). NUNCA
    // responder con silencio — visto live: el bot "dejaba de contestar".
    console.error(`[${ctx.channel}] ROUTER NULL: command=${intent.data.command} — no handler registered`);
    conversationLogger.log(userId, phone, text, null, 'command', `${intent.data.command} (unrouted)`, null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    return [{ type: 'text', text: '🤔 No pude procesar eso. Probá decirlo de otra forma — ej: *"la compra de los toros fue a 2 millones por cabeza"* — o escribí *ayuda*.' }];
  }

  // --- Handle expense ---
  if (intent.type === 'expense') {
    const hasExpenses = await featureGate.hasFeature(userId, 'expenses');
    if (!hasExpenses) {
      return [{ type: 'text', text: '🔒 El registro de gastos no esta disponible en tu plan actual.\n\nEscribi *plan* para ver las opciones.' }];
    }
    const effectiveSettings = confidence < lowConfidenceThreshold
      ? { ...settings, confirm_before_save: true }
      : settings;
    const expData = intent.data as ParsedExpense & { field?: string; plot?: string };
    // Un mensaje que solo completa el gasto recién guardado ("en gasoil", "en el
    // norte") lo corrige; no crea otro (money-continuation.ts).
    {
      const complement = await moneyContinuation(userId, 'expense', intent.data as never, text);
      if (complement) {
        const fixed = await domainRouter.routeCommand(complement, userId, user, settings);
        if (fixed) {
          conversationLogger.log(userId, phone, text, fixed.messages[0] ?? null, 'command', 'edit_last_expense (completa el anterior)', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
          return collectResponse(fixed);
        }
      }
    }
    // Form-first: el gasto va al formulario cargado; se guarda al enviarlo.
    const expFormFirst = await markFormFirstAs('log_expense', intent.data, ctx.channel);
    let response = await financialHandler.handleExpense(userId, intent.data, text, effectiveSettings, user, expData.field, expData.plot);
    if (expFormFirst && isReviewOffer(response)) {
      const reviewItems = await reviewFormItems(response, ctx);
      if (reviewItems) {
        conversationLogger.log(userId, phone, text, reviewItems[0].interactive?.body ?? null, 'expense', 'log_expense (formulario)', null, null, aiUsed, Date.now() - startTime, true, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
        return reviewItems;
      }
      console.log('[FORM] [INTERCEPT] form-first sin formulario disponible (log_expense): sigue por chat');
      delete (intent.data as unknown as Record<string, unknown>).__formFirst;
      response = await financialHandler.handleExpense(userId, intent.data, text, effectiveSettings, user, expData.field, expData.plot);
    }
    if (response.sideEffects?.startFlow) {
      const { state, data } = response.sideEffects.startFlow;
      const flowResult = await conversationEngine.startFlow(userId, state, data);
      if (flowResult.nextContext) {
        await conversationEngine.setFlowContext(userId, flowResult.nextContext);
      }
      const items = collectResponse(response);
      items.push(...collectResponse(flowResult.response));
      await appendFormOffer(items, response, ctx); // path regex: mismo botón que el path agente
      return items;
    }
    const appliedExp = applySideEffects(response.sideEffects, phone);
    learningService.learnFromMessage(userId, text, intent, aiUsed).catch(() => {});
    updateConversationMiniMemory(userId, { lastIntent: 'expense' }).catch(() => {});
    conversationLogger.log(userId, phone, text, response.messages[0] ?? response.interactive?.body ?? null, 'expense', null, null, null, aiUsed, Date.now() - startTime, !!response.interactive, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    await attachSuggestion(response, userId, ctx.channel, 'log_expense');
    const itemsExp = collectResponse(response);
    if (appliedExp.replacedPending) {
      itemsExp.unshift({ type: 'text', text: await resolveReplacedPending(appliedExp.replacedPending, p => financialHandler.handleConfirm(userId, p, settings, user).then(() => {})) });
    }
    return itemsExp;
  }

  // --- Handle income ---
  if (intent.type === 'income') {
    const hasIncomes = await featureGate.hasFeature(userId, 'incomes');
    if (!hasIncomes) {
      return [{ type: 'text', text: '🔒 El registro de ingresos no esta disponible en tu plan actual.\n\nEscribi *plan* para ver las opciones.' }];
    }
    const effectiveSettings = confidence < lowConfidenceThreshold
      ? { ...settings, confirm_before_save: true }
      : settings;
    const incData = intent.data as ParsedIncome & { field?: string; plot?: string };
    // Un mensaje que solo completa el ingreso recién guardado ("en gasoil", "en el
    // norte") lo corrige; no crea otro (money-continuation.ts).
    {
      const complement = await moneyContinuation(userId, 'income', intent.data as never, text);
      if (complement) {
        const fixed = await domainRouter.routeCommand(complement, userId, user, settings);
        if (fixed) {
          conversationLogger.log(userId, phone, text, fixed.messages[0] ?? null, 'command', 'edit_last_income (completa el anterior)', null, null, aiUsed, Date.now() - startTime, false, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
          return collectResponse(fixed);
        }
      }
    }
    const incFormFirst = await markFormFirstAs('log_income', intent.data, ctx.channel);
    let response = await financialHandler.handleIncome(userId, intent.data, text, effectiveSettings, incData.field, incData.plot);
    if (incFormFirst && isReviewOffer(response)) {
      const reviewItems = await reviewFormItems(response, ctx);
      if (reviewItems) {
        conversationLogger.log(userId, phone, text, reviewItems[0].interactive?.body ?? null, 'income', 'log_income (formulario)', null, null, aiUsed, Date.now() - startTime, true, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
        return reviewItems;
      }
      console.log('[FORM] [INTERCEPT] form-first sin formulario disponible (log_income): sigue por chat');
      delete (intent.data as unknown as Record<string, unknown>).__formFirst;
      response = await financialHandler.handleIncome(userId, intent.data, text, effectiveSettings, incData.field, incData.plot);
    }
    if (response.sideEffects?.startFlow) {
      const { state, data } = response.sideEffects.startFlow;
      const flowResult = await conversationEngine.startFlow(userId, state, data);
      if (flowResult.nextContext) {
        await conversationEngine.setFlowContext(userId, flowResult.nextContext);
      }
      const items = collectResponse(response);
      items.push(...collectResponse(flowResult.response));
      await appendFormOffer(items, response, ctx); // path regex: mismo botón que el path agente
      return items;
    }
    const appliedInc = applySideEffects(response.sideEffects, phone);
    learningService.learnFromMessage(userId, text, intent, aiUsed).catch(() => {});
    updateConversationMiniMemory(userId, { lastIntent: 'income' }).catch(() => {});
    conversationLogger.log(userId, phone, text, response.messages[0] ?? response.interactive?.body ?? null, 'income', null, null, null, aiUsed, Date.now() - startTime, !!response.interactive, confidence, toolCallsData, agentMode, ctx.channel).catch(() => {});
    await attachSuggestion(response, userId, ctx.channel, 'log_income');
    const itemsInc = collectResponse(response);
    if (appliedInc.replacedPending) {
      itemsInc.unshift({ type: 'text', text: await resolveReplacedPending(appliedInc.replacedPending, p => financialHandler.handleConfirm(userId, p, settings, user).then(() => {})) });
    }
    return itemsInc;
  }

  // --- Unknown → Conversational fallback ---
  if (intent.type === 'unknown' || confidence < unknownFallbackThreshold) {
    await financialService.saveUnparsedMessage(userId, text);
    // Con el agente prendido, respond() devuelve el fallback determinístico
    // (una sola voz: no hay segunda llamada a Claude). Con el agente apagado,
    // la respuesta breve de IA. En ambos casos, botones de derivación en vez
    // del menú entero (oct 2026).
    const fallbackResult = await conversationalFallback.respond(text, userId, settings);
    const items: BotResponseItem[] = [{ type: 'text', text: fallbackResult.response }, unknownFallbackItem(text)];
    if (fallbackResult.aiUsed) {
      conversationLogger.log(userId, phone, text, fallbackResult.response, 'conversational', null, null, null, true, Date.now() - startTime, false, confidence, null, null, ctx.channel).catch(() => {});
    } else {
      conversationLogger.log(userId, phone, text, fallbackResult.response, 'unknown', null, null, null, false, Date.now() - startTime, true, confidence, null, null, ctx.channel).catch(() => {});
    }
    return items;
  }

  return [];
}

/**
 * Nivel 3 de la escalera de escalamiento (Jul 2026): tras 2 re-asks sin
 * progreso, el turno del usuario va al AGENTE con el pending como contexto
 * estructurado — en vez de repetir la misma pregunta por tercera vez.
 *
 * Diferencia CRÍTICA con el bug de Jun 2026 (respuestas al agente "a ciegas"
 * que corrompieron un gasto): acá el agente recibe TODO el estado — comando,
 * datos ya confirmados, slot faltante, valor rechazado y el inventario real
 * del usuario — inyectado (a) inline en el texto (así el output-validator
 * acepta los tokens que nosotros mismos aportamos, mismo principio que el
 * pronoun-expander) y (b) como pendingHint con la instrucción de rescate.
 */
const pendingEscalationHints = new Map<string, string>();

/** Respuesta de un compuesto → items (texto, flow, side-effects, botones, pregunta de hectáreas al final). */
async function compoundResultItems(
  result: NonNullable<Awaited<ReturnType<CompoundExecutor['execute']>>>,
  userId: UserId,
  phone: string,
): Promise<BotResponseItem[]> {
  const items: BotResponseItem[] = result.messages.map(m => ({ type: 'text' as const, text: m }));
  let compoundPlotAreaPrompt: string | null = null;
  if (result.stoppedAtFlow && result.lastSideEffects?.startFlow) {
    const { state, data } = result.lastSideEffects.startFlow;
    const flowResult = await conversationEngine.startFlow(userId, state, data);
    if (flowResult.nextContext) await conversationEngine.setFlowContext(userId, flowResult.nextContext);
    items.push(...collectResponse(flowResult.response));
  } else if (result.lastSideEffects) {
    const applied = applySideEffects(result.lastSideEffects, phone);
    compoundPlotAreaPrompt = applied.plotAreaPrompt;
  }
  if (result.lastInteractive) {
    items.push({ type: 'interactive', interactive: result.lastInteractive } as BotResponseItem);
  } else if (result.lastSuggestionKey && !compoundPlotAreaPrompt) {
    // Sin sugerencias cuando hay una pregunta abierta: los botones de
    // "¿Próximo paso?" DESPUÉS de "¿Cuántas ha tiene Norte?" competían con
    // la pregunta y el usuario tocaba un botón dejándola huérfana (QA Jul 2026).
    const suggestion = getSuggestions(result.lastSuggestionKey);
    if (suggestion && suggestion.type === 'buttons') {
      items.push({ type: 'interactive', interactive: { type: 'buttons', body: suggestion.body, buttons: suggestion.buttons } } as BotResponseItem);
    }
  }
  // La pregunta de hectáreas SIEMPRE es lo último del burst — lo último
  // que ve el usuario es lo que le estamos preguntando.
  if (compoundPlotAreaPrompt) items.push({ type: 'text', text: compoundPlotAreaPrompt });
  return items;
}

type QueuedPending = NonNullable<import('../middleware/pending-activities.js').PendingActivity['nextInQueue']>;

/**
 * La cola serial de un pending que se resolvió por OTRO camino (pivot, rescate
 * por agente, respuesta con varios lotes) no se pierde: se cuelga detrás del
 * pending que haya quedado abierto, o su primer ítem pasa a ser la pregunta
 * actual. Si hay otro colector abierto (tarjeta de confirmación o flow), cada
 * ítem se guarda a nivel campo o se avisa (política de pivot), nunca en silencio.
 * Prod 12 oct 2026: la fumigación encolada detrás de una siembra desapareció
 * cuando el usuario re-enunció la siembra.
 */
async function carryQueueForward(
  ctx: ChannelContext,
  queue: QueuedPending | undefined,
  items: BotResponseItem[],
  reason: string,
): Promise<void> {
  if (!queue || queue.length === 0) return;
  const { phone, userId } = ctx;
  const current = pendingActStore.get(phone);
  if (current) {
    pendingActStore.set(phone, { ...current, nextInQueue: [...(current.nextInQueue ?? []), ...queue] });
    console.log(`[INTERCEPT] cola de ${queue.length} conservada tras ${reason} (detrás de ${current.command})`);
    return;
  }
  const otherCollector = !!pendingStore.get(phone) || (await conversationEngine.getFlowContext(userId)).state !== 'idle';
  if (otherCollector) {
    const { flushPendingActivityOnPivot } = await import('../middleware/pending-activity-pivot.js');
    for (const q of queue) {
      const notes = await flushPendingActivityOnPivot(userId, { ...q, timestamp: Date.now() }, agronomyHandler);
      items.push(...notes.map(t => ({ type: 'text' as const, text: t })));
    }
    console.log(`[INTERCEPT] cola de ${queue.length} resuelta por pivot tras ${reason} (hay otra pregunta abierta)`);
    return;
  }
  const [head, ...tail] = queue;
  pendingActStore.set(phone, {
    command: head.command,
    data: { ...head.data, _fromQueue: true },
    timestamp: Date.now(),
    missing: head.missing,
    askPrompt: head.askPrompt,
    ...(tail.length > 0 ? { nextInQueue: tail } : {}),
  });
  console.log(`[INTERCEPT] cola: ${head.command} pasa a ser la pregunta actual tras ${reason} (${tail.length} más)`);
  items.push({ type: 'text', text: head.askPrompt ?? 'Me falta algún dato para lo que quedó pendiente. ¿Me lo pasás?' });
}

/** Actividades que se aplican lote por lote: "en todos" = una por lote. */
const MULTI_PLOT_COMMANDS = new Set([
  'sow_crop', 'harvest_crop', 'log_spraying', 'log_fertilization', 'log_tillage', 'log_irrigation',
  // Eventos de hacienda: "a todos" a la pregunta de lugar = uno por lote con esa hacienda.
  'log_health_event', 'log_repro_event', 'log_weighing',
]);
const LIVESTOCK_EVENT_COMMANDS = new Set(['log_health_event', 'log_repro_event', 'log_weighing']);
/** Tools con `all_plots` ("todo el campo 2"): las reparte expandAllPlots. */
const ALL_PLOTS_COMMANDS = new Set(['sow_crop', 'harvest_crop']);
/**
 * Datos que son un TOTAL del registro y no se pueden partir por lote: los
 * camiones son de un lote cada uno, y "sembré 100 ha" en varios lotes no dice
 * cuántas en cada uno. Con alguno de estos no se reparte (se pregunta el lote).
 * El rinde total SÍ se reparte, por superficie (splitYieldByArea).
 */
const WHOLE_RECORD_KEYS = ['loads', 'hectares', 'quantity_kg'];

type PlotRef = { id: number; name: string; field_name: string };

function wholeRecordKey(data: Record<string, unknown>): string | undefined {
  return WHOLE_RECORD_KEYS.find((k) => {
    const v = data[k];
    return Array.isArray(v) ? v.length > 0 : v != null && v !== '' && Number(v) !== 0;
  });
}

const fmtTn = (kg: number) => (kg / 1000).toLocaleString('es-AR', { maximumFractionDigits: 1 });

/**
 * Un rinde TOTAL ("rindió 500 tn") de una cosecha de varios lotes se reparte
 * por superficie: la sembrada de la campaña si fue parcial, si no la del lote.
 * El último lote se lleva el redondeo, así la suma da exacta. Si a algún lote
 * le falta la superficie no se reparte (no se inventa una proporción).
 * Prod 14 oct 2026: tras cosechar 3 lotes, "Rindo 500 tn" + "en todos los del
 * campo 2" quedaba en loop.
 */
async function splitYieldByArea(plots: PlotRef[], totalKg: number): Promise<{ kg: Map<number, number>; note: string } | { missingArea: string[] }> {
  const { rows } = await pool.query(
    `SELECT p.id, COALESCE(pc.sowed_hectares, p.area_hectares)::float AS ha
       FROM plots p
       LEFT JOIN LATERAL (
         SELECT sowed_hectares FROM plot_crops WHERE plot_id = p.id
          ORDER BY start_date DESC NULLS LAST, id DESC LIMIT 1
       ) pc ON true
      WHERE p.id = ANY($1)`,
    [plots.map((p) => p.id)],
  );
  const ha = new Map<number, number>(rows.map((r: { id: number; ha: number | null }) => [Number(r.id), Number(r.ha) || 0]));
  const missingArea = plots.filter((p) => !((ha.get(p.id) ?? 0) > 0)).map((p) => p.name);
  if (missingArea.length > 0) return { missingArea };
  const totalHa = plots.reduce((s, p) => s + ha.get(p.id)!, 0);
  const kg = new Map<number, number>();
  let assigned = 0;
  plots.forEach((p, i) => {
    const share = i === plots.length - 1 ? totalKg - assigned : Math.round(totalKg * ha.get(p.id)! / totalHa);
    assigned += share;
    kg.set(p.id, share);
  });
  const perHa = (k: number, h: number) => Math.round(k / h).toLocaleString('es-AR');
  const lines = plots.map((p) => `• ${p.name}: ${fmtTn(kg.get(p.id)!)} tn · ${ha.get(p.id)!.toLocaleString('es-AR')} ha · ${perHa(kg.get(p.id)!, ha.get(p.id)!)} kg/ha`).join('\n');
  // Una sola tabla con el total: el reparto es una estimación y se dice.
  return {
    kg,
    note: `📊 Repartí las *${fmtTn(totalKg)} tn* entre los ${plots.length} lotes según su superficie:\n${lines}\n*Total:* ${fmtTn(totalKg)} tn · ${totalHa.toLocaleString('es-AR')} ha · ${perHa(totalKg, totalHa)} kg/ha\n\n_Es un reparto proporcional, no el rinde medido de cada lote. Si sabés el de alguno, decímelo y lo corrijo._`,
  };
}

/**
 * Una acción por lote a partir de los datos comunes. Con rinde total, cada lote
 * lleva su parte; el rinde por hectárea vale igual para todos. Devuelve la nota
 * del reparto o los lotes sin superficie.
 */
async function perPlotResults(
  command: string,
  base: Record<string, unknown>,
  plots: PlotRef[],
): Promise<{ results: ParseResult[]; note: string | null } | { missingArea: string[] }> {
  const totalKg = Number(base.yieldKg);
  let split: { kg: Map<number, number>; note: string } | null = null;
  if (command === 'harvest_crop' && totalKg > 0) {
    const s = await splitYieldByArea(plots, totalKg);
    if ('missingArea' in s) return s;
    split = s;
  }
  const results = plots.map((p) => {
    const data: Record<string, unknown> = { ...base, command, plot: p.name, plotName: p.name, field: p.field_name, fieldName: p.field_name };
    if (split) { data.yieldKg = split.kg.get(p.id); delete data.quantity; delete data.unit; }
    return {
      intent: { type: 'command', data: data as unknown as ParsedCommand },
      confidence: 1, aiUsed: false, source: 'regex', missingFields: [],
    } as ParseResult;
  });
  return { results, note: split?.note ?? null };
}

/**
 * sow_crop / harvest_crop con `all_plots` (el agente entendió "todo el campo 2",
 * "todos los lotes", "en los tres"): una acción por lote del campo, por el
 * camino del compuesto. La decisión es del agente (semántica, cualquier forma
 * de decirlo); acá solo se reparte. No se reparte —y el handler pregunta el
 * lote como siempre— sin campo claro, con un lote ya nombrado, con un total que
 * no se parte (WHOLE_RECORD_KEYS) o con un rinde total y lotes sin superficie.
 * Devuelve null si no hubo nada que repartir.
 * Prod 13 oct 2026: "Coseché todo de campo 2" llegaba como harvest_crop(field)
 * sin lote y el bot preguntaba "¿En qué lote?".
 */
/**
 * Cosecha de varios lotes de una vez: las confirmaciones "Cosecha registrada"
 * (una por lote) se juntan en un mensaje y, si no vino el rinde, se cierra con
 * el paso siguiente. Antes salían N burbujas iguales y la conversación quedaba
 * ahí, sin decir cómo cargar el rinde. Muta `items`.
 */
function groupHarvestMessages(items: BotResponseItem[], results: ParseResult[]): void {
  const cmds = results.map((r) => (r.intent as { data?: Record<string, unknown> }).data ?? {});
  if (cmds.length < 2 || !cmds.every((c) => c.command === 'harvest_crop')) return;
  const HEAD = '🌾 *Cosecha registrada*\n';
  const idx = items.map((it, i) => (it.type === 'text' && it.text?.startsWith(HEAD) ? i : -1)).filter((i) => i >= 0);
  if (idx.length < 2) return;
  const blocks = idx.map((i) => {
    const [first, ...rest] = items[i].text!.slice(HEAD.length).split('\n').filter((l) => l.trim());
    return [`• ${first}`, ...rest.map((l) => `   ${l}`)].join('\n');
  });
  const hasYield = cmds.some((c) => Number(c.yieldKg) > 0 || Number(c.yieldKgPerHa) > 0 || Array.isArray(c.loads));
  const next = hasYield ? '' :
    '\n\n💡 _¿Ya sabés cuánto rindió? Decime el total («rindió 500 tn») y lo reparto entre los lotes según su superficie, o pasame el rinde o los camiones de cada lote._';
  const merged = `🌾 *Cosecha registrada en ${idx.length} lotes*\n\n${blocks.join('\n')}${next}\n\n🏁 _Las campañas siguen abiertas. Cuando termines de cargar, decime *cerrar campaña*._`;
  for (let k = idx.length - 1; k >= 1; k--) items.splice(idx[k], 1);
  items[idx[0]] = { type: 'text', text: merged };
  console.log(`[INTERCEPT] cosecha de ${idx.length} lotes: confirmaciones juntadas en un mensaje`);
}

async function expandAllPlots(results: ParseResult[], userId: ChannelContext['userId']): Promise<{ results: ParseResult[]; notes: string[] } | null> {
  const isAll = (r: ParseResult) => r.intent.type === 'command'
    && ALL_PLOTS_COMMANDS.has(String(r.intent.data.command)) && (r.intent.data as Record<string, unknown>).allPlots === true;
  if (!results.some(isAll)) return null;
  const all = (await agronomyRepository.findAllUserPlots(userId)) as PlotRef[];
  const fields = [...new Set(all.map((p) => p.field_name))];
  let changed = false;
  const out: ParseResult[] = [];
  const notes: string[] = [];
  for (const r of results) {
    if (!isAll(r)) { out.push(r); continue; }
    const data = { ...(r.intent as { data: Record<string, unknown> }).data };
    delete data.allPlots;
    const command = String(data.command);
    const named = (typeof data.fieldName === 'string' && data.fieldName) || (typeof data.field === 'string' && data.field) || null;
    const field = named
      ? (fields.find((f) => compactEntityName(f) === compactEntityName(named)) ?? findEquivalentName(named, fields) ?? undefined)
      : (fields.length === 1 ? fields[0] : undefined);
    const plots = field ? all.filter((p) => p.field_name === field) : [];
    const wholeKey = wholeRecordKey(data);
    let why: string | null = data.plotName ? `ya nombra el lote ${data.plotName}`
      : !field ? `sin campo claro (${named ?? 'no lo nombró'})`
      : plots.length < 2 ? `${field} tiene ${plots.length} lote(s)`
      : wholeKey ? `${wholeKey} es un total del registro` : null;
    const built = why ? null : await perPlotResults(command, data, plots);
    if (built && 'missingArea' in built) why = `rinde total y sin superficie en ${built.missingArea.join(', ')}`;
    if (why || !built || 'missingArea' in built) {
      console.log(`[INTERCEPT] ${command} all_plots: no reparto — ${why}`);
      out.push({ ...r, intent: { ...r.intent, data } as ParseResult['intent'] });
      continue;
    }
    console.log(`[INTERCEPT] ${command} all_plots: ${plots.length} lotes de ${field} (${plots.map((p) => p.name).join(', ')}) → una acción por lote${built.note ? ' (rinde repartido por superficie)' : ''}`);
    changed = true;
    out.push(...built.results.map((b) => ({ ...r, intent: b.intent })));
    if (built.note) notes.push(built.note);
  }
  if (!changed) {
    // Sin reparto: el flag se saca igual para que el handler no lo vea.
    for (let i = 0; i < results.length; i++) if (isAll(results[i])) results[i].intent = out[i].intent;
    return null;
  }
  return { results: out, notes };
}

/**
 * "¿En qué lote?" contestado con VARIOS lotes — "todos", "los tres", "todo el
 * campo", "Lote Uno, lote dos y lote tres" — en una actividad agro: una acción
 * por lote por el camino del compuesto (todo-o-nada, invariante 7). Si la
 * pregunta trae candidatos (`__candidatePlots`: "hoy cosechaste El Dos, El Tres
 * y El Uno"), "todos" son esos. Devuelve null si la respuesta no es eso o es
 * ambigua (sin campo y con varios campos, "los tres" en un campo de cuatro
 * lotes): sigue el camino normal.
 * Prod 12 oct 2026: "En todos" y "En los tres lotes" se buscaron como lotes.
 */
async function answerPendingWithSeveralPlots(
  text: string,
  ctx: ChannelContext,
  pendingAct: import('../middleware/pending-activities.js').PendingActivity,
): Promise<BotResponseItem[] | null> {
  if (!MULTI_PLOT_COMMANDS.has(pendingAct.command)) return null;
  const missing = pendingAct.missing ?? [];
  if (!missing.includes('plot') || missing.some((s) => s !== 'plot' && s !== 'field')) return null;
  const data = (pendingAct.data ?? {}) as Record<string, unknown>;
  const { collectivePlotAnswer } = await import('../utils/lexicon.js');
  const { resolvePlotList, mentionsEntityName } = await import('../utils/entity-matcher.js');
  // Solo respuestas peladas ("todos", "los tres", una lista de lotes). Una
  // frase con verbo ("Todos los lotes coseché") la interpreta el agente.
  const collective = collectivePlotAnswer(text);
  const all = (await agronomyRepository.findAllUserPlots(ctx.userId)) as PlotRef[];
  // El campo que nombra la respuesta ("todos los del campo 2") manda sobre el del pending.
  const fieldNames = [...new Set(all.map((p) => p.field_name))];
  const textFields = fieldNames.filter((f) => mentionsEntityName(text, f, 'campo'));
  const fieldName = (textFields.length === 1 ? textFields[0] : null)
    || (typeof data.fieldName === 'string' && data.fieldName) || (typeof data.field === 'string' && data.field) || null;
  const inField = fieldName ? all.filter((p) => compactEntityName(p.field_name) === compactEntityName(fieldName)) : [];
  const candidates = Array.isArray(data.__candidatePlots)
    ? all.filter((p) => (data.__candidatePlots as Array<{ id: number }>).some((c) => Number(c.id) === p.id))
    : [];
  let chosen: PlotRef[] | null = null;
  if (collective != null) {
    const scope = candidates.length >= 2 && (!fieldName || candidates.every((p) => inField.includes(p))) ? candidates
      : fieldName ? inField : (new Set(all.map((p) => p.field_name)).size === 1 ? all : []);
    if (scope.length < 2) return null;
    if (collective !== 'all' && collective !== scope.length) {
      console.log(`[INTERCEPT] pending ${pendingAct.command}: "${text.slice(0, 40)}" nombra ${collective} lotes y ${fieldName ?? 'el campo'} tiene ${scope.length} — no adivino`);
      return null;
    }
    chosen = scope;
  } else {
    const pool = candidates.length >= 2 ? candidates : inField.length > 0 ? inField : all;
    const names = resolvePlotList(text, pool.map((p) => p.name));
    if (!names) return null;
    chosen = names.map((n) => pool.find((p) => p.name === n)!);
  }
  const wholeKey = wholeRecordKey(data);
  const base = Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith('_')));
  // En un evento de hacienda la respuesta también dice A CUÁNTOS: "a todos" es
  // el grupo entero de cada lote. El handler lo lee del texto, así que la
  // respuesta viaja con el mensaje original.
  if (LIVESTOCK_EVENT_COMMANDS.has(pendingAct.command)) {
    base.originalText = `${String(base.originalText ?? '')} — ${text}`.trim();
  }
  const built = wholeKey ? null : await perPlotResults(pendingAct.command, base, chosen);
  if (!built || 'missingArea' in built) {
    // Respuesta entendida pero no repartible: se explica y la pregunta sigue
    // abierta (no se re-pregunta como si "todos" fuera un lote inexistente).
    const reason = !built
      ? `🤔 No puedo repartir ${wholeKey === 'loads' ? 'los camiones' : 'ese total'} entre ${chosen.length} lotes: decime en cuál fue.`
      : `🤔 Para repartir el rinde por superficie me falta la superficie de ${built.missingArea.map((n) => `*${n}*`).join(', ')}. Decime el rinde de cada lote, o cargá la superficie ("${built.missingArea[0]} tiene 50 ha").`;
    console.log(`[INTERCEPT] pending ${pendingAct.command}: "${text.slice(0, 40)}" = ${chosen.length} lotes pero no reparto (${wholeKey ?? 'sin superficie'})`);
    return [{ type: 'text', text: reason }];
  }
  console.log(`[INTERCEPT] pending ${pendingAct.command}: "${text.slice(0, 60)}" = ${chosen.length} lotes (${chosen.map((p) => p.name).join(', ')}) → una acción por lote${built.note ? ' (rinde repartido por superficie)' : ''}`);
  pendingActStore.clear(ctx.phone);
  const executor = new CompoundExecutor(domainRouter, financialHandler);
  const { value: result } = await runAsGroup(ctx.userId, built.results, () => executor.execute(built.results, ctx.userId, ctx.user, ctx.settings, text));
  if (result && built.note && Number(base.yieldKg) > 0) {
    await recordGroupYield(ctx.userId, chosen.map((p) => p.id), Number(base.yieldKg)).catch((e: Error) => console.warn('[GROUP] no pude anotar el rinde del grupo:', e.message));
  }
  const items: BotResponseItem[] = result ? await compoundResultItems(result, ctx.userId, ctx.phone) : [{ type: 'text', text: 'No pude registrarlo en esos lotes. Probá de nuevo.' }];
  if (result && built.note) {
    // La tabla del reparto ya dice el rinde de cada lote: no se repite un
    // "Rinde cargado" por lote.
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i] as { type: string; text?: string };
      if (it.type === 'text' && it.text?.startsWith('📊 *Rinde cargado*')) items.splice(i, 1);
    }
    items.unshift({ type: 'text', text: built.note });
  }
  await carryQueueForward(ctx, pendingAct.nextInQueue, items, 'respuesta con varios lotes');
  return items;
}

async function escalatePendingToAgent(
  text: string,
  ctx: ChannelContext,
  pendingAct: import('../middleware/pending-activities.js').PendingActivity,
): Promise<BotResponseItem[]> {
  const { phone, userId } = ctx;
  pendingActStore.clear(phone);

  // Datos ya confirmados, sin claves internas
  const data = Object.fromEntries(
    Object.entries(pendingAct.data ?? {}).filter(([k, v]) => v != null && !k.startsWith('_') && k !== 'command'),
  );
  const missing = (pendingAct.missing ?? []).join(', ');
  const rejected = pendingAct.lastRejected
    ? ` Contestó «${pendingAct.lastRejected.value}» como ${pendingAct.lastRejected.slot} pero no existe/no resolvió.`
    : '';

  // Inventario real cuando falta lote/campo — el agente necesita saber QUÉ hay
  let inventory = '';
  if ((pendingAct.missing ?? []).some((s) => s === 'plot' || s === 'field')) {
    try {
      const plots = await agronomyRepository.findAllUserPlots(userId);
      if (plots.length > 0) {
        inventory = ` Lotes existentes del usuario: ${plots.map((p: { name: string; field_name: string }) => `${p.name} (${p.field_name})`).join(', ')}.`;
      }
    } catch { /* sin inventario, el hint sigue sirviendo */ }
  }

  const contextTag = `[contexto: estaba completando ${pendingAct.command} con ${JSON.stringify(data)}; falta ${missing}]`;
  const hint =
    `RESCATE DE PENDING: el usuario intenta completar ${pendingAct.command} y el sistema no pudo resolver su respuesta 2 veces.${rejected}${inventory} ` +
    `NO repitas la misma pregunta. Explicale qué pasa y resolvé: si nombró un lote/campo que no existe, ofrecé crearlo (add_plot/add_field) o preguntale si quiso decir uno existente; si ahora tenés todos los datos, ejecutá la acción original completa.`;

  pendingEscalationHints.set(phone, hint);
  console.log(`[INTERCEPT] pending escalation → agent: ${pendingAct.command} missing=[${missing}] text="${text.slice(0, 60)}"`);
  const items = await processTextMessageInner(`${text} ${contextTag}`, ctx);
  await carryQueueForward(ctx, pendingAct.nextInQueue, items, 'rescate por agente');
  return items;
}

/**
 * Completa una corrección de la tarjeta contra la base (muta `corr`):
 *  - lote → plotId/fieldId reales. Antes cambiaba solo el NOMBRE y se guardaba
 *    en el lote viejo (FIN-1). Sin match: no se toca nada y se explica.
 *  - categoría → la del catálogo del usuario (o la parecida); una que no existe
 *    queda avisada en la tarjeta en vez de crearse callada (FIN-2).
 */
async function resolvePendingCorrection(
  corr: import('../middleware/pending-correction-interceptor.js').PendingCorrectionResult,
  pending: Record<string, unknown>,
  userId: UserId,
): Promise<{ reject?: string }> {
  const updated = corr.updatedPending as Record<string, unknown>;
  const data = updated.data as Record<string, unknown>;
  let note: string | undefined;
  if (corr.correctedPlot) {
    const { PlotDiscoveryService } = await import('../domain/plots/plot-discovery.service.js');
    const r = await new PlotDiscoveryService().resolveFromNames(userId, (pending.fieldName as string | null) ?? null, corr.correctedPlot);
    if (!r.plotId) {
      console.log(`[INTERCEPT] pending-correction: lote «${corr.correctedPlot}» no encontrado — la tarjeta queda igual`);
      return { reject: `🤔 No encontré el lote *${corr.correctedPlot}*. No cambié nada; decime el nombre como figura en *mis lotes*.` };
    }
    Object.assign(updated, { plotId: r.plotId, plotName: r.plotName, fieldId: r.fieldId, fieldName: r.fieldName });
    data.plotName = r.plotName;
    console.log(`[INTERCEPT] pending-correction: lote → ${r.plotName} (${r.plotId})`);
  }
  if (corr.correctedCategory) {
    const kind = pending.type === 'income' ? 'income' : 'expense';
    const { CategoryService } = await import('../domain/financial/category.service.js');
    const { CategoryRepository } = await import('../domain/financial/category.repository.js');
    const cs = new CategoryService(new CategoryRepository());
    const m = await cs.match(Number(userId), kind, corr.correctedCategory, 'exact');
    const similar = m.kind === 'matched' ? null : await cs.findSimilar(Number(userId), kind, corr.correctedCategory);
    if (m.kind === 'matched') data.category = m.category.name;
    else if (similar) data.category = similar.name;
    else note = `⚠️ *${corr.correctedCategory}* no es una de tus categorías: si confirmás, la creo.`;
  }
  if (corr.correctedPlot || corr.correctedCategory) {
    const { renderCorrectionCard } = await import('../middleware/pending-correction-interceptor.js');
    const card = renderCorrectionCard(updated, note);
    corr.body = card.body;
    corr.buttons = card.buttons;
  }
  return {};
}

/** Tips tras confirmar un gasto/ingreso (la confirmación bypasea el router). */
async function appendTipAfterConfirm(
  pending: { type?: string } | null | undefined,
  response: HandlerResponse,
  userId: UserId,
  user: ChannelContext['user'],
): Promise<void> {
  try {
    const command = pending?.type === 'income' ? 'log_income' : pending?.type === 'expense' ? 'log_expense' : null;
    if (!command) return;
    const tip = await tipEngine.maybeGetTip({ command } as ParsedCommand, response, Number(userId), user as import('../types/index.js').User);
    if (tip) response.messages = [...(response.messages ?? []), tip];
  } catch { /* fail-open */ }
}

// ============================================================
// handleInteractiveReply — manejo canónico de botones
// ============================================================

// Respuesta única para taps sobre botones vencidos/desconocidos. REGLA: un tap
// NUNCA se responde con silencio (return []) — en Telegram los botones viejos
// persisten para siempre y un [] deja al usuario mirando el spinner. Los
// payloads con token (callbackPayloadStore) expiran a los 10 min; los flows y
// pendings tienen su propio TTL — todos esos caminos muertos terminan acá.
const STALE_BUTTON_ITEM: BotResponseItem = {
  type: 'text',
  text: '⏰ Ese botón ya venció (era de una conversación anterior). No hice ningún cambio.\nEscribime lo que necesitás y lo resolvemos — o mandá *menú*.',
};

/**
 * Red de rescate para taps vencidos: si hay un registro financiero PENDIENTE
 * vivo, re-ofrecerlo en el mismo mensaje — un botón stale mataba el pending y
 * el gasto de $3,6M se perdía sin registro (test de fuego Ago 2026).
 */
function staleButtonWithRescue(phone: string): BotResponseItem[] {
  try {
    const pending = pendingStore.get(phone) as unknown as { data?: { category?: string; amount?: number; currency?: string } } | undefined;
    const d = pending?.data;
    if (d && Number(d.amount) > 0) {
      return [STALE_BUTTON_ITEM, {
        type: 'text',
        text: `📌 Ojo: seguís teniendo pendiente *${d.category || 'un registro'}* por *${d.currency === 'USD' ? 'USD ' : '$'}${Number(d.amount).toLocaleString('es-AR')}*. Decime el lote, o *"a nivel campo"*, o *confirmar*.`,
      }];
    }
  } catch { /* best-effort */ }
  return [STALE_BUTTON_ITEM];
}

/**
 * Botones "Sí, cargar / Sí, descontar" de stock: el id del botón es el del
 * registro que lo originó (gasto, cosecha, actividad, venta) y el pendiente
 * guarda ese mismo id. Si no coinciden, el botón es de una operación anterior:
 * antes cargaba el producto de OTRA compra (la pendiente). Y sin pendiente,
 * tres de estos botones contestaban "cargado" sin escribir nada (auditoría oct
 * 2026, CONV-4). Devuelve la respuesta honesta, o null si el tap corresponde.
 */
function staleStockTap(
  callbackId: string,
  pending: Record<string, unknown> | undefined,
  sourceKey: string,
  what: string,
): BotResponseItem[] | null {
  const buttonId = callbackId.match(/_(\d+)$/)?.[1] ?? null;
  if (!pending) {
    console.log(`[INTERCEPT] ${callbackId}: sin pendiente — NO se toca el stock`);
    return [{ type: 'text', text: `⚠️ Esa operación ya no está disponible (pasó mucho tiempo o se reinició el sistema). *No ${what}.*\nSi querés hacerlo, decímelo con el producto y la cantidad.` }];
  }
  const pendingId = pending[sourceKey];
  if (buttonId && buttonId !== '0' && pendingId != null && String(pendingId) !== buttonId) {
    console.log(`[INTERCEPT] ${callbackId}: botón de otra operación (pendiente ${sourceKey}=${String(pendingId)}) — NO se toca el stock`);
    return [{ type: 'text', text: `⏰ Ese botón era de una operación anterior. *No ${what}.*\nSi querés hacerlo, decímelo con el producto y la cantidad.` }];
  }
  return null;
}

/**
 * ¿El tap "Confirmar" de borrado coincide con la confirmación pendiente? Si
 * coincide la consume (un solo uso). Con fieldName null en el pendiente (lotes
 * homónimos: el usuario elige el campo en el botón) vale cualquier campo.
 */
function takeDeleteConfirm(phone: string, kind: 'field' | 'plot', fieldName: string, plotName: string | null): boolean {
  const pend = pendingDeleteConfirmStore.get(phone);
  const same = (x: string | null | undefined, y: string | null) => compactEntityName(x ?? '') === compactEntityName(y ?? '');
  const ok = !!pend && pend.kind === kind
    && (pend.fieldName == null || same(pend.fieldName, fieldName))
    && (kind === 'field' || same(pend.plotName, plotName));
  if (!ok) {
    console.log(`[INTERCEPT] confirm_delete_${kind} sin confirmación pendiente que coincida (phone=${phone}, campo=${fieldName}, lote=${plotName ?? '-'}) — no se borra`);
    return false;
  }
  pendingDeleteConfirmStore.clear(phone);
  return true;
}

/**
 * El pendingStore también guarda dos cosas que NO son un gasto: la
 * confirmación de un borrado (`_destructiveCommand`) y el aviso de campo
 * duplicado (`_fieldDuplicate`), ambas con un "gasto" de monto 0 de relleno.
 * Un "Confirmar" financiero viejo (botón confirm_pending) o un "sí" suelto
 * frente al aviso de duplicado las mandaba a handleConfirm, que intentaba
 * guardar ese gasto de $0: excepción chk_expenses_amount_positive y el borrado
 * pendiente se perdía (auditoría oct 2026, FIN-18 / CONV-23). Acá se vuelve a
 * mostrar la pregunta real, sin tocar el pendiente.
 */
function nonFinancialPendingReply(pending: unknown): BotResponseItem[] | null {
  const p = pending as Record<string, unknown> | undefined;
  if (!p) return null;
  if (p._fieldDuplicate) {
    const dup = p._fieldDuplicate as { name: string; city: string | null };
    console.log(`[INTERCEPT] confirmación financiera sobre aviso de campo duplicado (${dup.name}) — se re-pregunta`);
    const buttons: InteractiveButton[] = [];
    if (dup.city) buttons.push({ id: 'field_dup_update', title: 'Actualizar ubic.' });
    buttons.push({ id: 'field_dup_rename', title: 'Otro nombre' }, { id: 'field_dup_cancel', title: 'Cancelar' });
    return [interactiveButtons(`Ya existe un campo llamado *${dup.name}*. ¿Qué querés hacer?`, buttons)];
  }
  return null;
}

export async function handleInteractiveReply(
  callbackId: string,
  ctx: ChannelContext,
): Promise<BotResponseItem[]> {
  // Un token de botón solo lo puede usar el usuario al que se le mandó.
  return runWithCallbackOwner(ctx.userId, async () => {
    await hydrateCallbackState(ctx.userId);
    try { return mergePromptItems(await finishCards(await handleInteractiveReplyInner(callbackId, ctx), ctx.phone)); }
    finally { await flushCallbackState(); }
  });
}

/**
 * Registra como labor lo que pedía una orden de aplicación: una fumigación o
 * fertilización por producto, en el lote de la orden, con su dosis. Todo o
 * nada, y una sola vez por orden (`claimForLabor`). Una orden con fecha de
 * aplicación futura no se registra: todavía es un plan (invariante 12).
 */
async function registerOrderLabor(orderId: number, kind: OrderLaborKind, userId: UserId, user: ChannelContext['user'], settings: ChannelContext['settings']): Promise<BotResponseItem[]> {
  const order = await applicationOrderService.getForUser(Number(userId), orderId);
  if (!order) return [{ type: 'text', text: 'No encontré esa orden de aplicación.' }];
  const today = getTodayISO();
  if (order.application_date && order.application_date > today) {
    return [{ type: 'text', text: `📅 La orden N.º ${order.order_number} es para el ${formatDateAR(order.application_date)}: todavía no la registro como hecha. Cuando se aplique, volvé a tocar el botón o contámelo.` }];
  }
  if (order.labor_registered_at) {
    return [{ type: 'text', text: `ℹ️ La labor de la orden N.º ${order.order_number} ya estaba registrada. No la cargué de nuevo.` }];
  }
  const label = kind === 'fertilization' ? 'fertilización' : 'fumigación';
  try {
    const lines = await withTransaction(async () => {
      const claimed = await applicationOrderService.claimForLabor(Number(userId), orderId);
      if (!claimed) throw new OrderLaborError('Esa orden ya se registró, o su lote ya no existe.');
      const done: string[] = [];
      for (const p of claimed.products) {
        const response = await domainRouter.routeCommand({
          command: kind === 'fertilization' ? 'log_fertilization' : 'log_spraying',
          product: p.product, quantity: p.dose, unit: p.unit,
          plotName: claimed.current_plot, fieldName: claimed.current_field,
          eventDate: claimed.application_date ?? null,
          notes: `Orden de aplicación N.º ${claimed.order_number} · ${claimed.contractor}`,
          _bulkMode: true, __fromForm: true,
          originalText: `[orden de aplicación ${claimed.order_number}] ${label} con ${p.product}`,
        } as unknown as ParsedCommand, userId, user, { ...settings, confirm_before_save: false });
        if (!response || response.saveFailed || response.sideEffects?.setPendingActivity || /^\s*❌/.test(response.messages?.[0] ?? '')) {
          throw new OrderLaborError(response?.messages?.[0] ?? `No pude registrar ${p.product}.`);
        }
        done.push(`🧴 ${p.product}${p.dose != null ? ` — ${p.dose.toLocaleString('es-AR')} ${p.unit ?? ''}`.trimEnd() : ''}`);
      }
      console.log(`[ORDER] labor de la orden ${claimed.order_number} (id ${orderId}) registrada: ${kind} × ${done.length} (user=${userId})`);
      return { done, order: claimed };
    });
    return [{
      type: 'text',
      text: [
        `✅ *${label.charAt(0).toUpperCase()}${label.slice(1)} registrada* desde la orden N.º ${lines.order.order_number}`,
        `📍 lote ${lines.order.current_plot} (${lines.order.current_field})`,
        ...lines.done,
        `📅 ${formatDateAR(lines.order.application_date ?? today)}`,
      ].join('\n'),
    }];
  } catch (err) {
    if (!(err instanceof OrderLaborError)) throw err;
    console.log(`[INTERCEPT] labor de la orden ${orderId} no registrada: ${err.message.slice(0, 120)}`);
    return [{ type: 'text', text: `No registré la labor de la orden N.º ${order.order_number}: ${err.message.replace(/^\s*❌\s*/, '')}` }];
  }
}
class OrderLaborError extends Error {}

async function handleInteractiveReplyInner(
  rawCallbackId: string,
  ctx: ChannelContext,
): Promise<BotResponseItem[]> {
  const { userId, user, settings, phone } = ctx;
  let callbackId = rawCallbackId;
  console.log(`[${ctx.channel}] INTERACTIVE:`, callbackId);

  // Confirmar / Cancelar de una tarjeta: el botón apunta a SU tarjeta (por id,
  // o la única que salió con botones sin id). Se la pasa al frente y sigue el
  // camino de siempre. Antes un botón viejo confirmaba la tarjeta más nueva.
  const cardTap = callbackId.match(/^(confirm_pending|cancel_pending)(?:_([a-z0-9]+))?$/);
  if (cardTap && pendingStore.count(phone) > 0) {
    if (!pendingStore.select(phone, cardTap[2] ?? null)) {
      console.log(`[INTERCEPT] botón de una tarjeta que ya no está pendiente: user=${userId} ${callbackId}`);
      return [{ type: 'text', text: 'ℹ️ Ese registro ya no está pendiente: lo confirmaste o lo cancelaste antes. No hice ningún cambio.' }];
    }
    callbackId = cardTap[1];
  } else if (cardTap) {
    callbackId = cardTap[1];
  }

  conversationObserver.logMessageReceived(userId, { phone, messageType: 'interactive', messageLength: callbackId.length });

  {
    const blocked = await blockedAccountReply(userId, `tap=${callbackId}`);
    if (blocked) return blocked;
  }

  {
    const draftReply = await handleFlowDraftTap(callbackId, ctx);
    if (draftReply) return draftReply;
  }

  // Baja de la cuenta por chat (delete_my_account). Antes del corte por prueba
  // vencida: darse de baja no depende de estar al día. El token está atado a
  // este usuario (callbackPayloadStore) y vence a los 10 min.
  if (callbackId.startsWith('acct_del_ok_')) {
    const raw = callbackPayloadStore.get(callbackId.slice('acct_del_ok_'.length));
    let payload: { kind?: string; userId?: number } | null = null;
    try { payload = raw ? JSON.parse(raw) : null; } catch { payload = null; }
    const fresh = typeof (payload as { ts?: number } | null)?.ts === 'number' && Date.now() - (payload as { ts: number }).ts <= 10 * 60_000;
    if (payload?.kind !== 'delete_my_account' || Number(payload.userId) !== Number(userId) || !fresh) {
      console.log(`[INTERCEPT] acct_del_ok vencido o ajeno user=${userId}`);
      return [{ type: 'text', text: '⏰ Ese botón ya venció — *no borré nada*. Si querés dar de baja tu cuenta, escribí *borrar mi cuenta*.' }];
    }
    const { AccountDeletionService } = await import('../domain/auth/account-deletion.service.js');
    await new AccountDeletionService().deleteFromChat(userId);
    console.log(`[ACCOUNT] user=${userId} dio de baja su cuenta por chat (${ctx.channel})`);
    return [{ type: 'text', text: '✅ Listo, tu cuenta fue dada de baja. Gracias por usar el bot.\n\nSi algún día querés volver, escribime y arrancamos de cero.' }];
  }

  // Prueba vencida: los botones no pasaban por ningún control de acceso (un
  // `cat_pick_` guardaba el gasto igual). Solo pasan los que llevan a un
  // comando permitido con la prueba vencida (menú, plan, invitación…).
  {
    const expired = await trialExpiredReply(userId, () => {
      const intent = interactiveRouter.route(callbackId) as { type?: string; data?: { command?: string } } | null;
      const cmd = intent?.type === 'command' ? intent.data?.command : undefined;
      return !!cmd && EXPIRED_ALLOWED_COMMANDS.has(cmd);
    }, `tap=${callbackId}`);
    if (expired) return expired;
  }

  // Taps que ACUMULAN sobre una fila existente son de un solo uso: una segunda
  // entrega del mismo botón (doble toque, solape de deploy) no deja una fila
  // duplicada y visible sino un número inflado e indistinguible del real.
  // Ver middleware/one-shot-callbacks.ts.
  if (isOneShotCallback(callbackId) && !consumeOnce(userId, callbackId)) {
    console.log(`[INTERCEPT] tap repetido ignorado user=${userId} cb=${callbackId}`);
    return [{ type: 'text', text: repeatedTapMessage(callbackId) }];
  }

  // Branches específicos del canal (doc_* en tg/wa) — primero, para que el
  // canal pueda interceptar sus propios callbacks.
  if (ctx.handleDocCallback) {
    const channelItems = await ctx.handleDocCallback(callbackId, ctx);
    if (channelItems !== null) return channelItems;
  }

  // Taps del formulario conversacional (cform_*): la sesión se resuelve solo
  // entre las del usuario que tapeó; un tap viejo o duplicado se explica.
  if (callbackId.startsWith('cform_')) {
    const formItems = await handleFormTap(callbackId, ctx, formConversationDeps(ctx));
    if (formItems) {
      conversationLogger.log(userId, phone, `[${callbackId}]`, formItems[0]?.text ?? formItems[0]?.interactive?.body ?? null, 'tap', 'form_conversation', null, null, false, null, formItems.some(i => i.type === 'interactive'), null, null, null, ctx.channel).catch(() => {});
      return formItems;
    }
  }

  // --- Flow callbacks ---
  if (callbackId.startsWith('flow_')) {
    const flowCtx = await conversationEngine.getFlowContext(userId);

    if (callbackId === 'flow_confirm') {
      const result = await conversationEngine.executeConfirm(userId, flowCtx);
      applySideEffects(result.response.sideEffects, phone);
      return collectResponse(result.response);
    }
    if (callbackId === 'flow_cancel') {
      await conversationEngine.clearFlow(userId);
      const menuResponse = await systemHandler.handleCommand({ command: 'menu' }, userId, user, settings);
      return [
        { type: 'text', text: '❌ Operación cancelada.' },
        ...collectResponse(menuResponse),
      ];
    }
    if (callbackId === 'flow_skip') {
      const result = await conversationEngine.skipStep(userId, flowCtx);
      if (result.nextContext) await conversationEngine.setFlowContext(userId, result.nextContext);
      return collectResponse(result.response);
    }
    if (callbackId === 'flow_back') {
      const result = await conversationEngine.goBack(userId, flowCtx);
      if (result.nextContext) await conversationEngine.setFlowContext(userId, result.nextContext);
      return collectResponse(result.response);
    }
    if (callbackId.startsWith('flow_new_')) {
      const flowName = callbackId.replace('flow_new_', '') + '_flow';
      // Block financial/rainfall/activity flows if no fields or no plots
      if (['expense_flow', 'income_flow', 'rainfall_flow', 'activity_flow'].includes(flowName)) {
        const prereq = await hasNoPrerequisites(userId);
        if (prereq.blocked) return prereq.items!;
      }
      // field_flow necesita saber el canal para el paso de ubicación (mapa/share).
      const prefillData = flowName === 'field_flow' ? { _channel: ctx.channel, _channelId: phone } : undefined;
      // Un solo colector: la pregunta pendiente que había queda descartada CON
      // aviso. Antes quedaban dos abiertas y la respuesta caía en cualquiera (CONV-21).
      const parked = pendingActStore.get(phone);
      if (parked) {
        console.log(`[INTERCEPT] flow_new_ con pending abierto (${parked.command}) — se descarta con aviso`);
        pendingActStore.clear(phone);
      }
      const result = await conversationEngine.startFlow(userId, flowName as FlowState, prefillData);
      conversationObserver.logFlowStarted(userId, flowName, { trigger: 'interactive_button' });
      const flowItems = collectResponse(result.response);
      return parked
        ? [{ type: 'text', text: 'ℹ️ Dejé de lado la pregunta que tenía abierta para arrancar esto.' }, ...flowItems]
        : flowItems;
    }
    // flow_field_loc_ → location method buttons, pass full ID to flow engine.
    // Solo al paso que los muestra: un teclado viejo tocado en el paso "nombre"
    // creó en prod un campo llamado "flow_field_loc_city" (6 sep 2026).
    if (callbackId.startsWith('flow_field_loc_') && flowCtx.state !== 'idle') {
      const curField = conversationEngine.getCurrentStepField(flowCtx);
      if (curField !== 'locationMethod') {
        console.log(`[INTERCEPT] flow tap '${callbackId}' ignorado: el paso actual es '${curField ?? flowCtx.state}' (botón viejo o duplicado)`);
        return [STALE_BUTTON_ITEM];
      }
      const result = await conversationEngine.processFlowMessage(userId, callbackId, flowCtx);
      if (result.nextContext) {
        await conversationEngine.setFlowContext(userId, result.nextContext);
      } else {
        await conversationEngine.clearFlow(userId);
      }
      return collectResponse(result.response);
    }
    // Tap "🏠 Dejar a nivel campo" del picker de lote (gastos/ingresos): mismo
    // efecto que escribir "a nivel campo" — commit sin lote (fricción QA Jul
    // 2026: la fila no existía en el flow single; el bulk sí la tenía).
    if (callbackId === 'flow_plot_field_level' && flowCtx.state !== 'idle') {
      const committed = await commitFinancialFlowFieldLevel(userId, flowCtx, phone);
      if (committed.length > 0) return committed;
      // No era un flow financiero commiteable — seguir el camino normal (el
      // valor "field level" no matchea ningún lote y el flow re-pregunta).
    }
    // flow_cat_, flow_field_, flow_activity_ → feed into flow
    // Cada prefijo lleva intención de slot: solo puede responder el paso que le
    // corresponde. Un duplicado que llega un paso tarde (doble tap, retry de
    // Telegram, overlap de contenedores en deploy — el dedup in-process no
    // cubre ninguno con ids distintos) NO debe caer en otro slot: en prod un
    // flow_plot_norte duplicado se consumió como Producto="norte" (Ago 2026).
    const FLOW_TAP_EXPECTED_FIELDS: Record<string, string[]> = {
      flow_activity_: ['activityType'],
      flow_cat_: ['category'],
      flow_field_: ['fieldName', 'plotName'],
      flow_plot_: ['plotName'],
    };
    const prefixes = ['flow_cat_', 'flow_field_', 'flow_plot_', 'flow_activity_'] as const;
    for (const prefix of prefixes) {
      if (callbackId.startsWith(prefix)) {
        if (flowCtx.state !== 'idle') {
          const curField = conversationEngine.getCurrentStepField(flowCtx);
          const expected = FLOW_TAP_EXPECTED_FIELDS[prefix];
          if (curField && expected && !expected.includes(curField)) {
            console.log(`[INTERCEPT] flow tap '${callbackId}' ignorado: el paso actual es '${curField}' y no acepta ${prefix} (tap duplicado o botón viejo)`);
            return [];
          }
        }
        let value = callbackId.replace(prefix, '');
        if (prefix === 'flow_plot_') {
          // Handle field__plot format for duplicate plot names across fields
          // e.g. "don_pedro__1a" → plot="1a", fieldHint="don pedro"
          const doubleSepIdx = value.indexOf('__');
          if (doubleSepIdx > 0) {
            const fieldHint = value.slice(0, doubleSepIdx).replace(/_/g, ' ');
            value = value.slice(doubleSepIdx + 2).replace(/_/g, ' ');
            // Store field hint in flow data so execute() can disambiguate
            if (flowCtx.state !== 'idle') {
              flowCtx.data._resolvedFieldHint = fieldHint;
              await conversationEngine.setFlowContext(userId, flowCtx);
            }
          } else {
            value = value.replace(/_/g, ' ');
          }
        } else if (prefix === 'flow_field_') {
          value = value.replace(/_/g, ' ');
        }
        if (flowCtx.state !== 'idle') {
          const result = await conversationEngine.processFlowMessage(userId, value, flowCtx);
          if (result.nextContext) {
            await conversationEngine.setFlowContext(userId, result.nextContext);
          } else {
            await conversationEngine.clearFlow(userId);
          }
          applySideEffects(result.response.sideEffects, phone);
          return collectResponse(result.response);
        }
        // Sin flow pero con un PENDING que espera justamente ese slot (el
        // "¿de qué campo?" del gasto de nivel campo ofrece botones
        // flow_field_*): el tap es la respuesta al slot, no un botón viejo.
        const pendingForTap = pendingActStore.get(phone);
        const slotForPrefix = prefix === 'flow_field_' ? 'field' : prefix === 'flow_plot_' ? 'plot' : null;
        if (slotForPrefix && pendingForTap?.missing?.includes(slotForPrefix)) {
          console.log(`[INTERCEPT] tap ${callbackId} responde el slot '${slotForPrefix}' del pending ${pendingForTap.command}`);
          return processTextMessage(value, ctx);
        }
      }
    }
    // Botón flow_* sin flow activo (formulario cerrado/expirado). Antes:
    // return [] → SILENCIO total en Telegram (los botones viejos persisten
    // para siempre). NUNCA silencio en un tap.
    console.warn(`[INTERCEPT] tap flow_* sin flow activo: ${callbackId} (phone=${phone})`);
    return staleButtonWithRescue(phone);
  }

  if (callbackId.startsWith('undo_del_')) return undoDelete(callbackId.slice('undo_del_'.length), userId);
  const orderPdf = /^apporder_pdf_(\d+)$/.exec(callbackId);
  if (orderPdf) {
    return collectResponse(await new ApplicationOrderHandler().handleCommand({ command: 'application_order_pdf', orderId: Number(orderPdf[1]) } as unknown as ParsedCommand, userId));
  }
  // "¿La aplicación ya se hizo?" → registra la labor de la orden (una sola vez).
  const orderLabor = ORDER_LABOR_BUTTON_RE.exec(callbackId);
  if (orderLabor) {
    const reply = await registerOrderLabor(Number(orderLabor[2]), orderLabor[1] === 'f' ? 'fertilization' : 'spraying', userId, user, settings);
    conversationLogger.log(userId, phone, `[${callbackId}]`, reply[0]?.text ?? null, 'tap', 'register_order_labor', null, null, false, 0, false, null, null, undefined, ctx.channel).catch(() => {});
    return reply;
  }
  const autoUndo = /^undo_auto_(expense|income)_(\d+)$/.exec(callbackId);
  if (autoUndo) return undoAutoSaved(autoUndo[1] as 'expense' | 'income', Number(autoUndo[2]), userId);

  // «Sin precio»: ESA pregunta se cierra de verdad (antes seguía 30 minutos y el
  // número siguiente se guardaba como precio); lo que está en cola se pregunta.
  if (callbackId === 'lv_price_skip') {
    const asking = pendingActStore.get(phone) as PendingActivity | undefined;
    if (asking?.command !== 'set_livestock_price') return [STALE_BUTTON_ITEM];
    return closePriceQuestion(userId, phone, asking);
  }

  // --- Destructive command confirmation ---
  if (callbackId.startsWith('confirm_destructive_')) {
    const pendingAction = pendingStore.get(phone) as any;
    // El botón lleva el comando que confirma: un "Confirmar" viejo de OTRO
    // borrado no ejecuta el que quedó pendiente ahora.
    const tappedCommand = callbackId.slice('confirm_destructive_'.length);
    if (pendingAction?._destructiveCommand && pendingAction._destructiveCommand.command !== tappedCommand) {
      console.log(`[INTERCEPT] confirm_destructive_${tappedCommand} viejo con otro borrado pendiente (${pendingAction._destructiveCommand.command}) — se re-muestra`);
      return askDestructiveConfirmation(pendingAction._destructiveCommand, userId, phone);
    }
    pendingStore.clear(phone);
    if (pendingAction?._destructiveCommand) {
      const deleted = await executeDestructive(pendingAction._destructiveCommand, userId, phone, user, settings);
      if (deleted) return deleted;
    }
    console.warn(`[INTERCEPT] confirm_destructive sin pending (phone=${phone})`);
    return [{ type: 'text', text: '⚠️ Esa confirmación ya venció — *no borré nada*. Si querés borrarlo, pedímelo de nuevo.' }];
  }

  // --- Condición de pago de una compra (payment.service.ts) ---
  if (callbackId.startsWith(PAYMENT_PREFIX)) {
    const tap = readPaymentTap(callbackId);
    if (!tap) return [{ type: 'text', text: '⏰ Esa pregunta ya venció. Escribí *mis deudas* para ver tus compras a pagar.' }];
    if (tap.status === 'partial') {
      const ask = '💵 ¿Cuánto pagaste hasta ahora? El resto queda como deuda.';
      applySideEffects({ setPendingActivity: { command: 'register_payment', data: { command: 'register_payment', expenseId: tap.expenseId }, missing: ['amount'], askPrompt: ask } } as never, phone);
      await setPaymentCondition(userId, tap.expenseId, 'pending');
      return [{ type: 'text', text: ask }];
    }
    const done = await setPaymentCondition(userId, tap.expenseId, tap.status);
    if (!done) return [{ type: 'text', text: 'No encontré esa compra. No cambié nada.' }];
    const money = formatMoney(done.outstanding, done.currency);
    const text = tap.status === 'paid'
      ? `💵 Listo: *${done.category}* quedó como *pagado*.`
      : `📅 Listo: *${done.category}* queda como deuda de *${money}* (${tap.status === 'credit' ? 'a crédito' : 'pendiente de pago'}). Escribí *mis deudas* para verla o registrar un pago.`;
    conversationLogger.log(userId, phone, `[${callbackId}]`, text, 'command', 'set_payment_condition', null, null, false, null, false, null, null, null, ctx.channel).catch(() => {});
    return [{ type: 'text', text }];
  }
  // Pagar una deuda: desde "mis deudas" (sin monto: se pregunta) o desde
  // "¿es el pago de esa deuda?" (con monto: se registra).
  if (callbackId.startsWith(DEBT_PREFIX)) {
    const raw = callbackPayloadStore.get(callbackId.slice(DEBT_PREFIX.length));
    const p = raw ? JSON.parse(raw) as { expenseId?: number; amount?: number } : null;
    if (!p?.expenseId) return [{ type: 'text', text: '⏰ Ese botón ya venció. Escribí *mis deudas* para verlas de nuevo.' }];
    if (!(Number(p.amount) > 0)) {
      const ask = '💵 ¿Cuánto pagaste de esa compra? (el total o una parte)';
      applySideEffects({ setPendingActivity: { command: 'register_payment', data: { command: 'register_payment', expenseId: p.expenseId }, missing: ['amount'], askPrompt: ask } } as never, phone);
      return [{ type: 'text', text: ask }];
    }
    const r = await addPayment(userId, p.expenseId, Number(p.amount));
    if (!r.ok) return [{ type: 'text', text: r.reason === 'too_much' ? `⚠️ Eso es más de lo que debés (saldo: ${formatMoney(r.outstanding ?? 0, r.currency)}). No registré nada.` : 'No encontré esa compra. No registré nada.' }];
    return [{ type: 'text', text: r.outstanding > 0
      ? `💵 Pago registrado: *${formatMoney(Number(p.amount), r.currency)}* de ${r.category}. Queda un saldo de *${formatMoney(r.outstanding, r.currency)}*.\n_No cargué un gasto nuevo: la compra ya estaba._`
      : `💵 Pago registrado: *${formatMoney(Number(p.amount), r.currency)}* de ${r.category}. ✅ Esa compra quedó paga.\n_No cargué un gasto nuevo: la compra ya estaba._` }];
  }

  // --- Varios gastos / ingresos: corregir uno ---
  if (callbackId.startsWith(MONEY_BATCH_EDIT_PREFIX)) {
    const picker = moneyBatchPicker(callbackId);
    if (!picker) return [{ type: 'text', text: '⏰ Esa confirmación ya venció. No guardé nada: mandámelo de nuevo.' }];
    return [{ type: 'interactive', interactive: picker } as BotResponseItem];
  }
  if (callbackId.startsWith(MONEY_BATCH_PICK_PREFIX)) {
    const split = splitMoneyBatch(callbackId);
    if (!split) {
      console.log(`[INTERCEPT] corregir un registro de una tarjeta vencida: user=${userId}`);
      return [{ type: 'text', text: '⏰ Esa confirmación ya venció. No guardé nada: mandámelo de nuevo.' }];
    }
    console.log(`[INTERCEPT] tarjeta de varios registros: uno sale a corregirse, quedan ${split.rest?.results.length ?? 0} esperando`);
    const items: BotResponseItem[] = [];
    // Primero lo que queda esperando; al final el que se corrige, así lo que el
    // usuario escriba después ("no, eran 90") le habla a ese.
    if (split.rest) items.push({ type: 'interactive', interactive: moneyBatchConfirmation(split.rest) } as BotResponseItem);
    items.push(...(isMoneyRecord(split.picked)
      ? await singleMoneyItems(split.picked, split.text, ctx, userId, phone, user, settings)
      : await singleActionItems(split.picked, ctx, userId, phone, user, settings)));
    conversationLogger.log(userId, phone, `[${callbackId}]`, 'corregir un registro de la tarjeta', 'tap', 'money_batch_edit', null, null, false, null, true, null, null, null, ctx.channel).catch(() => {});
    return items;
  }

  // --- Varios gastos / ingresos confirmados: se guardan todos o ninguno ---
  if (callbackId.startsWith(MONEY_BATCH_PREFIX)) {
    const plan = readMoneyBatch(callbackId);
    if (!plan) {
      console.log(`[INTERCEPT] confirmación de varios registros vencida: user=${userId}`);
      return [{ type: 'text', text: '⏰ Esa confirmación ya venció. No guardé nada: mandámelo de nuevo.' }];
    }
    const executor = new CompoundExecutor(domainRouter, financialHandler);
    // Quedó uno solo (los demás salieron a corregirse): se guarda por el camino
    // de un registro, ya confirmado.
    if (plan.results.length === 1) {
      console.log('[INTERCEPT] registro confirmado desde la tarjeta: 1');
      return isMoneyRecord(plan.results[0])
        ? singleMoneyItems(plan.results[0], plan.text, ctx, userId, phone, user, settings, { confirmed: true })
        : singleActionItems(plan.results[0], ctx, userId, phone, user, settings, { confirmed: true });
    }
    // Ya se confirmó acá: con un solo registro el handler no vuelve a preguntar.
    const result = await executor.execute(plan.results, userId, user, { ...settings, confirm_before_save: false } as typeof settings, plan.text);
    if (!result) return [{ type: 'text', text: 'No pude guardar esos registros. No quedó nada a medias: probá de nuevo.' }];
    const items = await compoundResultItems(result, userId, phone);
    conversationLogger.log(userId, phone, `[${callbackId}]`, result.messages.join('\n\n') || null, 'command', 'compound', null, null, false, null, false, null, null, null, ctx.channel).catch(() => {});
    console.log(`[INTERCEPT] varios registros de plata confirmados: ${plan.results.length}`);
    return items;
  }

  // --- Operación agrupada confirmada: se registra todo junto o nada ---
  if (callbackId.startsWith(GROUP_CONFIRM_PREFIX)) {
    const plan = readGroupPlan(callbackId);
    if (!plan) {
      console.log(`[INTERCEPT] confirmación de operación agrupada vencida: user=${userId}`);
      return [{ type: 'text', text: '⏰ Esa confirmación ya venció. No registré nada: mandámelo de nuevo.' }];
    }
    const executor = new CompoundExecutor(domainRouter, financialHandler);
    const { value: result, groupId } = await runAsGroup(userId, plan.results, () => executor.execute(plan.results, userId, user, settings, plan.text));
    if (!result) return [{ type: 'text', text: 'No pude registrarlo en esos lotes. No quedó nada a medias: probá de nuevo.' }];
    const items = await compoundResultItems(result, userId, phone);
    for (const note of [...plan.notes].reverse()) items.unshift({ type: 'text', text: note });
    groupHarvestMessages(items, plan.results);
    conversationLogger.log(userId, phone, `[${callbackId}]`, result.messages.join('\n\n') || null, 'command', 'compound', null, null, false, null, false, null, null, null, ctx.channel).catch(() => {});
    console.log(`[INTERCEPT] operación agrupada confirmada: ${plan.command} × ${plan.results.length} (grupo ${groupId ?? 'sin eventos nuevos'})`);
    return items;
  }

  // --- Botón que contesta la pregunta abierta con un texto sin ambigüedad ---
  if (callbackId.startsWith(ANSWER_PREFIX)) {
    const answer = readAnswer(callbackId);
    const open = pendingActStore.get(phone);
    if (!answer || open?.command !== answer.answers) {
      console.log(`[INTERCEPT] botón de respuesta sin pregunta abierta: user=${userId} ${callbackId}`);
      return [{ type: 'text', text: 'ℹ️ Esa pregunta ya estaba contestada. No hice ningún cambio.' }];
    }
    return processTextMessage(answer.text, ctx);
  }

  // --- "Ahora no" / "No" / "No, ya está": cada botón trae su respuesta ---
  if (callbackId.startsWith(DISMISS_PREFIX)) {
    const dismiss = readDismiss(callbackId);
    if (!dismiss) {
      console.log(`[INTERCEPT] botón de descarte vencido: user=${userId} ${callbackId}`);
      return [{ type: 'text', text: '⏰ Ese botón ya venció. No hice ningún cambio.' }];
    }
    const open = pendingActStore.get(phone);
    if (dismiss.closes && open?.command === dismiss.closes) {
      pendingActStore.clear(phone);
      console.log(`[INTERCEPT] descarte: se cierra la pregunta abierta de ${dismiss.closes} (user=${userId})`);
    }
    conversationLogger.log(userId, phone, `[${callbackId}]`, dismiss.reply, 'command', 'dismiss', null, null, false, null, false, null, null, null, ctx.channel).catch(() => {});
    return [{ type: 'text', text: dismiss.reply }];
  }

  if (callbackId === 'cancel_destructive' || callbackId === 'cancel_action' || callbackId === 'cancel_pending') {
    // Dice QUÉ se canceló: "Operación cancelada" a secas no decía si el gasto
    // se había guardado o si se había borrado algo.
    const card = pendingStore.get(phone) as { type?: string; _destructiveCommand?: unknown } | undefined;
    const hadDelete = !!pendingDeleteConfirmStore.get(phone) || !!card?._destructiveCommand;
    pendingStore.clear(phone);
    pendingDeleteConfirmStore.clear(phone);
    const reply = hadDelete ? '👍 Listo, no borré nada.'
      : card?.type === 'expense' ? '❌ Gasto cancelado: no se guardó.'
      : card?.type === 'income' ? '❌ Ingreso cancelado: no se guardó.'
      : card ? '❌ Cancelado: no se guardó nada.'
      : 'ℹ️ No había nada pendiente para cancelar. No hice ningún cambio.';
    conversationLogger.log(userId, phone, `[${callbackId}]`, reply, 'command', 'cancel', null, null, false, null, false, null, null, null, ctx.channel).catch(() => {});
    return [{ type: 'text', text: reply }];
  }

  // --- "¿$80 o $80.000?" de una corrección de monto en la tarjeta (FIN-17) ---
  const amtPick = callbackId.match(/^pcorr_amt_(\d+(?:\.\d+)?)$/);
  if (amtPick) {
    const pendingTx = pendingStore.get(phone) as unknown as Record<string, unknown> | undefined;
    if (!pendingTx || (pendingTx.type !== 'expense' && pendingTx.type !== 'income') || pendingTx._destructiveCommand) {
      return [{ type: 'text', text: '⏰ Ese botón ya no tiene una tarjeta pendiente. No cambié nada.' }];
    }
    const amount = Number(amtPick[1]);
    const updated = { ...pendingTx, data: { ...(pendingTx.data as Record<string, unknown>), amount } };
    pendingStore.update(phone, updated as any);
    const { renderCorrectionCard } = await import('../middleware/pending-correction-interceptor.js');
    const card = renderCorrectionCard(updated);
    return [
      { type: 'interactive', interactive: { type: 'buttons', body: card.body, buttons: card.buttons } } as BotResponseItem,
    ];
  }

  // --- Confirm pending financial transaction (buttons) ---
  if (callbackId === 'confirm_pending') {
    const pendingTx = pendingStore.get(phone);
    if (!pendingTx) {
      conversationLogger.log(userId, phone, '[confirm_pending]', 'No hay nada pendiente para confirmar.', 'command', 'confirm', null, null, false, null, false, null, null, null, ctx.channel).catch(() => {});
      return [{ type: 'text', text: 'No hay nada pendiente para confirmar.' }];
    }
    const destructivePending = (pendingTx as unknown as Record<string, unknown>)._destructiveCommand as ParsedCommand | undefined;
    if (destructivePending) {
      // Lo pendiente es un BORRADO: este botón es de una tarjeta de gasto
      // vieja. Se vuelve a mostrar la confirmación del borrado, sin borrar.
      console.log(`[INTERCEPT] confirm_pending viejo con un borrado pendiente (${destructivePending.command}) — se re-muestra la tarjeta del borrado`);
      return askDestructiveConfirmation(destructivePending, userId, phone);
    }
    const dupReply = nonFinancialPendingReply(pendingTx);
    if (dupReply) return dupReply;
    pendingStore.clear(phone);
    const response = await financialHandler.handleConfirm(userId, pendingTx, settings, user);
    applySideEffects(response.sideEffects, phone);
    await appendTipAfterConfirm(pendingTx, response, userId, user);
    conversationLogger.log(userId, phone, '[confirm_pending]', response.messages[0] ?? response.interactive?.body ?? null, 'command', 'confirm', null, null, false, null, false, null, null, null, ctx.channel).catch(() => {});
    await attachSuggestion(response, userId, ctx.channel, pendingTx.type === 'income' ? 'log_income' : 'log_expense');
    return collectResponse(response);
  }

  // --- Field duplicate resolution ---
  if (callbackId.startsWith('field_dup_')) {
    const pendingDup = pendingStore.get(phone) as any;
    const dupData = pendingDup?._fieldDuplicate as { name: string; city: string | null } | undefined;

    if (!dupData) {
      return [{ type: 'text', text: 'No hay un campo pendiente. Empeza de nuevo.' }];
    }

    pendingStore.clear(phone);

    if (callbackId === 'field_dup_update') {
      if (dupData.city) {
        // Con la provincia del censo si la localidad resuelve sin ambigüedad:
        // sin ella quedaba la provincia de la ubicación anterior (CAM-14).
        const { localidadLookup } = await import('./localidad-lookup.service.js');
        const lk = localidadLookup.lookup(dupData.city);
        const loc = lk.status === 'exact' ? lk.matches[0] : null;
        if (!(await financialService.setFieldCity(userId, dupData.name, loc?.nombre ?? dupData.city, loc?.provincia ?? null))) {
          return [{ type: 'text', text: `Solo el dueño del campo *${dupData.name}* puede cambiar su ubicación. No cambié nada.` }];
        }
        return [{ type: 'text', text: `📍 Campo *${dupData.name}* actualizado. Nueva ubicacion: *${dupData.city}*` }];
      }
      return [{ type: 'text', text: `El campo *${dupData.name}* ya existe y no hay cambios que aplicar.` }];
    }

    if (callbackId === 'field_dup_rename') {
      const prefill: Record<string, unknown> = { _channel: ctx.channel, _channelId: phone };
      if (dupData.city) prefill.city = dupData.city;
      const flowResult = await conversationEngine.startFlow(userId, 'field_flow' as FlowState, prefill);
      if (flowResult.nextContext) {
        await conversationEngine.setFlowContext(userId, flowResult.nextContext);
      }
      const items: BotResponseItem[] = [
        { type: 'text', text: `Elegi otro nombre para el campo${dupData.city ? ` en ${dupData.city}` : ''}:` },
        ...collectResponse(flowResult.response),
      ];
      return items;
    }

    // field_dup_cancel
    return [{ type: 'text', text: '❌ Operación cancelada.' }];
  }

  // --- Create plot ---
  if (callbackId.startsWith('create_plot_')) {
    const match = callbackId.match(/^create_plot_(.+)_in_(.+)$/);
    if (match) {
      const plotName = match[1].replace(/_/g, ' ');
      const fieldName = match[2].replace(/_/g, ' ');
      const field = await financialService.getFieldByName(userId, fieldName);
      if (field) {
        const plot = await financialService.getOrCreatePlot(field.id, plotName);
        const response: HandlerResponse = {
          messages: [`📍 Lote *${plot.name}* creado en campo *${field.name}*`],
          // Sin suggestionKey: la pregunta de hectáreas que sigue debe ser lo
          // último del burst, sin botones compitiendo.
          sideEffects: { setPendingPlotArea: { plotId: plot.id, plotName: plot.name, fieldName: field.name } },
        };
        const items = collectResponse(response);
        const applied = applySideEffects(response.sideEffects, phone);
        if (applied.plotAreaPrompt) items.push({ type: 'text', text: applied.plotAreaPrompt });
        return items;
      }
      return [{ type: 'text', text: `No encontre el campo *${fieldName}*.` }];
    }
    console.warn(`[INTERCEPT] tap con payload no parseable: ${callbackId} (phone=${phone})`);
    return staleButtonWithRescue(phone);
  }

  // --- Confirm delete field ---
  if (callbackId.startsWith('confirm_delete_field_')) {
    const fieldName = callbackId.replace('confirm_delete_field_', '').replace(/_/g, ' ');
    if (!takeDeleteConfirm(phone, 'field', fieldName, null)) {
      return [{ type: 'text', text: `⏰ Esa confirmación ya venció — *no borré nada*. Si querés eliminar el campo *${fieldName}*, pedímelo de nuevo.` }];
    }
    const fieldToDelete = await financialService.getFieldByName(userId, fieldName);
    if (fieldToDelete && !(await isFieldOwner(Number(userId), fieldToDelete.id))) {
      console.log(`[INTERCEPT] confirm_delete_field de un no-dueño: user=${userId} campo=${fieldToDelete.id}`);
      return [{ type: 'text', text: `Solo el dueño del campo *${fieldToDelete.name}* puede eliminarlo. No borré nada.` }];
    }
    const deleted = await financialService.deleteField(userId, fieldName);
    if (deleted) {
      const response: HandlerResponse = {
        messages: [`🗑️ Campo *${fieldName}* eliminado.\nLos gastos/ingresos asociados quedan sin asignar.\n\n_Para restaurarlo: "restaurar campo ${fieldName}"_`],
        suggestionKey: 'field_deleted',
      };
      return collectResponse(response);
    }
    return [{ type: 'text', text: `No se pudo eliminar el campo *${fieldName}*.` }];
  }

  // --- Confirm delete plot ---
  if (callbackId.startsWith('confirm_delete_plot_')) {
    const match = callbackId.match(/^confirm_delete_plot_(.+)_in_(.+)$/);
    if (match) {
      const plotName = match[1].replace(/_/g, ' ');
      const fieldName = match[2].replace(/_/g, ' ');
      if (!takeDeleteConfirm(phone, 'plot', fieldName, plotName)) {
        return [{ type: 'text', text: `⏰ Esa confirmación ya venció — *no borré nada*. Si querés eliminar el lote *${plotName}*, pedímelo de nuevo.` }];
      }
      const field = await financialService.getFieldByName(userId, fieldName);
      if (field) {
        const plots = await financialService.findPlotByNameAcrossFields(userId, plotName);
        const plot = plots.find((p: any) => p.field_id === field.id);
        if (plot) {
          if (!(await isFieldOwner(Number(userId), field.id))) {
            console.log(`[INTERCEPT] confirm_delete_plot de un no-dueño: user=${userId} lote=${plot.id}`);
            return [{ type: 'text', text: `Solo el dueño del campo *${field.name}* puede eliminar sus lotes. No borré nada.` }];
          }
          await financialService.deletePlot(plot.id, userId);
          const response: HandlerResponse = {
            messages: [`🗑️ Lote *${plotName}* eliminado del campo *${fieldName}*.\nLos registros asociados quedan sin lote.\n\n_Para restaurarlo: "restaurar lote ${plotName} del campo ${fieldName}"_`],
            suggestionKey: 'plot_deleted',
          };
          return collectResponse(response);
        }
        return [{ type: 'text', text: `No encontre el lote *${plotName}* en campo *${fieldName}*.` }];
      }
      return [{ type: 'text', text: `No encontre el campo *${fieldName}*.` }];
    }
    console.warn(`[INTERCEPT] tap con payload no parseable: ${callbackId} (phone=${phone})`);
    return staleButtonWithRescue(phone);
  }

  // --- Stock entry suggestion (from insumo expense) ---
  if (callbackId.startsWith('stock_entry_yes_') || callbackId.startsWith('stock_entry_no_')) {
    const accepted = callbackId.startsWith('stock_entry_yes_');
    if (accepted) {
      const stale = staleStockTap(callbackId, pendingStockEntryStore.get(phone) as Record<string, unknown> | undefined, 'expenseId', 'cargué nada al stock');
      if (stale) return stale;
      try {
        const pendingEntry = pendingStockEntryStore.get(phone);
        if (pendingEntry) {
          const { StockPurchaseService } = await import('../domain/stock/stock-purchase.service.js');
          const purchaseService = new StockPurchaseService();
          const { item } = await purchaseService.applyStockEntry(userId, pendingEntry as any);
          pendingStockEntryStore.delete(phone);
          return [{ type: 'text', text: `📦 Stock actualizado: *${item.name}* → ${item.current_quantity} ${item.unit}` }];
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al cargar stock';
        return [{ type: 'text', text: `❌ ${msg}` }];
      }
    }
    if (!staleStockTap(callbackId, pendingStockEntryStore.get(phone) as Record<string, unknown> | undefined, 'expenseId', 'cambié nada')) {
      pendingStockEntryStore.delete(phone);
    }
    return [{ type: 'text', text: '👍 OK, no se cargó al stock.' }];
  }

  // --- Stock deduction suggestion (from activity) ---
  if (callbackId.startsWith('stock_deduct_yes_') || callbackId.startsWith('stock_deduct_no_')) {
    const accepted = callbackId.startsWith('stock_deduct_yes_');
    if (accepted) {
      try {
        const pendingDeduct = pendingStockDeductionStore.get(phone) as Record<string, unknown> | undefined;
        if (pendingDeduct) {
          const stale = staleStockTap(callbackId, pendingDeduct, 'domainEventId', 'descontó nada del stock');
          if (stale) return stale;
          if (!pendingDeduct.totalQuantity || (pendingDeduct.totalQuantity as number) <= 0) {
            (pendingDeduct as any).awaitingQuantity = true;
            pendingStockDeductionStore.set(phone, pendingDeduct);
            return [{ type: 'text', text: `¿Cuántos ${pendingDeduct.unit || 'lt'} de *${pendingDeduct.product}* usaste?` }];
          }
          const { StockDeductionService } = await import('../domain/stock/stock-deduction.service.js');
          const deductionService = new StockDeductionService();
          const { item } = await deductionService.applyDeduction(userId, pendingDeduct as any);
          pendingStockDeductionStore.delete(phone);
          return [{ type: 'text', text: `📤 Stock descontado: *${item.name}* → ${item.current_quantity} ${item.unit}` }];
        }
        // Store vacío (restart/expiró): NUNCA confirmar un descuento que no
        // ocurrió. Antes este camino caía al "📤 Stock descontado." genérico
        // de abajo — mentira al usuario, el stock quedaba sin tocar.
        console.warn(`[INTERCEPT] stock_deduct_yes sin pending (phone=${phone}) — respondiendo honesto, SIN descontar`);
        return [{ type: 'text', text: '⚠️ Esa operación ya no está disponible (pasó mucho tiempo o se reinició el sistema). *El stock NO fue descontado.*\nSi querés descontarlo, decime: _"descontá X lt de <producto>"_.' }];
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al descontar stock';
        return [{ type: 'text', text: `❌ ${msg}` }];
      }
    } else {
      // Decline path: persist the user's NO so the activity isn't re-asked.
      const pendingDeduct = pendingStockDeductionStore.get(phone) as Record<string, unknown> | undefined;
      if (pendingDeduct?.domainEventId) {
        try {
          const { StockDeductionService } = await import('../domain/stock/stock-deduction.service.js');
          const svc = new StockDeductionService();
          await svc.declineDeduction(pendingDeduct.domainEventId as number);
        } catch (err) {
          console.error(`[${ctx.channel}] declineDeduction failed:`, err);
        }
      }
    }
    pendingStockDeductionStore.delete(phone);
    // Solo llega acá el camino "No" — todos los caminos "Sí" retornan arriba
    // (con descuento real o con el aviso honesto de expiración).
    return [{ type: 'text', text: '👍 OK, no se descontó del stock.' }];
  }

  // --- Grain stock entry suggestion (from harvest) ---
  if (callbackId.startsWith('stock_grain_yes_') || callbackId.startsWith('stock_grain_no_')) {
    const accepted = callbackId.startsWith('stock_grain_yes_');
    const pendingGrain = pendingStockEntryStore.get(phone) as (Record<string, unknown> & { plotCropId?: number; plotLabel?: string }) | undefined;
    const items: BotResponseItem[] = [];
    if (accepted) {
      const stale = staleStockTap(callbackId, pendingGrain?.type === 'grain' ? pendingGrain : undefined, 'domainEventId', 'cargué el grano al stock');
      if (stale) return stale;
      try {
        if (pendingGrain && pendingGrain.type === 'grain') {
          const { StockPurchaseService } = await import('../domain/stock/stock-purchase.service.js');
          const svc = new StockPurchaseService();
          const { item, movement } = await svc.applyStockEntry(userId, pendingGrain as any);
          items.push({ type: 'text', text: `📦 Stock actualizado: +${formatQuantityHuman(movement.quantity, item.unit)} de ${item.name} (${formatQuantityHuman(item.current_quantity, item.unit)} total)` });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al cargar al silo';
        return [{ type: 'text', text: `❌ ${msg}` }];
      }
    } else {
      items.push({ type: 'text', text: '👍 OK, no se cargó al stock.' });
    }
    pendingStockEntryStore.delete(phone);
    // El costo de cosechar se ofrece DESPUÉS del stock: una sola botonera por
    // respuesta, y antes la de stock se comía la de costo (P2-12, QA sep 2026).
    if (pendingGrain?.plotCropId) {
      const { buildHarvestCostOffer } = await import('../domain/agronomy/harvest-cost-offer.js');
      const offer = await buildHarvestCostOffer(userId, pendingGrain.plotCropId, pendingGrain.plotLabel ?? 'ese lote');
      if (offer) items.push(...collectResponse({ messages: [], ...offer }));
    }
    return items;
  }

  // --- Grain sale stock deduction (income → stock) ---
  if (callbackId.startsWith('stock_grain_sale_yes_') || callbackId.startsWith('stock_grain_sale_no_')) {
    const accepted = callbackId.startsWith('stock_grain_sale_yes_');
    if (accepted) {
      const pendingSaleRaw = pendingStockDeductionStore.get(phone) as Record<string, unknown> | undefined;
      const stale = staleStockTap(callbackId, pendingSaleRaw?.type === 'grain_sale' ? pendingSaleRaw : undefined, 'incomeId', 'descontó nada del stock');
      if (stale) return stale;
      try {
        const pendingSale = pendingStockDeductionStore.get(phone);
        if (pendingSale) {
          const { StockService } = await import('../domain/stock/stock.service.js');
          const svc = new StockService();
          // El ítem de grano que se mostró (STK-8/11); tn sobre kg se convierte (STK-10).
          const { item } = await svc.removeStock(userId, pendingSale.product as string, pendingSale.totalQuantity as number, pendingSale.unit as string, {
            reason: 'Venta de grano',
            stockItemId: (pendingSale.stockItemId as number | undefined) || undefined,
          });
          pendingStockDeductionStore.delete(phone);
          return [{ type: 'text', text: `📦 Stock descontado: *${item.name}* → ${item.current_quantity}${item.unit} restante` }];
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al descontar stock';
        return [{ type: 'text', text: `❌ ${msg}` }];
      }
    }
    pendingStockDeductionStore.delete(phone);
    return [{ type: 'text', text: '👍 OK, no se descontó del stock.' }];
  }

  // --- Campaign close suggestion (after activity on harvested campaign) ---
  if (callbackId.startsWith('campaign_close_yes_') || callbackId.startsWith('campaign_close_no_')) {
    const accepted = callbackId.startsWith('campaign_close_yes_');
    if (accepted) {
      const pendingClose = pendingCampaignCloseStore.get(phone);
      if (pendingClose) {
        const { CropService } = await import('../domain/plots/crop.service.js');
        await new CropService().closeCampaign(pendingClose.plotCropId);
        pendingCampaignCloseStore.delete(phone);
        return [{ type: 'text', text: `✅ Campaña de *${pendingClose.crop}* en *${pendingClose.plotName}* cerrada.` }];
      }
    }
    pendingCampaignCloseStore.delete(phone);
    return [{ type: 'text', text: '👌 La campaña sigue abierta.' }];
  }

  // [Repartir en los N] de un "¿De qué lote es?" con candidatos: equivale a
  // contestar "todos" a la pregunta abierta. Sin pregunta abierta (doble tap,
  // teclado viejo) no hace nada y lo dice.
  if (callbackId === PENDING_ALL_PLOTS_ID) {
    const open = pendingActStore.get(phone);
    const answered = open ? await answerPendingWithSeveralPlots('todos', ctx, open) : null;
    if (answered) return answered;
    console.log(`[INTERCEPT] ${PENDING_ALL_PLOTS_ID} sin pregunta de lote abierta (pending=${open?.command ?? 'ninguno'})`);
    return [{ type: 'text', text: 'Eso ya no está pendiente. Si te faltó registrar algo, decímelo de nuevo.' }];
  }

  // --- Generic interactive routing ---
  const intent = interactiveRouter.route(callbackId);
  if (intent && intent.type === 'command') {
    // Tap medible: antes solo confirmar/cancelar dejaban fila; el resto entraba
    // al router sin rastro y "¿Y ahora?" no se podía evaluar.
    if (CATALOG_BUTTON_IDS.has(callbackId)) {
      recordSuggestionEvent({ userId, channel: ctx.channel, event: 'tap', buttonId: callbackId });
    }
    // Un botón destructivo pide la misma confirmación que el texto: un teclado
    // viejo con "Borrar último" seguía vivo y borraba el gasto de hoy.
    if (DESTRUCTIVE_COMMANDS.has(intent.data.command)) {
      conversationLogger.log(userId, phone, `[${callbackId}]`, 'confirmación destructiva', 'tap', intent.data.command, null, null, false, null, true, null, null, null, ctx.channel).catch(() => {});
      return askDestructiveConfirmation(intent.data, userId, phone);
    }
    // Abrir un formulario por chat (WhatsApp) cierra lo que estuviera abierto.
    const preFormNotes = ctx.channel === 'whatsapp' && /^open_form_/.test(intent.data.command)
      ? await resolveCollectorsBeforeForm(ctx)
      : [];
    // «Guardar igual» de un formulario: el tap ya es la confirmación (sin otra tarjeta).
    const tapSettings = (intent.data as Record<string, unknown>).__confirmedByTap === true
      ? { ...settings, confirm_before_save: false }
      : settings;
    const response = await domainRouter.routeCommand(intent.data, userId, user, tapSettings);
    if (response) {
      // Un handler que pide arrancar un flow desde un TAP (cmd_agregar_campo →
      // prompt_add_field → field_flow) — mismo tratamiento que el path de
      // texto. Antes el sideEffect se ignoraba y el tap devolvía [] (silencio).
      if (response.sideEffects?.startFlow) {
        const { state, data } = response.sideEffects.startFlow;
        const flowData: Record<string, unknown> = { ...(data ?? {}) };
        if (state === 'field_flow') {
          flowData._channel = ctx.channel;
          flowData._channelId = phone;
        }
        const flowResult = await conversationEngine.startFlow(userId, state, flowData);
        if (flowResult.nextContext) {
          await conversationEngine.setFlowContext(userId, flowResult.nextContext);
        }
        conversationLogger.log(userId, phone, `[${callbackId}]`, flowResult.response.messages[0] ?? flowResult.response.interactive?.body ?? null, 'tap', intent.data.command, null, null, false, null, !!flowResult.response.interactive, null, null, null, ctx.channel).catch(() => {});
        return [...collectResponse(response), ...collectResponse(flowResult.response)];
      }
      // Un tap que abre OTRA pregunta reemplaza la pendiente: se avisa en vez de
      // pisarla en silencio (CONV-22: "¿cuánto costó la cosecha?" sobre otra).
      const prevAct = pendingActStore.get(phone);
      const newAct = (response.sideEffects as Record<string, any> | undefined)?.setPendingActivity;
      const replacedNote: BotResponseItem[] = (prevAct && newAct && newAct.command !== prevAct.command)
        ? [{ type: 'text', text: `ℹ️ Dejé de lado la pregunta que tenía abierta (${prevAct.askPrompt ? prevAct.askPrompt.replace(/\s+/g, ' ').slice(0, 60) : prevAct.command}).` }]
        : [];
      if (replacedNote.length > 0) console.log(`[INTERCEPT] tap ${callbackId.slice(0, 30)} reemplaza el pending ${prevAct!.command} por ${newAct.command}`);
      applySideEffects(response.sideEffects, phone);
      conversationLogger.log(userId, phone, `[${callbackId}]`, response.messages[0] ?? response.interactive?.body ?? null, 'tap', intent.data.command, null, null, false, null, !!response.interactive, null, null, null, ctx.channel).catch(() => {});
      await attachSuggestion(response, userId, ctx.channel, intent.data.command);
      const items = [...replacedNote, ...preFormNotes, ...collectResponse(response)];
      await appendFormOffer(items, response, ctx);
      return items;
    }
  }
  // Fall-through final: token vencido (bap2_*, rain_batch_*, cat_pick_*...),
  // callback desconocido o router null. Antes: [] → silencio absoluto.
  console.warn(`[INTERCEPT] tap sin ruta: ${callbackId} (phone=${phone})`);
  return [STALE_BUTTON_ITEM];
}

/**
 * Saludo, agradecimiento o acuse ("hola", "gracias", "ok") — nunca es la
 * respuesta a una pregunta abierta ni gasta su escalera (CONV-18).
 */
function isSmallTalk(text: string): boolean {
  const cmd = intentClassifier.parseCommandOnly(text);
  return !!cmd && ['greeting', 'thanks', 'ack'].includes(cmd.command as string);
}
