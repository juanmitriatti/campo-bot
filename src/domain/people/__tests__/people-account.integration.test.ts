/**
 * Personas del campo y baja de cuenta (dic 2026): son datos de TERCEROS, así que
 * la baja los anonimiza (la purga está apagada por defecto).
 */
import { describe, it, expect } from 'vitest';
import { pool } from '../../../config/db.js';
import { createPipelineHarness } from '../../../testing/integration/pipeline-harness.js';
import { AccountDeletionService } from '../../auth/account-deletion.service.js';
import { PeopleService } from '../people.service.js';

let dbAvailable = true;
try { await pool.query('SELECT 1'); } catch { dbAvailable = false; }

describe.skipIf(!dbAvailable)('personas del campo — baja de cuenta', () => {
  it('la baja anonimiza nombre, DNI/CUIT, teléfono, email y notas, y cierra los vínculos', async () => {
    const h = await createPipelineHarness('people-baja');
    try {
      const userId = Number(h.userId);
      const f = (await pool.query(`INSERT INTO fields (user_id, name) VALUES ($1, 'Campo Baja') RETURNING id`, [userId])).rows[0].id;
      await pool.query(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [f, userId]);
      const svc = new PeopleService();
      const a = await svc.assignToField(userId, f, { person: { firstName: 'Rosa', lastName: 'Quiroga', taxId: '12345678', phone: '2364 55-5555', email: 'rosa@mail.com', notes: 'nota' } }, 'dueno');
      const b = await svc.assignToField(userId, f, { person: { kind: 'sociedad', businessName: 'Agro Sur SA', taxId: '30-70123456-8' } }, 'productor');

      await new AccountDeletionService().deleteByAdmin(h.userId);

      const rows = (await pool.query(`SELECT * FROM people WHERE id = ANY($1::int[]) ORDER BY id`, [[a.person.id, b.person.id]])).rows;
      for (const r of rows) {
        expect(r.deleted_at).not.toBeNull();
        expect(r.tax_id).toBeNull();
        expect(r.phone).toBeNull();
        expect(r.email).toBeNull();
        expect(r.notes).toBeNull();
        expect(r.name_key).toBe(`eliminado ${r.id}`);
      }
      expect(rows[0].first_name).toBe('(eliminado)');
      expect(rows[1].business_name).toBe('(eliminado)');
      const links = await pool.query(`SELECT COUNT(*)::int n FROM field_people WHERE user_id = $1 AND deleted_at IS NULL`, [userId]);
      expect(links.rows[0].n).toBe(0);
    } finally {
      await h.cleanup();
    }
  });
});
