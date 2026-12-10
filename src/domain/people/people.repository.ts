/**
 * people.repository.ts — SQL de la agenda de personas y de sus vínculos con los
 * campos. Cero reglas de negocio acá: las reglas viven en `people.service.ts`.
 *
 * Acceso: el que decide es el CAMPO (`accessibleFieldsSql`, fuente única), nunca
 * `people.user_id`. Quien carga una persona es el autor, no el único que la ve.
 */
import { pool, withTransaction } from '../../config/db.js';
import { accessibleFieldsSql } from '../shared/accessible-fields.js';
import { sqlNormalizedName, personSearchTokens } from '../../utils/entity-matcher.js';
import type { NormalizedPerson, PersonRow, FieldPersonLinkRow, PersonWithFields } from './people.types.js';
import type { FieldPersonRole } from './roles.js';

/** Personas que el usuario ve: las de su agenda y las vinculadas a un campo accesible. */
const VISIBLE_PERSON = `(p.user_id = $1 OR EXISTS (
    SELECT 1 FROM field_people fpv
     WHERE fpv.person_id = p.id AND fpv.deleted_at IS NULL
       AND fpv.field_id IN (${accessibleFieldsSql(1)})))`;

const ROLE_SORT = `CASE fp.role WHEN 'dueno' THEN 0 WHEN 'apoderado' THEN 1 ELSE 2 END`;

