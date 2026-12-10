/**
 * ai-quota.service.ts — cuota diaria de llamadas a Claude por usuario.
 *
 * FUENTE ÚNICA de la regla "¿cuántas consultas de IA puede hacer hoy?".
 * Antes vivía copiada en agent.service, intent-extractor y
 * conversational-fallback (tres `getAiDailyLimit` idénticos); el tab
 * "Análisis de datos" del dashboard hubiera sido la cuarta copia.
 *
 * Qué cuenta: cada fila de `ai_usage` de hoy (la escribe `saveAiUsage`), así
 * que bot y dashboard comparten el mismo tope — decisión de producto, Sep 2026.
 *
 * Límite (de más específico a más general): `user_settings.claude_daily_limit`
 * si es > 0 (límite propio del usuario, lo carga el admin en su perfil); si no,
 * `plans.daily_ai_limit` de su plan; si tampoco, 50.
 *
 * Además de la cantidad de llamadas, `assertAiQuota` aplica los TOPES EN DÓLARES
 * (cost-cap.service): el tope por cantidad no distingue Haiku de Sonnet.
 */

import { PlanRepository } from '../domain/billing/plan.repository.js';
import { UserRepository } from '../domain/users/user.repository.js';
import { limitNotifier } from './limit-notifier.service.js';
import { checkCostBudget, CostCapExceededError } from './cost-cap.service.js';
import type { UserId, UserSettings } from '../types/index.js';

export interface AiQuota {
  used: number;
  limit: number;
  remaining: number;
  exhausted: boolean;
  planName: string | null;
}

export class AiQuotaExceededError extends Error {
  readonly status = 429;
  readonly code = 'AI_QUOTA_EXCEEDED';
  constructor(public readonly quota: AiQuota) {
    super(`Llegaste al tope diario de consultas de IA de tu plan (${quota.limit}). Se renueva mañana.`);
    this.name = 'AiQuotaExceededError';
  }
}

const DEFAULT_LIMIT = 50;

let planRepo: PlanRepository | null = null;
let userRepo: UserRepository | null = null;
function repos(): { plans: PlanRepository; users: UserRepository } {
  if (!planRepo) planRepo = new PlanRepository();
  if (!userRepo) userRepo = new UserRepository();
  return { plans: planRepo, users: userRepo };
}

/** Test seam: inyectar repos falsos (los tests de agent.service ya mockean PlanRepository por su lado). */
export function setAiQuotaReposForTests(fake: { plans?: PlanRepository; users?: UserRepository } | null): void {
  planRepo = fake?.plans ?? null;
  userRepo = fake?.users ?? null;
}

/**
 * Tope diario. `settings` es opcional: los callers del pipeline ya lo tienen
 * cargado y evitan una query; el dashboard lo deja que se lea acá.
 */
export async function getAiDailyLimit(userId: UserId, settings?: UserSettings | null): Promise<number> {
  const { plans, users } = repos();
  let s = settings ?? null;
  if (!s) {
    try { s = await users.getSettings(userId); } catch { s = null; }
  }
  // Límite propio del usuario (perfil del admin): si es > 0 GANA sobre el del
  // plan — es la única forma de frenar a un usuario puntual sin suspenderlo.
  // 0/NULL = "usa el del plan" (el default viejo de 50 se limpió en la 150).
  const own = Number(s?.claude_daily_limit);
  if (Number.isFinite(own) && own > 0) return own;
  try {
    const fromPlan = await plans.getUserPlanAiLimit(userId);
    if (fromPlan != null) return fromPlan;
  } catch {
    // Plan lookup failed — use fallback
  }
  return DEFAULT_LIMIT;
}

export async function getAiQuota(userId: UserId, settings?: UserSettings | null): Promise<AiQuota> {
  const { plans, users } = repos();
  const [limit, used] = await Promise.all([
    getAiDailyLimit(userId, settings),
    users.getDailyClaudeCount(userId),
  ]);
  let planName: string | null = null;
  try { planName = (await plans.getUserPlan(userId))?.name ?? null; } catch { /* solo para el log */ }
  return { used, limit, remaining: Math.max(0, limit - used), exhausted: used >= limit, planName };
}

/**
 * Lanza AiQuotaExceededError (status 429) si el usuario ya no tiene cupo hoy.
 * Avisa por el canal del bot UNA vez por día (limitNotifier dedupea), igual
 * que cuando el tope lo alcanza el bot: el usuario tiene que enterarse de por
 * qué no le contestan, venga de donde venga la consulta.
 */
export async function assertAiQuota(userId: UserId, settings?: UserSettings | null): Promise<AiQuota> {
  const quota = await getAiQuota(userId, settings);
  if (quota.exhausted) {
    void limitNotifier.maybeNotifyHit({
      userId: Number(userId),
      used: quota.used,
      limit: quota.limit,
      planName: quota.planName,
    });
    throw new AiQuotaExceededError(quota);
  }
  // Tope en plata (usuario/día, app/día, app/mes). Lanza CostCapExceededError (503).
  const budget = await checkCostBudget(Number(userId), 'ai', { notifyUser: true });
  if (!budget.ok) throw new CostCapExceededError(budget.scope, budget.used, budget.cap, budget.userMessage);
  return quota;
}
