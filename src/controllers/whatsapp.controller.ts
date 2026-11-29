/**
 * whatsapp controller — webhook de WhatsApp Cloud API. El procesamiento de
 * mensajes vive en src/services/message-pipeline.ts y el de documentos en
 * src/services/document-pipeline.ts (compartidos con telegram/test-bot).
 * Acá solo queda lo específico del canal: verificación del webhook, parseo del
 * payload, gate de canal (OTP), audio (rate-limit + transcripción), recepción
 * de imágenes/PDF, ubicación compartida y render de los BotResponseItem vía la
 * Cloud API.
 *
 * Histórico: este controller tenía ~2000 líneas de pipeline inline en modo push
 * (sendMessage por branch). Convertido a modo collect (items → render al final)
 * al unificar con el message-pipeline, Jun 2026.
 */
import express from 'express';
import type { Request, Response } from 'express';
import { sendMessage, uploadMedia, sendDocument, sendInteractiveButtons, sendInteractiveList, sendFlow, downloadMedia } from '../services/whatsapp.js';
import { MessageDedup } from '../middleware/dedup.js';
import { claimInboundMessage, markInboundDone } from '../services/wa-inbound-claim.js';
import { TranscriptionService, AudioTooLongError } from '../services/audio/transcription.service.js';
import { getAudioConfig } from '../services/audio/audio.types.js';
import { saveAudioTranscriptionLog } from '../services/expenses.js';
import { getSetting } from '../services/settings.service.js';
import { logError } from '../services/error-logger.js';
import { normalizeTranscript } from '../utils/text-normalizer.js';
import { DocumentError } from '../domain/documents/document.service.js';
import { withUserLock } from '../middleware/user-lock.js';
import { INVITE_ACCEPT_RE, WHATSAPP_VERIFY_RE } from '../utils/lexicon.js';
import { ChannelVerificationService, VerificationError } from '../domain/auth/channel-verification.service.js';
import {
  processTextMessage,
  handleInteractiveReply,
  hydratePendingStores,
  userRepository,
  featureGate,
  conversationLogger,
  pendingFieldLocationStore,
  pendingDocUploadStore,
} from '../services/message-pipeline.js';
import type { BotResponseItem, ChannelContext } from '../services/message-pipeline.js';
import {
  documentService,
  processDocumentWithIntent,
  makeDocCallbackHandler,
} from '../services/document-pipeline.js';
import { getAppName } from '../utils/brand.js';
import { recordWhatsAppReferral } from '../services/acquisition.service.js';

const dedup = new MessageDedup();
const transcriptionService = new TranscriptionService();
const handleWaDocCallback = makeDocCallbackHandler(downloadMedia);

// --- Send bot response items via WhatsApp Cloud API ---

