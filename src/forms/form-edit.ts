// Corregir una siembra, una cosecha o un alta de hacienda con el MISMO
// formulario con el que se cargó (dic 2026).
//
// «corregir siembra» (o cosecha / hacienda, con lote opcional) abre el
// formulario cargado con lo que está guardado. Al enviarlo NO se crea otro
// registro: se modifica ese. La sesión del formulario lleva `_edit` en su
// prefill; `submitForm` lo ve y llama a `applyFormEdit` en vez de rutear al
// handler de alta.
//
// Qué se puede cambiar acá, y qué no:
//   - siembra: fecha, hectáreas sembradas, variedad.
//   - cosecha: fecha y rinde (total o por hectárea).
//   - hacienda: cabezas y precio por cabeza (recalcula el gasto de la compra).
//   - lote, cultivo y categoría NO: mueven una campaña o un grupo entero. Se
//     rechaza con el motivo (y el formulario se reabre): borrar y cargar de nuevo.
// Lo que el formulario muestra pero acá no se corrige (hectáreas cosechadas,
// humedad, camiones) se dice en la respuesta; nunca se ignora callado.
import { pool, withTransaction } from '../config/db.js';
import { toISODateAR, formatDateAR } from '../utils/date.js';
import { entityNameKey } from '../utils/entity-matcher.js';
import { plotOptionId, corralOptionId } from './form-options.js';
import type { FormAction } from '../types/index.js';

export type EditKind = 'sow' | 'harvest' | 'livestock';
export interface EditTarget { kind: EditKind; id: string }

/** Ventana para corregir por chat; lo más viejo, desde el panel. */
export const EDIT_WINDOW_DAYS = 30;

export const EDIT_ACTION: Record<EditKind, FormAction> = { sow: 'sow_crop', harvest: 'harvest_crop', livestock: 'add_livestock' };
const KIND_NOUN: Record<EditKind, string> = { sow: 'siembra', harvest: 'cosecha', livestock: 'alta de hacienda' };

/** Rechazo de una corrección: no se escribe nada y el motivo llega al usuario. */
export class FormEditError extends Error {}

export function readEditTarget(prefill: Record<string, unknown> | null | undefined): EditTarget | null {
  const e = prefill?._edit as Partial<EditTarget> | undefined;
  return e && (e.kind === 'sow' || e.kind === 'harvest' || e.kind === 'livestock') && e.id != null
    ? { kind: e.kind, id: String(e.id) } : null;
}

const num = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const ar = (n: number): string => n.toLocaleString('es-AR', { maximumFractionDigits: 2 });
const samePlot = (name: string | null, wanted: string | null): boolean =>
  !wanted || (!!name && entityNameKey(name) === entityNameKey(wanted));

interface Found { target: EditTarget; prefill: Record<string, unknown>; summary: string }