export class PeopleRepository {
  async insertPerson(userId: number, p: NormalizedPerson): Promise<PersonRow> {
    const { rows } = await pool.query(
      `INSERT INTO people (user_id, kind, first_name, last_name, business_name, name_key, tax_id, phone, email, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [userId, p.kind, p.firstName, p.lastName, p.businessName, p.nameKey, p.taxId, p.phone, p.email, p.notes],
    );
    return rows[0] as PersonRow;
  }

  /** Mismo nombre normalizado y mismo DNI/CUIT (o ninguno), o el mismo DNI/CUIT con otro nombre. */
  async findLiveByIdentity(userId: number, nameKey: string, taxId: string | null, excludeId?: number): Promise<PersonRow | null> {
    const { rows } = await pool.query(
      `SELECT * FROM people
        WHERE user_id = $1 AND deleted_at IS NULL AND id <> COALESCE($4, -1)
          AND ((name_key = $2 AND COALESCE(tax_id, '') = COALESCE($3, ''))
               OR ($3::text IS NOT NULL AND tax_id = $3))
        LIMIT 1`,
      [userId, nameKey, taxId, excludeId ?? null],
    );
    return (rows[0] as PersonRow) ?? null;
  }

  /** Todas las personas vivas de la agenda con ese nombre (puede haber homónimos con otro DNI). */
  async findLiveByNameKey(userId: number, nameKey: string): Promise<PersonRow[]> {
    const { rows } = await pool.query(
      `SELECT * FROM people WHERE user_id = $1 AND deleted_at IS NULL AND name_key = $2 ORDER BY id`,
      [userId, nameKey],
    );
    return rows as PersonRow[];
  }

  async getOwn(userId: number, id: number): Promise<PersonRow | null> {
    const { rows } = await pool.query(
      `SELECT * FROM people WHERE id = $2 AND user_id = $1 AND deleted_at IS NULL`,
      [userId, id],
    );
    return (rows[0] as PersonRow) ?? null;
  }

  async getVisible(userId: number, id: number): Promise<PersonRow | null> {
    const { rows } = await pool.query(
      `SELECT p.* FROM people p WHERE p.id = $2 AND p.deleted_at IS NULL AND ${VISIBLE_PERSON}`,
      [userId, id],
    );
    return (rows[0] as PersonRow) ?? null;
  }

  async updatePerson(userId: number, id: number, p: NormalizedPerson): Promise<PersonRow | null> {
    const { rows } = await pool.query(
      `UPDATE people SET kind = $3, first_name = $4, last_name = $5, business_name = $6, name_key = $7,
              tax_id = $8, phone = $9, email = $10, notes = $11, updated_at = NOW()
        WHERE id = $2 AND user_id = $1 AND deleted_at IS NULL RETURNING *`,
      [userId, id, p.kind, p.firstName, p.lastName, p.businessName, p.nameKey, p.taxId, p.phone, p.email, p.notes],
    );
    return (rows[0] as PersonRow) ?? null;
  }

  /** Completa SOLO los datos que la persona no tenía (DNI/CUIT, teléfono, email, notas): nunca pisa lo cargado. */
  async fillMissing(userId: number, id: number, p: NormalizedPerson): Promise<void> {
    await pool.query(
      `UPDATE people SET tax_id = COALESCE(tax_id, $3), phone = COALESCE(phone, $4), email = COALESCE(email, $5),
              notes = COALESCE(notes, $6), updated_at = NOW()
        WHERE id = $2 AND user_id = $1 AND deleted_at IS NULL
          AND ($3::text IS NOT NULL AND tax_id IS NULL OR $4::text IS NOT NULL AND phone IS NULL
               OR $5::text IS NOT NULL AND email IS NULL OR $6::text IS NOT NULL AND notes IS NULL)`,
      [userId, id, p.taxId, p.phone, p.email, p.notes],
    );
  }

  /** Borra la persona y sus vínculos en una transacción. Devuelve en cuántos campos estaba. */
  async softDeletePerson(userId: number, id: number): Promise<{ deleted: boolean; fields: number }> {
    return withTransaction(async () => {
      const own = await this.getOwn(userId, id);
      if (!own) return { deleted: false, fields: 0 };
      const { rows } = await pool.query(
        `SELECT COUNT(DISTINCT field_id)::int AS n FROM field_people WHERE person_id = $1 AND deleted_at IS NULL`,
        [id],
      );
      await pool.query(`UPDATE field_people SET deleted_at = NOW() WHERE person_id = $1 AND deleted_at IS NULL`, [id]);
      await pool.query(`UPDATE people SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1`, [id]);
      return { deleted: true, fields: rows[0].n as number };
    });
  }

  /**
   * Personas visibles con los campos accesibles donde están. `tokens` (de
   * `personSearchTokens`) filtra: TODOS tienen que estar en `name_key`.
   */
  async listVisible(userId: number, tokens: string[] = []): Promise<PersonWithFields[]> {
    const params: unknown[] = [userId];
    const filters = tokens.map((t) => {
      params.push(`%${t}%`);
      return `AND p.name_key LIKE $${params.length}`;
    });
    const { rows } = await pool.query(
      `SELECT p.*,
              COALESCE(json_agg(json_build_object('link_id', fp.id, 'field_id', fp.field_id, 'field_name', f.name, 'role', fp.role)
                       ORDER BY f.name, ${ROLE_SORT}) FILTER (WHERE fp.id IS NOT NULL), '[]'::json) AS fields
         FROM people p
         LEFT JOIN field_people fp ON fp.person_id = p.id AND fp.deleted_at IS NULL
              AND fp.field_id IN (${accessibleFieldsSql(1)})
         LEFT JOIN fields f ON f.id = fp.field_id AND f.deleted_at IS NULL
        WHERE p.deleted_at IS NULL AND (p.user_id = $1 OR fp.id IS NOT NULL) ${filters.join(' ')}
        GROUP BY p.id
        ORDER BY p.name_key`,
      params,
    );
    return rows as PersonWithFields[];
  }

  /** Vínculos de los campos accesibles (todos, o solo `fieldIds`). */
  async listLinks(userId: number, fieldIds?: number[] | null): Promise<FieldPersonLinkRow[]> {
    const params: unknown[] = [userId];
    let extra = '';
    if (fieldIds) {
      params.push(fieldIds);
      extra = `AND fp.field_id = ANY($${params.length}::int[])`;
    }
    const { rows } = await pool.query(
      `SELECT p.*, fp.id AS link_id, fp.field_id, fp.role
         FROM field_people fp
         JOIN people p ON p.id = fp.person_id AND p.deleted_at IS NULL
        WHERE fp.deleted_at IS NULL AND fp.field_id IN (${accessibleFieldsSql(1)}) ${extra}
        ORDER BY fp.field_id, ${ROLE_SORT}, p.name_key`,
      params,
    );
    return rows as FieldPersonLinkRow[];
  }

  /**
   * Campos accesibles que coinciden con lo buscado. Cada token tiene que
   * aparecer o en el NOMBRE DEL CAMPO o —todos juntos— en UNA misma persona
   * vinculada: "Juan Pérez" no matchea a Juan García + Ana Pérez en el mismo
   * campo. `personIds` (selección múltiple del panel) es la unión de los campos
   * de esas personas.
   */
  async fieldIdsMatching(userId: number, opts: { q?: string | null; personIds?: number[] | null }): Promise<number[]> {
    const params: unknown[] = [userId];
    const conds: string[] = [];
    if (opts.personIds && opts.personIds.length) {
      params.push(opts.personIds);
      conds.push(`EXISTS (SELECT 1 FROM field_people fpx WHERE fpx.field_id = f.id AND fpx.deleted_at IS NULL
                           AND fpx.person_id = ANY($${params.length}::int[]))`);
    }
    const tokens = personSearchTokens(opts.q ?? '');
    if (tokens.length) {
      const likeIdx = tokens.map((t) => {
        params.push(`%${t}%`);
        return params.length;
      });
      const onField = likeIdx.map((i) => `${sqlNormalizedName('f.name')} LIKE $${i}`).join(' AND ');
      const onPerson = likeIdx.map((i) => `px.name_key LIKE $${i}`).join(' AND ');
      conds.push(`((${onField}) OR EXISTS (
          SELECT 1 FROM field_people fpq JOIN people px ON px.id = fpq.person_id AND px.deleted_at IS NULL
           WHERE fpq.field_id = f.id AND fpq.deleted_at IS NULL AND ${onPerson}))`);
    }
    if (!conds.length) return [];
    const { rows } = await pool.query(
      `SELECT f.id FROM fields f
        WHERE f.deleted_at IS NULL AND f.id IN (${accessibleFieldsSql(1)}) AND ${conds.join(' AND ')}
        ORDER BY f.name`,
      params,
    );
    return rows.map((r: { id: number }) => r.id);
  }

  async findLink(fieldId: number, personId: number, role: FieldPersonRole): Promise<{ id: number } | null> {
    const { rows } = await pool.query(
      `SELECT id FROM field_people WHERE field_id = $1 AND person_id = $2 AND role = $3 AND deleted_at IS NULL`,
      [fieldId, personId, role],
    );
    return (rows[0] as { id: number }) ?? null;
  }

  async insertLink(userId: number, fieldId: number, personId: number, role: FieldPersonRole): Promise<number> {
    const { rows } = await pool.query(
      `INSERT INTO field_people (user_id, field_id, person_id, role) VALUES ($1, $2, $3, $4) RETURNING id`,
      [userId, fieldId, personId, role],
    );
    return rows[0].id as number;
  }

  /** Un vínculo vivo de ESE campo (el id llega de un botón o del cliente: se compara con el campo). */
  async getLink(fieldId: number, linkId: number): Promise<(FieldPersonLinkRow) | null> {
    const { rows } = await pool.query(
      `SELECT p.*, fp.id AS link_id, fp.field_id, fp.role
         FROM field_people fp JOIN people p ON p.id = fp.person_id
        WHERE fp.id = $2 AND fp.field_id = $1 AND fp.deleted_at IS NULL`,
      [fieldId, linkId],
    );
    return (rows[0] as FieldPersonLinkRow) ?? null;
  }

  async softDeleteLink(fieldId: number, linkId: number): Promise<boolean> {
    const { rowCount } = await pool.query(
      `UPDATE field_people SET deleted_at = NOW() WHERE id = $2 AND field_id = $1 AND deleted_at IS NULL`,
      [fieldId, linkId],
    );
    return (rowCount ?? 0) > 0;
  }
}
