import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PlanRepository } from '../../domain/billing/plan.repository.js';

// Mock the pool
const mockQuery = vi.fn();
vi.mock('../../config/db.js', () => ({
  pool: { query: (...args: unknown[]) => mockQuery(...args) },
}));

describe('PlanRepository.getUserPlanAiLimit', () => {
  const repo = new PlanRepository();

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns plan daily_ai_limit when user has a plan', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ daily_ai_limit: 100 }],
    });

    const limit = await repo.getUserPlanAiLimit(1 as any);
    expect(limit).toBe(100);
  });

  it('returns null when user has no plan', async () => {
    mockQuery.mockResolvedValue({ rows: [] });

    const limit = await repo.getUserPlanAiLimit(1 as any);
    expect(limit).toBeNull();
  });

  it('returns null when plan has no daily_ai_limit', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ daily_ai_limit: null }],
    });

    const limit = await repo.getUserPlanAiLimit(1 as any);
    expect(limit).toBeNull();
  });

  it('converts string to number', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ daily_ai_limit: '300' }],
    });

    const limit = await repo.getUserPlanAiLimit(1 as any);
    expect(limit).toBe(300);
    expect(typeof limit).toBe('number');
  });

  it('queries with correct user ID', async () => {
    mockQuery.mockResolvedValue({ rows: [] });

    await repo.getUserPlanAiLimit(42 as any);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('daily_ai_limit'),
      [42],
    );
  });
});

describe('Plan-based AI limit fallback logic', () => {
  // Resumen del patrón (la regla real vive en services/ai-quota.service.ts y se prueba
  // ahí con la función de verdad): límite propio del usuario (> 0) → plan → 50.
  const effective = (userSetting: number | null, planLimit: number | null) =>
    userSetting && userSetting > 0 ? userSetting : (planLimit ?? 50);

  it('el límite propio del usuario gana sobre el del plan', () => {
    expect(effective(20, 100)).toBe(20);
  });

  it('sin límite propio (0/NULL) usa el del plan', () => {
    expect(effective(0, 100)).toBe(100);
    expect(effective(null, 100)).toBe(100);
  });

  it('sin límite propio ni plan cae a 50', () => {
    expect(effective(0, null)).toBe(50);
  });
});
