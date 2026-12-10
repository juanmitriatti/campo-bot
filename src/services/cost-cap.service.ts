/**
 * cost-cap.service.ts — topes de gasto en dólares (dic 2026).
 *
 * FUENTE ÚNICA de "¿se puede hacer una llamada paga ahora?". Todo lo que cuesta
 * plata (agente, extractor JSON, fallback conversacional, análisis de datos,
 * agronomía, visión de documentos, transcripción de audio) pregunta ACÁ antes de
 * llamar al proveedor. Los límites por cantidad de llamadas (ai-quota.service)
 * siguen existiendo: este es el tope en plata, que no distingue una llamada de
 * Haiku de una de Sonnet.
 *
 * Tres topes, todos settings del grupo `ai` (editables en /admin sin deploy; 0 =
 * apagado):
 *   - AI_USER_DAILY_USD_CAP     por usuario y por día (IA + audio + documentos)
 *   - AI_GLOBAL_DAILY_USD_CAP   toda la app, por día
 *   - AI_GLOBAL_MONTHLY_USD_CAP toda la app, por mes calendario (corte final)
 *
 * Qué pasa al pasarse (invariante 1: nada en silencio):
 *   - la llamada NO se hace y el caller degrada (el bot sigue por regex, el
 *     audio/documento responde un mensaje honesto, el análisis devuelve 503);
 *   - se loguea `[COST_CAP]`;
 *   - el admin recibe UN mail por tope, nivel (aviso / corte) y día
 *     (`cost_cap_alerts`, dedup en la base);
 *   - con `notifyUser`, el usuario recibe UN mensaje por día explicando que la IA
 *     está limitada.
 *
 * El gasto sale de la vista `usage_costs` (migración 150): ai_usage +
 * audio_transcription_logs. Se cachea ~10 s por usuario: bajo ráfaga el tope
 * puede excederse por lo que cueste lo que ya está en vuelo, no más.
 *
 * Si la consulta de gasto falla se deja pasar (fail-open) y se loguea: un tope
 * que tira el bot cuando falla la telemetría es peor que el riesgo que cubre.
 */

import { pool } from '../config/db.js';
import { getSettingNumber, getSetting } from './settings.service.js';
import { sendEmail } from './mailer.service.js';
import { limitNotifier } from './limit-notifier.service.js';
import { logError } from './error-logger.js';

export type CostKind = 'ai' | 'audio' | 'document';
export type CapScope = 'user_daily' | 'global_daily' | 'global_monthly';

export interface CapLimits {
  userDaily: number;
  globalDaily: number;
  globalMonthly: number;
  /** % de cada tope al que se avisa al admin (0 = sin aviso previo). */
  alertPct: number;
}

export interface Spend {
  userToday: number;
  globalToday: number;
  globalMonth: number;
}

export type BudgetResult =
  | { ok: true }
  | { ok: false; scope: CapScope; used: number; cap: number; userMessage: string };

export interface CapStatus {
  scope: CapScope;
  label: string;
  setting: string;
  cap: number;
  /** Gasto contra el tope. Para `user_daily` no hay un número único: null. */
  used: number | null;
  pct: number | null;
  enabled: boolean;
  exceeded: boolean;
}

/** Error para los caminos que cortan lanzando (análisis de datos). */
export class CostCapExceededError extends Error {
  readonly status = 503;
  readonly code = 'AI_COST_CAP';
  constructor(public readonly scope: CapScope, public readonly used: number, public readonly cap: number, message: string) {
    super(message);
    this.name = 'CostCapExceededError';
  }
}

export const CAP_SETTINGS: Record<CapScope, { setting: string; label: string }> = {
  user_daily: { setting: 'AI_USER_DAILY_USD_CAP', label: 'Por usuario y por día' },
  global_daily: { setting: 'AI_GLOBAL_DAILY_USD_CAP', label: 'Toda la app, por día' },
  global_monthly: { setting: 'AI_GLOBAL_MONTHLY_USD_CAP', label: 'Toda la app, por mes' },
};

const CACHE_MS = 10_000;
const spendCache = new Map<number, { at: number; spend: Spend }>();

/** Test seam: vacía el cache de gasto (los tests insertan filas y esperan efecto inmediato). */
export function resetCostCapCache(): void {
  spendCache.clear();
}

type Checker = (userId: number, kind: CostKind, opts?: CheckOpts) => Promise<BudgetResult>;
let checkerOverride: Checker | null = null;
/** Test seam: reemplaza el chequeo (los tests de otros servicios no necesitan la base). */
export function setCostBudgetCheckerForTests(fn: Checker | null): void {
  checkerOverride = fn;
}

