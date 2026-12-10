/**
 * Costo y topes del audio (dic 2026): precio por modelo configurable, registro que
 * no se pierde, tope diario de audios y tope de gasto en dólares — contra la base local.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../mailer.service.js', () => ({ sendEmail: vi.fn(async () => ({ ok: true })), wrapHtml: vi.fn(() => '') }));
vi.mock('../../limit-notifier.service.js', () => ({
  limitNotifier: { maybeNotifyCostCap: vi.fn(), maybeNotifyHit: vi.fn(), maybeNotifyWarning: vi.fn() },
}));

import { pool } from '../../../config/db.js';
import { setSetting } from '../../settings.service.js';
import { audioPricePerMinute, recordAudioCost } from '../audio-cost.js';
import { checkAudioGuards } from '../audio-guards.js';
import { resetCostCapCache } from '../../cost-cap.service.js';

let dbAvailable = true;
try {
  await pool.query('SELECT 1 FROM usage_costs LIMIT 1');
} catch {
  dbAvailable = false;
}

const KEYS = [
  'WHISPER_PRICE_BY_MODEL', 'WHISPER_PRICE_PER_MINUTE', 'MAX_AUDIO_PER_DAY', 'MAX_AUDIO_PER_HOUR',
  'AI_USER_DAILY_USD_CAP', 'AI_GLOBAL_DAILY_USD_CAP', 'AI_GLOBAL_MONTHLY_USD_CAP', 'AI_COST_ALERT_PCT', 'COST_ALERT_EMAIL',
];

describe.skipIf(!dbAvailable)('audio: costo por modelo, registro y topes', () => {
  let userId: number;
  let saved: Record<string, string> = {};

  const lastLog = async () => (await pool.query(
    `SELECT audio_duration_seconds, model, cost_usd FROM audio_transcription_logs WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [userId])).rows[0];

  beforeAll(async () => {
    userId = (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ('Audio', $1, 'x') RETURNING id`, [`zz-audio-${Date.now()}@test.local`])).rows[0].id;
    const { rows } = await pool.query(`SELECT key, value FROM system_settings WHERE key = ANY($1)`, [KEYS]);
    saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM audio_transcription_logs WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM ai_usage WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM cost_cap_alerts WHERE scope_key = $1`, [`user_daily:${userId}`]);
    for (const k of KEYS) {
      if (k in saved) await setSetting(k, saved[k]);
      else await pool.query(`DELETE FROM system_settings WHERE key = $1`, [k]);
    }
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });
  beforeEach(async () => {
    await pool.query(`DELETE FROM audio_transcription_logs WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM ai_usage WHERE user_id = $1`, [userId]);
    await setSetting('WHISPER_PRICE_PER_MINUTE', '0.006');
    await setSetting('MAX_AUDIO_PER_HOUR', '100');
    await setSetting('MAX_AUDIO_PER_DAY', '40');
    await setSetting('AI_USER_DAILY_USD_CAP', '0');
    await setSetting('AI_GLOBAL_DAILY_USD_CAP', '0');
    await setSetting('AI_GLOBAL_MONTHLY_USD_CAP', '0');
    resetCostCapCache();
  });
  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 100));
    vi.restoreAllMocks();
  });

  it('el precio sale del modelo que transcribió; sin modelo en la tabla cae al precio por minuto', async () => {
    await setSetting('WHISPER_PRICE_BY_MODEL', JSON.stringify({ 'whisper-1': 0.006, 'gpt-4o-mini-transcribe': 0.003 }));
    expect(await audioPricePerMinute('gpt-4o-mini-transcribe')).toBe(0.003);
    expect(await audioPricePerMinute('whisper-1')).toBe(0.006);
    await setSetting('WHISPER_PRICE_PER_MINUTE', '0.01');
    expect(await audioPricePerMinute('modelo-nuevo')).toBe(0.01);
    expect(await audioPricePerMinute(null)).toBe(0.01);
  });

  it('un JSON de precios roto no tira nada: cae al precio por minuto y lo dice', async () => {
    await setSetting('WHISPER_PRICE_BY_MODEL', '{esto no es json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await audioPricePerMinute('whisper-1')).toBe(0.006);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('WHISPER_PRICE_BY_MODEL inválido'))).toBe(true);
  });

  it('recordAudioCost guarda duración, modelo y costo = minutos × precio del modelo', async () => {
    await setSetting('WHISPER_PRICE_BY_MODEL', JSON.stringify({ 'gpt-4o-mini-transcribe': 0.003 }));
    const cost = await recordAudioCost(userId, { durationSeconds: 90, provider: 'openai-whisper', model: 'gpt-4o-mini-transcribe' });
    expect(cost).toBeCloseTo(1.5 * 0.003, 8);
    const row = await lastLog();
    expect(Number(row.audio_duration_seconds)).toBe(90);
    expect(row.model).toBe('gpt-4o-mini-transcribe');
    expect(Number(row.cost_usd)).toBeCloseTo(0.0045, 8);
    // y suma en el gasto unificado, como kind 'audio'
    const { rows } = await pool.query(`SELECT kind, SUM(cost_usd)::float c FROM usage_costs WHERE user_id = $1 GROUP BY kind`, [userId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('audio');
    expect(rows[0].c).toBeCloseTo(0.0045, 8);
  });

  it('una duración inválida no rompe el registro (queda en 0 s, 0 USD) y el costo nunca es NaN', async () => {
    const cost = await recordAudioCost(userId, { durationSeconds: NaN, provider: 'x', model: 'whisper-1' });
    expect(cost).toBe(0);
    expect(Number((await lastLog()).cost_usd)).toBe(0);
  });

  it('recordAudioCost NUNCA lanza: si la base falla lo loguea y devuelve 0 (no tumba el procesamiento del audio)', async () => {
    const orig = pool.query.bind(pool);
    vi.spyOn(pool, 'query').mockImplementation(((sql: unknown, ...rest: unknown[]) =>
      String(sql).includes('INSERT INTO audio_transcription_logs') ? Promise.reject(new Error('db caída')) : (orig as (...a: unknown[]) => unknown)(sql, ...rest)) as never);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(recordAudioCost(userId, { durationSeconds: 30, provider: 'x', model: 'whisper-1' }, 'test')).resolves.toBe(0);
    expect(err.mock.calls.some((c) => String(c[0]).includes('failed to log audio cost'))).toBe(true);
  });

  it('tope diario de audios: al llegar al máximo rechaza con mensaje y loguea; 0 lo apaga', async () => {
    await setSetting('MAX_AUDIO_PER_DAY', '3');
    for (let i = 0; i < 3; i++) await recordAudioCost(userId, { durationSeconds: 10, provider: 'x', model: 'whisper-1' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await checkAudioGuards(userId);
    expect(r).toMatchObject({ ok: false, reason: 'daily_limit' });
    if (!r.ok) expect(r.message).toContain('3 audios por día');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('tope diario'))).toBe(true);

    await setSetting('MAX_AUDIO_PER_DAY', '0');
    expect(await checkAudioGuards(userId)).toEqual({ ok: true });
  });

  it('tope de gasto en dólares: el audio se rechaza con un mensaje honesto cuando el usuario ya se pasó', async () => {
    await setSetting('AI_USER_DAILY_USD_CAP', '1');
    await setSetting('COST_ALERT_EMAIL', 'costos@test.local');
    await pool.query(
      `INSERT INTO ai_usage (user_id, input_tokens, output_tokens, total_tokens, cost_usd, model) VALUES ($1, 1, 1, 2, 1.5, 'claude-test')`, [userId]);
    resetCostCapCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await checkAudioGuards(userId);
    expect(r).toMatchObject({ ok: false, reason: 'cost_cap' });
    if (!r.ok) expect(r.message).toContain('audios');
  });
});