/** El último registro de ese tipo que el usuario puede corregir (opcional: de un lote). */
export async function findEditTarget(userId: number, kind: EditKind, plotName?: string | null): Promise<Found | null> {
  const wanted = plotName?.trim() || null;
  if (kind === 'livestock') {
    const { rows } = await pool.query(
      `SELECT m.id::text AS id, m.count, m.unit_price_ars, m.unit_price_usd, m.movement_date, m.linked_expense_id,
              g.category::text AS category, g.breed, p.name AS plot_name, f.name AS field_name, c.name AS corral_name
         FROM livestock_movements m
         JOIN livestock_groups g ON g.id = m.dest_group_id AND g.deleted_at IS NULL
         JOIN fields f ON f.id = g.field_id
         LEFT JOIN plots p ON p.id = g.plot_id
         LEFT JOIN corrals c ON c.id = g.corral_id
        WHERE m.user_id = $1 AND m.movement_type = 'entrada' AND m.reverses_movement_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM livestock_movements r WHERE r.reverses_movement_id = m.id)
          AND m.created_at > NOW() - ($2 || ' days')::interval
        ORDER BY m.created_at DESC LIMIT 20`, [userId, String(EDIT_WINDOW_DAYS)]);
    const m = rows.find(r => samePlot(r.plot_name ?? r.corral_name, wanted));
    if (!m) return null;
    const usd = num(m.unit_price_usd);
    const price = usd ?? num(m.unit_price_ars);
    const place = m.corral_name ? `corral ${m.corral_name}` : `lote ${m.plot_name}`;
    return {
      target: { kind, id: m.id },
      prefill: {
        category: m.category, count: Number(m.count), breed: m.breed ?? null,
        plotName: m.plot_name ?? null, fieldName: m.field_name ?? null, corralName: m.corral_name ?? null,
        unit_price: price, currency: usd != null ? 'USD' : 'ARS', isPurchase: m.linked_expense_id != null,
        eventDate: toISODateAR(m.movement_date),
      },
      summary: `${Number(m.count)} ${m.category} — ${place}`,
    };
  }
  const { rows } = await pool.query(
    `SELECT d.id, d.event_date, d.crop, d.product, d.harvest_yield_kg, p.name AS plot_name, f.name AS field_name,
            pc.sowed_hectares, pc.variety
       FROM domain_events d
       JOIN plots p ON p.id = d.plot_id AND p.deleted_at IS NULL
       JOIN fields f ON f.id = p.field_id
       LEFT JOIN plot_crops pc ON pc.id = d.plot_crop_id
      WHERE d.user_id = $1 AND d.event_type = $2 AND d.deleted_at IS NULL
        AND d.created_at > NOW() - ($3 || ' days')::interval
      ORDER BY d.created_at DESC LIMIT 20`,
    [userId, kind === 'sow' ? 'planting' : 'harvest', String(EDIT_WINDOW_DAYS)]);
  const d = rows.find(r => samePlot(r.plot_name, wanted));
  if (!d) return null;
  const base = { plotName: d.plot_name, fieldName: d.field_name, crop: d.crop ?? null, eventDate: toISODateAR(d.event_date) };
  return {
    target: { kind, id: String(d.id) },
    prefill: kind === 'sow'
      ? { ...base, hectares: num(d.sowed_hectares), variety: d.variety ?? d.product ?? null }
      : { ...base, yield_kg: num(d.harvest_yield_kg) },
    summary: `${d.crop ?? KIND_NOUN[kind]} — lote ${d.plot_name}`,
  };
}

/** Sustantivo de lo que se corrige ("siembra", "cosecha", "alta de hacienda"). */
export function editNoun(kind: EditKind): string { return KIND_NOUN[kind]; }

interface LivestockExtraLike { priceMode?: string }

/**
 * Aplica la corrección. Devuelve el mensaje para el usuario; lanza
 * `FormEditError` si algo no se puede corregir acá (nada queda escrito).
 * `data` son los valores YA validados del formulario (prepareSubmission).
 */
export async function applyFormEdit(
  userId: number, edit: EditTarget, data: Record<string, unknown>, extra?: LivestockExtraLike | null,
): Promise<string> {
  return withTransaction(async () => {
    if (edit.kind === 'livestock') return editLivestockEntry(userId, edit.id, data, extra);
    return editCampaignEvent(userId, edit, data);
  });
}