export interface CheckOpts {
  /** Avisarle al usuario (una vez por día) que la IA está limitada. */
  notifyUser?: boolean;
}

async function num(key: string, fallback: number): Promise<number> {
  const v = await getSettingNumber(key);
  return v != null && Number.isFinite(v) && v >= 0 ? v : fallback;
}

export async function getCapLimits(): Promise<CapLimits> {
  const [userDaily, globalDaily, globalMonthly, alertPct] = await Promise.all([
    num('AI_USER_DAILY_USD_CAP', 2),
    num('AI_GLOBAL_DAILY_USD_CAP', 15),
    num('AI_GLOBAL_MONTHLY_USD_CAP', 150),
    num('AI_COST_ALERT_PCT', 80),
  ]);
  return { userDaily, globalDaily, globalMonthly, alertPct };
}

export async function getSpend(userId: number): Promise<Spend> {
  const hit = spendCache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.spend;
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= CURRENT_DATE AND user_id = $1), 0) AS user_today,
            COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= CURRENT_DATE), 0)                  AS global_today,
            COALESCE(SUM(cost_usd), 0)                                                            AS global_month
       FROM usage_costs
      WHERE created_at >= date_trunc('month', CURRENT_DATE)`,
    [userId],
  );
  const spend: Spend = {
    userToday: Number(rows[0].user_today),
    globalToday: Number(rows[0].global_today),
    globalMonth: Number(rows[0].global_month),
  };
  spendCache.set(userId, { at: Date.now(), spend });
  return spend;
}

const fmtUsd = (n: number) => `US$ ${n.toFixed(2)}`;

/** Lo que ve el usuario cuando un tope le corta algo. Nunca menciona montos ni internos. */
export function capUserMessage(scope: CapScope, kind: CostKind): string {
  if (kind === 'audio') {
    return scope === 'user_daily'
      ? '⚠️ Llegaste al tope de uso de hoy y no puedo transcribir más audios. Escribí el mensaje o probá mañana.'
      : '⚠️ Por ahora no puedo transcribir audios (uso de IA al límite). Escribí el mensaje; los audios vuelven a funcionar en cuanto se renueve el cupo.';
  }
  if (kind === 'document') {
    return scope === 'user_daily'
      ? '⚠️ Llegaste al tope de uso de hoy y no puedo leer más documentos. Probá mañana o cargá los datos escribiéndolos.'
      : '⚠️ Por ahora no puedo leer documentos con IA (uso al límite). Cargá los datos escribiéndolos o probá más tarde.';
  }
  return scope === 'user_daily'
    ? 'Llegaste al tope de uso de IA de hoy. Sigo con registros simples y consultas básicas hasta mañana.'
    : 'La IA está en pausa por el momento (uso al límite). Sigo con registros simples y consultas básicas; las funciones con IA vuelven en cuanto se renueve el cupo.';
}

async function adminRecipients(): Promise<string[]> {
  const fixed = String((await getSetting('COST_ALERT_EMAIL')) ?? '').trim();
  if (fixed) return fixed.split(',').map((s) => s.trim()).filter(Boolean);
  const { rows } = await pool.query(
    `SELECT DISTINCT email FROM users
      WHERE role = 'admin' AND deleted_at IS NULL AND email IS NOT NULL AND email_verified_at IS NOT NULL`,
  );
  return rows.map((r) => r.email as string);
}

/** Reclama el aviso (scope+nivel+día). true = este caller lo manda. */
async function claimAlert(scopeKey: string, level: 'warning' | 'hit', used: number, cap: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO cost_cap_alerts (scope_key, level, day, used_usd, cap_usd)
     VALUES ($1, $2, CURRENT_DATE, $3, $4)
     ON CONFLICT (scope_key, level, day) DO NOTHING`,
    [scopeKey, level, used, cap],
  );
  return (rowCount ?? 0) > 0;
}