export async function sendBotResponse(phone: string, items: BotResponseItem[]): Promise<void> {
  for (const item of items) {
    // Lo que el bot CONTESTÓ. Sin esto, reconstruir una conversación de prod
    // desde los logs era adivinar: se veía cada TEXT entrante y ninguna salida.
    const outPreview = item.type === 'interactive'
      ? `${item.interactive?.type} "${(item.interactive?.body ?? '').replace(/\s+/g, ' ').slice(0, 100)}" [${(item.interactive?.buttons ?? []).map(b => b.id).join(',')}]`
      : `"${(item.text ?? '').replace(/\s+/g, ' ').slice(0, 100)}"`;
    console.log(`[whatsapp] OUT ${item.type}: ${outPreview}`);
    try {
      if (item.type === 'text' && item.text) {
        // Check for attachment marker (PDF/imagen del pipeline)
        const attachment = (item as any)._attachment;
        if (attachment?.buffer) {
          const mediaId = await uploadMedia(attachment.buffer, attachment.filename, attachment.mime);
          await sendDocument(phone, mediaId, attachment.filename, attachment.caption);
        } else {
          await sendMessage(phone, item.text);
        }
      } else if (item.type === 'interactive' && item.interactive) {
        if (item.interactive.type === 'buttons' && item.interactive.buttons) {
          await sendInteractiveButtons(phone, item.interactive.body, item.interactive.buttons);
        } else if (item.interactive.type === 'list' && item.interactive.sections) {
          await sendInteractiveList(phone, item.interactive.body, item.interactive.buttonText, item.interactive.sections);
        } else if (item.interactive.type === 'flow' && item.interactive.flow) {
          await sendFlow(phone, item.interactive.body, item.interactive.flow);
        }
      }
    } catch (err) {
      const errMsg = String((err as any)?.message || err || 'unknown');
      // Un Flow que Meta rechaza (ej. 139000 "Blocked by Integrity" hasta verificar
      // la empresa) NO cae al texto: "cargá el gasto con un formulario" sin botón
      // es una promesa vacía (visto en prod, 6 sep 2026). La oferta es un extra
      // sobre la pregunta del chat, que ya salió como ítem propio. Se loguea
      // (invariante 1) y se sigue con el resto.
      if (item.type === 'interactive' && item.interactive?.type === 'flow') {
        const meta = (err as any)?.response?.data?.error;
        const detail = meta ? `${meta.code} ${meta.message}${meta.error_data?.details ? ` — ${meta.error_data.details}` : ''}` : errMsg;
        // sendFlow ya registró SEND_FLOW_ERROR en error_logger; acá solo el detalle legible.
        console.error(`[FORM] flow no enviado (whatsapp) flowId=${item.interactive.flow?.flowId}: ${detail}`);
        // El Flow llevaba la pregunta adentro: sin esto se perdía entera.
        if (item.interactive.fallbackText) {
          console.log('[FORM] mando la pregunta como texto (el Flow no salió)');
          await sendMessage(phone, item.interactive.fallbackText).catch(e => console.error('[FORM] tampoco salió el texto:', (e as Error).message));
        }
        continue;
      }
      // Mismo contrato que telegram: un fallo de envío NUNCA es silencioso —
      // intentamos un fallback en texto plano para que el usuario vea algo.
      // El detalle de Meta (code + message + details) va en la primera línea:
      // "Request failed with status code 400" + 4 líneas de stack de axios no
      // decían QUÉ rechazó (prod, 6 sep 2026).
      const metaErr = (err as any)?.response?.data?.error;
      const metaDetail = metaErr ? ` — meta ${metaErr.code} ${metaErr.message}${metaErr.error_data?.details ? ` (${metaErr.error_data.details})` : ''}` : '';
      const preview = item.type === 'interactive' ? `${item.interactive?.type} "${(item.interactive?.body ?? '').slice(0, 80)}"` : `text "${(item.text ?? '').slice(0, 80)}"`;
      console.error(`[whatsapp] Error sending response item (${preview}): ${errMsg}${metaDetail} — attempting fallback`);
      logError('whatsapp', 'SEND_RESPONSE', err as Error, {
        context: { phone, itemType: item.type, errMsg },
      });
      try {
        const bodyText = item.type === 'interactive' && item.interactive?.body
          ? item.interactive.body
          : (item.text || '');
        if (bodyText) {
          const plain = bodyText.replace(/[*_`]/g, '');
          await sendMessage(phone, plain);
        } else {
          await sendMessage(phone, '⚠️ Hubo un problema mostrando esta respuesta. Probá de nuevo o pedímelo de otra forma.');
        }
      } catch (fallbackErr) {
        console.error('[whatsapp] Fallback message also failed:', fallbackErr);
        logError('whatsapp', 'SEND_RESPONSE_FALLBACK', fallbackErr as Error, { context: { phone } });
      }
    }
  }
}

// --- Router ---

const router = express.Router();

// GET /webhook — WhatsApp verification
router.get('/', (req: Request, res: Response) => {
  // Sin VERIFY_TOKEN configurado, undefined === undefined aceptaba cualquier
  // pedido y reflejaba hub.challenge.
  const expected = process.env.VERIFY_TOKEN;
  if (expected && req.query['hub.verify_token'] === expected) {
    res.send(req.query['hub.challenge']);
    return;
  }
  res.sendStatus(403);
});

// POST /webhook — Message handler.
// Serializado por usuario: mensajes del mismo número se procesan en orden
// (dos mensajes rápidos pisaban el pending del primero); usuarios distintos
// siguen en paralelo. Antes de procesar se hidratan los pending stores desde
// DB para que un restart no pierda los pendings en vuelo.
router.post('/', (req: Request, res: Response) => {
  const lockPhone: string | undefined = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from;
  if (!lockPhone) {
    void handleWhatsAppWebhook(req, res);
    return;
  }
  // dedupKey: mismo TEXTO en vuelo = entrega duplicada (los reintentos de Meta
  // traen el mismo id y los cubre `dedup`; esto cubre ids distintos).
  const lockText: string | undefined = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.text?.body;
  void withUserLock(`wa:${lockPhone}`, async () => {
    await hydratePendingStores(lockPhone);
    await handleWhatsAppWebhook(req, res);
  }, {
    dedupKey: typeof lockText === 'string' ? lockText : null,
    onDuplicate: () => { if (!res.headersSent) res.sendStatus(200); },
  }).catch((err) => {
    console.error('WA LOCK ERROR:', (err as Error).message);
    if (!res.headersSent) res.sendStatus(500);
  });
});

/** Canjea "verificar 123456" y devuelve la respuesta para el chat. */
async function redeemInboundVerification(phone: string, code: string): Promise<string> {
  try {
    const r = await new ChannelVerificationService().redeemWhatsAppInbound(phone, code);
    if (r.already_linked) return '✅ Este WhatsApp ya quedó vinculado a tu cuenta. ¡Ya podés escribirme!';
    let hasFields = true;
    try {
      const { pool } = await import('../config/db.js');
      const { rows } = await pool.query('SELECT 1 FROM fields WHERE user_id = $1 AND deleted_at IS NULL LIMIT 1', [r.user_id]);
      hasFields = rows.length > 0;
    } catch { /* ante la duda, el copy genérico */ }
    // Textos propios de WhatsApp (settings WA_LINKED_*), separados de los de
    // Telegram. Sin campos, el primer paso es contar el campo: sugerir un gasto
    // rebotaría con "primero creá un campo".
    const { interpolate } = await import('../utils/template.js');
    const botName = (await getSetting('BOT_NAME')) || 'MIA';
    const template = await getSetting(hasFields ? 'WA_LINKED_WELCOME_MESSAGE' : 'WA_LINKED_WELCOME_NO_FIELDS_MESSAGE');
    return interpolate(template || '✅ *WhatsApp vinculado*', { botName });
  } catch (err) {
    if (err instanceof VerificationError) return `❌ ${err.message}`;
    console.error('[whatsapp] redeemWhatsAppInbound failed:', err);
    logError('whatsapp', 'VERIFY_INBOUND', err as Error);
    return '❌ No pude vincular este WhatsApp. Pedí un código nuevo desde la web y probá de nuevo.';
  }
}

async function handleWhatsAppWebhook(req: Request, res: Response): Promise<void> {
  const startTime = Date.now();
  // Para el catch final: si ya sabemos a quién responder, avisamos del fallo.
  let notifyPhone: string | null = null;
  // Id tomado en la base: se marca como atendido al terminar, salga como salga
  // (si algo falló, el usuario ya recibió el aviso).
  let claimedId: string | null = null;
  try {
    const entry = req.body?.entry;
    const message = entry?.[0]?.changes?.[0]?.value?.messages?.[0];

    if (!message) {
      // Estados de entrega: un mensaje que Meta NO entregó (fuera de la ventana
      // de 24 h, número inalcanzable…) llega acá como status 'failed'. Antes se
      // ignoraba y el envío figuraba como hecho (CRN-2). Que quede en el log.
      const statuses = entry?.[0]?.changes?.[0]?.value?.statuses as Array<{ status?: string; recipient_id?: string; errors?: Array<{ code?: number; title?: string }> }> | undefined;
      for (const st of statuses ?? []) {
        if (st.status === 'failed') {
          const e = st.errors?.[0];
          console.warn(`[whatsapp] [INTERCEPT] entrega FALLIDA a ${st.recipient_id ?? '?'}: ${e?.code ?? '?'} ${e?.title ?? ''}`);
        }
      }
      res.sendStatus(200);
      return;
    }

    // Deduplication
    if (dedup.isDuplicate(message.id)) {
      res.sendStatus(200);
      return;
    }
    if (message.id) {
      if (!(await claimInboundMessage(message.id))) {
        console.log(`[whatsapp] [INTERCEPT] mensaje repetido descartado (id ya atendido): ${message.id}`);
        res.sendStatus(200);
        return;
      }
      claimedId = message.id;
    }

    const phone: string = message.from;
    notifyPhone = phone;
    let text: string | undefined = message.text?.body;

    // Llegó desde un anuncio Click-to-WhatsApp (o publicación con botón de WA):
    // se guarda el origen ANTES del gate de verificación, que es justo donde
    // frena a quien todavía no tiene cuenta. Telemetría: nunca rompe el mensaje.
    if (message.referral) await recordWhatsAppReferral(phone, message.referral);

    // --- Vinculación por mensaje entrante ("verificar 123456") ---
    // Llega por el link wa.me de Mi cuenta. Va ANTES del gate: quien se vincula
    // todavía no tiene el número verificado. El bot no le puede mandar el código
    // a quien nunca le escribió (ventana de 24 h de Meta), así que el código
    // viaja al revés y el número que se vincula es el que lo manda.
    const verifyCode = text ? WHATSAPP_VERIFY_RE.exec(text.trim())?.[1] : undefined;
    if (verifyCode) {
      await sendMessage(phone, await redeemInboundVerification(phone, verifyCode));
      res.sendStatus(200);
      return;
    }

    // --- Channel verification gate ---
    // If REQUIRE_VERIFIED_CHANNEL is on AND no verified user owns this phone,
    // refuse to auto-create an anonymous user. Send an onboarding hint and stop.
    // (When the kill switch is off — default during MVP — the controller falls
    // through and the existing getOrCreate calls handle the legacy auto-create
    // path for backwards compatibility.)
    const verifiedWaUser = await userRepository.findVerifiedByPhone(phone);
    if (!verifiedWaUser && (await userRepository.isVerificationRequired())) {
      const publicUrl = (await getSetting('PUBLIC_URL')) || 'https://miagro.app';
      const appName = await getAppName();
      // Un invitado que llega con "unirme ABC123" no tiene cuenta todavía: el
      // link de registro lleva el código, y el dashboard lo canjea solo cuando
      // vincula este WhatsApp (usePendingInvite). Sin esto el código se perdía.
      const inviteCode = text ? INVITE_ACCEPT_RE.exec(text.trim())?.[1]?.toUpperCase() : undefined;
      const registerUrl = inviteCode
        ? `${publicUrl.replace(/\/$/, '')}/crear-cuenta?invite=${encodeURIComponent(inviteCode)}`
        : `${publicUrl}/crear-cuenta`;
      if (inviteCode) console.log(`[SHARING] invite ${inviteCode} de un número sin cuenta: se manda link de registro con el código`);
      const closing = inviteCode
        ? 'Apenas vincules tu WhatsApp, entrás solo al campo que te compartieron.'
        : 'Una vez vinculado, escribime de nuevo y ya podés cargar gastos, lluvias, hacienda, cosechas y más.';
      await sendMessage(
        phone,
        `Hola 👋 Bienvenido a ${appName}.\n\nPara empezar a usarme, seguí estos 2 pasos en orden:\n\n*1.* Creá tu cuenta acá 👉 ${registerUrl}\n*2.* Desde la app, andá a *Mi cuenta* → *Vincular WhatsApp* y mandame por acá el código que te muestra.\n\n${closing}`,
      );
      res.sendStatus(200);
      return;
    }

    // --- Interactive reply handling ---
    if (message.type === 'interactive') {
      const interactiveData = message.interactive;
      let callbackId: string | undefined;
      if (interactiveData?.type === 'button_reply') {
        callbackId = interactiveData.button_reply?.id;
      } else if (interactiveData?.type === 'list_reply') {
        callbackId = interactiveData.list_reply?.id;
      } else if ((interactiveData as { type?: string })?.type === 'nfm_reply') {
        // Respuesta de un WhatsApp Flow (formulario siembra/cosecha). Entra por el
        // MISMO path de submit que la Mini App; los grupos vienen aplanados
        // (loads_1_*) y submitForm los re-arma (flowResponse). Invariante 1: se loguea.
        try {
          const raw = (interactiveData as { nfm_reply?: { response_json?: string } }).nfm_reply?.response_json;
          const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : null;
          const flowToken = parsed?.flow_token as string | undefined;
          console.log('[FORM] nfm_reply recibido, flow_token presente:', !!flowToken, 'claves:', parsed ? Object.keys(parsed).length : 0);
          if (flowToken && parsed) {
            const { submitForm } = await import('../forms/form-submit.service.js');
            // alreadyLocked: este webhook ya corre dentro de withUserLock(`wa:…`).
            const result = await submitForm(flowToken, parsed, { flowResponse: true, alreadyLocked: true });
            if (!result.ok) {
              // Rechazo de validación: vuelve el MISMO formulario con lo cargado
              // y el error arriba, en vez de un texto suelto (flow-reoffer.ts).
              const { reofferRejectedFlow } = await import('../forms/flow-reoffer.js');
              const again = result.status === 422 ? await reofferRejectedFlow(flowToken, parsed, result.error) : null;
              if (again) await sendBotResponse(phone, again);
              else await sendMessage(phone, result.error);
            }
            // En éxito submitForm ya mandó la confirmación al chat.
          }
        } catch (err) {
          console.error('[FORM] nfm_reply inválido:', err);
        }
        res.sendStatus(200);
        return;
      }

      if (callbackId) {
        console.log('FROM:', phone, 'INTERACTIVE:', callbackId);
        const user = await userRepository.getOrCreate(phone);
        const userId = user.id;
        const settings = await userRepository.getSettings(userId);
        const ctx: ChannelContext = {
          channel: 'whatsapp', phone, userId, user, settings, startTime,
          handleDocCallback: handleWaDocCallback,
        };
        const items = await handleInteractiveReply(callbackId, ctx);
        await sendBotResponse(phone, items);
      }
      res.sendStatus(200);
      return;
    }

    // --- Audio message handling ---
    if (!text && message.type === 'audio' && message.audio?.id) {
      const user = await userRepository.getOrCreate(phone);
      // Phase 3 — block audio processing when the trial expired. Whisper
      // costs real money, so we can't let a trial-expired user keep
      // racking up bills.
      const { getUserAccessMode, trialExpiredCopy } = await import('../services/access-gate.service.js');
      if (await getUserAccessMode(user.id) === 'trial_expired_readonly') {
        console.log(`[TRIAL_EXPIRED] user=${user.id} channel=audio source=whatsapp`);
        await sendMessage(phone, await trialExpiredCopy());
        res.sendStatus(200);
        return;
      }
      const hasAudio = await featureGate.hasFeature(user.id, 'audio');
      if (!hasAudio) {
        await sendMessage(phone, '🔒 El procesamiento de audios no está disponible en tu plan actual.\n\nEscribí *plan* para ver las opciones.');
        res.sendStatus(200);
        return;
      }

      // Rate-limit horario (guard compartido con Telegram). WhatsApp no conoce
      // la duración antes de descargar — el largo lo corta TranscriptionService
      // (AudioTooLongError) con la estimación por tamaño.
      const { checkAudioGuards } = await import('../services/audio/audio-guards.js');
      const guard = await checkAudioGuards(user.id);
      if (!guard.ok) {
        await sendMessage(phone, guard.message);
        res.sendStatus(200);
        return;
      }

      try {
        const result = await transcriptionService.processAudio(
          message.audio.id,
          message.audio.mime_type || 'audio/ogg',
        );
        text = normalizeTranscript(result.transcription);  // Clean STT artifacts before pipeline
        console.log('FROM:', phone, 'AUDIO TRANSCRIBED:', text);

        // Eco de transcripción (configurable): el usuario ve qué entendió el
        // STT y puede corregir — sin esto una transcripción mala era invisible.
        try {
          const { buildTranscriptEcho } = await import('../services/audio/transcript-echo.js');
          // `text` está declarado como string|undefined arriba; acá ya lo llenó
          // normalizeTranscript, pero el tipo no lo sabe.
          const echo = await buildTranscriptEcho(text ?? '');
          if (echo) await sendMessage(phone, echo);
        } catch { /* best-effort: el eco jamás bloquea el procesamiento */ }

        // Log audio transcription cost (precio configurable en admin, grupo audio)
        try {
          const durationSeconds = result.estimatedDurationSeconds || 0;
          const durationMinutes = durationSeconds / 60;
          const { getSettingNumber } = await import('../services/settings.service.js');
          const pricePerMinute = (await getSettingNumber('WHISPER_PRICE_PER_MINUTE')) ?? 0.006;
          const costUsd = durationMinutes * pricePerMinute;
          const audioConfig = getAudioConfig();
          await saveAudioTranscriptionLog(user.id, {
            durationSeconds,
            provider: result.providerName || audioConfig.provider,
            model: (result as { model?: string }).model || audioConfig.openaiWhisperModel,
            costUsd,
          });
          console.log(`[audio] logged: ${durationSeconds}s, $${costUsd.toFixed(6)} USD`);
        } catch (logErr: unknown) {
          console.error('[audio] failed to log transcription:', (logErr as Error).message);
          logError('whatsapp', 'AUDIO_LOG_FAILED', logErr as Error, { userId: user.id });
        }
      } catch (err: unknown) {
        const error = err as Error;
        console.error('[audio] error:', error.message);
        logError('whatsapp', 'AUDIO_PROCESSING', error, { userId: user.id });
        if (err instanceof AudioTooLongError) {
          await sendMessage(phone, '⚠️ El audio es demasiado largo. Enviá un audio más corto o escribí el mensaje.');
        } else {
          await sendMessage(phone, 'No pude entender el audio. ¿Podrías escribirlo o enviar otro audio?');
        }
        res.sendStatus(200);
        return;
      }
    }

    // --- Image/document handling (invoices, receipts) ---
    if (!text && (message.type === 'image' || message.type === 'document')) {
      const mediaInfo = message.image || message.document;
      const mediaId = mediaInfo?.id;
      const mediaMime = mediaInfo?.mime_type || 'application/octet-stream';
      const caption = message.image?.caption || message.document?.caption || '';
      const filename = message.document?.filename;

      if (mediaId && (mediaMime.startsWith('image/') || mediaMime === 'application/pdf')) {
        const user = await userRepository.getOrCreate(phone);
        const userId = user.id;
        const settings = await userRepository.getSettings(userId);
        const ctx: ChannelContext = {
          channel: 'whatsapp', phone, userId, user, settings, startTime,
          handleDocCallback: handleWaDocCallback,
        };

        try {
          // Check feature access
          const hasDocuments = await featureGate.hasFeature(userId, 'documents');
          if (!hasDocuments) {
            await sendMessage(phone, '🔒 El procesamiento de documentos no está disponible en tu plan actual.\n\nEscribí *plan* para ver las opciones.');
            res.sendStatus(200);
            return;
          }

          // Check daily limit
          const { allowed, limit } = await documentService.checkDailyLimit(userId);
          if (!allowed) {
            await sendMessage(phone, `⚠️ Alcanzaste el límite diario de ${limit} documentos. Intentá mañana.`);
            res.sendStatus(200);
            return;
          }

          // Check if user already chose a document type (State A: menu → waiting for image)
          const pendingUpload = pendingDocUploadStore.get(phone);
          if (pendingUpload?.intent) {
            const docIntent = pendingUpload.intent;
            pendingDocUploadStore.clear(phone);
            await sendMessage(phone, '🔍 Procesando documento...');
            const buffer = await downloadMedia(mediaId);
            const items = await processDocumentWithIntent(ctx, buffer, mediaMime, filename, caption, docIntent);
            await sendBotResponse(phone, items);
            res.sendStatus(200);
            return;
          }

          // Unprompted image (State B): store mediaRef, ask what to do
          pendingDocUploadStore.set(phone, {
            mediaRef: { mediaId, mimeType: mediaMime, filename, caption },
            timestamp: Date.now(),
          });
          await sendInteractiveButtons(phone, '📷 Recibí una imagen. ¿Es una factura (para gastos) o un remito (para stock)?', [
            { id: 'doc_classify_factura', title: '🧾 Factura (gastos)' },
            { id: 'doc_classify_remito', title: '📋 Remito (stock)' },
            { id: 'doc_classify_skip', title: 'No procesar' },
          ]);

          conversationLogger.log(userId, phone, `[image_received:${mediaMime}]`, 'Awaiting document intent', 'command', 'document_intent_prompt', null, null, false, Date.now() - startTime, true, null, null, null, 'whatsapp').catch(() => {});
        } catch (err: unknown) {
          const error = err as Error;
          console.error('[document] error:', error.message);
          logError('whatsapp', 'DOCUMENT_PROCESSING', error, { phone });
          if (err instanceof DocumentError) {
            await sendMessage(phone, `⚠️ ${error.message}`);
          } else {
            await sendMessage(phone, 'No pude procesar el documento. Intentá con otra imagen o PDF.');
          }
        }
        res.sendStatus(200);
        return;
      }
    }

    // --- Location message handling (WhatsApp shared location) ---
    if (!text && message.type === 'location' && message.location) {
      const lat = message.location.latitude;
      const lng = message.location.longitude;
      if (typeof lat === 'number' && typeof lng === 'number') {
        const pendingLoc = pendingFieldLocationStore.get(phone);
        if (pendingLoc) {
          const user = await userRepository.getOrCreate(phone);
          const { handlePendingLocation } = await import('../middleware/pending-field-location-handler.js');
          const result = await handlePendingLocation(lat, lng, pendingLoc, user.id);
          if (result.clearPending) pendingFieldLocationStore.clear(phone);
          for (const msg of result.messages) {
            await sendMessage(phone, msg);
          }
          res.sendStatus(200);
          return;
        }
        // No pending location — ignore or acknowledge
        await sendMessage(phone, '📍 Ubicación recibida, pero no hay un campo pendiente de ubicar.\n\nPara ubicar un campo, primero creá uno con *agregar campo [nombre]*.');
        res.sendStatus(200);
        return;
      }
    }

    if (!text) {
      res.sendStatus(200);
      return;
    }

    console.log('FROM:', phone, 'TEXT:', text);

    const user = await userRepository.getOrCreate(phone);
    const userId = user.id;
    const settings = await userRepository.getSettings(userId);
    const ctx: ChannelContext = {
      channel: 'whatsapp', phone, userId, user, settings, startTime,
      handleDocCallback: handleWaDocCallback,
    };

    const items = await processTextMessage(text.trim(), ctx);
    await sendBotResponse(phone, items);
    res.sendStatus(200);
  } catch (error: unknown) {
    const err = error as Error;
    console.error('[whatsapp] ERROR:', err.stack || err.message);
    logError('whatsapp', 'WEBHOOK_ERROR', err);
    // NEVER-SILENT (Jul 2026): este catch era la única grieta del principio —
    // cualquier throw de un handler dejaba al usuario SIN respuesta, y un
    // silencio es indistinguible de un registro exitoso. Best-effort.
    if (notifyPhone) {
      try {
        let failMsg = '⚠️ Algo falló procesando tu mensaje y *no guardé nada*. Probá de nuevo en un momento.';
        try {
          const { getSupportLine } = await import('../services/support-contact.js');
          const support = await getSupportLine();
          if (support) failMsg += `\n\n${support}`;
        } catch { /* sin línea de soporte */ }
        await sendMessage(notifyPhone, failMsg);
      } catch { /* el canal también falló — nada más que hacer */ }
    }
    if (!res.headersSent) res.sendStatus(200);
  } finally {
    if (claimedId) await markInboundDone(claimedId);
  }
}

export default router;