async function editCampaignEvent(userId: number, edit: EditTarget, data: Record<string, unknown>): Promise<string> {
  const isSow = edit.kind === 'sow';
  const { rows } = await pool.query(
    `SELECT d.*, p.name AS plot_name, p.area_hectares, f.name AS field_name,
            pc.sowed_hectares, pc.harvested_hectares, pc.variety,
            (SELECT COUNT(*) FROM domain_events x WHERE x.plot_crop_id = d.plot_crop_id AND x.event_type = 'planting' AND x.deleted_at IS NULL)::int AS plantings
       FROM domain_events d JOIN plots p ON p.id = d.plot_id JOIN fields f ON f.id = p.field_id
       LEFT JOIN plot_crops pc ON pc.id = d.plot_crop_id
      WHERE d.id = $1 AND d.user_id = $2 AND d.deleted_at IS NULL AND d.event_type = $3`,
    [Number(edit.id), userId, isSow ? 'planting' : 'harvest']);
  const ev = rows[0];
  const noun = KIND_NOUN[edit.kind];
  if (!ev) throw new FormEditError(`Esa ${noun} ya no existe: no cambié nada.`);
  if (data.plot_id != null && String(data.plot_id) !== String(ev.plot_id)) {
    throw new FormEditError(`El lote de una ${noun} no se cambia desde acá, porque mueve la campaña entera. Dejá el lote *${ev.plot_name}*; si estaba mal, borrá la ${noun} y cargala de nuevo.`);
  }
  if (isSow && data.crop && ev.crop && String(data.crop).toLowerCase() !== String(ev.crop).toLowerCase()) {
    throw new FormEditError(`El cultivo de una siembra no se cambia desde acá. Dejá *${ev.crop}*; si estaba mal, borrá la siembra y cargala de nuevo.`);
  }

  const { ObservationService, ObservationError } = await import('../domain/auth/observation.service.js');
  const observationService = new ObservationService();
  const changes: string[] = [];
  const notes: string[] = [];
  const run = async (patch: Record<string, unknown>): Promise<void> => {
    try { await observationService.editActivity(Number(edit.id), userId, patch); }
    catch (err) { if (err instanceof ObservationError) throw new FormEditError(err.message); throw err; }
  };

  const oldDate = toISODateAR(ev.event_date);
  const newDate = typeof data.event_date === 'string' ? data.event_date : null;
  if (newDate && newDate !== oldDate) {
    await run({ event_date: newDate });
    changes.push(`📅 Fecha: ${oldDate ? formatDateAR(oldDate) : 'sin fecha'} → *${formatDateAR(newDate)}*`);
  }

  if (isSow) {
    const newHa = num(data.hectares);
    const curHa = num(ev.sowed_hectares);
    if (newHa != null && newHa !== curHa) {
      if (Number(ev.plantings) > 1) {
        throw new FormEditError('Esta siembra se cargó en varias tandas: las hectáreas se corrigen por chat, tanda por tanda (borrando la que esté mal).');
      }
      const area = num(ev.area_hectares);
      const capped = area ? Math.min(newHa, area) : newHa;
      await pool.query(`UPDATE plot_crops SET sowed_hectares = $2 WHERE id = $1`, [ev.plot_crop_id, capped]);
      changes.push(`📐 Hectáreas: ${curHa != null ? ar(curHa) : 'lote entero'} → *${ar(capped)} ha*`);
      if (area && newHa > area) notes.push(`⚠️ El lote tiene ${ar(area)} ha: lo dejé en ese total.`);
    }
    const newVariety = typeof data.variety === 'string' && data.variety.trim() ? data.variety.trim() : null;
    if (newVariety && newVariety !== (ev.variety ?? ev.product ?? null)) {
      await pool.query(`UPDATE plot_crops SET variety = $2 WHERE id = $1`, [ev.plot_crop_id, newVariety]);
      await pool.query(`UPDATE domain_events SET product = $2 WHERE id = $1`, [ev.id, newVariety]);
      changes.push(`🧬 Variedad: *${newVariety}*`);
    }
  } else {
    const total = num(data.yield_kg);
    const perHa = num(data.yield_kg_per_ha);
    const area = num(ev.harvest_hectares) ?? num(ev.harvested_hectares) ?? num(ev.sowed_hectares) ?? num(ev.area_hectares);
    if (total == null && perHa != null && !area) {
      throw new FormEditError('Para corregir el rinde por hectárea me falta la superficie del lote. Cargá el rinde total en kilos.');
    }
    const kg = total ?? (perHa != null && area ? Math.round(perHa * area) : null);
    const curKg = num(ev.harvest_yield_kg);
    if (kg != null && kg > 0 && kg !== curKg) {
      await run({ quantity: kg, unit: 'kg' });
      changes.push(`📊 Rinde: ${curKg != null ? `${ar(curKg)} kg` : 'sin cargar'} → *${ar(kg)} kg*${area ? ` (${ar(Math.round(kg / area))} kg/ha)` : ''}`);
    }
    if (num(data.hectares) != null && num(data.hectares) !== num(ev.harvest_hectares)) notes.push('Las hectáreas cosechadas no se corrigen desde acá: quedaron como estaban.');
    if (num(data.humidity_pct) != null) notes.push('La humedad no se corrige desde acá: quedó como estaba.');
    if (Array.isArray(data.loads) && data.loads.length > 0) notes.push('Los camiones no se agregan al corregir: mandámelos por chat y los sumo a esta cosecha.');
  }

  const where = `*${ev.crop ?? noun}* en lote ${ev.plot_name} (${ev.field_name})`;
  console.log(`[FORM] edición ${edit.kind} evento=${ev.id} user=${userId} cambios=${changes.length}`);
  const tail = notes.length ? `\n\n${notes.join('\n')}` : '';
  if (changes.length === 0) return `✏️ No había nada para cambiar en la ${noun} de ${where}.${tail}`;
  return `✏️ *${noun[0].toUpperCase()}${noun.slice(1)} corregida*\n${where}\n${changes.join('\n')}${tail}`;
}

