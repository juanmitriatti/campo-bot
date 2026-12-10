/**
 * Personas del campo (dic 2026): modelo, reglas y permisos contra la DB real.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { pool } from '../../../config/db.js';
import { PeopleService, PeopleError } from '../people.service.js';
import { FieldAccessError } from '../../shared/field-access.js';
import { EditValidationError, isValidCuit } from '../../auth/edit-validation.js';
import { deleteField, restoreField } from '../../../services/expenses.js';

let dbAvailable = true;
try { await pool.query('SELECT 1'); } catch { dbAvailable = false; }

describe('validación de datos de personas (sin DB)', () => {
  const svc = new PeopleService();
  it('persona: nombre y apellido obligatorios', () => {
    expect(() => svc.normalize({ firstName: 'Juan' })).toThrow(EditValidationError);
    expect(() => svc.normalize({ lastName: 'Pérez' })).toThrow(EditValidationError);
    expect(() => svc.normalize({ firstName: 'Juan', lastName: '300 ha' })).toThrow(EditValidationError);
    const n = svc.normalize({ firstName: 'juan', lastName: 'PÉREZ' });
    expect(n.firstName).toBe('Juan');
    expect(n.lastName).toBe('Pérez');
    expect(n.nameKey).toBe('perez juan');
  });
  it('sociedad: razón social obligatoria, nombre y apellido opcionales, CUIT de 11', () => {
    expect(() => svc.normalize({ kind: 'sociedad' })).toThrow(EditValidationError);
    const n = svc.normalize({ kind: 'sociedad', businessName: 'La Esperanza SA' });
    expect(n.firstName).toBeNull();
    expect(n.nameKey).toBe('la esperanza sa');
    expect(() => svc.normalize({ kind: 'sociedad', businessName: 'X SA', taxId: '12345678' })).toThrow(EditValidationError);
  });
  it('DNI de 7-8, CUIT con dígito verificador, y limpia puntos y guiones', () => {
    expect(isValidCuit('20123456786')).toBe(true);
    expect(isValidCuit('20123456780')).toBe(false);
    expect(svc.normalize({ firstName: 'A', lastName: 'B', taxId: '12.345.678' }).taxId).toBe('12345678');
    expect(svc.normalize({ firstName: 'A', lastName: 'B', taxId: '20-12345678-6' }).taxId).toBe('20123456786');
    expect(() => svc.normalize({ firstName: 'A', lastName: 'B', taxId: '20-12345678-0' })).toThrow(EditValidationError);
    expect(() => svc.normalize({ firstName: 'A', lastName: 'B', taxId: '1234' })).toThrow(EditValidationError);
  });
  it('teléfono canónico, email normalizado, notas con techo', () => {
    const n = svc.normalize({ firstName: 'A', lastName: 'B', phone: '2364 55-5555', email: ' Juan@Mail.COM ', notes: 'x' });
    expect(n.phone).toBe('5492364555555');
    expect(n.email).toBe('juan@mail.com');
    expect(() => svc.normalize({ firstName: 'A', lastName: 'B', phone: '123' })).toThrow(EditValidationError);
    expect(() => svc.normalize({ firstName: 'A', lastName: 'B', email: 'nope' })).toThrow(EditValidationError);
    expect(() => svc.normalize({ firstName: 'A', lastName: 'B', notes: 'x'.repeat(501) })).toThrow(EditValidationError);
  });
});

describe.skipIf(!dbAvailable)('personas del campo (DB)', () => {
  const svc = new PeopleService();
  const stamp = Date.now();
  let owner = 0;
  let member = 0;
  let stranger = 0;
  let fieldA = 0;
  let fieldB = 0;
  const created: number[] = [];

  const newUser = async (tag: string) => {
    const r = await pool.query(
      `INSERT INTO users (name, email, password_hash, plan_id) VALUES ($1, $2, 'x', 4) RETURNING id`,
      [`PPL ${tag}`, `ppl-${tag}-${stamp}@people.test.local`],
    );
    created.push(r.rows[0].id);
    return r.rows[0].id as number;
  };
  const newField = async (userId: number, name: string) => {
    const f = await pool.query(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [userId, name]);
    await pool.query(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [f.rows[0].id, userId]);
    return f.rows[0].id as number;
  };

  beforeAll(async () => {
    owner = await newUser('owner');
    member = await newUser('member');
    stranger = await newUser('stranger');
    fieldA = await newField(owner, `La Esperanza ${stamp}`);
    fieldB = await newField(owner, `El Ombú ${stamp}`);
    await pool.query(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'member', $3)`, [fieldA, member, owner]);
  });

  afterAll(async () => {
    for (let pass = 0; pass < 3; pass++) {
      await pool.query(`DELETE FROM field_people WHERE user_id = ANY($1::int[])`, [created]).catch(() => {});
      await pool.query(`DELETE FROM people WHERE user_id = ANY($1::int[])`, [created]).catch(() => {});
      await pool.query(`DELETE FROM field_members WHERE user_id = ANY($1::int[])`, [created]).catch(() => {});
      await pool.query(`DELETE FROM fields WHERE user_id = ANY($1::int[])`, [created]).catch(() => {});
    }
    await pool.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [created]).catch(() => {});
  });

  it('vincula una persona con rol y la reutiliza en otro campo (sin duplicar)', async () => {
    const a = await svc.assignToField(owner, fieldA, { person: { firstName: 'Juan', lastName: 'Pérez', taxId: '12345678' } }, 'dueno');
    expect(a.createdPerson).toBe(true);
    const b = await svc.assignToField(owner, fieldB, { person: { firstName: 'JUAN', lastName: 'PEREZ' } }, 'productor');
    expect(b.createdPerson).toBe(false);
    expect(b.person.id).toBe(a.person.id);
    const { rows } = await pool.query(`SELECT COUNT(*)::int n FROM people WHERE user_id = $1 AND deleted_at IS NULL`, [owner]);
    expect(rows[0].n).toBe(1);
    const again = await svc.assignToField(owner, fieldA, { personId: a.person.id }, 'dueno');
    expect(again.alreadyLinked).toBe(true);
  });

  it('un solo rol visible: cualquier rol que llegue se guarda como productor, y un campo puede tener VARIOS productores', async () => {
    const p = (await svc.findPeople(owner, 'Pérez'))[0];
    const again = await svc.assignToField(owner, fieldA, { personId: p.id }, 'apoderado');
    expect(again.alreadyLinked).toBe(true); // 'apoderado' = productor: ya figuraba
    const ana = await svc.assignToField(owner, fieldA, { person: { firstName: 'Ana', lastName: 'Gómez' } }, 'dueno');
    expect(ana.role).toBe('productor');
    const links = await svc.listFieldPeople(owner, [fieldA]);
    expect(links.map((l) => l.role)).toEqual(['productor', 'productor']);
    expect(new Set(links.map((l) => l.id)).size).toBe(2);
    await svc.unlink(owner, fieldA, links.find((l) => l.id === ana.person.id)!.link_id);
    await svc.deletePerson(owner, ana.person.id);
  });

  it('crear la misma persona dos veces es 409 PERSON_EXISTS; homónimo con otro DNI es otra persona', async () => {
    await expect(svc.createPerson(owner, { firstName: 'Juan', lastName: 'Pérez', taxId: '12345678' })).rejects.toMatchObject({ status: 409, code: 'PERSON_EXISTS' });
    const otro = await svc.createPerson(owner, { firstName: 'Juan', lastName: 'Pérez', taxId: '23456789' });
    expect(otro.id).toBeGreaterThan(0);
    // "Juan Pérez" sin DNI ahora es ambiguo: hay dos
    await expect(svc.assignToField(owner, fieldB, { person: { firstName: 'Juan', lastName: 'Pérez' } }, 'apoderado'))
      .rejects.toMatchObject({ status: 409, code: 'PERSON_AMBIGUOUS' });
    await svc.deletePerson(owner, otro.id);
  });

  it('un DNI identifica a una sola persona por agenda', async () => {
    await expect(svc.createPerson(owner, { firstName: 'Otro', lastName: 'Nombre', taxId: '12345678' })).rejects.toMatchObject({ code: 'PERSON_EXISTS' });
  });

  it('sociedad: se busca por razón social y se lista junto a las personas', async () => {
    const s = await svc.assignToField(owner, fieldB, { person: { kind: 'sociedad', businessName: 'Agro Sur S.A.', taxId: '30-70123456-8' } }, 'dueno');
    expect(s.person.kind).toBe('sociedad');
    expect(s.person.tax_id).toBe('30701234568');
    expect((await svc.findPeople(owner, 'agro sur sa')).length).toBe(1);
    expect((await svc.findPeople(owner, 'AGRO SUR')).length).toBe(1);
  });

  it('búsqueda de campos: por persona, por nombre de campo, sin acentos y con selección múltiple', async () => {
    expect(await svc.searchFieldIds(owner, { q: 'perez' })).toEqual(expect.arrayContaining([fieldA, fieldB]));
    expect(await svc.searchFieldIds(owner, { q: 'esperanza' })).toEqual([fieldA]);
    expect(await svc.searchFieldIds(owner, { q: 'ombu' })).toEqual([fieldB]);
    expect(await svc.searchFieldIds(owner, { q: 'garcia' })).toEqual([]);
    const p = (await svc.findPeople(owner, 'Pérez'))[0];
    expect((await svc.searchFieldIds(owner, { personIds: [p.id] })).sort()).toEqual([fieldA, fieldB].sort());
  });

  it('un miembro ve nombre, rol y contacto; no puede vincular ni desvincular (403)', async () => {
    const links = await svc.listFieldPeople(member, [fieldA]);
    expect(links.length).toBeGreaterThan(0);
    expect(links[0].tax_id).toBe('12345678');
    await expect(svc.assignToField(member, fieldA, { person: { firstName: 'Ana', lastName: 'Gómez' } }, 'apoderado'))
      .rejects.toMatchObject({ status: 403, code: 'NOT_FIELD_OWNER' });
    await expect(svc.unlink(member, fieldA, links[0].link_id)).rejects.toBeInstanceOf(FieldAccessError);
    // y tampoco puede editar la persona de la agenda del dueño
    await expect(svc.updatePerson(member, links[0].id, { notes: 'x' })).rejects.toMatchObject({ status: 404 });
  });

  it('un extraño no ve nada y recibe 404 (nunca 403 con nombres ajenos)', async () => {
    expect(await svc.listFieldPeople(stranger, [fieldA])).toEqual([]);
    expect(await svc.listPeople(stranger)).toEqual([]);
    expect(await svc.searchFieldIds(stranger, { q: 'perez' })).toEqual([]);
    await expect(svc.assignToField(stranger, fieldA, { person: { firstName: 'Ana', lastName: 'Gómez' } }, 'dueno'))
      .rejects.toMatchObject({ status: 404 });
  });

  it('un ex miembro pierde la vista', async () => {
    await pool.query(`DELETE FROM field_members WHERE field_id = $1 AND user_id = $2`, [fieldA, member]);
    expect(await svc.listFieldPeople(member, [fieldA])).toEqual([]);
    await pool.query(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'member', $3)`, [fieldA, member, owner]);
  });

  it('desvincular compara el vínculo con el campo (un id de otro campo es 404)', async () => {
    const linksB = await svc.listFieldPeople(owner, [fieldB]);
    await expect(svc.unlink(owner, fieldA, linksB[0].link_id)).rejects.toMatchObject({ status: 404, code: 'LINK_NOT_FOUND' });
    const r = await svc.unlink(owner, fieldB, linksB[0].link_id);
    expect(r.role).toBeDefined();
    expect((await svc.listFieldPeople(owner, [fieldB])).length).toBe(linksB.length - 1);
  });

  it('borrar una persona la saca de todos los campos; borrar y restaurar el campo conserva sus vínculos', async () => {
    const f = await newField(owner, `Restaurable ${stamp}`);
    const p = await svc.assignToField(owner, f, { person: { firstName: 'Rosa', lastName: 'Quiroga' } }, 'apoderado');
    expect(await deleteField(owner, `Restaurable ${stamp}`)).toBe(true);
    expect(await svc.listFieldPeople(owner, [f])).toEqual([]); // campo borrado: no accesible
    await restoreField(owner, `Restaurable ${stamp}`);
    expect((await svc.listFieldPeople(owner, [f])).map((l) => l.id)).toEqual([p.person.id]);
    const del = await svc.deletePerson(owner, p.person.id);
    expect(del.fields).toBe(1);
    expect(await svc.listFieldPeople(owner, [f])).toEqual([]);
    // y se puede volver a crear (índice único parcial)
    const again = await svc.createPerson(owner, { firstName: 'Rosa', lastName: 'Quiroga' });
    expect(again.id).not.toBe(p.person.id);
  });

  it('editar una persona valida y no pisa a otra existente', async () => {
    const a = await svc.createPerson(owner, { firstName: 'Lucía', lastName: 'Ferrari' });
    const b = await svc.createPerson(owner, { firstName: 'Mario', lastName: 'Ferrari' });
    await expect(svc.updatePerson(owner, b.id, { firstName: 'Lucía' })).rejects.toMatchObject({ code: 'PERSON_EXISTS' });
    const ok = await svc.updatePerson(owner, b.id, { phone: '2364 55-5555', notes: 'Prefiere llamadas a la tarde' });
    expect(ok.phone).toBe('5492364555555');
    await expect(svc.updatePerson(owner, a.id, { firstName: '' })).rejects.toBeInstanceOf(EditValidationError);
    expect(PeopleError).toBeDefined();
  });
  it('mismo nombre sin DNI en la agenda: crear de nuevo es 409; vincular lo reutiliza y le completa el DNI sin pisar nada', async () => {
    const base = await svc.createPerson(owner, { firstName: 'Sara', lastName: 'Molina', phone: '2364 55-5555' });
    await expect(svc.createPerson(owner, { firstName: 'Sara', lastName: 'Molina' })).rejects.toMatchObject({ code: 'PERSON_EXISTS' });
    const r = await svc.assignToField(owner, fieldB, { person: { firstName: 'Sara', lastName: 'Molina', taxId: '34567890', phone: '2364 00-0000' } }, 'apoderado');
    expect(r.createdPerson).toBe(false);
    expect(r.person.id).toBe(base.id);
    const { rows } = await pool.query('SELECT tax_id, phone FROM people WHERE id = $1', [base.id]);
    expect(rows[0].tax_id).toBe('34567890'); // lo que faltaba se completa
    expect(rows[0].phone).toBe('5492364555555'); // lo cargado no se pisa
  });
});
