/**
 * Endpoints de costos del panel /admin (dashboard.js): gasto por usuario y global
 * por día/mes/año, estado de los topes y total del mes en /api/stats.
 *
 * El router se monta in-process en un express mínimo (el guard requireAuth +
 * requireRole('admin') se aplica en app.ts, probado aparte): no hace falta levantar
 * la app completa — los cron podrían mandar mensajes reales.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { pool } from '../../config/db.js';
import { getAllSettings } from '../../services/settings.service.js';
import dashboard from '../dashboard.js';

let dbAvailable = true;
try {
  await pool.query('SELECT 1 FROM usage_costs LIMIT 1');
} catch {
  dbAvailable = false;
}

describe('settings de topes de costo', () => {
  it.skipIf(!dbAvailable)('están en /admin con los defaults acordados y en el grupo correcto', async () => {
    const all = (await getAllSettings()) as Record<string, Record<string, { default?: string; group?: string; value?: string }> | { default?: string; group?: string }>;
    const flat: Record<string, { default?: string; group?: string }> = {};
    const walk = (o: unknown) => {
      if (o && typeof o === 'object') {
        for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
          if (v && typeof v === 'object' && 'default' in (v as object)) flat[k] = v as { default?: string; group?: string };
          else walk(v);
        }
      }
    };
    walk(all);
    expect(flat.AI_USER_DAILY_USD_CAP?.default).toBe('2');
    expect(flat.AI_GLOBAL_DAILY_USD_CAP?.default).toBe('15');
    expect(flat.AI_GLOBAL_MONTHLY_USD_CAP?.default).toBe('150');
    expect(flat.AI_COST_ALERT_PCT?.default).toBe('80');
    expect(flat.MAX_AUDIO_PER_DAY?.default).toBe('40');
    expect(flat.WHISPER_PRICE_BY_MODEL?.group).toBe('audio');
    for (const k of ['AI_USER_DAILY_USD_CAP', 'AI_GLOBAL_DAILY_USD_CAP', 'AI_GLOBAL_MONTHLY_USD_CAP', 'AI_COST_ALERT_PCT']) {
      expect(flat[k]?.group).toBe('ai');
    }
  });
});

describe.skipIf(!dbAvailable)('API de costos del admin', () => {
  let server: Server;
  let base: string;
  let userId: number;

  const get = async (path: string) => {
    const r = await fetch(`${base}${path}`);
    return { status: r.status, body: await r.json() as Record<string, any> };
  };

  beforeAll(async () => {
    const app = express();
    app.use('/admin', dashboard);
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin`;
    userId = (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ('Costos API', $1, 'x') RETURNING id`, [`zz-api-${Date.now()}@test.local`])).rows[0].id;
    await pool.query(
      `INSERT INTO ai_usage (user_id, input_tokens, output_tokens, total_tokens, cost_usd, model) VALUES ($1, 1, 1, 2, 0.75, 'claude-test')`, [userId]);
    await pool.query(
      `INSERT INTO audio_transcription_logs (user_id, audio_duration_seconds, provider, model, cost_usd) VALUES ($1, 60, 'test', 'whisper-1', 0.25)`, [userId]);
    await pool.query(
      `INSERT INTO ai_usage (user_id, input_tokens, output_tokens, total_tokens, cost_usd, model, source) VALUES ($1, 1, 1, 2, 0.5, 'claude-test', 'document')`, [userId]);
  });
  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    await pool.query(`DELETE FROM ai_usage WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM audio_transcription_logs WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });

  it('GET /api/users/:id/cost-usage: hoy/mes/año/total con IA, audio y documentos desglosados', async () => {
    const { status, body } = await get(`/api/users/${userId}/cost-usage`);
    expect(status).toBe(200);
    expect(body.today.total).toBeCloseTo(1.5, 6);
    expect(body.today.byKind.ai.cost).toBeCloseTo(0.75, 6);
    expect(body.today.byKind.audio.cost).toBeCloseTo(0.25, 6);
    expect(body.today.byKind.document.cost).toBeCloseTo(0.5, 6);
    expect(body.allTime.total).toBeCloseTo(1.5, 6);
    expect(body).toHaveProperty('userDailyCap');
  });

  it('GET /api/users/:id/cost-usage con id inválido es 400, no un 500', async () => {
    expect((await get('/api/users/abc/cost-usage')).status).toBe(400);
    expect((await get('/api/users/-4/cost-usage')).status).toBe(400);
  });

  it('GET /api/costs/overview: serie, totales, top de usuarios y estado de los tres topes', async () => {
    for (const g of ['day', 'month', 'year']) {
      const { status, body } = await get(`/api/costs/overview?granularity=${g}`);
      expect(status).toBe(200);
      expect(body.granularity).toBe(g);
      expect(Array.isArray(body.series)).toBe(true);
      expect(body.totals.total).toBeGreaterThanOrEqual(1.5);
      expect(body.caps.map((c: { scope: string }) => c.scope).sort()).toEqual(['global_daily', 'global_monthly', 'user_daily']);
      expect(body.topUsersToday.some((u: { userId: number }) => u.userId === userId)).toBe(true);
    }
  });

  it('una granularidad inventada (o un intento de inyección) cae a "day"', async () => {
    const { status, body } = await get(`/api/costs/overview?granularity=${encodeURIComponent("day'; DROP TABLE users;--")}&periods=abc`);
    expect(status).toBe(200);
    expect(body.granularity).toBe('day');
    expect(body.periods).toBe(30);
  });

  it('GET /api/stats trae el gasto del mes con audio y documentos además del de IA', async () => {
    const { status, body } = await get('/api/stats');
    expect(status).toBe(200);
    expect(body.monthlyCostUsd).toBeGreaterThanOrEqual(body.monthlyAiCost);
    expect(body.monthlyCostUsd).toBeGreaterThanOrEqual(1.5);
  });
});
