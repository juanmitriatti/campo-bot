/**
 * Operación agrupada: una instrucción que toca VARIOS lotes ("coseché todos los
 * lotes del campo 2", "sembré soja en todo el campo", "fumigué los tres").
 *
 * Antes eran N registros sueltos que solo se mostraban juntos: no se podía
 * confirmar antes de escribirlos, ni deshacerlos de una vez, ni saber después
 * que un rinde total se había repartido entre ellos.
 *
 * Acá vive todo lo del grupo, para cualquier actividad:
 *   - la pregunta de confirmación (qué lotes, qué cultivo, cuántas ha);
 *   - la ejecución todo-o-nada que deja los eventos atados a un `operation_groups`;
 *   - el rinde total del grupo y su método de reparto;
 *   - los eventos de un grupo, para deshacerlo entero.
 * Regla nueva sobre operaciones de varios lotes = acá, no en el pipeline.
 */
import { pool, withTransaction } from '../../config/db.js';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { dismissButton } from '../../middleware/dismiss-button.js';
import { accessibleFieldsSql } from '../shared/accessible-fields.js';
import type { InteractiveMessage, ParseResult, UserId } from '../../types/index.js';

export const GROUP_CONFIRM_PREFIX = 'opgrp_ok_';

/** event_type que escribe cada comando de actividad. */
const EVENT_TYPE: Record<string, string> = {
  sow_crop: 'planting', harvest_crop: 'harvest', log_spraying: 'spraying',
  log_fertilization: 'fertilization', log_tillage: 'tillage', log_irrigation: 'irrigation',
};
const NOUN: Record<string, { noun: string; verb: string }> = {
  planting: { noun: 'siembra', verb: 'Confirmar siembra' },
  harvest: { noun: 'cosecha', verb: 'Confirmar cosecha' },
  spraying: { noun: 'fumigación', verb: 'Confirmar' },
  fertilization: { noun: 'fertilización', verb: 'Confirmar' },
  tillage: { noun: 'labranza', verb: 'Confirmar' },
  irrigation: { noun: 'riego', verb: 'Confirmar' },
};

export interface GroupPlan {
  command: string;
  results: ParseResult[];
  notes: string[];
  text: string;
}

