/**
 * Productor agropecuario del campo (persona o sociedad): tipos y llamadas a
 * `/api/auth/people` y `/api/auth/fields/:id/people`.
 *
 * Los miembros de un campo compartido ven el contacto; vincular o desvincular
 * es solo del dueño del campo (el servidor lo valida: acá solo se oculta el botón).
 */
import { apiRequest } from './client';

export type PersonKind = 'persona' | 'sociedad';
export type FieldPersonRole = 'dueno' | 'apoderado' | 'productor';

export const ROLES: FieldPersonRole[] = ['dueno', 'apoderado', 'productor'];
export const ROLE_LABEL: Record<FieldPersonRole, string> = {
  dueno: 'Dueño',
  apoderado: 'Apoderado',
  productor: 'Productor',
};

/** Lo que carga el usuario en el formulario (todo texto: el servidor valida y normaliza). */
export interface PersonForm {
  kind: PersonKind;
  firstName: string;
  lastName: string;
  businessName: string;
  taxId: string;
  phone: string;
  email: string;
  notes: string;
}

export const EMPTY_PERSON_FORM: PersonForm = {
  kind: 'persona', firstName: '', lastName: '', businessName: '', taxId: '', phone: '', email: '', notes: '',
};

export interface PersonDto {
  id: number;
  kind: PersonKind;
  firstName: string | null;
  lastName: string | null;
  businessName: string | null;
  label: string;
  taxId: string | null;
  phone: string | null;
  phoneLabel: string | null;
  email: string | null;
  notes: string | null;
  /** Solo quien la cargó la edita o la borra. */
  canEdit: boolean;
}

export interface PersonFieldRef {
  link_id: number;
  field_id: number;
  field_name: string;
  role: FieldPersonRole;
}

export interface PersonWithFields extends PersonDto {
  fields: PersonFieldRef[];
}

export interface FieldPersonDto extends PersonDto {
  linkId: number;
  role: FieldPersonRole;
}

/** Lo mínimo que `/fields-tree` trae de cada persona del campo (sin contacto). */
export interface TreePerson {
  link_id: number;
  person_id: number;
  kind: PersonKind;
  role: FieldPersonRole;
  label: string;
}

/** Form → body para el servidor: lo vacío se manda como null (se borra) y lo que sobra de cada tipo no viaja. */
export function formToBody(f: PersonForm): Record<string, unknown> {
  const nz = (s: string) => (s.trim() === '' ? null : s.trim());
  return {
    kind: f.kind,
    firstName: nz(f.firstName),
    lastName: nz(f.lastName),
    businessName: f.kind === 'sociedad' ? nz(f.businessName) : null,
    taxId: nz(f.taxId),
    phone: nz(f.phone),
    email: nz(f.email),
    notes: nz(f.notes),
  };
}

export function personToForm(p: PersonDto): PersonForm {
  return {
    kind: p.kind,
    firstName: p.firstName ?? '',
    lastName: p.lastName ?? '',
    businessName: p.businessName ?? '',
    taxId: p.taxId ?? '',
    phone: p.phoneLabel ?? p.phone ?? '',
    email: p.email ?? '',
    notes: p.notes ?? '',
  };
}

export const listPeople = (q = '') =>
  apiRequest<{ people: PersonWithFields[] }>(`/people${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`).then(r => r.people);

export interface SimilarProducer { id: number; label: string }

/** Si el alta rebotó porque ya hay alguien parecido (409 `PERSON_SIMILAR`), los candidatos; si no, null. */
export function similarCandidates(err: unknown): SimilarProducer[] | null {
  const e = err as { code?: string; data?: { candidates?: SimilarProducer[] } } | null;
  return e?.code === 'PERSON_SIMILAR' && e.data?.candidates?.length ? e.data.candidates : null;
}

export const createPerson = (f: PersonForm, opts: { allowSimilar?: boolean } = {}) =>
  apiRequest<{ person: PersonDto }>('/people', { method: 'POST', body: { ...formToBody(f), allow_similar: opts.allowSimilar === true } }).then(r => r.person);

export const updatePerson = (id: number, f: PersonForm) =>
  apiRequest<{ person: PersonDto }>(`/people/${id}`, { method: 'PATCH', body: formToBody(f) }).then(r => r.person);

export const deletePerson = (id: number) =>
  apiRequest<{ deleted: boolean; fields: number }>(`/people/${id}`, { method: 'DELETE' });

export const listFieldPeople = (fieldId: number) =>
  apiRequest<{ people: FieldPersonDto[] }>(`/fields/${fieldId}/people`).then(r => r.people);

// Por ahora la única figura es el productor agropecuario: el rol no se elige ni viaja (el servidor asigna 'productor').
export const assignPerson = (fieldId: number, target: { personId: number } | { form: PersonForm }, opts: { allowSimilar?: boolean } = {}) =>
  apiRequest<{ linkId: number; person: PersonDto }>(`/fields/${fieldId}/people`, {
    method: 'POST',
    body: 'personId' in target ? { person_id: target.personId } : { person: formToBody(target.form), allow_similar: opts.allowSimilar === true },
  });

export const unlinkPerson = (fieldId: number, linkId: number) =>
  apiRequest<{ unlinked: boolean }>(`/fields/${fieldId}/people/${linkId}`, { method: 'DELETE' });

/**
 * Clave de orden de la agenda: apellido (y nombre) de una persona, razón social de una sociedad, sin
 * acentos ni mayúsculas ("Álvarez" va con la A). El selector de productores usa esto para listar.
 */
export function productorSortKey(p: Pick<PersonDto, 'kind' | 'firstName' | 'lastName' | 'businessName' | 'label'>): string {
  const raw = p.kind === 'sociedad'
    ? (p.businessName ?? p.label)
    : [p.lastName, p.firstName].filter(Boolean).join(' ') || p.label;
  return raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

/** Los productores de la agenda PROPIA, ordenados por apellido / razón social, sin los que el campo ya tiene. */
export function selectableProductors(agenda: PersonWithFields[], assignedPersonIds: number[]): PersonWithFields[] {
  const taken = new Set(assignedPersonIds);
  return agenda
    .filter(p => p.canEdit && !taken.has(p.id))
    .sort((a, b) => productorSortKey(a).localeCompare(productorSortKey(b), 'es'));
}

/** Mensajes de error en español para lo que puede fallar al cambiar el productor de un campo. */
export function productorErrorMessage(err: unknown): string {
  const status = (err as { status?: number } | null)?.status;
  const message = err instanceof Error ? err.message : '';
  if (status === 403) return 'Solo quien compartió el campo puede cambiar su productor.';
  if (status === 404) return 'Ese campo o ese productor ya no existe. Actualizá la pantalla.';
  if (status === 409) return message || 'Ese productor ya figura en el campo.';
  if (status === 400) return message || 'Revisá los datos del productor.';
  return 'No pude guardar el cambio. Probá de nuevo.';
}
