import { pool, withTransaction } from '../../config/db.js';
import type {
  LivestockCategory,
  LivestockMovementType,
  LivestockGroupRow,
  LivestockMovementRow,
} from './livestock.types.js';
import { accessibleFieldsSql } from '../shared/accessible-fields.js';

/** Gemelas de género: "terneros" en el habla del campo abarca también terneras
 *  (masculino genérico). Usado por findGroupsByCategory para no fallar el
 *  lookup cuando el usuario alterna el género de la categoría. */
const GENDER_TWIN: Record<string, string> = {
  ternero: 'ternera',
  ternera: 'ternero',
};

/**
 * Repository for livestock groups and movements.
 * All mutations that change counts MUST go through applyMovement/applyTransfer
 * to keep the movement ledger and the group state consistent.
 */
export class LivestockRepository {
  // ========================
  // GROUPS (read)
  // ========================

  async findGroup(plotId: number, category: LivestockCategory, breed: string | null): Promise<LivestockGroupRow | null> {
    const { rows } = await pool.query(
      `SELECT lg.*, p.name AS plot_name, f.name AS field_name
       FROM livestock_groups lg
       LEFT JOIN plots p ON lg.plot_id = p.id
       JOIN fields f ON lg.field_id = f.id
       WHERE lg.plot_id = $1
         AND lg.category = $2
         AND lg.breed IS NOT DISTINCT FROM $3
         AND lg.deleted_at IS NULL`,
      [plotId, category, breed]
    );
    return rows[0] || null;
  }

  async findGroupInCorral(corralId: number, category: LivestockCategory, breed: string | null): Promise<LivestockGroupRow | null> {
    const { rows } = await pool.query(
      `SELECT lg.*, c.name AS corral_name, fl.name AS feedlot_name, f.name AS field_name
       FROM livestock_groups lg
       JOIN corrals c ON lg.corral_id = c.id
       JOIN feedlots fl ON c.feedlot_id = fl.id
       JOIN fields f ON lg.field_id = f.id
       WHERE lg.corral_id = $1
         AND lg.category = $2
         AND lg.breed IS NOT DISTINCT FROM $3
         AND lg.deleted_at IS NULL`,
      [corralId, category, breed]
    );
    return rows[0] || null;
  }

  /**
   * Find all non-deleted groups at a location (plot OR corral) for a given
   * category, regardless of breed. Caller is expected to disambiguate when
   * the result has more than one row.
   */
  async listGroupsAtLocation(
    location: { plotId?: number; corralId?: number },
    category: LivestockCategory
  ): Promise<LivestockGroupRow[]> {
    if (location.corralId) {
      const { rows } = await pool.query(
        `SELECT lg.*, c.name AS corral_name, fl.name AS feedlot_name, f.name AS field_name
         FROM livestock_groups lg
         JOIN corrals c ON lg.corral_id = c.id
         JOIN feedlots fl ON c.feedlot_id = fl.id
         JOIN fields f ON lg.field_id = f.id
         WHERE lg.corral_id = $1
           AND lg.category = $2
           AND lg.deleted_at IS NULL`,
        [location.corralId, category]
      );
      return rows;
    }
    const { rows } = await pool.query(
      `SELECT lg.*, p.name AS plot_name, f.name AS field_name
       FROM livestock_groups lg
       LEFT JOIN plots p ON lg.plot_id = p.id
       JOIN fields f ON lg.field_id = f.id
       WHERE lg.plot_id = $1
         AND lg.category = $2
         AND lg.deleted_at IS NULL`,
      [location.plotId, category]
    );
    return rows;
  }

  /**
   * Último movimiento del usuario, si es reciente (corregible). Solo para
   * "perdón, quise decir 20" justo después de registrar.
   */
  async findLatestMovementWithin(userId: number, minutes: number): Promise<{
    id: string; movement_type: string; count: number; dest_group_id: string | null;
    linked_expense_id: number | null; linked_income_id: number | null;
    reverses_movement_id: string | null; already_reversed: boolean;
  } | null> {
    const { rows } = await pool.query(
      `SELECT m.id::text AS id, m.movement_type, m.count, m.dest_group_id::text AS dest_group_id,
              m.linked_expense_id, m.linked_income_id, m.reverses_movement_id::text AS reverses_movement_id,
              EXISTS (SELECT 1 FROM livestock_movements r WHERE r.reverses_movement_id = m.id) AS already_reversed
       FROM livestock_movements m
       WHERE m.user_id = $1
       ORDER BY m.created_at DESC
       LIMIT 1`,
      [userId],
    );
    const m = rows[0];
    if (!m) return null;
    const { rows: age } = await pool.query(
      `SELECT created_at > NOW() - ($2 || ' minutes')::interval AS recent FROM livestock_movements WHERE id = $1`,
      [m.id, String(minutes)],
    );
    return age[0]?.recent ? m : null;
  }

