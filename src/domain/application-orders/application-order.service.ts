/**
 * Órdenes de aplicación: el pedido que se le entrega al contratista antes de
 * una fumigación o fertilización (lote, superficie, productos y dosis).
 *
 * Fuente ÚNICA de la entidad: la usan el formulario del chat, el panel y el
 * PDF. Tres decisiones que ordenan todo lo demás:
 *   - Es un PLAN, no un registro: generar una orden no carga ninguna labor
 *     (invariante 12). La labor se registra cuando se hace.
 *   - Se guardan los DATOS, no el archivo: el PDF se arma de nuevo al pedirlo.
 *   - Los nombres quedan como estaban al generarla (lote, campo, cultivo,
 *     propietario, quién la generó): una orden emitida no cambia sola.
 */
import { pool, withTransaction } from '../../config/db.js';
import { accessibleFieldsSql } from '../shared/accessible-fields.js';
import { sqlNormalizedName } from '../../utils/entity-matcher.js';

export const MAX_ORDER_PRODUCTS = 5;

export interface OrderProduct { product: string; dose: number | null; unit: string | null }

export interface ApplicationOrderRow {
  id: number;
  user_id: number;
  order_number: number;
  field_id: number | null;
  plot_id: number | null;
  field_name: string;
  plot_name: string;
  crop: string | null;
  hectares: number;
  contractor: string;
  owner_name: string | null;
  products: OrderProduct[];
  application_date: string | null;
  notes: string | null;
  generated_by: string;
  created_at: string;
  labor_registered_at: string | null;
}

/** Tipo de labor que se registra a partir de una orden. */
export type OrderLaborKind = 'spraying' | 'fertilization';

export interface NewApplicationOrder {
  plotId: number;
  hectares?: number | null;
  contractor: string;
  ownerName?: string | null;
  products: OrderProduct[];
  applicationDate?: string | null;
  notes?: string | null;
}

export class ApplicationOrderError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

export interface OrderFilters {
  /** Texto libre: propietario, contratista, lote o campo. */
  q?: string | null;
  product?: string | null;
  fieldId?: number | null;
  from?: string | null;
  to?: string | null;
  year?: number | null;
  limit?: number;
  offset?: number;
}

const COLUMNS = `o.id, o.user_id, o.order_number, o.field_id, o.plot_id, o.field_name, o.plot_name, o.crop,
  o.hectares::float AS hectares, o.contractor, o.owner_name, o.products,
  o.application_date::text AS application_date, o.notes, o.generated_by, o.created_at, o.labor_registered_at`;

const clean = (v: unknown, max: number): string | null => {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return s ? s.slice(0, max) : null;
};

/** Productos válidos de la orden: con nombre; la dosis es opcional pero, si viene, lleva unidad. */
export function normalizeOrderProducts(raw: unknown): OrderProduct[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: OrderProduct[] = [];
  for (const item of list) {
    const r = (item ?? {}) as Record<string, unknown>;
    const product = clean(r.product, 150);
    if (!product) continue;
    const dose = typeof r.dose === 'number' && r.dose > 0 ? r.dose : null;
    const unit = dose != null ? (clean(r.unit, 12) ?? null) : null;
    out.push({ product, dose, unit });
  }
  return out.slice(0, MAX_ORDER_PRODUCTS);
}

