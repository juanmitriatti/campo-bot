/**
 * field-people.routes.ts — API de las personas del campo (dueño, apoderado,
 * productor) para el dashboard.
 *
 * Se monta bajo `/api/auth`, igual que `sharing.routes.ts`. Cero SQL acá
 * adentro: todo pasa por `PeopleService`, el MISMO servicio que usan el bot y
 * los formularios (dos caminos serían dos reglas).
 *
 * Gate `fields` (free): es un dato del campo, como la localidad o el RENSPA.
 * La prueba vencida corta las escrituras sola (`requireWriteAccess`: es un
 * non-GET bajo /api/auth y no está en OPEN_WRITE_PATHS).
 *
 * Permisos: ver personas, roles y contacto = dueño y miembros del campo;
 * vincular/desvincular = solo el dueño; editar o borrar una persona = quien la
 * cargó. Un campo ajeno es 404 (nunca 403 con nombres de otros).
 *
 * `createFieldPeopleRouter(deps)` permite testear el contrato HTTP in-process.
 */
import { Router } from 'express';
import type { Request, Response, RequestHandler } from 'express';
import { requireAuth } from '../middleware/auth.middleware.js';
import { requireFeature } from '../middleware/feature.middleware.js';
import { PeopleService } from '../domain/people/people.service.js';
import { personLabel } from '../domain/people/person-format.js';
import { formatPhoneAR } from '../utils/phone.js';
import { assertFieldAccess } from '../domain/shared/field-access.js';
import type { PersonRow } from '../domain/people/people.types.js';

export interface FieldPeopleDeps {
  service: PeopleService;
  auth: RequestHandler;
  feature: RequestHandler;
}

export const defaultDeps: FieldPeopleDeps = {
  service: new PeopleService(),
  auth: requireAuth,
  feature: requireFeature('fields'),
};

/** Persona → JSON. Los miembros del campo ven el contacto (decisión de producto, dic 2026). */
export function personJson(p: PersonRow, userId: number) {
  return {
    id: p.id,
    kind: p.kind,
    firstName: p.first_name,
    lastName: p.last_name,
    businessName: p.business_name,
    label: personLabel(p),
    taxId: p.tax_id,
    phone: p.phone,
    phoneLabel: p.phone ? formatPhoneAR(p.phone) : null,
    email: p.email,
    notes: p.notes,
    /** Solo quien la cargó la edita o la borra. */
    canEdit: p.user_id === userId,
  };
}

function handleError(err: unknown, res: Response): void {
  const e = err as { name?: string; status?: number; code?: string; message?: string; extra?: Record<string, unknown> };
  if (e?.name === 'EditValidationError') {
    res.status(400).json({ error: e.message, code: 'INVALID_INPUT' });
    return;
  }
  if (e?.name === 'PeopleError' || e?.name === 'FieldAccessError') {
    res.status(e.status ?? 500).json({ error: e.message, code: e.code, ...(e.extra ?? {}) });
    return;
  }
  console.error('[PEOPLE] error', e?.message ?? err);
  res.status(500).json({ error: 'Error interno' });
}

const toId = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export function createFieldPeopleRouter(deps: FieldPeopleDeps = defaultDeps): Router {
  const router = Router();
  const { service, auth, feature } = deps;

  /** La agenda visible: personas propias y las vinculadas a campos accesibles, con sus campos y roles. */
  router.get('/people', auth, feature, async (req: Request, res: Response) => {
    try {
      const userId = Number(req.auth!.userId);
      const q = typeof req.query.q === 'string' ? req.query.q : null;
      const people = await service.listPeople(userId, q);
      res.json({
        people: people.map((p) => ({ ...personJson(p, userId), fields: p.fields })),
      });
    } catch (err) { handleError(err, res); }
  });

  router.post('/people', auth, feature, async (req: Request, res: Response) => {
    try {
      const userId = Number(req.auth!.userId);
      const person = await service.createPerson(userId, req.body ?? {}, { allowSimilar: req.body?.allow_similar === true });
      res.status(201).json({ person: personJson(person, userId) });
    } catch (err) { handleError(err, res); }
  });

  router.patch('/people/:id', auth, feature, async (req: Request, res: Response) => {
    try {
      const userId = Number(req.auth!.userId);
      const id = toId(req.params.id);
      if (!id) { res.status(400).json({ error: 'Persona inválida' }); return; }
      const person = await service.updatePerson(userId, id, req.body ?? {});
      res.json({ person: personJson(person, userId) });
    } catch (err) { handleError(err, res); }
  });

  router.delete('/people/:id', auth, feature, async (req: Request, res: Response) => {
    try {
      const userId = Number(req.auth!.userId);
      const id = toId(req.params.id);
      if (!id) { res.status(400).json({ error: 'Persona inválida' }); return; }
      const r = await service.deletePerson(userId, id);
      res.json({ deleted: true, fields: r.fields });
    } catch (err) { handleError(err, res); }
  });

  /** Personas de UN campo (con contacto, para dueño y miembros). */
  router.get('/fields/:id/people', auth, feature, async (req: Request, res: Response) => {
    try {
      const userId = Number(req.auth!.userId);
      const fieldId = toId(req.params.id);
      if (!fieldId) { res.status(400).json({ error: 'Campo inválido' }); return; }
      await assertFieldAccess(userId, fieldId);
      const links = await service.listFieldPeople(userId, [fieldId]);
      res.json({ people: links.map((l) => ({ ...personJson(l, userId), linkId: l.link_id, role: l.role })) });
    } catch (err) { handleError(err, res); }
  });

  /** Vincular: `{ person_id }` o `{ person: {...} }` más `role`. Solo el dueño del campo. */
  router.post('/fields/:id/people', auth, feature, async (req: Request, res: Response) => {
    try {
      const userId = Number(req.auth!.userId);
      const fieldId = toId(req.params.id);
      if (!fieldId) { res.status(400).json({ error: 'Campo inválido' }); return; }
      const personId = toId(req.body?.person_id);
      const target = personId ? { personId } : { person: req.body?.person ?? {} };
      const r = await service.assignToField(userId, fieldId, target, req.body?.role, { allowSimilar: req.body?.allow_similar === true });
      res.status(r.alreadyLinked ? 409 : 201).json(
        r.alreadyLinked
          ? { error: 'Esa persona ya figura en el campo con ese rol.', code: 'ALREADY_LINKED', linkId: r.linkId }
          : { linkId: r.linkId, role: r.role, createdPerson: r.createdPerson, person: personJson(r.person, userId) },
      );
    } catch (err) { handleError(err, res); }
  });

  router.delete('/fields/:id/people/:linkId', auth, feature, async (req: Request, res: Response) => {
    try {
      const userId = Number(req.auth!.userId);
      const fieldId = toId(req.params.id);
      const linkId = toId(req.params.linkId);
      if (!fieldId || !linkId) { res.status(400).json({ error: 'Parámetros inválidos' }); return; }
      const r = await service.unlink(userId, fieldId, linkId);
      res.json({ unlinked: true, role: r.role, label: personLabel(r.person) });
    } catch (err) { handleError(err, res); }
  });

  return router;
}

export default createFieldPeopleRouter();
