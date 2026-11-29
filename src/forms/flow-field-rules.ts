// Validación DENTRO del WhatsApp Flow (nov 2026).
//
// Los Flows son endpointless: el servidor recién ve los datos cuando el usuario
// ya cerró el formulario, así que un "rinde total 13" se rechazaba con un
// mensaje suelto en el chat. Lo que Flows sí valida en el teléfono es `pattern`
// (regex, Flow JSON ≥ 6.2, exige `helper-text`) y `max-chars`.
//
// Este módulo traduce los techos de un FormField (`min` / `max` / `integer` /
// `maxLength` — la MISMA fuente que usa `validateScalar` en el servidor) a esas
// propiedades. Regla nueva de validación de un campo = en FormField; acá solo
// se traduce. Las reglas ENTRE campos (crossCheck) no se pueden expresar en un
// Flow sin endpoint: las sigue validando el servidor, que reabre el formulario
// con lo cargado (flow-reoffer.ts).
import type { FormField } from './form-definitions.js';

/** Límites de Meta para estos textos. */
export const FLOW_RULE_LIMITS = { helperText: 80 } as const;

const D = '[0-9]';

function fillNines(n: number, k: number): number {
  return Number(String(n).slice(0, -k) + '9'.repeat(k));
}
function fillZeros(n: number, k: number): number {
  return n - (n % 10 ** k);
}

/** Regex de UN tramo cuyos extremos tienen la misma cantidad de dígitos. */
function tramo(start: number, stop: number): string {
  const a = String(start);
  const b = String(stop);
  let out = '';
  let free = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) out += a[i];
    else if (a[i] !== '0' || b[i] !== '9') out += `[${a[i]}-${b[i]}]`;
    else free++;
  }
  return out + (free > 0 ? (free === 1 ? D : `${D}{${free}}`) : '');
}

/**
 * Regex (sin anclas) que acepta exactamente los enteros de `lo` a `hi`
 * (0 ≤ lo ≤ hi), sin ceros a la izquierda. Algoritmo clásico de partir el
 * rango en tramos "…000 a …999".
 */
export function intRangePattern(lo: number, hi: number): string {
  const stops = new Set<number>([hi]);
  for (let k = 1, stop = fillNines(lo, k); lo <= stop && stop < hi; k++, stop = fillNines(lo, k)) stops.add(stop);
  for (let k = 1, stop = fillZeros(hi + 1, k) - 1; lo < stop && stop <= hi; k++, stop = fillZeros(hi + 1, k) - 1) stops.add(stop);
  const parts: string[] = [];
  let start = lo;
  for (const stop of [...stops].sort((x, y) => x - y)) {
    parts.push(tramo(start, stop));
    start = stop + 1;
  }
  return parts.join('|');
}

/**
 * Regex completo de un campo numérico. Acepta lo mismo que `parseNumberAR`
 * entiende: entero dentro del rango, decimales con coma o punto (si el campo
 * no es entero) y miles con punto ("130.000"); este último formato no se
 * acota acá — lo valida el servidor — porque su valor depende de los grupos.
 */
export function numberPattern(f: Pick<FormField, 'min' | 'max' | 'integer' | 'required'>): string | null {
  if (f.min === undefined && f.max === undefined) return null;
  const hi = Math.floor(f.max ?? 999_999_999_999);
  const min = f.min ?? 0;
  const lo = Math.max(0, Math.ceil(min));
  if (hi < lo) return null;
  const dec = f.integer ? '' : `([.,]${D}{1,3})?`;
  const alts: string[] = [];
  // 0 < min < 1 ("0,5 ha"): el cero pelado no vale, "0,5" sí.
  if (min > 0 && min < 1) {
    alts.push(`(${intRangePattern(Math.max(lo, 1), hi)})${dec}`, `0[.,]${D}{1,3}`);
  } else {
    alts.push(`(${intRangePattern(lo, hi)})${dec}`);
  }
  alts.push(`${D}{1,3}(\\.${D}{3})+${f.integer ? '' : `(,${D}{1,3})?`}`);
  const body = `(${alts.join('|')})`;
  // Un opcional vacío tiene que pasar.
  return `^${body}${f.required ? '' : '?'}$`;
}

const ar = (v: number): string => v.toLocaleString('es-AR', { maximumFractionDigits: 3 });

/** Texto bajo el campo: la regla, y cómo se escribe el dato si entra. */
export function helperText(f: FormField): string | null {
  const fits = (s: string): boolean => s.length <= FLOW_RULE_LIMITS.helperText;
  if (f.type === 'number' && (f.min !== undefined || f.max !== undefined)) {
    // Un máximo enorme (plata, kilos totales) no le dice nada a quien carga.
    const showMax = f.max !== undefined && f.max <= 1_000_000;
    const range = f.min !== undefined && f.min > 0 && showMax ? `Entre ${ar(f.min)} y ${ar(f.max!)}.`
      : showMax ? `Máximo ${ar(f.max!)}.`
        : f.min !== undefined && f.min >= 1 ? `Mínimo ${ar(f.min)}.`
          : f.integer ? 'Número entero, sin decimales.' : 'Un número mayor a cero.';
    const hint = f.rangeHint ?? f.help ?? '';
    const both = hint ? `${range} ${hint}` : range;
    return fits(both) ? both : range;
  }
  return f.help && fits(f.help) ? f.help : null;
}

/** Propiedades de validación que se suman al TextInput del Flow. */
export function flowFieldRules(f: FormField): Record<string, unknown> {
  const rules: Record<string, unknown> = {};
  const helper = helperText(f);
  if (f.type === 'number') {
    const pattern = numberPattern(f);
    if (pattern && helper) rules.pattern = pattern;
  }
  if (f.type === 'text' && f.maxLength !== undefined) rules['max-chars'] = f.maxLength;
  if (helper) rules['helper-text'] = helper;
  return rules;
}