export class ApplicationOrderService {
  /**
   * Genera la orden. El lote tiene que ser accesible para el usuario (dueño o
   * miembro del campo). La superficie no puede pasar la del lote; sin superficie
   * se toma la del lote. El propietario, si no se dijo, es el productor cargado
   * en el campo.
   */
  async create(userId: number, input: NewApplicationOrder): Promise<ApplicationOrderRow> {
    const products = normalizeOrderProducts(input.products);
    if (products.length === 0) throw new ApplicationOrderError('NO_PRODUCTS', 'Indicá al menos un producto a aplicar.');
    const contractor = clean(input.contractor, 120);
    if (!contractor) throw new ApplicationOrderError('NO_CONTRACTOR', 'Indicá quién es el contratista o aplicador.');

    return withTransaction(async () => {
      const { rows: plots } = await pool.query(
        `SELECT p.id, p.name, p.area_hectares::float AS area, f.id AS field_id, f.name AS field_name
           FROM plots p JOIN fields f ON f.id = p.field_id
          WHERE p.id = $2 AND p.deleted_at IS NULL AND f.deleted_at IS NULL AND f.id IN (${accessibleFieldsSql(1)})`,
        [userId, input.plotId],
      );
      const plot = plots[0] as { id: number; name: string; area: number | null; field_id: number; field_name: string } | undefined;
      if (!plot) throw new ApplicationOrderError('PLOT_NOT_FOUND', 'Ese lote ya no existe o no tenés acceso.');

      const asked = typeof input.hectares === 'number' && input.hectares > 0 ? input.hectares : null;
      const hectares = asked ?? plot.area;
      if (!hectares) throw new ApplicationOrderError('NO_AREA', `El lote ${plot.name} no tiene superficie cargada: indicá las hectáreas a aplicar.`);
      if (plot.area && hectares > plot.area + 0.001) {
        throw new ApplicationOrderError('AREA_OVER_PLOT', `El lote ${plot.name} tiene ${plot.area.toLocaleString('es-AR')} ha: la superficie a aplicar no puede ser mayor.`);
      }

      const { rows: crops } = await pool.query(
        `SELECT crop FROM plot_crops WHERE plot_id = $1 AND end_date IS NULL ORDER BY start_date DESC, id DESC LIMIT 1`, [plot.id]);
      const ownerName = clean(input.ownerName, 160) ?? await this.fieldProducer(plot.field_id);
      const { rows: users } = await pool.query(`SELECT name, last_name FROM users WHERE id = $1`, [userId]);
      const generatedBy = [users[0]?.name, users[0]?.last_name].map(v => clean(v, 80)).filter(Boolean).join(' ') || 'Usuario';

      // Correlativo por usuario; el lock evita dos órdenes con el mismo número.
      await pool.query(`SELECT pg_advisory_xact_lock(hashtext('application_orders'), $1)`, [userId]);
      const { rows: next } = await pool.query(
        `SELECT COALESCE(MAX(order_number), 0) + 1 AS n FROM application_orders WHERE user_id = $1`, [userId]);

      const { rows } = await pool.query(
        `INSERT INTO application_orders
           (user_id, order_number, field_id, plot_id, field_name, plot_name, crop, hectares, contractor, owner_name, products, application_date, notes, generated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14)
         RETURNING id`,
        [userId, next[0].n, plot.field_id, plot.id, plot.field_name, plot.name, crops[0]?.crop ?? null, hectares, contractor,
          ownerName, JSON.stringify(products), input.applicationDate ?? null, clean(input.notes, 500), generatedBy],
      );
      console.log(`[ORDER] orden de aplicación ${next[0].n} (id ${rows[0].id}) generada por user=${userId}: lote ${plot.id}, ${products.length} producto(s)`);
      return (await this.getForUser(userId, rows[0].id))!;
    });
  }

  /** El productor cargado en el campo (nombre o razón social); varios, separados por " / ". */
  private async fieldProducer(fieldId: number): Promise<string | null> {
    const { rows } = await pool.query(
      `SELECT COALESCE(NULLIF(btrim(pe.business_name), ''), btrim(concat_ws(' ', pe.first_name, pe.last_name))) AS label
         FROM field_people fp JOIN people pe ON pe.id = fp.person_id
        WHERE fp.field_id = $1 AND fp.deleted_at IS NULL AND pe.deleted_at IS NULL
        ORDER BY fp.id`, [fieldId]);
    const labels = [...new Set(rows.map(r => String(r.label ?? '').trim()).filter(Boolean))];
    return labels.length ? labels.join(' / ').slice(0, 160) : null;
  }

  /** Visible = la generó el usuario, o es de un campo al que tiene acceso. */
  private visibleSql(userIdx: number): string {
    return `(o.user_id = $${userIdx} OR o.field_id IN (${accessibleFieldsSql(userIdx)}))`;
  }

