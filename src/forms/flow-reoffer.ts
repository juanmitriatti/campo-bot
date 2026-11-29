// Un WhatsApp Flow que el servidor rechazó se REABRE con lo cargado (nov 2026).
//
// El patrón de cada campo (flow-field-rules.ts) frena lo imposible en el
// teléfono, pero hay reglas que solo ve el servidor: las de entre campos
// (crossCheck: "falta el producto", "rinde total o por hectárea, no los dos"),
// un lote que dejó de existir, una fecha fuera de rango. Antes el error llegaba
// como texto suelto y el usuario tenía que pedir el formulario y cargar todo
// de nuevo. Ahora vuelve el MISMO formulario con sus datos y el error arriba.
//
// Invariante 6: a lo sumo MAX_REOFFERS reaperturas por formulario; después se
// explica y se sigue por chat.
import { formSessionService } from '../services/form-session.service.js';
import { FORM_DEFINITIONS } from './form-definitions.js';
import { resolveWhatsAppFormProvider } from './form-provider.js';
import { appendMetaFlowOffer } from './form-offer-meta-flow.js';
import type { BotResponseItem, ChannelContext } from '../services/message-pipeline.js';
import type { FormAction, HandlerResponse } from '../types/index.js';

const MAX_REOFFERS = 2;
const REOFFER_KEY = '__reoffers';
/** Tope del cuerpo de un mensaje interactivo de WhatsApp (1024), con margen. */
const BODY_MAX = 900;

/**
 * Ítems para contestar un submit de Flow rechazado por validación (422).
 * Devuelve null cuando no corresponde reabrir (no era un Flow, ya se reabrió
 * demasiado, el Flow no está disponible): el llamador manda el error como texto.
 */
export async function reofferRejectedFlow(
  flowToken: string,
  typed: Record<string, unknown>,
  error: string,
): Promise<BotResponseItem[] | null> {
  const session = await formSessionService.find(flowToken);
  if (!session || session.used_at) return null;
  const action = session.action as FormAction;
  const def = FORM_DEFINITIONS[action];
  if (!def) return null;
  const prior = Number((session.prefill ?? {})[REOFFER_KEY] ?? 0);
  if (prior >= MAX_REOFFERS) {
    console.log(`[FORM] rechazo sin reabrir (ya se reabrió ${prior} veces) action=${action}`);
    return null;
  }
  const provider = await resolveWhatsAppFormProvider(def);
  if (provider.kind !== 'meta_flow') return null;

  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(typed)) {
    if (k === 'flow_token') continue;
    if (typeof v === 'string' || Array.isArray(v)) values[k] = v;
    else if (typeof v === 'number') values[k] = String(v);
  }
  const ctx = { channel: 'whatsapp', phone: session.phone, userId: session.user_id } as unknown as ChannelContext;
  const response: HandlerResponse = { messages: [] };
  const items: BotResponseItem[] = [];
  const clipped = error.length > BODY_MAX ? `${error.slice(0, BODY_MAX - 1)}…` : error;
  const body = `⚠️ No lo guardé:\n${clipped}\n\nTus datos siguen cargados: corregilo y volvé a enviar.`;
  let available = true;
  await appendMetaFlowOffer(
    items, response, ctx,
    { action, prefill: { ...(session.prefill ?? {}), [REOFFER_KEY]: prior + 1 }, explicit: true },
    def, provider.flowId, body, () => { available = false; }, values,
  );
  if (!available || items.length === 0) return null;
  // El formulario viejo sigue abrible en el chat: sin esto quedaban dos tokens
  // vivos para la misma carga y enviarla desde los dos la guardaba dos veces.
  await formSessionService.markUsed(flowToken);
  const flow = items[items.length - 1];
  // Si Meta rechaza el envío del Flow, que igual llegue el error.
  if (flow.interactive) flow.interactive.fallbackText = `⚠️ No lo guardé:\n${clipped}`;
  console.log(`[FORM] flow reabierto tras rechazo action=${action} intento=${prior + 1}/${MAX_REOFFERS} campos=${Object.keys(values).length}`);
  return items;
}
