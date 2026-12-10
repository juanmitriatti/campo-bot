/**
 * Costo de la transcripción de audio (dic 2026) — fuente única para WhatsApp y
 * Telegram (antes cada controller armaba el precio y el INSERT por su cuenta).
 *
 * Precio por modelo: setting `WHISPER_PRICE_BY_MODEL` (JSON {modelo: USD/min}).
 * Si el modelo que transcribió no está ahí cae a `WHISPER_PRICE_PER_MINUTE`
 * (default 0.006). Los valores iniciales del JSON repiten ese precio para todos
 * los modelos a propósito: no hay una tarifa verificada por modelo en el
 * repositorio — hay que cargar la real en /admin.
 *
 * Se registra APENAS vuelve la transcripción (el proveedor ya cobró), antes de
 * normalizar el texto, mandar el eco o procesar el mensaje: un fallo posterior ya
 * no pierde el costo. Nunca lanza.
 */

import { getSetting, getSettingNumber } from '../settings.service.js';
import { saveAudioTranscriptionLog } from '../expenses.js';
import { logError } from '../error-logger.js';

const FALLBACK_PRICE_PER_MINUTE = 0.006;

export async function audioPricePerMinute(model: string | null | undefined): Promise<number> {
  try {
    const raw = await getSetting('WHISPER_PRICE_BY_MODEL');
    if (raw && model) {
      const table = JSON.parse(String(raw)) as Record<string, unknown>;
      const price = Number(table[model]);
      if (Number.isFinite(price) && price >= 0 && table[model] !== undefined && table[model] !== null) return price;
    }
  } catch (err) {
    console.warn(`[audio] WHISPER_PRICE_BY_MODEL inválido (${(err as Error).message}) — uso WHISPER_PRICE_PER_MINUTE`);
  }
  return (await getSettingNumber('WHISPER_PRICE_PER_MINUTE')) ?? FALLBACK_PRICE_PER_MINUTE;
}

export interface AudioCostInput {
  durationSeconds: number;
  provider: string;
  model: string;
}

/** Registra el costo de un audio transcripto. Devuelve el costo (0 si no se pudo guardar). */
export async function recordAudioCost(userId: number, input: AudioCostInput, tag = 'audio'): Promise<number> {
  try {
    const durationSeconds = Number.isFinite(input.durationSeconds) && input.durationSeconds > 0 ? input.durationSeconds : 0;
    const costUsd = (durationSeconds / 60) * (await audioPricePerMinute(input.model));
    await saveAudioTranscriptionLog(userId, {
      durationSeconds,
      provider: input.provider,
      model: input.model,
      costUsd,
    });
    console.log(`[${tag}] audio logged: ${durationSeconds}s model=${input.model} $${costUsd.toFixed(6)} USD`);
    return costUsd;
  } catch (err) {
    console.error(`[${tag}] failed to log audio cost:`, (err as Error).message);
    logError(tag, 'AUDIO_LOG_FAILED', err as Error, { userId });
    return 0;
  }
}
