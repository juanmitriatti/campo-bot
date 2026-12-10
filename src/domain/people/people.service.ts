/**
 * people.service.ts — reglas de las personas del campo (dueño, apoderado,
 * productor). UN servicio para el panel, el bot y los formularios: dos caminos
 * serían dos reglas (igual que `FieldSharingService`).
 *
 * Permisos (decisión de producto, dic 2026):
 *   - VER personas, roles y datos de contacto de un campo: dueño y miembros
 *     (`accessibleFieldsSql`).
 *   - vincular / desvincular una persona a un campo: solo el DUEÑO del campo
 *     (`assertFieldOwner`: 404 si ni lo ve, 403 si lo ve sin ser dueño).
 *   - editar o borrar una persona de la agenda: solo quien la cargó.
 *
 * Datos de contacto (DNI/CUIT, teléfono, email, notas): los ve el panel; NUNCA
 * van al modelo de IA, ni al contexto del agente, ni a las respuestas del bot.
 */
import {
  validPersonName, validBusinessName, validTaxIdOrNull, validPhoneOrNull,
  validEmailOrNull, validNotesOrNull, validFieldPersonRole, EditValidationError,
} from '../auth/edit-validation.js';
import { assertFieldOwner } from '../shared/field-access.js';
import { personNameKey, personSearchTokens, compareProducerNames } from '../../utils/entity-matcher.js';
import { PeopleRepository } from './people.repository.js';
import { tidyPersonName, personLabel } from './person-format.js';
import type {
  NormalizedPerson, PersonInput, PersonRow, PersonWithFields, FieldPersonLinkRow, PersonKind,
} from './people.types.js';
import { SINGLE_ROLE_MODE, DEFAULT_ROLE, type FieldPersonRole } from './roles.js';

export class PeopleError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PeopleError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export type AssignTarget = { personId: number } | { person: PersonInput };

export interface AssignResult {
  linkId: number;
  person: PersonRow;
  role: FieldPersonRole;
  /** La persona se creó en esta llamada (no estaba en la agenda). */
  createdPerson: boolean;
  /** El vínculo ya existía: no se hizo nada. */
  alreadyLinked: boolean;
}

export class PeopleService {
  constructor(private readonly repo: PeopleRepository = new PeopleRepository()) {}

  /** Valida y normaliza lo que llega de afuera. Lanza `EditValidationError` (400). */
  normalize(input: PersonInput): NormalizedPerson {
    const kind = String(input.kind ?? 'persona').trim().toLowerCase();
    if (kind !== 'persona' && kind !== 'sociedad') throw new EditValidationError('El tipo tiene que ser persona o sociedad.');
    const has = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== '';

    let firstName: string | null = null;
    let lastName: string | null = null;
    let businessName: string | null = null;
    if (kind === 'persona') {
      firstName = tidyPersonName(validPersonName(input.firstName, 'El nombre'));
      lastName = tidyPersonName(validPersonName(input.lastName, 'El apellido'));
    } else {
      businessName = tidyPersonName(validBusinessName(input.businessName));
      if (has(input.firstName)) firstName = tidyPersonName(validPersonName(input.firstName, 'El nombre'));
      if (has(input.lastName)) lastName = tidyPersonName(validPersonName(input.lastName, 'El apellido'));
    }
    const k = kind as PersonKind;
    return {
      kind: k,
      firstName,
      lastName,
      businessName,
      nameKey: personNameKey({ kind: k, firstName, lastName, businessName }),
      taxId: validTaxIdOrNull(input.taxId, k),
      phone: validPhoneOrNull(input.phone),
      email: validEmailOrNull(input.email),
      notes: validNotesOrNull(input.notes),
    };
  }

  /**
   * Productores de la agenda PROPIA cuyo nombre es el mismo (salvo acentos o forma societaria) o parecido
   * (tipeo / audio) a `name`. Un DNI/CUIT distinto descarta: son dos personas.
   */
  async matchByName(userId: number, name: string, taxId: string | null = null): Promise<{ same: PersonRow[]; similar: PersonRow[] }> {
    const same: PersonRow[] = [];
    const similar: PersonRow[] = [];
    for (const p of await this.repo.listVisible(userId, [])) {
      if (p.user_id !== userId) continue;
      if (taxId && p.tax_id && p.tax_id !== taxId) continue;
      const r = compareProducerNames(name, personLabel(p));
      if (r === 'same') same.push(p);
      else if (r === 'similar') similar.push(p);
    }
    return { same, similar };
  }

  /** Alta en la agenda. Si ya existe la misma persona: 409 `PERSON_EXISTS`; si hay una parecida: 409 `PERSON_SIMILAR`. */
  async createPerson(userId: number, input: PersonInput, opts: { allowSimilar?: boolean } = {}): Promise<PersonRow> {
    const n = this.normalize(input);
    const dup = await this.findDuplicate(userId, n);
    if (dup) throw this.existsError(dup);
    const match = await this.matchByName(userId, personLabel(this.labelParts(n)), n.taxId);
    if (match.same.length) throw this.existsError(match.same[0]);
    if (match.similar.length && !opts.allowSimilar) throw this.similarError(match.similar);
    try {
      return await this.repo.insertPerson(userId, n);
    } catch (err) {
      throw this.mapUnique(userId, n, err);
    }
  }

