/**
 * person-format.ts — cómo se escribe y se muestra una persona.
 *
 * Formato de PRESENTACIÓN solamente. Para comparar o buscar nombres se usa
 * `entity-matcher.ts` (`personNameKey`, `personSearchTokens`): invariante 3.
 */
import type { PersonRow } from './people.types.js';

const LOWER_PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e', 'van', 'von', 'di', 'da', 'dos', 'das']);

/** Si el usuario lo escribió todo en minúsculas o todo en mayúsculas, lo pasa a "Nombre Propio". */
export function tidyPersonName(s: string): string {
  const t = String(s ?? '').trim().replace(/\s+/g, ' ');
  if (!t) return t;
  const allLower = t === t.toLowerCase();
  const allUpper = t === t.toUpperCase();
  if (!allLower && !allUpper) return t;
  return t
    .toLowerCase()
    .split(' ')
    .map((w, i) => (i > 0 && LOWER_PARTICLES.has(w) ? w : w.replace(/(^|[-'’])(\p{L})/gu, (_m, p: string, c: string) => p + c.toUpperCase())))
    .join(' ');
}

/** "Juan Pérez" / "La Esperanza SA". NUNCA datos de contacto: es lo que ve el bot y el modelo. */
export function personLabel(p: Pick<PersonRow, 'kind' | 'first_name' | 'last_name' | 'business_name'>): string {
  if (p.kind === 'sociedad') return p.business_name ?? '';
  return [p.first_name, p.last_name].filter(Boolean).join(' ');
}