  /**
   * Corrige la cantidad de un alta/nacimiento EN EL LUGAR: el movimiento, el
   * grupo (proyección del ledger, mismo delta) y el gasto vinculado
   * (proporcional). Llamar dentro de withTransaction.
   */
  async correctEntryMovementCount(
    userId: number,
    movementId: string,
    oldCount: number,
    newCount: number,
  ): Promise<{ groupCount: number; expense: { amount: number; currency: string } | null }> {
    const delta = newCount - oldCount;
    const { rows: g } = await pool.query(
      `SELECT lg.id, lg.count, COALESCE(lg.individualized_count, 0) AS individualized_count
       FROM livestock_groups lg JOIN livestock_movements m ON m.dest_group_id = lg.id
       WHERE m.id = $1 AND m.user_id = $2 AND lg.deleted_at IS NULL FOR UPDATE OF lg`,
      [movementId, userId],
    );
    if (!g[0]) throw new Error('No encontré el grupo de ese movimiento.');
    const after = Number(g[0].count) + delta;
    if (after < Number(g[0].individualized_count) || after < 0) {
      throw new Error(`No puedo dejar el grupo en ${after}: tiene ${g[0].individualized_count} animales con caravana.`);
    }
    await pool.query(`UPDATE livestock_movements SET count = $1 WHERE id = $2 AND user_id = $3`, [newCount, movementId, userId]);
    await pool.query(`UPDATE livestock_groups SET count = $1, updated_at = NOW() WHERE id = $2`, [after, g[0].id]);

    let expense: { amount: number; currency: string } | null = null;
    const { rows: e } = await pool.query(
      `SELECT e.id, e.amount, e.currency, e.description FROM expenses e
       JOIN livestock_movements m ON m.linked_expense_id = e.id
       WHERE m.id = $1 AND e.user_id = $2 AND e.deleted_at IS NULL`,
      [movementId, userId],
    );
    if (e[0] && oldCount > 0) {
      const amount = Math.round((Number(e[0].amount) / oldCount) * newCount * 100) / 100;
      const description = String(e[0].description ?? '').replace(new RegExp(`\\b${oldCount}\\b`), String(newCount));
      await pool.query(`UPDATE expenses SET amount = $1, description = $2 WHERE id = $3`, [amount, description, e[0].id]);
      expense = { amount, currency: e[0].currency };
    }
    return { groupCount: after, expense };
  }

  async getGroupById(id: string): Promise<LivestockGroupRow | null> {
    const { rows } = await pool.query(
      `SELECT lg.*, p.name AS plot_name, f.name AS field_name,
              c.name AS corral_name, fl2.name AS feedlot_name
       FROM livestock_groups lg
       LEFT JOIN plots p ON lg.plot_id = p.id
       LEFT JOIN corrals c ON lg.corral_id = c.id
       LEFT JOIN feedlots fl2 ON c.feedlot_id = fl2.id
       JOIN fields f ON lg.field_id = f.id
       WHERE lg.id = $1 AND lg.deleted_at IS NULL`,
      [id]
    );
    return rows[0] || null;
  }

  /**
   * Lista grupos accesibles. `limit`/`offset` paginan EN LA BASE — antes la ruta
   * `/api/auth/livestock` traía todas las filas y hacía `.slice()` en memoria,
   * lo que no escala. Sin `limit` el comportamiento es el de siempre (traer
   * todo), que es lo que necesitan los call-sites del servicio.
   */
  async listGroups(
    userId: number,
    opts: {
      fieldId?: number; plotId?: number; corralId?: number; category?: LivestockCategory;
      limit?: number; offset?: number;
    } = {}
  ): Promise<LivestockGroupRow[]> {
    let query = `SELECT lg.*, p.name AS plot_name, f.name AS field_name,
              c.name AS corral_name, fl2.name AS feedlot_name
       FROM livestock_groups lg
       LEFT JOIN plots p ON lg.plot_id = p.id
       LEFT JOIN corrals c ON lg.corral_id = c.id
       LEFT JOIN feedlots fl2 ON c.feedlot_id = fl2.id
       JOIN fields f ON lg.field_id = f.id
       WHERE lg.field_id IN (${accessibleFieldsSql(1)})
         AND lg.deleted_at IS NULL
         AND f.deleted_at IS NULL`;
    const params: (string | number)[] = [userId];

    if (opts.fieldId) {
      params.push(opts.fieldId);
      query += ` AND lg.field_id = $${params.length}`;
    }
    if (opts.plotId) {
      params.push(opts.plotId);
      query += ` AND lg.plot_id = $${params.length}`;
    }
    if (opts.corralId) {
      params.push(opts.corralId);
      query += ` AND lg.corral_id = $${params.length}`;
    }
    if (opts.category) {
      params.push(opts.category);
      query += ` AND lg.category = $${params.length}`;
    }
    // El id desempata: sin él, dos grupos con el mismo campo/ubicación/categoría
    // pueden salir en distinto orden entre páginas y una fila se repite o se pierde.
    query += ' ORDER BY f.name, COALESCE(p.name, c.name), lg.category, lg.id';

    if (opts.limit != null) {
      params.push(opts.limit);
      query += ` LIMIT $${params.length}`;
      if (opts.offset) {
        params.push(opts.offset);
        query += ` OFFSET $${params.length}`;
      }
    }

    const { rows } = await pool.query(query, params);
    return rows;
  }