async function editLivestockEntry(
  userId: number, movementId: string, data: Record<string, unknown>, extra?: LivestockExtraLike | null,
): Promise<string> {
  const { rows } = await pool.query(
    `SELECT m.id::text AS id, m.count, m.unit_price_ars, m.unit_price_usd, m.linked_expense_id,
            g.id::text AS group_id, g.category::text AS category, g.plot_id, g.corral_id,
            p.name AS plot_name, c.name AS corral_name, f.name AS field_name,
            EXISTS (SELECT 1 FROM livestock_movements r WHERE r.reverses_movement_id = m.id) AS reversed
       FROM livestock_movements m
       JOIN livestock_groups g ON g.id = m.dest_group_id
       JOIN fields f ON f.id = g.field_id
       LEFT JOIN plots p ON p.id = g.plot_id LEFT JOIN corrals c ON c.id = g.corral_id
      WHERE m.id = $1 AND m.user_id = $2 AND m.movement_type = 'entrada' FOR UPDATE OF m`,
    [movementId, userId]);
  const m = rows[0];
  if (!m || m.reversed) throw new FormEditError('Esa alta ya no existe o fue deshecha: no cambié nada.');
  const place = m.corral_name ? `corral ${m.corral_name}` : `lote ${m.plot_name} (${m.field_name})`;
  if (data.category && String(data.category).toLowerCase() !== String(m.category).toLowerCase()) {
    throw new FormEditError(`La categoría no se cambia desde acá. Dejá *${m.category}*; para pasarlos a otra categoría decime, por ejemplo, "pasé 10 terneros a novillos".`);
  }
  const here = m.corral_id != null ? corralOptionId(m.corral_id) : plotOptionId(m.plot_id);
  if (data.location && String(data.location) !== here) {
    throw new FormEditError(`El lugar no se cambia desde acá. Dejá *${place}*; para moverlos decime, por ejemplo, "mové las vacas al lote Sur".`);
  }

  const changes: string[] = [];
  const notes: string[] = [];
  const oldCount = Number(m.count);
  const newCount = num(data.count);
  let count = oldCount;
  const { LivestockRepository } = await import('../domain/livestock/livestock.repository.js');
  const repo = new LivestockRepository();
  if (newCount != null && newCount > 0 && newCount !== oldCount) {
    try {
      const r = await repo.correctEntryMovementCount(userId, movementId, oldCount, newCount);
      count = newCount;
      changes.push(`🐄 Cabezas: ${oldCount} → *${newCount}* (el grupo queda en ${r.groupCount})`);
      if (r.expense) changes.push(`💸 Gasto de la compra: *${money(r.expense.amount, r.expense.currency)}*`);
    } catch (err) { throw new FormEditError((err as Error).message); }
  }

  const price = num(data.unit_price);
  if (price != null && price > 0) {
    const mode = extra?.priceMode ?? 'head';
    if (mode === 'kg') {
      notes.push('El precio por kilo no se corrige desde acá: quedó como estaba.');
    } else {
      const perHead = mode === 'total' ? Math.round((price / count) * 100) / 100 : price;
      const currency = data.currency === 'USD' ? 'USD' : 'ARS';
      const curPrice = num(m.unit_price_usd) ?? num(m.unit_price_ars);
      const curCurrency = num(m.unit_price_usd) != null ? 'USD' : 'ARS';
      if (perHead !== curPrice || currency !== curCurrency) {
        if (m.linked_expense_id == null) {
          notes.push('Esa alta no tiene un gasto cargado: para ponerle precio decime, por ejemplo, "las vaquillonas salieron 700 mil cada una".');
        } else {
          const amount = Math.round(perHead * count * 100) / 100;
          await pool.query(`UPDATE expenses SET amount = $2, currency = $3 WHERE id = $1 AND user_id = $4`, [m.linked_expense_id, amount, currency, userId]);
          await pool.query(`UPDATE livestock_movements SET unit_price_ars = $2, unit_price_usd = $3 WHERE id = $1`,
            [movementId, currency === 'USD' ? null : perHead, currency === 'USD' ? perHead : null]);
          changes.push(`💰 Precio por cabeza: *${money(perHead, currency)}* — gasto de la compra: *${money(amount, currency)}*`);
        }
      }
    }
  }

  console.log(`[FORM] edición hacienda movimiento=${movementId} user=${userId} cambios=${changes.length}`);
  const tail = notes.length ? `\n\n${notes.join('\n')}` : '';
  const where = `*${m.category}* en ${place}`;
  if (changes.length === 0) return `✏️ No había nada para cambiar en el alta de ${where}.${tail}`;
  return `✏️ *Alta de hacienda corregida*\n${where}\n${changes.join('\n')}${tail}`;
}

function money(amount: number, currency: string): string {
  return `${currency === 'USD' ? 'US$' : '$'}${amount.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
}
