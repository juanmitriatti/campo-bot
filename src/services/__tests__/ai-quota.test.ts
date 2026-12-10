import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { notifyHit } = vi.hoisted(() => ({ notifyHit: vi.fn(async () => undefined) }));
vi.mock('../limit-notifier.service.js', () => ({ limitNotifier: { maybeNotifyHit: notifyHit, maybeNotifyWarning: vi.fn() } }));

import { getAiDailyLimit, getAiQuota, assertAiQuota, AiQuotaExceededError, setAiQuotaReposForTests } from '../ai-quota.service.js';
import { setCostBudgetCheckerForTests, CostCapExceededError } from '../cost-cap.service.js';
import type { PlanRepository } from '../../domain/billing/plan.repository.js';
import type { UserRepository } from '../../domain/users/user.repository.js';
import type { UserId } from '../../types/index.js';

const U = 1 as unknown as UserId;

function fakes(opts: { planLimit: number | null; used: number; settingLimit?: number; planName?: string }) {
  const plans = {
    getUserPlanAiLimit: vi.fn(async () => opts.planLimit),
    getUserPlan: vi.fn(async () => ({ name: opts.planName ?? 'pro' })),
  } as unknown as PlanRepository;
  const users = {
    getDailyClaudeCount: vi.fn(async () => opts.used),
    getSettings: vi.fn(async () => ({ claude_daily_limit: opts.settingLimit ?? 0 })),
  } as unknown as UserRepository;
  setAiQuotaReposForTests({ plans, users });
  return { plans, users };
}

describe('ai-quota.service — fuente única de la cuota diaria de IA', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Hermético: el tope en dólares (cost-cap.service) tiene su propio test con la base.
    setCostBudgetCheckerForTests(async () => ({ ok: true }));
  });
  afterEach(() => {
    setAiQuotaReposForTests(null);
    setCostBudgetCheckerForTests(null);
  });

  it('sin límite propio manda el del plan; sin plan, 50', async () => {
    fakes({ planLimit: 100, used: 0 });
    expect(await getAiDailyLimit(U)).toBe(100);

    fakes({ planLimit: null, used: 0, settingLimit: 30 });
    expect(await getAiDailyLimit(U)).toBe(30);
    // settings pasados por el caller evitan la query
    expect(await getAiDailyLimit(U, { claude_daily_limit: 12 } as never)).toBe(12);

    fakes({ planLimit: null, used: 0 });
    expect(await getAiDailyLimit(U)).toBe(50);
  });

  it('el límite PROPIO del usuario (> 0) gana sobre el del plan; 0/NULL usa el del plan', async () => {
    // Un Pro+ (300) al que el admin le puso 20: tiene 20.
    fakes({ planLimit: 300, used: 0, settingLimit: 20 });
    expect(await getAiDailyLimit(U)).toBe(20);
    // También puede ser MÁS alto que el plan (excepción puntual).
    fakes({ planLimit: 5, used: 0, settingLimit: 40 });
    expect(await getAiDailyLimit(U)).toBe(40);
    // settings que trae el caller del pipeline
    fakes({ planLimit: 300, used: 0 });
    expect(await getAiDailyLimit(U, { claude_daily_limit: 15 } as never)).toBe(15);
    // 0 y NULL = "sin límite propio"
    expect(await getAiDailyLimit(U, { claude_daily_limit: 0 } as never)).toBe(300);
    expect(await getAiDailyLimit(U, { claude_daily_limit: null } as never)).toBe(300);
  });

  it('assertAiQuota respeta el límite propio: con 20 propio y 20 usadas corta aunque el plan tenga 300', async () => {
    fakes({ planLimit: 300, used: 20, settingLimit: 20, planName: 'pro_plus' });
    const err = await assertAiQuota(U).catch((e) => e);
    expect(err).toBeInstanceOf(AiQuotaExceededError);
    expect(err.quota.limit).toBe(20);
  });

  it('assertAiQuota aplica el tope en dólares y lanza CostCapExceededError (503, no 429)', async () => {
    fakes({ planLimit: 300, used: 1 });
    setCostBudgetCheckerForTests(async () => ({
      ok: false, scope: 'global_daily', used: 15.2, cap: 15, userMessage: 'La IA está en pausa por el momento.',
    }));
    const err = await assertAiQuota(U).catch((e) => e);
    expect(err).toBeInstanceOf(CostCapExceededError);
    expect(err.status).toBe(503);
    expect(err.code).toBe('AI_COST_CAP');
    expect(err.scope).toBe('global_daily');
    expect(err.message).toContain('pausa');
  });

  it('getAiQuota calcula used/limit/remaining/exhausted', async () => {
    fakes({ planLimit: 20, used: 18, planName: 'pro' });
    expect(await getAiQuota(U)).toEqual({ used: 18, limit: 20, remaining: 2, exhausted: false, planName: 'pro' });
    fakes({ planLimit: 20, used: 25 });
    expect(await getAiQuota(U)).toMatchObject({ remaining: 0, exhausted: true });
  });

  it('assertAiQuota lanza 429 al tope y avisa por el canal del bot una vez', async () => {
    fakes({ planLimit: 5, used: 5, planName: 'free' });
    const err = await assertAiQuota(U).catch((e) => e);
    expect(err).toBeInstanceOf(AiQuotaExceededError);
    expect(err.status).toBe(429);
    expect(err.message).toContain('tope diario');
    expect(err.message).toContain('(5)');
    expect(notifyHit).toHaveBeenCalledWith(expect.objectContaining({ userId: 1, used: 5, limit: 5, planName: 'free' }));

    fakes({ planLimit: 5, used: 4 });
    await expect(assertAiQuota(U)).resolves.toMatchObject({ remaining: 1 });
  });
});