  /** Cantidad de GRUPOS que matchean el filtro (para totalPages). Distinto de countTotal, que suma CABEZAS. */
  async countGroups(
    userId: number,
    opts: { fieldId?: number; plotId?: number; corralId?: number; category?: LivestockCategory } = {}
  ): Promise<number> {
    let query = `SELECT COUNT(*)::int AS n
       FROM livestock_groups lg
       JOIN fields f ON lg.field_id = f.id
       WHERE lg.field_id IN (${accessibleFieldsSql(1)})
         AND lg.deleted_at IS NULL
         AND f.deleted_at IS NULL`;
    const params: (string | number)[] = [userId];

    if (opts.fieldId) { params.push(opts.fieldId); query += ` AND lg.field_id = $${params.length}`; }
    if (opts.plotId) { params.push(opts.plotId); query += ` AND lg.plot_id = $${params.length}`; }
    if (opts.corralId) { params.push(opts.corralId); query += ` AND lg.corral_id = $${params.length}`; }
    if (opts.category) { params.push(opts.category); query += ` AND lg.category = $${params.length}`; }

    const { rows } = await pool.query(query, params);
    return rows[0].n;
  }

  async countTotal(userId: number, opts: { fieldId?: number; plotId?: number; corralId?: number } = {}): Promise<number> {
    let query = `SELECT COALESCE(SUM(lg.count), 0) AS total
       FROM livestock_groups lg
       WHERE lg.field_id IN (${accessibleFieldsSql(1)})
         AND lg.deleted_at IS NULL`;
    const params: (string | number)[] = [userId];
    if (opts.fieldId) {
      params.push(opts.fieldId);
      query += ` AND lg.field_id = $${params.length}`;
    }
    if (opts.plotId) {
      params.push(opts.plotId);
      query += ` AND lg.plot_id = $${params.length}`;
    }
    if (opts.corralId) {
      params.push(opts.corralId);
      query += ` AND lg.corral_id = $${params.length}`;
    }
    const { rows } = await pool.query(query, params);
    return parseInt(rows[0].total, 10);
  }

  // ========================
  // GROUPS (write, non-atomic)
  // ========================

  /** Create a new group with count=0 in a plot (movements fill it) */
  async createGroup(
    userId: number,
    fieldId: number,
    plotId: number,
    category: LivestockCategory,
    breed: string | null,
    opts: { avg_weight_kg?: number | null; notes?: string | null } = {}
  ): Promise<LivestockGroupRow> {
    const { rows } = await pool.query(
      `INSERT INTO livestock_groups
         (user_id, field_id, plot_id, corral_id, category, breed, count, avg_weight_kg, notes)
       VALUES ($1, $2, $3, NULL, $4, $5, 0, $6, $7)
       ON CONFLICT (plot_id, category, breed) WHERE plot_id IS NOT NULL AND deleted_at IS NULL
         DO UPDATE SET deleted_at = NULL, updated_at = NOW()
       RETURNING *`,
      [userId, fieldId, plotId, category, breed, opts.avg_weight_kg ?? null, opts.notes ?? null]
    );
    return rows[0];
  }

  /** Create a new group with count=0 in a corral (movements fill it) */
  async createGroupInCorral(
    userId: number,
    fieldId: number,
    corralId: number,
    category: LivestockCategory,
    breed: string | null,
    opts: { avg_weight_kg?: number | null; notes?: string | null } = {}
  ): Promise<LivestockGroupRow> {
    const { rows } = await pool.query(
      `INSERT INTO livestock_groups
         (user_id, field_id, plot_id, corral_id, category, breed, count, avg_weight_kg, notes)
       VALUES ($1, $2, NULL, $3, $4, $5, 0, $6, $7)
       ON CONFLICT (corral_id, category, breed) WHERE corral_id IS NOT NULL AND deleted_at IS NULL
         DO UPDATE SET deleted_at = NULL, updated_at = NOW()
       RETURNING *`,
      [userId, fieldId, corralId, category, breed, opts.avg_weight_kg ?? null, opts.notes ?? null]
    );
    return rows[0];
  }

