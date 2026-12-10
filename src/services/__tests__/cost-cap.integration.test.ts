/**
 * Topes de gasto en dólares (cost-cap.service) contra la base local: el gasto sale
 * de la vista usage_costs (ai_usage + audio_transcription_logs, migración 150).
 *
 * Los topes globales suman TODA la base, y la local trae datos de desarrollo: los
 * tests fijan el tope relativo al gasto que ya hay (baseline + lo que insertan)
 * en vez de asumir una base vacía.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const { sendEmail, notifyCap } = vi.hoisted(() => ({
  sendEmail: vi.fn(async () => ({ ok: true })),
  notifyCap: vi.fn(async () => undefined),
}));
vi.mock('../mailer.service.js', () => ({ sendEmail, wrapHtml: vi.fn(() => '') }));
vi.mock('../limit-notifier.service.js', () => ({
  limitNotifier: { maybeNotifyCostCap: notifyCap, maybeNotifyHit: vi.fn(), maybeNotifyWarning: vi.fn() },
}));

import { pool } from '../../config/db.js';
import { setSetting } from '../settings.service.js';
import {
  checkCostBudget, getSpend, getCapStatuses, resetCostCapCache, capUserMessage,
} from '../cost-cap.service.js';

let dbAvailable = true;
try {
  await pool.query('SELECT 1 FROM usage_costs LIMIT 1');
} catch {
  dbAvailable = false;
}

const KEYS = [
  'AI_USER_DAILY_USD_CAP', 'AI_GLOBAL_DAILY_USD_CAP', 'AI_GLOBAL_MONTHLY_USD_CAP',
  'AI_COST_ALERT_PCT', 'COST_ALERT_EMAIL',
];

describe.skipIf(!dbAvailable)('topes de gasto en dólares', () => {
  let u1: number;
  let u2: number;
  let saved: Record<string, string> = {};

  const mkUser = async (tag: string) => (await pool.query(
    `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
    [`Cap ${tag}`, `zz-cap-${tag}-${Date.now()}@test.local`],
  )).rows[0].id as number;

  const addAi = (userId: number, cost: number, source: string | null = null) => pool.query(
    `INSERT INTO ai_usage (user_id, input_tokens, output_tokens, total_tokens, cost_usd, model, source)
     VALUES ($1, 1, 1, 2, $2, 'claude-test', $3)`, [userId, cost, source]);
  const addAudio = (userId: number, cost: number) => pool.query(
    `INSERT INTO audio_transcription_logs (user_id, audio_duration_seconds, provider, model, cost_usd)
     VALUES ($1, 60, 'test', 'whisper-1', $2)`, [userId, cost]);

  const caps = async (o: { user?: number; day?: number; month?: number; pct?: number }) => {
    await setSetting('AI_USER_DAILY_USD_CAP', o.user ?? 0);
    await setSetting('AI_GLOBAL_DAILY_USD_CAP', o.day ?? 0);
    await setSetting('AI_GLOBAL_MONTHLY_USD_CAP', o.month ?? 0);
    await setSetting('AI_COST_ALERT_PCT', o.pct ?? 80);
    resetCostCapCache();
  };

  const clean = async () => {
    await pool.query(`DELETE FROM ai_usage WHERE user_id = ANY($1)`, [[u1, u2]]);
    await pool.query(`DELETE FROM audio_transcription_logs WHERE user_id = ANY($1)`, [[u1, u2]]);
    await pool.query(
      `DELETE FROM cost_cap_alerts WHERE day = CURRENT_DATE AND (scope_key IN ('global_daily','global_monthly') OR scope_key LIKE 'user_daily:%')`,
    );
    resetCostCapCache();
  };

  beforeAll(async () => {
    u1 = await mkUser('a');
    u2 = await mkUser('b');
    const { rows } = await pool.query(`SELECT key, value FROM system_settings WHERE key = ANY($1)`, [KEYS]);
    saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });

  afterAll(async () => {
    await clean();
    for (const k of KEYS) {
      if (k in saved) await setSetting(k, saved[k]);
      else { await pool.query(`DELETE FROM system_settings WHERE key = $1`, [k]); }
    }
    // el cache de settings se invalida solo con setSetting; para las claves borradas, forzar con un set/del
    await pool.query(`DELETE FROM user_settings WHERE user_id = ANY($1)`, [[u1, u2]]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [[u1, u2]]);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await clean();
    await setSetting('COST_ALERT_EMAIL', 'costos@test.local');
  });

  afterEach(async () => {
    // Los avisos al admin son fire-and-forget: se esperan acá para que no se
    // cuelen en el test siguiente (vi.clearAllMocks los vería como propios).
    await new Promise((r) => setTimeout(r, 250));
    vi.restoreAllMocks();
  });

  it('la vista suma IA + audio + documentos del usuario, y los documentos no cuentan como llamadas de IA', async () => {
    await addAi(u1, 0.5);
    await addAi(u1, 0.25, 'document');
    await addAudio(u1, 0.1);
    const { rows } = await pool.query(
      `SELECT kind, SUM(cost_usd)::float AS c FROM usage_costs WHERE user_id = $1 GROUP BY kind ORDER BY kind`, [u1]);
    expect(rows).toEqual([{ kind: 'ai', c: 0.5 }, { kind: 'audio', c: 0.1 }, { kind: 'document', c: 0.25 }]);

    const { getDailyClaudeCount } = await import('../expenses.js');
    expect(await getDailyClaudeCount(u1)).toBe(1); // solo la llamada del bot
    resetCostCapCache();
    expect((await getSpend(u1)).userToday).toBeCloseTo(0.85, 6); // pero el gasto las suma a las tres
  });

  it('tope por usuario: corta SOLO a quien se pasó, sumando IA + audio + documentos', async () => {
    await caps({ user: 2 });
    await addAi(u1, 1.0);
    await addAudio(u1, 0.6);
    await addAi(u1, 0.5, 'document');
    await addAi(u2, 0.1);
    resetCostCapCache();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocked = await checkCostBudget(u1, 'ai');
    expect(blocked).toMatchObject({ ok: false, scope: 'user_daily', cap: 2 });
    if (!blocked.ok) expect(blocked.used).toBeCloseTo(2.1, 6);
    // Invariante 1: el corte NO es silencioso.
    expect(warn.mock.calls.some((c) => String(c[0]).includes('[COST_CAP]') && String(c[0]).includes('scope=user_daily'))).toBe(true);

    expect(await checkCostBudget(u2, 'ai')).toEqual({ ok: true });
  });

  it('el mensaje al usuario es honesto y distinto para IA, audio y documentos (sin montos)', async () => {
    await caps({ user: 1 });
    await addAi(u1, 1.5);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ai = await checkCostBudget(u1, 'ai');
    const audio = await checkCostBudget(u1, 'audio');
    const doc = await checkCostBudget(u1, 'document');
    for (const r of [ai, audio, doc]) expect(r.ok).toBe(false);
    if (ai.ok || audio.ok || doc.ok) throw new Error('debía cortar');
    expect(audio.userMessage).toContain('audios');
    expect(doc.userMessage).toContain('documentos');
    expect(ai.userMessage).toContain('registros simples');
    for (const r of [ai, audio, doc]) expect(r.userMessage).not.toMatch(/\d+[.,]\d{2}|USD|US\$/);
    expect(capUserMessage('global_daily', 'audio')).toContain('audios');
  });

  it('aviso al admin al 80 % (sin cortar) y UNA sola vez por tope y día', async () => {
    await caps({ user: 2, pct: 80 });
    await addAi(u2, 1.7); // 85 %
    resetCostCapCache();

    expect(await checkCostBudget(u2, 'ai')).toEqual({ ok: true });
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const mail = (sendEmail.mock.calls[0] as unknown as [{ to: string; subject: string; text: string }])[0];
    expect(mail.to).toBe('costos@test.local');
    expect(mail.subject).toContain('Aviso');
    expect(mail.text).toContain('AI_USER_DAILY_USD_CAP');

    await checkCostBudget(u2, 'ai');
    await checkCostBudget(u2, 'ai');
    await new Promise((r) => setTimeout(r, 200));
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(notifyCap).not.toHaveBeenCalled(); // un aviso previo no le escribe al usuario
  });

  it('al cortar: mail "se alcanzó el tope" una vez por día y aviso al usuario solo si el caller lo pide', async () => {
    await caps({ user: 1, pct: 0 });
    await addAi(u1, 1.2);
    resetCostCapCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await checkCostBudget(u1, 'audio'); // guard de audio: responde por su cuenta, sin notifyUser
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    expect((sendEmail.mock.calls[0] as unknown as [{ subject: string }])[0].subject).toContain('Se alcanzó el tope');
    expect(notifyCap).not.toHaveBeenCalled();

    await checkCostBudget(u1, 'ai', { notifyUser: true }); // agente: sí avisa al usuario
    await checkCostBudget(u1, 'ai', { notifyUser: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(sendEmail).toHaveBeenCalledTimes(1); // el mail no se repite
    expect(notifyCap).toHaveBeenCalledWith(expect.objectContaining({ userId: u1, message: expect.stringContaining('tope de uso de IA') }));
  });

  it('tope diario de toda la app: corta a todos, incluso a quien no gastó nada', async () => {
    resetCostCapCache();
    const base = await getSpend(u2);
    await caps({ day: base.globalToday + 1 });
    await addAi(u1, 1.5);
    resetCostCapCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const r = await checkCostBudget(u2, 'ai');
    expect(r).toMatchObject({ ok: false, scope: 'global_daily' });
    expect(await checkCostBudget(u1, 'document')).toMatchObject({ ok: false, scope: 'global_daily' });
  });

  it('tope mensual de toda la app = corte final, y se reporta antes que el diario', async () => {
    resetCostCapCache();
    const base = await getSpend(u2);
    await caps({ month: base.globalMonth + 1, day: base.globalToday + 1 });
    await addAi(u1, 1.5);
    resetCostCapCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await checkCostBudget(u2, 'ai')).toMatchObject({ ok: false, scope: 'global_monthly' });
  });

  it('0 apaga cada tope: sin topes no se corta nada, gaste lo que gaste', async () => {
    await caps({});
    await addAi(u1, 500);
    expect(await checkCostBudget(u1, 'ai')).toEqual({ ok: true });
  });

  it('getCapStatuses informa usado vs límite de cada tope para el panel', async () => {
    resetCostCapCache();
    const base = await getSpend(u1);
    await caps({ user: 2, day: base.globalToday + 10, month: base.globalMonth + 100 });
    await addAi(u1, 2.5);
    const s = await getCapStatuses();
    const byScope = Object.fromEntries(s.map((c) => [c.scope, c]));
    expect(byScope.global_daily).toMatchObject({ enabled: true, exceeded: false, cap: base.globalToday + 10 });
    expect(byScope.global_daily.used).toBeCloseTo(base.globalToday + 2.5, 4);
    expect(byScope.global_monthly.exceeded).toBe(false);
    expect(byScope.user_daily).toMatchObject({ cap: 2, used: null, enabled: true });
    await caps({ day: base.globalToday + 1 });
    expect((await getCapStatuses()).find((c) => c.scope === 'global_daily')).toMatchObject({ exceeded: true });
  });

  it('si no puede medir el gasto deja pasar (fail-open) y lo deja logueado', async () => {
    await caps({ user: 1 });
    await addAi(u1, 5);
    resetCostCapCache();
    const orig = pool.query.bind(pool);
    vi.spyOn(pool, 'query').mockImplementation(((sql: unknown, ...rest: unknown[]) =>
      String(sql).includes('usage_costs') ? Promise.reject(new Error('boom')) : (orig as (...a: unknown[]) => unknown)(sql, ...rest)) as never);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await checkCostBudget(u1, 'ai')).toEqual({ ok: true });
    expect(err.mock.calls.some((c) => String(c[0]).includes('[COST_CAP]'))).toBe(true);
  });
});