  async updatePerson(userId: number, personId: number, patch: PersonInput): Promise<PersonRow> {
    const current = await this.repo.getOwn(userId, personId);
    if (!current) throw new PeopleError(404, 'PERSON_NOT_FOUND', 'Persona no encontrada');
    const merged: PersonInput = {
      kind: patch.kind ?? current.kind,
      firstName: patch.firstName !== undefined ? patch.firstName : current.first_name,
      lastName: patch.lastName !== undefined ? patch.lastName : current.last_name,
      businessName: patch.businessName !== undefined ? patch.businessName : current.business_name,
      taxId: patch.taxId !== undefined ? patch.taxId : current.tax_id,
      phone: patch.phone !== undefined ? patch.phone : current.phone,
      email: patch.email !== undefined ? patch.email : current.email,
      notes: patch.notes !== undefined ? patch.notes : current.notes,
    };
    const n = this.normalize(merged);
    const dup = await this.findDuplicate(userId, n, personId);
    if (dup) throw this.existsError(dup);
    try {
      const row = await this.repo.updatePerson(userId, personId, n);
      if (!row) throw new PeopleError(404, 'PERSON_NOT_FOUND', 'Persona no encontrada');
      return row;
    } catch (err) {
      if (err instanceof PeopleError) throw err;
      throw this.mapUnique(userId, n, err);
    }
  }

  /** Borra la persona de la agenda y de todos sus campos. Solo quien la cargó. */
  async deletePerson(userId: number, personId: number): Promise<{ fields: number }> {
    const r = await this.repo.softDeletePerson(userId, personId);
    if (!r.deleted) throw new PeopleError(404, 'PERSON_NOT_FOUND', 'Persona no encontrada');
    console.log(`[PEOPLE] persona ${personId} borrada por user=${userId} (estaba en ${r.fields} campo/s)`);
    return { fields: r.fields };
  }

  /** Agenda visible, con los campos de cada persona. `q` filtra por nombre o razón social. */
  async listPeople(userId: number, q?: string | null): Promise<PersonWithFields[]> {
    return this.repo.listVisible(userId, personSearchTokens(q ?? ''));
  }

  /** Personas de los campos accesibles (o solo de `fieldIds`), una fila por vínculo. */
  async listFieldPeople(userId: number, fieldIds?: number[] | null): Promise<FieldPersonLinkRow[]> {
    return this.repo.listLinks(userId, fieldIds ?? null);
  }

  /** Ids de campo accesibles que coinciden con una búsqueda por nombre y/o por personas elegidas. */
  async searchFieldIds(userId: number, opts: { q?: string | null; personIds?: number[] | null }): Promise<number[]> {
    return this.repo.fieldIdsMatching(userId, opts);
  }

  /** Para el bot: personas visibles que coinciden con lo que dijo el usuario ("Pérez", "La Esperanza SA"). */
  async findPeople(userId: number, query: string): Promise<PersonWithFields[]> {
    const tokens = personSearchTokens(query);
    if (!tokens.length) return [];
    return this.repo.listVisible(userId, tokens);
  }

