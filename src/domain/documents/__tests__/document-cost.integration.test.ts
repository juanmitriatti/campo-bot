/**
 * La visión de comprobantes (Claude con imagen/PDF) guarda su costo y respeta los
 * topes de gasto (dic 2026). Antes extractWithVision no registraba nada: era la
 * llamada más cara por pedido y no aparecía en ningún total del panel.
 * Anthropic mockeado; base local real.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create };
  },
}));
vi.mock('../../../services/mailer.service.js', () => ({ sendEmail: vi.fn(async () => ({ ok: true })), wrapHtml: vi.fn(() => '') }));
vi.mock('../../../services/limit-notifier.service.js', () => ({
  limitNotifier: { maybeNotifyCostCap: vi.fn(), maybeNotifyHit: vi.fn(), maybeNotifyWarning: vi.fn() },
}));

import { pool } from '../../../config/db.js';
import { setSetting } from '../../../services/settings.service.js';
import { resetCostCapCache } from '../../../services/cost-cap.service.js';
import { estimateCostUsd } from '../../../ai/model-pricing.js';
import { DocumentService, DocumentError } from '../document.service.js';

let dbAvailable = true;
try {
  await pool.query('SELECT 1 FROM usage_costs LIMIT 1');
} catch {
  dbAvailable = false;
}

const KEYS = ['AI_USER_DAILY_USD_CAP', 'AI_GLOBAL_DAILY_USD_CAP', 'AI_GLOBAL_MONTHLY_USD_CAP', 'AI_COST_ALERT_PCT', 'COST_ALERT_EMAIL'];
const pdf = (tag: string) => Buffer.from(`%PDF-1.4 ${tag} ${Date.now()} ${Math.random()}`);
const okResponse = (text = '{"supplier":"Agroinsumos SA","total_amount":1000,"currency":"ARS"}') => ({
  content: [{ type: 'text', text }],
  usage: { input_tokens: 1500, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});

describe.skipIf(!dbAvailable)('documentos: costo de la visión y topes de gasto', () => {
  let userId: number;
  let saved: Record<string, string> = {};
  const svc = new DocumentService();

  beforeAll(async () => {
    userId = (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ('Docs', $1, 'x') RETURNING id`, [`zz-doc-${Date.now()}@test.local`])).rows[0].id;
    const { rows } = await pool.query(`SELECT key, value FROM system_settings WHERE key = ANY($1)`, [KEYS]);
    saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM document_usage WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM documents WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM ai_usage WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM cost_cap_alerts WHERE scope_key = $1`, [`user_daily:${userId}`]);
    for (const k of KEYS) {
      if (k in saved) await setSetting(k, saved[k]);
      else await pool.query(`DELETE FROM system_settings WHERE key = $1`, [k]);
    }
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    fs.rmSync(path.join(process.env.DOCUMENT_STORAGE_PATH || '/data/documents', String(userId)), { recursive: true, force: true });
  });
  beforeEach(async () => {
    create.mockReset();
    await pool.query(`DELETE FROM document_usage WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM documents WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM ai_usage WHERE user_id = $1`, [userId]);
    await setSetting('AI_USER_DAILY_USD_CAP', '0');
    await setSetting('AI_GLOBAL_DAILY_USD_CAP', '0');
    await setSetting('AI_GLOBAL_MONTHLY_USD_CAP', '0');
    resetCostCapCache();
  });

  it('cada lectura guarda tokens, modelo y costo real como source=document, sin contar como llamada de IA del bot', async () => {
    create.mockResolvedValue(okResponse());
    const r = await svc.processDocument(userId, pdf('a'), 'application/pdf', 'f.pdf', 'whatsapp');
    expect(r.isExisting).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);

    const { rows } = await pool.query(
      `SELECT source, model, input_tokens, output_tokens, cost_usd FROM ai_usage WHERE user_id = $1`, [userId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'document', input_tokens: 1500, output_tokens: 300 });
    expect(rows[0].model).toBeTruthy();
    const expected = estimateCostUsd(rows[0].model, { input_tokens: 1500, output_tokens: 300 });
    expect(expected).toBeGreaterThan(0);
    expect(Number(rows[0].cost_usd)).toBeCloseTo(expected, 6);

    const { getDailyClaudeCount } = await import('../../../services/expenses.js');
    expect(await getDailyClaudeCount(userId)).toBe(0); // no gasta el cupo de llamadas del bot
    const kinds = (await pool.query(`SELECT kind, SUM(cost_usd)::float c FROM usage_costs WHERE user_id = $1 GROUP BY kind`, [userId])).rows;
    expect(kinds).toHaveLength(1);
    expect(kinds[0].kind).toBe('document');
  });

  it('si el JSON viene roto igual se registra el gasto (el proveedor ya cobró)', async () => {
    create.mockResolvedValue(okResponse('esto no es json {"supplier":"Parcial SA"'));
    const r = await svc.processDocument(userId, pdf('b'), 'application/pdf', 'f.pdf', 'telegram');
    expect(r.extraction.supplier).toBe('Parcial SA');
    expect((await pool.query(`SELECT 1 FROM ai_usage WHERE user_id = $1 AND source = 'document'`, [userId])).rowCount).toBe(1);
  });

  it('un documento ya procesado (mismo archivo) no llama a Claude ni vuelve a gastar', async () => {
    create.mockResolvedValue(okResponse());
    const buf = pdf('c');
    await svc.processDocument(userId, buf, 'application/pdf', 'f.pdf', 'whatsapp');
    const again = await svc.processDocument(userId, buf, 'application/pdf', 'f.pdf', 'whatsapp');
    expect(again.isExisting).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect((await pool.query(`SELECT 1 FROM ai_usage WHERE user_id = $1`, [userId])).rowCount).toBe(1);
  });

  it('con el tope del usuario superado NO llama a Claude, no deja un documento a medias y explica por qué', async () => {
    await setSetting('AI_USER_DAILY_USD_CAP', '1');
    await setSetting('COST_ALERT_EMAIL', 'costos@test.local');
    await pool.query(
      `INSERT INTO ai_usage (user_id, input_tokens, output_tokens, total_tokens, cost_usd, model) VALUES ($1, 1, 1, 2, 1.5, 'claude-test')`, [userId]);
    resetCostCapCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const err = await svc.processDocument(userId, pdf('d'), 'application/pdf', 'f.pdf', 'whatsapp').catch((e) => e);
    expect(err).toBeInstanceOf(DocumentError);
    expect(err.status).toBe(503);
    expect(err.message).toContain('documentos');
    expect(err.message).not.toContain('⚠️'); // el pipeline ya antepone el ⚠️
    expect(create).not.toHaveBeenCalled();
    expect((await pool.query(`SELECT 1 FROM documents WHERE user_id = $1`, [userId])).rowCount).toBe(0);
    vi.restoreAllMocks();
  });
});