const dataOf = (r: ParseResult) => ((r.intent as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;

/** ¿Estos resultados son UNA misma actividad repartida en varios lotes? */
export function groupKind(results: ParseResult[]): string | null {
  if (results.length < 2) return null;
  const commands = new Set(results.map(r => String(dataOf(r).command)));
  if (commands.size !== 1) return null;
  return EVENT_TYPE[[...commands][0]] ?? null;
}

/**
 * La confirmación previa: nombra cada lote con su cultivo y su superficie, y
 * guarda el plan detrás del botón (24 h, un solo uso). Nada se escribe hasta
 * que el usuario confirma.
 */
export async function groupConfirmation(userId: UserId, plan: GroupPlan): Promise<InteractiveMessage | null> {
  const kind = groupKind(plan.results);
  if (!kind) return null;
  const names = plan.results.map(r => ({ plot: String(dataOf(r).plotName ?? ''), field: String(dataOf(r).fieldName ?? '') }));
  const { rows } = await pool.query(
    `SELECT p.name, f.name AS field, p.area_hectares::float AS area,
            pc.crop, pc.sowed_hectares::float AS sowed, pc.season_year, pc.season_type, pc.harvested_at
       FROM plots p
       JOIN fields f ON f.id = p.field_id
       LEFT JOIN plot_crops pc ON pc.plot_id = p.id AND pc.end_date IS NULL
      WHERE p.deleted_at IS NULL AND f.deleted_at IS NULL
        AND f.id IN (${accessibleFieldsSql(1)})
        AND p.name = ANY($2) AND f.name = ANY($3)`,
    [Number(userId), names.map(n => n.plot), names.map(n => n.field)],
  );
  const byPlot = new Map(rows.map((r: Record<string, unknown>) => [`${r.field}|${r.name}`, r]));
  const ar = (n: number) => n.toLocaleString('es-AR');
  let totalHa = 0;
  const lines = plan.results.map((r) => {
    const d = dataOf(r);
    const info = (byPlot.get(`${d.fieldName}|${d.plotName}`) ?? {}) as Record<string, unknown>;
    // Siembra: el cultivo es el que se siembra. El resto: el que está en el lote.
    const crop = kind === 'planting' ? (d.crop as string | undefined) : (info.crop as string | undefined);
    const ha = Number(d.hectares) > 0 ? Number(d.hectares)
      : kind === 'planting' ? Number(info.area) || 0
      : Number(info.sowed) || Number(info.area) || 0;
    totalHa += ha;
    const cropLabel = crop ? ` — ${String(crop).charAt(0).toUpperCase()}${String(crop).slice(1).toLowerCase()}` : ' — _sin cultivo cargado_';
    const already = kind === 'harvest' && info.harvested_at ? ' _(ya tiene cosecha cargada)_' : '';
    return `• *${d.plotName}*${cropLabel}${ha > 0 ? ` · ${ar(ha)} ha` : ' · _sin superficie_'}${already}`;
  });
  const field = names[0]?.field;
  const noun = NOUN[kind].noun;
  const token = callbackPayloadStore.set(JSON.stringify(plan));
  const tail = kind === 'harvest'
    ? '\n\n_Las campañas quedan abiertas hasta que las cierres. Si alguno se cosechó en parte, confirmá y después decime las hectáreas de ese lote._'
    : '';
  console.log(`[INTERCEPT] ${plan.command} de ${plan.results.length} lotes: se pide confirmación antes de registrar`);
  return {
    type: 'buttons',
    body: `🌾 ¿Confirmás la ${noun} de estos ${plan.results.length} lotes?\n\n📍 *${field}*\n${lines.join('\n')}${totalHa > 0 ? `\n*Total:* ${ar(totalHa)} ha` : ''}${tail}\n\nTodavía no registré nada.`,
    buttons: [
      { id: `${GROUP_CONFIRM_PREFIX}${token}`, title: NOUN[kind].verb },
      dismissButton('Cancelar', `👌 Listo, no registré ninguna ${noun}.`),
    ],
  };
}

export function readGroupPlan(callbackId: string): GroupPlan | null {
  if (!callbackId.startsWith(GROUP_CONFIRM_PREFIX)) return null;
  const raw = callbackPayloadStore.get(callbackId.slice(GROUP_CONFIRM_PREFIX.length));
  if (!raw) return null;
  try {
    const plan = JSON.parse(raw) as GroupPlan;
    return Array.isArray(plan.results) && plan.results.length > 0 ? plan : null;
  } catch {
    return null;
  }
}

/**
 * Corre `execute` (el compuesto, todo-o-nada) y ata los eventos que escribió a
 * un grupo nuevo, en la MISMA transacción. Con menos de dos eventos nuevos no
 * hay grupo (por ejemplo, todos los lotes ya tenían la cosecha del día).
 */
export async function runAsGroup<T>(
  userId: UserId,
  results: ParseResult[],
  execute: () => Promise<T>,
): Promise<{ value: T; groupId: number | null }> {
  const kind = groupKind(results);
  if (!kind) return { value: await execute(), groupId: null };
  return withTransaction(async () => {
    const { rows: before } = await pool.query(`SELECT COALESCE(MAX(id), 0)::int AS id FROM domain_events WHERE user_id = $1`, [Number(userId)]);
    const value = await execute();
    const { rows: fresh } = await pool.query(
      `SELECT de.id, p.field_id FROM domain_events de LEFT JOIN plots p ON p.id = de.plot_id
        WHERE de.user_id = $1 AND de.id > $2 AND de.event_type = $3 AND de.deleted_at IS NULL`,
      [Number(userId), before[0].id, kind],
    );
    if (fresh.length < 2) return { value, groupId: null };
    const fieldIds = new Set(fresh.map((r: { field_id: number | null }) => r.field_id));
    const { rows: g } = await pool.query(
      `INSERT INTO operation_groups (user_id, kind, field_id) VALUES ($1, $2, $3) RETURNING id`,
      [Number(userId), kind, fieldIds.size === 1 ? [...fieldIds][0] : null],
    );
    await pool.query(`UPDATE domain_events SET operation_group_id = $1 WHERE id = ANY($2)`, [g[0].id, fresh.map((r: { id: number }) => r.id)]);
    console.log(`[GROUP] operación agrupada ${g[0].id}: ${kind} × ${fresh.length} lotes (user=${userId})`);
    return { value, groupId: Number(g[0].id) };
  });
}

/**
 * Un rinde TOTAL repartido entre estos lotes: si sus cosechas son de un mismo
 * grupo, el total y el método quedan en el grupo (el reparto es una estimación,
 * y así se sabe después de dónde salieron los números de cada lote).
 */
export async function recordGroupYield(userId: UserId, plotIds: number[], totalKg: number): Promise<number | null> {
  if (plotIds.length < 2 || !(totalKg > 0)) return null;
  const { rows } = await pool.query(
    `SELECT de.operation_group_id AS gid, COUNT(DISTINCT de.plot_id)::int AS n
       FROM domain_events de
      WHERE de.user_id = $1 AND de.event_type = 'harvest' AND de.deleted_at IS NULL
        AND de.operation_group_id IS NOT NULL AND de.plot_id = ANY($2)
      GROUP BY de.operation_group_id
      ORDER BY MAX(de.id) DESC LIMIT 1`,
    [Number(userId), plotIds],
  );
  const hit = rows[0] as { gid: string; n: number } | undefined;
  if (!hit || hit.n !== plotIds.length) return null;
  await pool.query(
    `UPDATE operation_groups SET total_yield_kg = $2, yield_allocation = 'proportional_by_area' WHERE id = $1 AND user_id = $3`,
    [hit.gid, totalKg, Number(userId)],
  );
  console.log(`[GROUP] operación ${hit.gid}: rinde total ${totalKg} kg repartido por superficie`);
  return Number(hit.gid);
}

/** Los eventos vivos de un grupo (para mostrarlo o deshacerlo entero). */
export async function groupEvents(userId: UserId, groupId: number | string): Promise<Array<{ id: number; plot_name: string | null; crop: string | null; event_type: string }>> {
  const { rows } = await pool.query(
    `SELECT de.id, p.name AS plot_name, de.crop, de.event_type
       FROM domain_events de LEFT JOIN plots p ON p.id = de.plot_id
      WHERE de.operation_group_id = $1 AND de.user_id = $2 AND de.deleted_at IS NULL
      ORDER BY de.id`,
    [groupId, Number(userId)],
  );
  return rows;
}
