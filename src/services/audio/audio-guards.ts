/**
 * Guards de audio compartidos entre canales (Jul 2026). Antes el límite de
 * audios por hora y el largo máximo vivían solo en el controller de WhatsApp —
 * Telegram transcribía sin límite (costo Whisper sin tope). Fuente única para
 * los dos canales; el copy de rechazo también sale de acá para que el usuario
 * vea el mismo mensaje sin importar el canal.
 */
import { getSettingNumber } from '../settings.service.js';
import { getHourlyAudioCount, getDailyAudioCount } from '../expenses.js';
import { getAudioConfig } from './audio.types.js';
import { checkCostBudget } from '../cost-cap.service.js';

export const DEFAULT_MAX_AUDIO_PER_HOUR = 10;
export const DEFAULT_MAX_AUDIO_PER_DAY = 40;

export type AudioGuardResult =
  | { ok: true }
  | { ok: false; reason: 'hourly_limit' | 'daily_limit' | 'cost_cap' | 'too_long'; message: string };

/**
 * Chequea rate-limit horario y, cuando se conoce (Telegram la trae exacta en
 * el update), la duración máxima. WhatsApp no conoce la duración antes de
 * descargar — ahí el largo lo sigue cortando TranscriptionService
 * (AudioTooLongError) con la estimación por tamaño.
 */
export async function checkAudioGuards(
  userId: number,
  durationSeconds?: number | null,
): Promise<AudioGuardResult> {
  const maxPerHour = (await getSettingNumber('MAX_AUDIO_PER_HOUR')) ?? DEFAULT_MAX_AUDIO_PER_HOUR;
  const hourlyCount = await getHourlyAudioCount(userId);
  if (hourlyCount >= maxPerHour) {
    return {
      ok: false,
      reason: 'hourly_limit',
      message: `⚠️ Alcanzaste el límite de ${maxPerHour} audios por hora. Podés escribir tu mensaje o intentar más tarde.`,
    };
  }

  // Tope diario de audios (0 = apagado). El horario solo no alcanza: 10/h son 240 por día.
  const maxPerDay = (await getSettingNumber('MAX_AUDIO_PER_DAY')) ?? DEFAULT_MAX_AUDIO_PER_DAY;
  if (maxPerDay > 0) {
    const dailyCount = await getDailyAudioCount(userId);
    if (dailyCount >= maxPerDay) {
      console.warn(`[audio] [INTERCEPT] tope diario user=${userId} count=${dailyCount} max=${maxPerDay}`);
      return {
        ok: false,
        reason: 'daily_limit',
        message: `⚠️ Alcanzaste el límite de ${maxPerDay} audios por día. Podés escribir tu mensaje o intentar mañana.`,
      };
    }
  }

  // Tope de gasto en dólares (usuario/día, app/día, app/mes). Loguea [COST_CAP].
  const budget = await checkCostBudget(userId, 'audio');
  if (!budget.ok) {
    return { ok: false, reason: 'cost_cap', message: budget.userMessage };
  }

  if (durationSeconds != null && durationSeconds > 0) {
    const maxDuration = getAudioConfig().maxAudioDurationSeconds;
    if (durationSeconds > maxDuration) {
      return {
        ok: false,
        reason: 'too_long',
        message: '⚠️ El audio es demasiado largo. Enviá un audio más corto o escribí el mensaje.',
      };
    }
  }

  return { ok: true };
}
