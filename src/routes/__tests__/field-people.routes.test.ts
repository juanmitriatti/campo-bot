/**
 * Personas del campo (dic 2026): contrato HTTP del dashboard, IN-PROCESS contra
 * la base local (mismo molde que data-consistency.routes.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'field-people-test-secret';
let dbAvailable = true;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pool: any;
try {
  const mod = await import('../../config/db.js');
  pool = mod.pool;
  await pool.query('SELECT 1');
} catch (e) {
  console.log('[field-people test] DB no disponible:', (e as Error).message);
  dbAvailable = false;
}

describe.skipIf(!dbAvailable)('personas del campo — API del dashboard', () => {
  let server: Server;
  let base = '';
  const users: Record<'owner' | 'member' | 'stranger', { id: number; token: string }> = {
    owner: { id: 0, token: '' }, member: { id: 0, token: '' }, stranger: { id: 0, token: '' },
  };
  let fieldA = 0;
  let fieldB = 0;
  const stamp = Date.now();

  const call = (who: keyof typeof users, path: string, init: RequestInit = {}) =>
    fetch(`${base}/api/auth${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${users[who].token}`, ...(init.headers ?? {}) },
    });
  const json = async (r: Response) => r.json() as Promise<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeAll(async () => {
    const { default: authRoutes } = await import('../auth.routes.js');
    const { default: fieldPeopleRoutes } = await import('../field-people.routes.js');
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use('/api/auth', fieldPeopleRoutes);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    for (const k of ['owner', 'member', 'stranger'] as const) {
      const id = (await pool.query(
        `INSERT INTO users (name, email, password_hash, plan_id) VALUES ($1, $2, 'x', 4) RETURNING id`,
        [`FP ${k}`, `fp-${k}-${stamp}@people-routes.test.local`],
      )).rows[0].id;
      users[k] = { id, token: jwt.sign({ userId: id, role: 'user', type: 'access' }, process.env.JWT_SECRET!, { expiresIn: '15m' }) };
    }
    const mk = async (name: string) => {
      const f = (await pool.query(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [users.owner.id, name])).rows[0].id;
      await pool.query(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [f, users.owner.id]);
      return f as number;
    };
    fieldA = await mk(`La Esperanza ${stamp}`);
    fieldB = await mk(`El Ombú ${stamp}`);
    await pool.query(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'member', $3)`, [fieldA, users.member.id, users.owner.id]);
  });

  afterAll(async () => {
    const ids = [users.owner.id, users.member.id, users.stranger.id];
    for (let i = 0; i < 3; i++) {
      await pool.query(`DELETE FROM field_people WHERE user_id = ANY($1::int[])`, [ids]).catch(() => {});
      await pool.query(`DELETE FROM people WHERE user_id = ANY($1::int[])`, [ids]).catch(() => {});
      await pool.query(`DELETE FROM field_members WHERE user_id = ANY($1::int[])`, [ids]).catch(() => {});
      await pool.query(`DELETE FROM fields WHERE user_id = ANY($1::int[])`, [ids]).catch(() => {});
    }
    await pool.query(`DELETE FROM user_settings WHERE user_id = ANY($1::int[])`, [ids]).catch(() => {});
    await pool.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [ids]).catch(() => {});
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('valida: nombre y apellido obligatorios (400 INVALID_INPUT)', async () => {
    const r = await call('owner', '/people', { method: 'POST', body: JSON.stringify({ firstName: 'Juan' }) });
    expect(r.status).toBe(400);
    expect((await json(r)).code).toBe('INVALID_INPUT');
    const r2 = await call('owner', '/people', { method: 'POST', body: JSON.stringify({ firstName: 'Juan', lastName: 'Pérez', taxId: '12' }) });
    expect(r2.status).toBe(400);
  });

  it('alta con datos opcionales, vínculo con rol y 409 al repetir', async () => {
    const r = await call('owner', '/people', { method: 'POST', body: JSON.stringify({
      firstName: 'juan', lastName: 'pérez', taxId: '12.345.678', phone: '2364 55-5555', email: 'Juan@Mail.com', notes: 'Llamar a la tarde',
    }) });
    expect(r.status).toBe(201);
    const p = (await json(r)).person;
    expect(p.label).toBe('Juan Pérez');
    expect(p.taxId).toBe('12345678');
    expect(p.phone).toBe('5492364555555');
    expect(p.email).toBe('juan@mail.com');
    expect(p.canEdit).toBe(true);

    const dup = await call('owner', '/people', { method: 'POST', body: JSON.stringify({ firstName: 'Juan', lastName: 'Pérez' }) });
    expect(dup.status).toBe(409);
    const dupBody = await json(dup);
    expect(dupBody.code).toBe('PERSON_EXISTS');

    const link = await call('owner', `/fields/${fieldA}/people`, { method: 'POST', body: JSON.stringify({ person_id: p.id, role: 'dueno' }) });
    expect(link.status).toBe(201);
    const again = await call('owner', `/fields/${fieldA}/people`, { method: 'POST', body: JSON.stringify({ person_id: p.id, role: 'dueno' }) });
    expect(again.status).toBe(409);
    expect((await json(again)).code).toBe('ALREADY_LINKED');
    // Un solo rol visible: sin rol, o con cualquiera, se asigna como productor (nada se rechaza por el rol).
    const noRole = await call('owner', `/fields/${fieldB}/people`, { method: 'POST', body: JSON.stringify({ person_id: p.id }) });
    expect(noRole.status).toBe(201);
    const links = await json(await call('owner', `/fields/${fieldB}/people`));
    expect(links.people.map((x: { role: string }) => x.role)).toEqual(['productor']);
    await call('owner', `/fields/${fieldB}/people/${links.people[0].linkId}`, { method: 'DELETE' });
  });

  it('crear y vincular una sociedad en un solo paso (razón social, CUIT)', async () => {
    const r = await call('owner', `/fields/${fieldB}/people`, { method: 'POST', body: JSON.stringify({
      person: { kind: 'sociedad', businessName: 'Agro Sur S.A.', taxId: '30-70123456-8' },
    }) });
    expect(r.status).toBe(201);
    const b = await json(r);
    expect(b.createdPerson).toBe(true);
    expect(b.person.label).toBe('Agro Sur S.A.');
    const bad = await call('owner', `/fields/${fieldB}/people`, { method: 'POST', body: JSON.stringify({
      person: { kind: 'sociedad', businessName: 'Otra SA', taxId: '30-70123456-0' },
    }) });
    expect(bad.status).toBe(400);
  });

  it('/fields-tree trae las personas y se filtra por nombre de persona, de campo y por selección múltiple', async () => {
    const all = await json(await call('owner', '/fields-tree'));
    const fa = all.fields.find((f: { id: number }) => f.id === fieldA);
    expect(fa.people).toHaveLength(1);
    expect(fa.people[0]).toMatchObject({ label: 'Juan Pérez', role: 'productor', kind: 'persona' });
    expect(fa.people[0].tax_id).toBeUndefined(); // el árbol no lleva contacto
    expect(fa.can_edit_people).toBe(true);

    const byPerson = await json(await call('owner', '/fields-tree?q=perez'));
    expect(byPerson.fields.map((f: { id: number }) => f.id)).toEqual([fieldA]);
    const byBusiness = await json(await call('owner', '/fields-tree?q=' + encodeURIComponent('agro sur sa')));
    expect(byBusiness.fields.map((f: { id: number }) => f.id)).toEqual([fieldB]);
    const byField = await json(await call('owner', '/fields-tree?q=ombu'));
    expect(byField.fields.map((f: { id: number }) => f.id)).toEqual([fieldB]);
    const none = await json(await call('owner', '/fields-tree?q=garcia'));
    expect(none.fields).toEqual([]);

    const people = (await json(await call('owner', '/people'))).people as Array<{ id: number; label: string }>;
    const ids = people.map((p) => p.id).join(',');
    const multi = await json(await call('owner', `/fields-tree?person_ids=${ids}`));
    expect(multi.fields.map((f: { id: number }) => f.id).sort()).toEqual([fieldA, fieldB].sort());
  });

  it('/map-data: línea de personas para el selector (solo nombres)', async () => {
    const m = await json(await call('owner', '/map-data'));
    const fa = m.fields.find((f: { id: number }) => f.id === fieldA);
    expect(fa.people_label).toBe('Juan Pérez');
    expect(JSON.stringify(m)).not.toContain('12345678');
  });

  it('un miembro ve las personas del campo CON contacto, pero no puede vincular ni borrar (403)', async () => {
    const r = await json(await call('member', `/fields/${fieldA}/people`));
    expect(r.people).toHaveLength(1);
    expect(r.people[0].taxId).toBe('12345678');
    expect(r.people[0].phone).toBe('5492364555555');
    expect(r.people[0].canEdit).toBe(false);

    const tree = await json(await call('member', '/fields-tree'));
    expect(tree.fields.find((f: { id: number }) => f.id === fieldA).can_edit_people).toBe(false);

    const add = await call('member', `/fields/${fieldA}/people`, { method: 'POST', body: JSON.stringify({ person: { firstName: 'Ana', lastName: 'Gómez' }, role: 'apoderado' }) });
    expect(add.status).toBe(403);
    expect((await json(add)).code).toBe('NOT_FIELD_OWNER');
    const del = await call('member', `/fields/${fieldA}/people/${r.people[0].linkId}`, { method: 'DELETE' });
    expect(del.status).toBe(403);
    const edit = await call('member', `/people/${r.people[0].id}`, { method: 'PATCH', body: JSON.stringify({ notes: 'x' }) });
    expect(edit.status).toBe(404);
  });

  it('selector del dashboard: solo se asigna gente de la PROPIA agenda y el dueño puede sumar varios productores', async () => {
    // Persona de otro usuario: no existe para el selector del dueño.
    const foreign = (await json(await call('stranger', '/people', { method: 'POST', body: JSON.stringify({ firstName: 'Extra', lastName: 'Ño' }) }))).person;
    const cross = await call('owner', `/fields/${fieldB}/people`, { method: 'POST', body: JSON.stringify({ person_id: foreign.id }) });
    expect([400, 404]).toContain(cross.status);
    expect((await json(await call('owner', '/people'))).people.some((p: { id: number }) => p.id === foreign.id)).toBe(false);

    const agenda = (await json(await call('owner', '/people'))).people as Array<{ id: number; label: string }>;
    const juan = agenda.find((p) => p.label === 'Juan Pérez')!;
    const a = await call('owner', `/fields/${fieldB}/people`, { method: 'POST', body: JSON.stringify({ person_id: juan.id }) });
    expect(a.status).toBe(201);
    const ana = await call('owner', `/fields/${fieldB}/people`, { method: 'POST', body: JSON.stringify({ person: { firstName: 'Ana', lastName: 'Gómez' } }) });
    expect(ana.status).toBe(201);
    const links = (await json(await call('owner', `/fields/${fieldB}/people`))).people as Array<{ role: string; linkId: number; label: string }>;
    expect(links.filter((l) => l.role === 'productor').length).toBeGreaterThanOrEqual(2);
    // el campo B también tiene a Agro Sur de otro test: no se toca; solo se limpia lo de este.
    for (const l of links.filter((x) => ['Juan Pérez', 'Ana Gómez'].includes(x.label))) {
      expect((await call('owner', `/fields/${fieldB}/people/${l.linkId}`, { method: 'DELETE' })).status).toBe(200);
    }
    // un miembro (no dueño) no puede asignar ni quitar → 403, y el extraño → 404
    expect((await call('member', `/fields/${fieldA}/people`, { method: 'POST', body: JSON.stringify({ person_id: juan.id }) })).status).toBe(403);
    expect((await call('stranger', `/fields/${fieldA}/people`, { method: 'POST', body: JSON.stringify({ person_id: foreign.id }) })).status).toBe(404);
    await call('stranger', `/people/${foreign.id}`, { method: 'DELETE' });
  });

  it('"+ Nuevo productor": uno parecido devuelve 409 PERSON_SIMILAR con candidatos; allow_similar lo crea; sin SA reutiliza', async () => {
    const body = { person: { firstName: 'Juan', lastName: 'Peres' } };
    const r = await call('owner', `/fields/${fieldB}/people`, { method: 'POST', body: JSON.stringify(body) });
    expect(r.status).toBe(409);
    const err = await json(r);
    expect(err.code).toBe('PERSON_SIMILAR');
    expect(err.candidates.map((c: { label: string }) => c.label)).toEqual(['Juan Pérez']);
    expect(JSON.stringify(err)).not.toContain('12345678');
    const agendaOnly = await call('owner', '/people', { method: 'POST', body: JSON.stringify(body.person) });
    expect((await json(agendaOnly)).code).toBe('PERSON_SIMILAR');

    // "Agro Sur" sin la forma societaria = la sociedad que ya está (no se crea otra).
    const same = await json(await call('owner', '/people', { method: 'POST', body: JSON.stringify({ kind: 'sociedad', businessName: 'Agro Sur' }) }));
    expect(same.code).toBe('PERSON_EXISTS');

    const forced = await call('owner', '/people', { method: 'POST', body: JSON.stringify({ ...body.person, allow_similar: true }) });
    expect(forced.status).toBe(201);
    await call('owner', `/people/${(await json(forced)).person.id}`, { method: 'DELETE' });
  });

  it('un extraño recibe 404 y no ve personas', async () => {
    expect((await call('stranger', `/fields/${fieldA}/people`)).status).toBe(404);
    expect((await call('stranger', `/fields/${fieldA}/people`, { method: 'POST', body: JSON.stringify({ person: { firstName: 'A', lastName: 'B' }, role: 'dueno' }) })).status).toBe(404);
    expect((await json(await call('stranger', '/people'))).people).toEqual([]);
    expect((await json(await call('stranger', '/fields-tree?q=perez'))).fields).toEqual([]);
  });

  it('editar, desvincular y borrar la persona', async () => {
    const p = (await json(await call('owner', '/people?q=perez'))).people[0];
    expect(p.fields).toHaveLength(1);
    const ed = await call('owner', `/people/${p.id}`, { method: 'PATCH', body: JSON.stringify({ notes: 'Prefiere WhatsApp', email: null }) });
    expect(ed.status).toBe(200);
    expect((await json(ed)).person.email).toBeNull();

    const links = (await json(await call('owner', `/fields/${fieldA}/people`))).people;
    const un = await call('owner', `/fields/${fieldB}/people/${links[0].linkId}`, { method: 'DELETE' });
    expect(un.status).toBe(404); // el vínculo es del otro campo
    const ok = await call('owner', `/fields/${fieldA}/people/${links[0].linkId}`, { method: 'DELETE' });
    expect(ok.status).toBe(200);

    const del = await call('owner', `/people/${p.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await json(await call('owner', '/people?q=perez'))).people).toEqual([]);
  });
});