  /**
   * Vincula una persona (existente o nueva) a un campo con un rol. Solo el dueño
   * del campo. Con `{ person }`, si ya hay UNA persona con ese nombre en la
   * agenda se reutiliza (sin duplicar); con homónimos de distinto DNI → 409
   * `PERSON_AMBIGUOUS` (el llamador pregunta cuál).
   */
  async assignToField(
    userId: number, fieldId: number, target: AssignTarget, roleInput: unknown, opts: { allowSimilar?: boolean } = {},
  ): Promise<AssignResult> {
    await assertFieldOwner(userId, fieldId);
    // Un solo rol visible (roles.ts): solo se escribe 'productor'; cualquier rol que llegue se trata igual.
    const role = SINGLE_ROLE_MODE ? DEFAULT_ROLE : validFieldPersonRole(roleInput);
    let person: PersonRow | null;
    let createdPerson = false;
    if ('personId' in target) {
      person = await this.repo.getVisible(userId, target.personId);
      if (!person) throw new PeopleError(404, 'PERSON_NOT_FOUND', 'Persona no encontrada');
    } else {
      const n = this.normalize(target.person);
      const exact = await this.repo.findLiveByIdentity(userId, n.nameKey, n.taxId);
      const sameName = await this.repo.findLiveByNameKey(userId, n.nameKey);
      // Misma persona = mismo nombre y mismo DNI/CUIT, o mismo nombre cuando alguno de los dos no tiene.
      // Dos con distinto DNI son homónimos: sin DNI en lo que dijo el usuario, se pregunta cuál.
      const loose = sameName.filter((s) => s.tax_id === null || n.taxId === null);
      if (exact) person = exact;
      else if (loose.length === 1) person = loose[0];
      else if (loose.length > 1) {
        throw new PeopleError(409, 'PERSON_AMBIGUOUS', 'Hay más de una persona con ese nombre.', { candidateIds: loose.map((s) => s.id) });
      } else {
        // Antes de CREAR: ¿ya está con otra escritura? Igual salvo acentos / SA → se reutiliza; solo
        // parecido → se pregunta (PERSON_SIMILAR), nunca se crea un duplicado dudoso.
        const match = await this.matchByName(userId, personLabel(this.labelParts(n)), n.taxId);
        if (match.same.length === 1) {
          person = match.same[0];
          console.log(`[PEOPLE] «${personLabel(this.labelParts(n))}» ya está en la agenda como persona ${person.id}: se reutiliza`);
        } else if (match.same.length > 1) {
          throw new PeopleError(409, 'PERSON_AMBIGUOUS', 'Hay más de una persona con ese nombre.', { candidateIds: match.same.map((s) => s.id) });
        } else if (match.similar.length && !opts.allowSimilar) {
          throw this.similarError(match.similar);
        } else {
          try {
            person = await this.repo.insertPerson(userId, n);
            createdPerson = true;
          } catch (err) {
            throw this.mapUnique(userId, n, err);
          }
        }
      }
      // Si ya estaba y ahora trae datos que no tenía (el DNI, un teléfono), se completan; nunca se pisa lo cargado.
      if (!createdPerson && person.user_id === userId) await this.repo.fillMissing(userId, person.id, n);
    }
    const existing = await this.repo.findLink(fieldId, person.id, role);
    if (existing) return { linkId: existing.id, person, role, createdPerson, alreadyLinked: true };
    const linkId = await this.repo.insertLink(userId, fieldId, person.id, role);
    console.log(`[PEOPLE] campo ${fieldId} ← persona ${person.id} (${role}) por user=${userId}${createdPerson ? ' [persona nueva]' : ''}`);
    return { linkId, person, role, createdPerson, alreadyLinked: false };
  }

  /** Desvincula (solo el dueño del campo). El `linkId` se compara con el campo: un id ajeno es 404. */
  async unlink(userId: number, fieldId: number, linkId: number): Promise<{ person: PersonRow; role: FieldPersonRole }> {
    await assertFieldOwner(userId, fieldId);
    const link = await this.repo.getLink(fieldId, linkId);
    if (!link) throw new PeopleError(404, 'LINK_NOT_FOUND', 'Ese vínculo no existe');
    await this.repo.softDeleteLink(fieldId, linkId);
    console.log(`[PEOPLE] campo ${fieldId} → persona ${link.id} (${link.role}) desvinculada por user=${userId}`);
    return { person: link, role: link.role };
  }

  /** Misma identidad, o mismo nombre cuando alguno de los dos no tiene DNI/CUIT (no se puede distinguir). */
  private async findDuplicate(userId: number, n: NormalizedPerson, excludeId?: number): Promise<PersonRow | null> {
    const byIdentity = await this.repo.findLiveByIdentity(userId, n.nameKey, n.taxId, excludeId);
    if (byIdentity) return byIdentity;
    const same = await this.repo.findLiveByNameKey(userId, n.nameKey);
    return same.find((s) => s.id !== excludeId && (s.tax_id === null || n.taxId === null)) ?? null;
  }

  private labelParts(n: NormalizedPerson): { kind: PersonKind; first_name: string | null; last_name: string | null; business_name: string | null } {
    return { kind: n.kind, first_name: n.firstName, last_name: n.lastName, business_name: n.businessName };
  }

  private similarError(found: PersonRow[]): PeopleError {
    const candidates = found.slice(0, 3).map((p) => ({ id: p.id, label: personLabel(p) }));
    console.log(`[INTERCEPT] productor parecido a uno de la agenda (${candidates.map((c) => c.id).join(',')}): se pregunta antes de crear`);
    return new PeopleError(409, 'PERSON_SIMILAR', `Ya tenés a ${candidates.map((c) => c.label).join(' y a ')}. ¿Es el mismo?`, { candidates });
  }

  private existsError(p: PersonRow): PeopleError {
    return new PeopleError(409, 'PERSON_EXISTS', `Ya tenés cargada a ${personLabel(p)}.`, { existingId: p.id });
  }

  /** Violación de un índice único (carrera entre dos altas) → el mismo 409 que el chequeo previo. */
  private mapUnique(_userId: number, _n: NormalizedPerson, err: unknown): unknown {
    const e = err as { code?: string };
    if (e?.code === '23505') return new PeopleError(409, 'PERSON_EXISTS', 'Ya tenés cargada a esa persona.');
    return err;
  }
}