async function alertAdmin(scope: CapScope, level: 'warning' | 'hit', used: number, cap: number, userId: number): Promise<void> {
  try {
    const scopeKey = scope === 'user_daily' ? `user_daily:${userId}` : scope;
    if (!(await claimAlert(scopeKey, level, used, cap))) return;
    const { label, setting } = CAP_SETTINGS[scope];
    const who = scope === 'user_daily' ? ` (usuario ${userId})` : '';
    const subject = level === 'hit'
      ? `[Topes de IA] Se alcanzó el tope: ${label}${who}`
      : `[Topes de IA] Aviso: ${label}${who} al ${Math.round((used / cap) * 100)}%`;
    const text =
      `${label}${who}\n` +
      `Gastado: ${fmtUsd(used)} de ${fmtUsd(cap)}.\n\n` +
      (level === 'hit'
        ? 'La IA quedó cortada para ese alcance hasta que se renueve el período. El bot sigue con registros simples.\n'
        : 'Todavía no se corta nada.\n') +
      `\nSe cambia en /admin → Settings → grupo "ai" (${setting}). 0 apaga el tope.`;
    const to = await adminRecipients();
    if (to.length === 0) {
      console.warn(`[COST_CAP] aviso sin destinatario (scope=${scopeKey} level=${level}): cargá COST_ALERT_EMAIL o un admin con email verificado`);
      return;
    }
    for (const addr of to) {
      const r = await sendEmail({ to: addr, subject, html: `<pre style="font-family:inherit">${text}</pre>`, text });
      console.log(`[COST_CAP] aviso ${level} scope=${scopeKey} → ${addr} ok=${r.ok}${r.reason ? ` (${r.reason})` : ''}`);
    }
  } catch (err) {
    logError('cost-cap', 'ADMIN_ALERT_FAILED', err as Error, { userId });
  }
}

/**
 * ¿Se puede hacer una llamada paga de este tipo ahora? Orden de corte: mensual
 * global → diario global → diario del usuario (el más amplio explica mejor el motivo).
 */
export async function checkCostBudget(userId: number, kind: CostKind, opts: CheckOpts = {}): Promise<BudgetResult> {
  if (checkerOverride) return checkerOverride(userId, kind, opts);
  try {
    const limits = await getCapLimits();
    if (limits.userDaily <= 0 && limits.globalDaily <= 0 && limits.globalMonthly <= 0) return { ok: true };

    const spend = await getSpend(userId);
    const checks: Array<{ scope: CapScope; cap: number; used: number }> = [
      { scope: 'global_monthly', cap: limits.globalMonthly, used: spend.globalMonth },
      { scope: 'global_daily', cap: limits.globalDaily, used: spend.globalToday },
      { scope: 'user_daily', cap: limits.userDaily, used: spend.userToday },
    ];

    // Aviso previo (80 % por defecto): no corta nada, solo avisa al admin.
    if (limits.alertPct > 0) {
      for (const c of checks) {
        if (c.cap > 0 && c.used < c.cap && c.used >= (c.cap * limits.alertPct) / 100) {
          void alertAdmin(c.scope, 'warning', c.used, c.cap, userId);
        }
      }
    }

    for (const c of checks) {
      if (c.cap > 0 && c.used >= c.cap) {
        console.warn(`[COST_CAP] corte scope=${c.scope} kind=${kind} user=${userId} used=${c.used.toFixed(4)} cap=${c.cap}`);
        void alertAdmin(c.scope, 'hit', c.used, c.cap, userId);
        if (opts.notifyUser) void limitNotifier.maybeNotifyCostCap({ userId, message: capUserMessage(c.scope, kind) });
        return { ok: false, scope: c.scope, used: c.used, cap: c.cap, userMessage: capUserMessage(c.scope, kind) };
      }
    }
    return { ok: true };
  } catch (err) {
    console.error(`[COST_CAP] no pude medir el gasto (user=${userId} kind=${kind}) — dejo pasar:`, (err as Error).message);
    logError('cost-cap', 'SPEND_QUERY_FAILED', err as Error, { userId });
    return { ok: true };
  }
}

/** Estado de cada tope para el panel. `used` global; el de usuario se ve por usuario. */
export async function getCapStatuses(): Promise<CapStatus[]> {
  const limits = await getCapLimits();
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= CURRENT_DATE), 0) AS today,
            COALESCE(SUM(cost_usd), 0) AS month
       FROM usage_costs WHERE created_at >= date_trunc('month', CURRENT_DATE)`,
  );
  const today = Number(rows[0].today);
  const month = Number(rows[0].month);
  const mk = (scope: CapScope, cap: number, used: number | null): CapStatus => ({
    scope,
    label: CAP_SETTINGS[scope].label,
    setting: CAP_SETTINGS[scope].setting,
    cap,
    used,
    pct: used != null && cap > 0 ? Math.round((used / cap) * 1000) / 10 : null,
    enabled: cap > 0,
    exceeded: used != null && cap > 0 && used >= cap,
  });
  return [
    mk('global_monthly', limits.globalMonthly, month),
    mk('global_daily', limits.globalDaily, today),
    mk('user_daily', limits.userDaily, null),
  ];
}
