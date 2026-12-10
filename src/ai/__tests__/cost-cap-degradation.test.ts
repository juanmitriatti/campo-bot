/**
 * Con un tope de gasto superado, cada camino de IA DEGRADA (nunca llama al
 * proveedor y nunca queda en silencio): el agente y el extractor devuelven null
 * (el pipeline cae al regex + botonera de "no entendí"), el fallback
 * conversacional responde algo determinístico y la consulta de agronomía devuelve
 * null para que el handler arme su mensaje honesto. Sin base: el chequeo se inyecta.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { create, notifyHit } = vi.hoisted(() => ({ create: vi.fn(), notifyHit: vi.fn(async () => undefined) }));

vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create }; } }));
vi.mock('../../services/settings.service.js', () => ({
  getSetting: vi.fn(async () => null),
  getSettingNumber: vi.fn(async () => null),
  getSettingBool: vi.fn(async (key: string) => key === 'AGENT_ENABLED' || key === 'AI_INTENT_ENABLED' || key === 'AGRONOMY_QA_ENABLED' || key === 'CONVERSATIONAL_FALLBACK_ENABLED'),
}));
vi.mock('../../domain/billing/plan.repository.js', () => ({
  PlanRepository: class {
    getUserPlanAiLimit = vi.fn(async () => 300);
    getUserPlan = vi.fn(async () => ({ name: 'pro_plus' }));
  },
}));
vi.mock('../../services/limit-notifier.service.js', () => ({
  limitNotifier: { maybeNotifyHit: notifyHit, maybeNotifyWarning: vi.fn(), maybeNotifyCostCap: vi.fn() },
}));
vi.mock('../../services/expenses.js', () => ({
  saveAiUsage: vi.fn(async () => undefined),
  saveAiFallbackLog: vi.fn(async () => undefined),
}));
vi.mock('../../services/error-logger.js', () => ({ logError: vi.fn() }));

import { AgentService } from '../agent.service.js';
import { IntentExtractor } from '../intent-extractor.js';
import { ConversationalFallbackService } from '../conversational-fallback.service.js';
import { AgronomyKnowledgeService } from '../agronomy-knowledge.service.js';
import { setCostBudgetCheckerForTests } from '../../services/cost-cap.service.js';

const settings = { claude_daily_limit: 0, confirm_before_save: false } as never;
const userRepo = { getDailyClaudeCount: vi.fn(async () => 3), saveAiUsage: vi.fn(), getSettings: vi.fn() } as never;

const blocked = (scope: 'user_daily' | 'global_daily' | 'global_monthly' = 'global_daily') =>
  vi.fn(async () => ({ ok: false as const, scope, used: 16, cap: 15, userMessage: 'La IA está en pausa por el momento.' }));

describe('un tope de gasto superado corta la llamada paga sin silencio', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => setCostBudgetCheckerForTests(null));

  it('agente: extract() devuelve null, no llama a Claude y pide avisarle al usuario', async () => {
    const checker = blocked('user_daily');
    setCostBudgetCheckerForTests(checker);
    const agent = new AgentService({} as never, {} as never, userRepo);
    expect(await agent.extract('compré gasoil', 'compré gasoil', 7 as never, settings)).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(checker).toHaveBeenCalledWith(7, 'ai', { notifyUser: true });
  });

  it('agente: el tope de gasto se chequea DESPUÉS del de llamadas (si ya agotó el cupo, ni mide el gasto)', async () => {
    const checker = blocked();
    setCostBudgetCheckerForTests(checker);
    const exhausted = { getDailyClaudeCount: vi.fn(async () => 300), saveAiUsage: vi.fn(), getSettings: vi.fn() } as never;
    const agent = new AgentService({} as never, {} as never, exhausted);
    expect(await agent.extract('hola', 'hola', 7 as never, settings)).toBeNull();
    expect(notifyHit).toHaveBeenCalledOnce(); // el aviso del tope de llamadas, como siempre
    expect(checker).not.toHaveBeenCalled();
  });

  it('extractor JSON: devuelve null (el pipeline sigue por regex) sin llamar a Claude', async () => {
    const checker = blocked('global_monthly');
    setCostBudgetCheckerForTests(checker);
    const extractor = new IntentExtractor({} as never, {} as never, {} as never, userRepo, undefined, {} as never);
    expect(await extractor.extract('compré gasoil', 'compré gasoil', 7 as never, settings)).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(checker).toHaveBeenCalledWith(7, 'ai', { notifyUser: true });
  });

  it('fallback conversacional: responde determinístico (no vacío, no silencio) y no llama a Claude', async () => {
    // Agente apagado: es el único modo en que este servicio llama a Claude.
    const { getSettingBool } = await import('../../services/settings.service.js');
    (getSettingBool as ReturnType<typeof vi.fn>).mockImplementation(async (key: string) => key !== 'AGENT_ENABLED');
    const checker = blocked();
    setCostBudgetCheckerForTests(checker);
    ConversationalFallbackService.resetRateLimits();
    const svc = new ConversationalFallbackService({ getDailyClaudeCount: vi.fn(async () => 0), saveAiUsage: vi.fn() } as never);
    const r = await svc.respond('asdf qwer', 7, { claude_daily_limit: 0, confirm_before_save: false, max_fields: 10 } as never);
    expect(checker).toHaveBeenCalled(); // llegó hasta el tope de gasto (no salió antes por otro motivo)
    expect(r.aiUsed).toBe(false);
    expect(r.response).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
  });

  it('agronomía: devuelve null SIN llamar a la API (el handler arma el mensaje honesto)', async () => {
    const checker = blocked();
    setCostBudgetCheckerForTests(checker);
    const svc = new AgronomyKnowledgeService();
    svc.setClientForTests({ messages: { create } });
    expect(await svc.answer(7, '¿Qué significa V6 en maíz?')).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(checker).toHaveBeenCalledWith(7, 'ai', { notifyUser: false });
  });
});
