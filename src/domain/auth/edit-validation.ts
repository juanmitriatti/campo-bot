/**
 * Validación de las ediciones del dashboard (auditoría oct 2026, DSH-8/9).
 *
 * Las rutas PATCH pasaban el body directo al UPDATE: "abc" o -5 como monto,
 * 31/02 como fecha o un id inexistente daban un 500 de Postgres, y otras cosas
 * se guardaban tal cual (moneda "EUR" que después se sumaba como pesos, nombre
 * vacío, peso -300). Acá cada campo se valida y un dato inválido es un 400 con
 * un mensaje que dice qué corregir.
 *
 * Cada helper devuelve el valor ya normalizado o lanza `EditValidationError`.
 */
import { looksLikePersonName, looksLikeBusinessName } from "../../utils/entity-matcher.js";
import { normalizePhone, isTelegramPlaceholder } from "../../utils/phone.js";
import { normalizeEmail, isValidEmail } from "./email-normalizer.js";

export class EditValidationError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'EditValidationError';
  }
}

const MAX_MONEY = 1e12;

/** Monto: número finito, > 0 (o ≥ 0 con `allowZero`, para una venta a fijar). */
export function validMoney(v: unknown, label = 'El monto', opts: { allowZero?: boolean } = {}): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new EditValidationError(`${label} tiene que ser un número.`);
  if (opts.allowZero ? n < 0 : n <= 0) throw new EditValidationError(`${label} tiene que ser mayor a cero.`);
  if (n >= MAX_MONEY) throw new EditValidationError(`${label} es demasiado grande.`);
  return n;
}

/** Moneda: solo pesos o dólares. Cualquier otra se sumaba como pesos. */
export function validCurrency(v: unknown): 'ARS' | 'USD' {
  const c = String(v ?? '').trim().toUpperCase();
  if (c === 'ARS' || c === 'USD') return c;
  throw new EditValidationError('La moneda tiene que ser ARS o USD.');
}

/** Fecha calendario real en formato AAAA-MM-DD (31/02 no existe). */
export function validDate(v: unknown, label = 'La fecha'): string {
  const s = String(v ?? '').trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new EditValidationError(`${label} no es válida (usá AAAA-MM-DD).`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new EditValidationError(`${label} no existe.`);
  }
  if (y < 1990 || y > 2100) throw new EditValidationError(`${label} está fuera de rango.`);
  return s;
}

/** Cantidad ≥ 0, o null para borrarla. */
export function validQuantityOrNull(v: unknown, label = 'La cantidad'): number | null {
  if (v === null || v === '') return null;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new EditValidationError(`${label} tiene que ser un número mayor o igual a cero.`);
  if (n >= MAX_MONEY) throw new EditValidationError(`${label} es demasiado grande.`);
  return n;
}

/** Texto obligatorio, recortado, con largo máximo. */
export function validName(v: unknown, label = 'El nombre', max = 120): string {
  const s = String(v ?? '').trim();
  if (!s) throw new EditValidationError(`${label} no puede quedar vacío.`);
  if (s.length > max) throw new EditValidationError(`${label} es demasiado largo (máximo ${max} caracteres).`);
  return s;
}

/** Id positivo, o null. */
export function validIdOrNull(v: unknown, label = 'El id'): number | null {
  if (v === null || v === '') return null;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) throw new EditValidationError(`${label} no es válido.`);
  return n;
}

// ---------------------------------------------------------------------------
// Personas del campo (dic 2026). Mismos criterios para el panel, el bot y los
// formularios: una sola validación.
// ---------------------------------------------------------------------------

/** Nombre o apellido de una persona: solo letras, espacios, apóstrofe, guion y punto. */
export function validPersonName(v: unknown, label: string, max = 60): string {
  const s = validName(v, label, max).replace(/\s+/g, ' ');
  if (!looksLikePersonName(s)) {
    throw new EditValidationError(`${label} tiene que tener solo letras (sin números ni símbolos).`);
  }
  return s;
}

/** Razón social: letras y números, hasta 120 caracteres; una medida ("300 ha") no es una razón social. */
export function validBusinessName(v: unknown, label = 'La razón social', max = 120): string {
  const s = validName(v, label, max).replace(/\s+/g, ' ');
  if (!looksLikeBusinessName(s)) {
    throw new EditValidationError(`${label} no parece un nombre de sociedad.`);
  }
  return s;
}

/** Dígito verificador del CUIT/CUIL (módulo 11). Con 10 no hay CUIT válido: el prefijo se corre a 23. */
export function isValidCuit(digits: string): boolean {
  if (!/^\d{11}$/.test(digits)) return false;
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(digits[i]), 0);
  let check = 11 - (sum % 11);
  if (check === 11) check = 0;
  return check < 10 && check === Number(digits[10]);
}

/**
 * DNI (7-8 dígitos) o CUIT/CUIL (11 con dígito verificador), solo dígitos.
 * Una sociedad solo admite CUIT. Vacío o null → null (es opcional).
 */
export function validTaxIdOrNull(v: unknown, kind: 'persona' | 'sociedad' = 'persona'): string | null {
  if (v === null || v === undefined) return null;
  const raw = String(v).trim();
  if (!raw) return null;
  if (/[^\d.\-\s]/.test(raw)) throw new EditValidationError('El DNI o CUIT tiene que tener solo números.');
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11) {
    if (!isValidCuit(digits)) throw new EditValidationError('El CUIT no es válido (revisá los 11 dígitos).');
    return digits;
  }
  if (kind === 'persona' && (digits.length === 7 || digits.length === 8)) return digits;
  throw new EditValidationError(kind === 'sociedad'
    ? 'El CUIT de una sociedad tiene 11 dígitos.'
    : 'El DNI tiene 7 u 8 dígitos y el CUIT/CUIL 11.');
}

/** Teléfono argentino canónico (549…), o null. */
export function validPhoneOrNull(v: unknown, label = 'El teléfono'): string | null {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const p = normalizePhone(String(v));
  if (!p || isTelegramPlaceholder(p)) throw new EditValidationError(`${label} no es un número válido (código de área + número).`);
  return p;
}

/** Email normalizado (minúsculas, sin espacios), o null. */
export function validEmailOrNull(v: unknown, label = 'El email'): string | null {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const e = normalizeEmail(v);
  if (e.length > 254 || !isValidEmail(e)) throw new EditValidationError(`${label} no es válido.`);
  return e;
}

/** Notas libres, hasta `max` caracteres, o null. */
export function validNotesOrNull(v: unknown, max = 500): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.length > max) throw new EditValidationError(`Las notas son demasiado largas (máximo ${max} caracteres).`);
  return s;
}

/** Rol de la persona en el campo. */
export function validFieldPersonRole(v: unknown): 'dueno' | 'apoderado' | 'productor' {
  const r = String(v ?? '').trim().toLowerCase();
  if (r === 'dueno' || r === 'apoderado' || r === 'productor') return r;
  throw new EditValidationError('El rol tiene que ser dueño, apoderado o productor.');
}
