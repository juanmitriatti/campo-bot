/**
 * roles.ts — los roles de una persona en un campo y cómo se llaman.
 *
 * MODO DE UN SOLO ROL (dic 2026, decisión de producto): por ahora la única figura visible es el
 * **productor agropecuario** (una persona o una sociedad que trabaja el campo). El modelo de datos
 * conserva los tres valores (`field_people.role`, migración 151) para poder reactivar dueño y apoderado
 * más adelante SIN migrar: con `SINGLE_ROLE_MODE = true` solo se escribe 'productor', y ni el bot ni el
 * panel muestran ni preguntan el rol. Para reactivarlos: poner `SINGLE_ROLE_MODE = false`, restituir `role`
 * en el schema de `set_field_person` y en el formulario `field_person`, y volver a mostrar el selector.
 *
 * Los SINÓNIMOS conversacionales ("propietario", "titular", "lo trabaja", "cliente"…) NO van acá:
 * viven en `utils/lexicon.ts` (`fieldPersonRoleCue`, invariante 4).
 */
export const FIELD_PERSON_ROLES = ['dueno', 'apoderado', 'productor'] as const;
export type FieldPersonRole = (typeof FIELD_PERSON_ROLES)[number];

/** true = solo existe el productor agropecuario. */
export const SINGLE_ROLE_MODE = true;
export const DEFAULT_ROLE: FieldPersonRole = 'productor';

export const ROLE_LABEL: Record<FieldPersonRole, string> = {
  dueno: 'Dueño',
  apoderado: 'Apoderado',
  productor: 'Productor',
};

/** Plural para las listas del bot: "Dueños", "Apoderados", "Productores". */
export const ROLE_PLURAL: Record<FieldPersonRole, string> = {
  dueno: 'Dueños',
  apoderado: 'Apoderados',
  productor: 'Productores',
};

/** Orden de aparición en una ficha: primero el dueño. */
export const ROLE_ORDER: Record<FieldPersonRole, number> = { dueno: 0, apoderado: 1, productor: 2 };

export function isFieldPersonRole(v: unknown): v is FieldPersonRole {
  return typeof v === 'string' && (FIELD_PERSON_ROLES as readonly string[]).includes(v);
}
