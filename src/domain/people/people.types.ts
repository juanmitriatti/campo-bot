import type { FieldPersonRole } from './roles.js';

export type PersonKind = 'persona' | 'sociedad';

export interface PersonRow {
  id: number;
  user_id: number;
  kind: PersonKind;
  first_name: string | null;
  last_name: string | null;
  business_name: string | null;
  name_key: string;
  tax_id: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Lo que llega de afuera (panel, bot, formulario): todavía sin validar. */
export interface PersonInput {
  kind?: PersonKind | string | null;
  firstName?: unknown;
  lastName?: unknown;
  businessName?: unknown;
  taxId?: unknown;
  phone?: unknown;
  email?: unknown;
  notes?: unknown;
}

/** Ya validada y normalizada: lo único que escribe el repositorio. */
export interface NormalizedPerson {
  kind: PersonKind;
  firstName: string | null;
  lastName: string | null;
  businessName: string | null;
  nameKey: string;
  taxId: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
}

/** Una persona vinculada a un campo, con el rol. */
export interface FieldPersonLinkRow extends PersonRow {
  link_id: number;
  field_id: number;
  role: FieldPersonRole;
}

/** Una persona de la agenda con los campos (accesibles) donde está. */
export interface PersonWithFields extends PersonRow {
  fields: Array<{ link_id: number; field_id: number; field_name: string; role: FieldPersonRole }>;
}