  async updateGroupMetadata(
    id: string,
    patch: { breed?: string | null; avg_weight_kg?: number | null; notes?: string | null }
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.breed !== undefined) {
      // DSH-11: la raza se guarda canónica (fuente única: livestock-breeds) y
      // con su breed_id; antes quedaba el texto crudo y el breed_id viejo.
      const { canonicalBreedName } = await import('../../utils/livestock-breeds.js');
      const breed = canonicalBreedName(patch.breed);
      params.push(breed);
      sets.push(`breed = $${params.length}::text`);
      sets.push(`breed_id = (SELECT b.id FROM livestock_breeds b WHERE LOWER(b.name) = LOWER($${params.length}::text) LIMIT 1)`);
    }
    if (patch.avg_weight_kg !== undefined) {
      params.push(patch.avg_weight_kg);
      sets.push(`avg_weight_kg = $${params.length}`);
    }
    if (patch.notes !== undefined) {
      params.push(patch.notes);
      sets.push(`notes = $${params.length}`);
    }
    if (sets.length === 0) return;
    params.push(id);
    await pool.query(
      `UPDATE livestock_groups SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length}`,
      params
    );
  }

  // ========================
  // MOVEMENTS (read)
  // ========================

  async getMovementsForGroup(groupId: string, limit = 20): Promise<LivestockMovementRow[]> {
    const { rows } = await pool.query(
      `SELECT * FROM livestock_movements
       WHERE source_group_id = $1 OR dest_group_id = $1
       ORDER BY movement_date DESC, created_at DESC
       LIMIT $2`,
      [groupId, limit]
    );
    return rows;
  }

  async getRecentMovements(userId: number, limit = 20): Promise<LivestockMovementRow[]> {
    const { rows } = await pool.query(
      `SELECT * FROM livestock_movements
       WHERE user_id = $1
       ORDER BY movement_date DESC, created_at DESC
       LIMIT $2`,
      [userId, limit]
    );
    return rows;
  }

  /**
   * List movements across all accessible fields with JOINed group/plot/field/corral context.
   * Supports pagination and filters. Used by dashboard history panel.
   */
  async listMovements(
    userId: number,
    opts: {
      fieldId?: number;
      plotId?: number;
      corralId?: number;
      category?: LivestockCategory;
      movementType?: LivestockMovementType;
      desde?: string;
      hasta?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ rows: (LivestockMovementRow & {
    source_category?: LivestockCategory | null;
    source_breed?: string | null;
    source_plot_name?: string | null;
    source_field_name?: string | null;
    source_corral_name?: string | null;
    source_feedlot_name?: string | null;
    dest_category?: LivestockCategory | null;
    dest_breed?: string | null;
    dest_plot_name?: string | null;
    dest_field_name?: string | null;
    dest_corral_name?: string | null;
    dest_feedlot_name?: string | null;
  })[]; total: number }> {
    const limit = Math.min(100, Math.max(1, opts.limit ?? 20));
    const offset = Math.max(0, opts.offset ?? 0);

    const where: string[] = [
      `m.user_id = $1`,
      // At least one endpoint's group must be in an accessible field (owned or shared)
      `(
        (src.field_id IS NOT NULL AND src.field_id IN (${accessibleFieldsSql(1)}))
        OR
        (dst.field_id IS NOT NULL AND dst.field_id IN (${accessibleFieldsSql(1)}))
      )`,
    ];
    const params: (string | number)[] = [userId];

    if (opts.fieldId) {
      params.push(opts.fieldId);
      where.push(`(src.field_id = $${params.length} OR dst.field_id = $${params.length})`);
    }
    if (opts.plotId) {
      params.push(opts.plotId);
      where.push(`(src.plot_id = $${params.length} OR dst.plot_id = $${params.length})`);
    }
    if (opts.corralId) {
      params.push(opts.corralId);
      where.push(`(src.corral_id = $${params.length} OR dst.corral_id = $${params.length})`);
    }
    if (opts.category) {
      params.push(opts.category);
      where.push(`(src.category = $${params.length} OR dst.category = $${params.length})`);
    }
    if (opts.movementType) {
      params.push(opts.movementType);
      where.push(`m.movement_type = $${params.length}`);
    }
    if (opts.desde) {
      params.push(opts.desde);
      where.push(`m.movement_date >= $${params.length}::date`);
    }
    if (opts.hasta) {
      params.push(opts.hasta);
      where.push(`m.movement_date <= $${params.length}::date`);
    }

    const baseFrom = `FROM livestock_movements m
       LEFT JOIN livestock_groups src ON m.source_group_id = src.id
       LEFT JOIN plots sp ON src.plot_id = sp.id
       LEFT JOIN corrals sc ON src.corral_id = sc.id
       LEFT JOIN feedlots sfl ON sc.feedlot_id = sfl.id
       LEFT JOIN fields sf ON src.field_id = sf.id
       LEFT JOIN livestock_groups dst ON m.dest_group_id = dst.id
       LEFT JOIN plots dp ON dst.plot_id = dp.id
       LEFT JOIN corrals dc ON dst.corral_id = dc.id
       LEFT JOIN feedlots dfl ON dc.feedlot_id = dfl.id
       LEFT JOIN fields df ON dst.field_id = df.id
       WHERE ${where.join(' AND ')}`;

    const countResult = await pool.query(`SELECT COUNT(*)::int AS total ${baseFrom}`, params);
    const total = countResult.rows[0]?.total ?? 0;

    params.push(limit);
    params.push(offset);
    const { rows } = await pool.query(
      `SELECT m.*,
              src.category AS source_category, src.breed AS source_breed,
              sp.name AS source_plot_name, sf.name AS source_field_name,
              sc.name AS source_corral_name, sfl.name AS source_feedlot_name,
              dst.category AS dest_category, dst.breed AS dest_breed,
              dp.name AS dest_plot_name, df.name AS dest_field_name,
              dc.name AS dest_corral_name, dfl.name AS dest_feedlot_name
       ${baseFrom}
       ORDER BY m.movement_date DESC, m.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return { rows, total };
  }

  // ========================
  // MOVEMENTS (atomic single-group)
  // ========================

  /**
   * Atomic: update ONE group's count + create ONE movement row.
   * Used for entrada, salida, muerte, nacimiento, ajuste.
   *
   * - entrada / nacimiento: delta is added to destGroupId
   * - salida / muerte:      delta is subtracted from sourceGroupId (fails if count goes negative)
   * - ajuste:               destGroupId count is SET to delta (absolute)
   */
  async applySingleMovement(
    userId: number,
    movementType: LivestockMovementType,
    groupId: string,
    count: number,
    opts: {
      avg_weight_kg?: number | null;
      unit_price_ars?: number | null;
      unit_price_usd?: number | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
      /** Movimiento que este contra-asiento revierte. El índice único sobre esta
       *  columna impide que un mismo movimiento se revierta dos veces. */
      reverses_movement_id?: string | null;
      /** Quién lo hizo de verdad. En un campo compartido puede no ser el dueño. */
      created_by?: number | null;
    } = {}
  ): Promise<{ group: LivestockGroupRow; movement: LivestockMovementRow }> {
    if (!['entrada', 'salida', 'muerte', 'nacimiento', 'ajuste'].includes(movementType)) {
      throw new Error(`applySingleMovement no soporta tipo "${movementType}"`);
    }
    if (count <= 0 && movementType !== 'ajuste') {
      throw new Error('La cantidad debe ser mayor a 0');
    }
    if (movementType === 'ajuste' && count < 0) {
      throw new Error('El ajuste no puede ser negativo');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: locked } = await client.query(
        `SELECT * FROM livestock_groups WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [groupId]
      );
      if (locked.length === 0) throw new Error('Grupo de hacienda no encontrado');
      const group = locked[0] as LivestockGroupRow;

      let newCount: number;
      if (movementType === 'entrada' || movementType === 'nacimiento') {
        newCount = Number(group.count) + count;
      } else if (movementType === 'salida' || movementType === 'muerte') {
        newCount = Number(group.count) - count;
        if (newCount < 0) {
          throw new Error(`Cantidad insuficiente. Disponible: ${group.count} animales`);
        }
      } else {
        // ajuste: set absolute
        newCount = count;
      }

      await client.query(
        `UPDATE livestock_groups SET count = $1, updated_at = NOW() WHERE id = $2`,
        [newCount, groupId]
      );

      const isIncoming = movementType === 'entrada' || movementType === 'nacimiento';
      const source = isIncoming ? null : groupId;
      const dest = isIncoming ? groupId : (movementType === 'ajuste' ? groupId : null);

      const movementCount = movementType === 'ajuste'
        ? Math.max(1, Math.abs(newCount - Number(group.count)) || 1)
        : count;

      const { rows: movements } = await client.query(
        `INSERT INTO livestock_movements
           (user_id, movement_type, source_group_id, dest_group_id, count,
            avg_weight_kg, unit_price_ars, unit_price_usd, reason, notes, movement_date,
            reverses_movement_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::date, CURRENT_DATE), $12, $13)
         RETURNING *`,
        [
          userId,
          movementType,
          source,
          dest,
          movementCount,
          opts.avg_weight_kg ?? null,
          opts.unit_price_ars ?? null,
          opts.unit_price_usd ?? null,
          opts.reason ?? null,
          opts.notes ?? null,
          opts.movement_date ?? null,
          opts.reverses_movement_id ?? null,
          opts.created_by ?? userId,
        ]
      );

      await client.query('COMMIT');

      return {
        group: { ...group, count: newCount },
        movement: movements[0],
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomic: move `count` animals from sourceGroupId → destGroupId in a single transaction.
   * Used for 'transferencia' (between plots/corrals) and 'recategorizacion' (same location, different category).
   * Locks rows in consistent ID order to avoid deadlocks.
   */
  async applyTransferMovement(
    userId: number,
    movementType: 'transferencia' | 'recategorizacion',
    sourceGroupId: string,
    destGroupId: string,
    count: number,
    opts: {
      avg_weight_kg?: number | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
      reverses_movement_id?: string | null;
      created_by?: number | null;
    } = {}
  ): Promise<{
    sourceGroup: LivestockGroupRow;
    destGroup: LivestockGroupRow;
    movement: LivestockMovementRow;
  }> {
    if (count <= 0) throw new Error('La cantidad debe ser mayor a 0');
    if (sourceGroupId === destGroupId) {
      throw new Error('El grupo origen y destino no pueden ser el mismo');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Lock both groups in a consistent order (smaller UUID first) to avoid deadlocks
      const [firstId, secondId] = sourceGroupId < destGroupId
        ? [sourceGroupId, destGroupId]
        : [destGroupId, sourceGroupId];

      const { rows: lockedRows } = await client.query(
        `SELECT * FROM livestock_groups
         WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL
         ORDER BY id
         FOR UPDATE`,
        [[firstId, secondId]]
      );

      if (lockedRows.length !== 2) {
        throw new Error('Grupo origen o destino no encontrado');
      }

      const byId = new Map<string, LivestockGroupRow>();
      for (const row of lockedRows) byId.set(row.id, row);
      const sourceGroup = byId.get(sourceGroupId)!;
      const destGroup = byId.get(destGroupId)!;

      const newSourceCount = Number(sourceGroup.count) - count;
      if (newSourceCount < 0) {
        throw new Error(`Cantidad insuficiente en origen. Disponible: ${sourceGroup.count} animales`);
      }
      const newDestCount = Number(destGroup.count) + count;

      await client.query(
        `UPDATE livestock_groups SET count = $1, updated_at = NOW() WHERE id = $2`,
        [newSourceCount, sourceGroupId]
      );
      await client.query(
        `UPDATE livestock_groups SET count = $1, updated_at = NOW() WHERE id = $2`,
        [newDestCount, destGroupId]
      );

      const { rows: movements } = await client.query(
        `INSERT INTO livestock_movements
           (user_id, movement_type, source_group_id, dest_group_id, count,
            avg_weight_kg, reason, notes, movement_date,
            reverses_movement_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::date, CURRENT_DATE), $10, $11)
         RETURNING *`,
        [
          userId,
          movementType,
          sourceGroupId,
          destGroupId,
          count,
          opts.avg_weight_kg ?? null,
          opts.reason ?? null,
          opts.notes ?? null,
          opts.movement_date ?? null,
          opts.reverses_movement_id ?? null,
          opts.created_by ?? userId,
        ]
      );

      await client.query('COMMIT');

      return {
        sourceGroup: { ...sourceGroup, count: newSourceCount },
        destGroup: { ...destGroup, count: newDestCount },
        movement: movements[0],
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async setMovementFinancialLink(
    movementId: string,
    expenseId: number | null,
    incomeId: number | null,
  ): Promise<void> {
    await pool.query(
      `UPDATE livestock_movements
       SET linked_expense_id = COALESCE($2, linked_expense_id),
           linked_income_id = COALESCE($3, linked_income_id)
       WHERE id = $1`,
      [movementId, expenseId, incomeId]
    );
  }

  async countUserMovements(userId: number): Promise<number> {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM livestock_movements WHERE user_id = $1`,
      [userId]
    );
    return rows[0].n;
  }

  /**
   * Movimiento + datos del grupo para adjuntar precio a posteriori (pending
   * "¿a cuánto fue la compra?"). User-scoped.
   */
  async findMovementForPricing(userId: number, movementId: string): Promise<{
    id: string;
    count: number;
    movement_type: string;
    movement_date: string | null;
    linked_expense_id: number | null;
    linked_income_id: number | null;
    category: LivestockCategory;
    breed: string | null;
    field_id: number;
    plot_id: number | null;
  } | null> {
    const { rows } = await pool.query(
      `SELECT m.id::text AS id, m.count, m.movement_type,
              m.movement_date::text AS movement_date,
              -- FIN-24: un gasto/ingreso vinculado que se BORRÓ no cuenta como
              -- precio: el movimiento se puede volver a preciar.
              CASE WHEN EXISTS (SELECT 1 FROM expenses e WHERE e.id = m.linked_expense_id AND e.deleted_at IS NULL)
                   THEN m.linked_expense_id END AS linked_expense_id,
              CASE WHEN EXISTS (SELECT 1 FROM incomes i WHERE i.id = m.linked_income_id AND i.deleted_at IS NULL)
                   THEN m.linked_income_id END AS linked_income_id,
              g.category, g.breed, g.field_id, g.plot_id
       FROM livestock_movements m
       JOIN livestock_groups g ON g.id = COALESCE(m.dest_group_id, m.source_group_id)
       WHERE m.id = $2 AND m.user_id = $1
         -- HAC-10: ni una reversa ni un movimiento ya revertido se precian (un
         -- precio tardío sobre una compra deshecha daba un gasto de $10M por 0 toros).
         AND m.reverses_movement_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM livestock_movements r WHERE r.reverses_movement_id = m.id)`,
      [userId, movementId],
    );
    return rows[0] ?? null;
  }

  /**
   * Correct the COUNT of an as-yet-UNPRICED movement (the user is mid price-
   * pending and corrects the quantity: "vendí 5 → ¿precio? → no, eran 8").
   * Adjusts both the movement and its group count by the delta, in the same
   * direction as the movement (entrada=+, salida=−). Refuses if the movement
   * already has a linked expense/income (then the count is locked to the saved
   * financial record). Returns the before/after or a status string.
   */
  async correctUnpricedMovementCount(
    userId: number,
    movementId: string,
    newCount: number,
  ): Promise<{ oldCount: number; newCount: number; category: LivestockCategory; movementType: string } | 'not_found' | 'already_priced' | { insufficient: number }> {
    const m = await this.findMovementForPricing(userId, movementId);
    if (!m) return 'not_found';
    if (m.linked_expense_id || m.linked_income_id) return 'already_priced';
    if (newCount === m.count) {
      return { oldCount: m.count, newCount, category: m.category, movementType: m.movement_type };
    }
    const delta = newCount - m.count;
    const sign = m.movement_type === 'entrada' ? 1 : -1;
    // Una venta corregida HACIA ARRIBA no puede sacar más de lo que queda: "eran
    // 80" con 50 en el grupo dejaba el grupo en 0 (GREATEST) y vendía 80 (HAC-8).
    if (sign < 0 && delta > 0) {
      const { rows } = await pool.query(
        `SELECT count FROM livestock_groups WHERE id = (SELECT COALESCE(dest_group_id, source_group_id) FROM livestock_movements WHERE id = $1)`,
        [movementId],
      );
      const left = Number(rows[0]?.count ?? 0);
      if (left < delta) return { insufficient: left + m.count };
    }
    await withTransaction(async () => {
      await pool.query(
        `UPDATE livestock_movements SET count = $1 WHERE id = $2 AND user_id = $3`,
        [newCount, movementId, userId],
      );
      await pool.query(
        `UPDATE livestock_groups SET count = GREATEST(0, count + $1), updated_at = NOW()
         WHERE id = (SELECT COALESCE(dest_group_id, source_group_id)
                     FROM livestock_movements WHERE id = $2)`,
        [delta * sign, movementId],
      );
    });
    return { oldCount: m.count, newCount, category: m.category, movementType: m.movement_type };
  }

  /**
   * Último movimiento de compra/venta SIN registro financiero vinculado, para
   * cuando el usuario da el precio más tarde sin pending activo ("los toros me
   * salieron 2 millones por cabeza"). Filtros opcionales: categoría del grupo
   * y tipo (entrada=compra / salida=venta). Ventana de 7 días — un movimiento
   * más viejo sin precio probablemente sea intencional.
   */
  /** Marca si un movimiento espera precio (compra/venta sin precio) o no (alta que no fue compra). */
  async setPricePending(userId: number, movementId: string, pending: boolean): Promise<void> {
    await pool.query(`UPDATE livestock_movements SET price_pending = $3 WHERE id = $1 AND user_id = $2`, [movementId, userId, pending]);
  }

  async findLatestUnpricedMovement(
    userId: number,
    category?: string | null,
    movementType?: 'entrada' | 'salida' | null,
    preferPlotId?: number | null,
  ): Promise<{
    id: string;
    count: number;
    movement_type: string;
    movement_date: string | null;
    category: LivestockCategory;
    breed: string | null;
    field_id: number;
    plot_id: number | null;
  } | null> {
    const { rows } = await pool.query(
      `SELECT m.id::text AS id, m.count, m.movement_type,
              m.movement_date::text AS movement_date,
              g.category, g.breed, g.field_id, g.plot_id
       FROM livestock_movements m
       JOIN livestock_groups g ON g.id = COALESCE(m.dest_group_id, m.source_group_id)
       WHERE m.user_id = $1
         AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.id = m.linked_expense_id AND e.deleted_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM incomes i WHERE i.id = m.linked_income_id AND i.deleted_at IS NULL)
         AND m.movement_type IN ('entrada', 'salida')
         -- HAC-10: una reversa es una 'salida'/'entrada' más; preciarla daba un
         -- INGRESO por deshacer una compra.
         AND m.reverses_movement_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM livestock_movements r WHERE r.reverses_movement_id = m.id)
         AND m.created_at > NOW() - INTERVAL '90 days'
         AND ($2::text IS NULL OR g.category::text = $2)
         AND ($3::text IS NULL OR m.movement_type::text = $3)
       -- Si el usuario nombró el lote, primero el movimiento de ese lote.
       -- Después, lo que ESPERA precio (una compra/venta sin precio) antes que un alta
       -- que no fue compra: esa solo se precia si no hay ninguna compra pendiente.
       ORDER BY (g.plot_id IS NOT DISTINCT FROM $4::int AND $4::int IS NOT NULL) DESC,
                COALESCE(m.price_pending, false) DESC, m.created_at DESC
       LIMIT 1`,
      [userId, category ?? null, movementType ?? null, preferPlotId ?? null],
    );
    return rows[0] ?? null;
  }

  async setMovementUnitPrice(movementId: string, ars: number | null, usd: number | null): Promise<void> {
    await pool.query(
      `UPDATE livestock_movements SET unit_price_ars = $2, unit_price_usd = $3 WHERE id = $1`,
      [movementId, ars, usd],
    );
  }

  /**
   * Busca un movimiento. `userId` es OBLIGATORIO y se filtra en el WHERE: el id
   * llega desde un payload de botón, o sea desde el cliente, y no se puede
   * confiar en él (§ seguridad). Sin el filtro, un id de otro usuario devolvía
   * su movimiento.
   *
   * `already_reversed` viaja en la misma consulta para que el servicio pueda
   * rechazar una segunda reversión con un mensaje claro, en vez de chocar contra
   * el índice único `uq_movement_single_reversal`.
   */
  async findMovementById(userId: number, movementId: string): Promise<{
    id: string;
    movement_type: string;
    count: number;
    source_group_id: string | null;
    dest_group_id: string | null;
    avg_weight_kg: number | null;
    reverses_movement_id: string | null;
    linked_expense_id: number | null;
    linked_income_id: number | null;
    already_reversed: boolean;
  } | null> {
    const { rows } = await pool.query(
      `SELECT m.id::text AS id, m.movement_type, m.count,
              m.source_group_id::text AS source_group_id,
              m.dest_group_id::text AS dest_group_id,
              m.avg_weight_kg,
              m.reverses_movement_id::text AS reverses_movement_id,
              m.linked_expense_id, m.linked_income_id,
              EXISTS (
                SELECT 1 FROM livestock_movements r WHERE r.reverses_movement_id = m.id
              ) AS already_reversed
       FROM livestock_movements m
       WHERE m.id = $1 AND m.user_id = $2`,
      [movementId, userId]
    );
    return rows[0] ?? null;
  }

  /**
   * Al deshacer una compra/venta con precio, el gasto o ingreso que se creó con
   * ella se borra también (HAC-11): antes la hacienda volvía y la plata quedaba
   * contada. Devuelve qué borró para avisarlo.
   */
  async softDeleteLinkedMoney(
    userId: number,
    m: { linked_expense_id: number | null; linked_income_id: number | null },
  ): Promise<{ expense: { amount: number; currency: string } | null; income: { amount: number; currency: string } | null }> {
    const pick = async (table: 'expenses' | 'incomes', id: number | null) => {
      if (id == null) return null;
      const { rows } = await pool.query(
        `UPDATE ${table} SET deleted_at = NOW() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
         RETURNING amount, COALESCE(currency, 'ARS') AS currency`,
        [id, userId],
      );
      return rows[0] ? { amount: Number(rows[0].amount), currency: String(rows[0].currency) } : null;
    };
    return { expense: await pick('expenses', m.linked_expense_id), income: await pick('incomes', m.linked_income_id) };
  }

  /**
   * Revertir una muerte o venta por caravana devuelve los animales a 'activo'
   * (HAC-17): el grupo recuperaba las cabezas pero la ficha seguía "Muerto".
   * Los animales salen de los eventos de egreso enlazados a ese movimiento.
   */
  async reviveAnimalsOfMovement(userId: number, movementId: string): Promise<number> {
    const { rows } = await pool.query(
      `UPDATE animals a SET status = 'activo', exit_date = NULL, updated_at = NOW()
        WHERE a.user_id = $1 AND a.deleted_at IS NULL AND a.status IN ('vendido', 'muerto')
          AND a.id IN (SELECT ae.animal_id FROM animal_events ae
                        WHERE ae.livestock_movement_id = $2::uuid AND ae.deleted_at IS NULL
                          AND ae.event_type IN ('egreso_venta', 'egreso_muerte'))
        RETURNING a.id, a.group_id`,
      [userId, movementId],
    );
    if (rows.length === 0) return 0;
    await pool.query(
      `INSERT INTO animal_events (user_id, animal_id, event_type, event_date, livestock_movement_id, to_ref, text_value, source, created_by)
       SELECT $1, x.id, 'otro', CURRENT_DATE, $2::uuid, 'activo', 'Reversa del egreso', 'manual', $1
         FROM unnest($3::uuid[]) AS x(id)`,
      [userId, movementId, rows.map((r: { id: string }) => r.id)],
    );
    const groups = [...new Set(rows.map((r: { group_id: string | null }) => r.group_id).filter(Boolean))];
    if (groups.length) {
      await pool.query(
        `UPDATE livestock_groups lg
            SET individualized_count = (SELECT COUNT(*) FROM animals a
                                         WHERE a.group_id = lg.id AND a.deleted_at IS NULL AND a.status = 'activo'),
                updated_at = NOW()
          WHERE lg.id = ANY($1::uuid[])`,
        [groups],
      );
    }
    return rows.length;
  }

  /**
   * El movimiento más reciente que TIENE SENTIDO revertir: ni una reversa (eso
   * solo desharía el arrepentimiento), ni uno ya revertido, ni un `ajuste` (que
   * no guarda el valor previo, así que no hay a qué volver).
   *
   * Existe para que "revertí lo último" haga lo que el usuario quiere sin que
   * tenga que conocer un UUID.
   */
  async findLatestRevertibleMovement(userId: number): Promise<{ id: string; movement_type: string; count: number } | null> {
    const { rows } = await pool.query(
      `SELECT m.id::text AS id, m.movement_type, m.count
         FROM livestock_movements m
        WHERE m.user_id = $1
          AND m.movement_type <> 'ajuste'
          AND m.reverses_movement_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM livestock_movements r WHERE r.reverses_movement_id = m.id
          )
        ORDER BY m.created_at DESC
        LIMIT 1`,
      [userId],
    );
    return rows[0] ?? null;
  }

  async softDeleteDomainEvent(userId: number, eventId: number): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE domain_events SET deleted_at = NOW()
       WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [eventId, userId]
    );
    if ((rowCount ?? 0) > 0) {
      // Enlaces por caravana (animal_events.domain_event_id): la ficha del
      // animal no puede seguir mostrando un evento que el usuario deshizo.
      await pool.query(
        `DELETE FROM animal_events WHERE user_id = $1 AND domain_event_id = $2`,
        [userId, eventId],
      );
    }
    return (rowCount ?? 0) > 0;
  }

  async findGroupsByCategory(
    userId: number,
    category: string | null,
  ): Promise<Array<{ id: string; category: string; plot_id: number | null; corral_id: number | null; count: number; location_label: string }>> {
    const params: unknown[] = [userId];
    let categoryFilter = '';
    if (category) {
      // Fallback de género: en el campo "40 terneros" es el genérico del
      // conjunto — si el usuario cargó "terneras" y después dice "desteté 40
      // terneros", el match exacto devolvía 0 y el evento moría con "no tenés
      // hacienda" (visto live). Matcheamos la categoría Y su gemela de género.
      const twin = GENDER_TWIN[category];
      if (twin) {
        params.push([category, twin]);
        categoryFilter = ' AND g.category::text = ANY($2)';
      } else {
        params.push(category);
        categoryFilter = ' AND g.category::text = $2';
      }
    }
    const { rows } = await pool.query(
      `SELECT
         g.id::text AS id,
         g.category::text AS category,
         g.plot_id,
         g.corral_id,
         g.count,
         COALESCE(
           CASE WHEN g.corral_id IS NOT NULL THEN
             (SELECT 'Corral ' || c.name || ' (' || f.name || ')'
                FROM corrals c JOIN feedlots ft ON ft.id = c.feedlot_id JOIN fields f ON f.id = ft.field_id
               WHERE c.id = g.corral_id)
             END,
           CASE WHEN g.plot_id IS NOT NULL THEN
             (SELECT f.name || ' > ' || p.name
                FROM plots p JOIN fields f ON f.id = p.field_id
               WHERE p.id = g.plot_id)
             END
         ) AS location_label
       FROM livestock_groups g
       WHERE g.user_id = $1 AND g.deleted_at IS NULL${categoryFilter}
         AND g.count > 0
       ORDER BY g.count DESC`,
      params
    );
    return rows;
  }
}