  async getForUser(userId: number, id: number): Promise<ApplicationOrderRow | null> {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM application_orders o WHERE o.id = $2 AND o.deleted_at IS NULL AND ${this.visibleSql(1)}`, [userId, id]);
    return (rows[0] as ApplicationOrderRow | undefined) ?? null;
  }

  async list(userId: number, filters: OrderFilters = {}): Promise<{ orders: ApplicationOrderRow[]; total: number }> {
    const where = [`o.deleted_at IS NULL`, this.visibleSql(1)];
    const params: unknown[] = [userId];
    const add = (sql: (i: number) => string, value: unknown) => { params.push(value); where.push(sql(params.length)); };
    const q = clean(filters.q, 100);
    if (q) {
      add(i => `(${['o.owner_name', 'o.contractor', 'o.plot_name', 'o.field_name'].map(c => `${sqlNormalizedName(`COALESCE(${c}, '')`)} LIKE '%' || ${sqlNormalizedName(`$${i}`)} || '%'`).join(' OR ')})`, q);
    }
    const product = clean(filters.product, 100);
    if (product) {
      add(i => `EXISTS (SELECT 1 FROM jsonb_array_elements(o.products) pr WHERE ${sqlNormalizedName(`pr->>'product'`)} LIKE '%' || ${sqlNormalizedName(`$${i}`)} || '%')`, product);
    }
    if (filters.fieldId) add(i => `o.field_id = $${i}`, filters.fieldId);
    // La fecha de una orden es la de aplicación; si no se dijo, el día que se generó.
    const dateSql = `COALESCE(o.application_date, (o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)`;
    if (filters.from) add(i => `${dateSql} >= $${i}::date`, filters.from);
    if (filters.to) add(i => `${dateSql} <= $${i}::date`, filters.to);
    if (filters.year) add(i => `EXTRACT(YEAR FROM ${dateSql}) = $${i}`, filters.year);

    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const offset = Math.max(filters.offset ?? 0, 0);
    const { rows } = await pool.query(
      `SELECT ${COLUMNS}, COUNT(*) OVER() AS total FROM application_orders o
        WHERE ${where.join(' AND ')}
        ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit} OFFSET ${offset}`, params);
    return { orders: rows as ApplicationOrderRow[], total: rows.length ? Number((rows[0] as { total: string }).total) : 0 };
  }

  /**
   * Toma la orden para registrar su labor: una sola vez (un doble toque o un
   * botón viejo no la cargan de nuevo). Devuelve la orden con el lote y el campo
   * como se llaman HOY; null si ya se registró, no existe o el lote se borró.
   * Va dentro de la transacción de quien registra: si la labor falla, se deshace.
   */
  async claimForLabor(userId: number, id: number): Promise<(ApplicationOrderRow & { current_plot: string; current_field: string }) | null> {
    const { rows } = await pool.query(
      `UPDATE application_orders o SET labor_registered_at = NOW()
         FROM plots p JOIN fields f ON f.id = p.field_id
        WHERE o.id = $2 AND o.deleted_at IS NULL AND o.labor_registered_at IS NULL AND ${this.visibleSql(1)}
          AND p.id = o.plot_id AND p.deleted_at IS NULL AND f.deleted_at IS NULL
        RETURNING o.id, p.name AS current_plot, f.name AS current_field`, [userId, id]);
    if (!rows[0]) return null;
    const order = await this.getForUser(userId, id);
    return order ? { ...order, current_plot: rows[0].current_plot as string, current_field: rows[0].current_field as string } : null;
  }

  /** Borrar es de quien la generó. */
  async remove(userId: number, id: number): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE application_orders SET deleted_at = NOW() WHERE id = $2 AND user_id = $1 AND deleted_at IS NULL`, [userId, id]);
    if (rowCount) console.log(`[ORDER] orden de aplicación ${id} borrada por user=${userId}`);
    return !!rowCount;
  }
}

export const applicationOrderService = new ApplicationOrderService();
