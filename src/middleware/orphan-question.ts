/**
 * Invariante 5 del lado del AGENTE: ninguna pregunta al usuario es texto suelto.
 *
 * El modelo a veces contesta un registro incompleto con una pregunta escrita
 * ("compré gasoil" → "¿Cuánto gastaste y en qué lote?") en vez de llamar la
 * tool. Esa pregunta no deja nada abierto: la respuesta siguiente depende de
 * que el modelo se acuerde, y se pierde si el usuario contesta otra cosa.
 *
 * Acá se decide, sin el modelo, qué hacer con ese turno:
 *   - `recoverRegistration`: el mensaje del usuario ES un registro reconocible
 *     (compra, venta, siembra, cosecha, labor, lluvia…) → se arma el intent
 *     incompleto y lo pregunta el handler de ese dominio (pending + formulario).
 *   - `isBareNumber`: un número pelado sin ninguna pregunta abierta no es un
 *     registro ("120" se cargaba como 120 mm de lluvia).
 *   - `isContextFreeFragment`: una o dos palabras sin verbo ("norte") → la
 *     respuesta del modelo se acompaña de botones para que haya por dónde seguir.
 *
 * Dominio nuevo que el modelo pregunta por texto = una entrada en `RECOVERERS`.
 */
import { normLex, registrationCommandOf, isFuturePlanOnly } from '../utils/lexicon.js';
import { detectarCategoria, detectarCategoriaIngreso, detectarProducto, extractAmount } from '../utils/parser.js';
import type { ParseResult } from '../types/index.js';

type Intent = ParseResult['intent'];

const BOUGHT_RE = /\b(?:compre|compramos|gaste|gastamos|pague|pagamos|abone|abonamos)\b/;
const SOLD_RE = /\b(?:vendi|vendimos|cobre|cobramos)\b/;
const LIVESTOCK_RE = /\b(?:vacas?|novillos?|novillitos?|terneros?|terneras?|vaquillonas?|toros?|hacienda|ganado|cabezas|animales)\b/;
const ASKS_RE = /\?/;
const QUERY_START_RE = /^\s*(?:¿|que|cuanto|cuanta|cuantos|cuantas|como|donde|cuando|cual|quien)\b/;

const known = (category: string | null | undefined): string => (category && category !== 'Otros' ? category : '');

const DEBT_RE = /\b(?:le|les|te|se)\s+deb(?:o|emos)\b|\bdeb(?:o|emos)\s+\d/;

function debtIntent(text: string, t: string): Intent | null {
  if (!DEBT_RE.test(t) || ASKS_RE.test(text) || QUERY_START_RE.test(t)) return null;
  const amount = extractAmount(text);
  if (!(Number(amount) > 0)) return null;
  const to = /\ba\s+(?:la\s+|el\s+|los\s+|las\s+|lo\s+de\s+)?([a-zñ][a-zñ\s]{2,40})$/.exec(t)?.[1]?.trim();
  return {
    type: 'expense',
    data: {
      type: 'expense', amount: Number(amount), category: known(detectarCategoria(text)),
      description: to ? `Deuda con ${to}` : 'Deuda', currency: /\b(?:dolares|usd|u\$s)\b/.test(t) ? 'USD' : 'ARS',
      paymentCue: 'credit', isPurchase: true,
    },
  } as unknown as Intent;
}

/** Cada entrada: ¿reconoce el mensaje? → el intent incompleto que su handler sabe preguntar. */
const RECOVERERS: Array<{ name: string; build(text: string, t: string): Intent | null }> = [
  {
    name: 'gasto',
    build(text, t) {
      if (!BOUGHT_RE.test(t) || LIVESTOCK_RE.test(t)) return null;
      const product = detectarProducto(text) || '';
      return {
        type: 'expense_partial',
        data: { type: 'expense', amount: 0, category: known(detectarCategoria(text)), description: product, currency: 'ARS' },
      } as unknown as Intent;
    },
  },
  {
    name: 'ingreso',
    build(text, t) {
      if (!SOLD_RE.test(t) || LIVESTOCK_RE.test(t)) return null;
      return {
        type: 'income_partial',
        data: { type: 'income', amount: 0, category: known(detectarCategoriaIngreso(text)), description: '', currency: 'ARS' },
      } as unknown as Intent;
    },
  },
  {
    // "el campo La Esperanza es de Juan Pérez" y el modelo contestó con una pregunta de texto: el handler
    // de personas (pending + botones) es el que sabe preguntar lo que falta (rol, apellido).
    name: 'persona del campo',
    build(text) {
      const m = /\bcampo\s+(.+?)\s+es\s+d(?:e|el)\s+(.+?)\s*$/i.exec(text);
      if (!m || !m[1].trim() || !m[2].trim()) return null;
      return ({ type: 'command', data: { command: 'set_field_person', fieldName: m[1].trim(), person: m[2].trim(), originalText: text } } as unknown as Intent);
    },
  },
  {
    name: 'actividad',
    build(text) {
      const command = registrationCommandOf(text);
      return command ? ({ type: 'command', data: { command, originalText: text } } as unknown as Intent) : null;
    },
  },
];

/**
 * El modelo preguntó por texto y el mensaje del usuario es un registro
 * reconocible: devuelve el intent para que pregunte el handler. null si no
 * corresponde (consulta, plan futuro, o nada reconocible).
 */
export function recoverRegistration(userText: string, agentReply: string): { intent: Intent; name: string } | null {
  const t = normLex(userText);
  // Una deuda dicha con su monto ("le debo 2 millones a la cooperativa") es una
  // compra a pagar: se registra aunque el modelo conteste sin preguntar.
  const debt = debtIntent(userText, t);
  if (debt) return { intent: debt, name: 'deuda' };
  if (!ASKS_RE.test(agentReply)) return null;
  if (ASKS_RE.test(userText) || QUERY_START_RE.test(t) || isFuturePlanOnly(userText)) return null;
  for (const r of RECOVERERS) {
    const intent = r.build(userText, t);
    if (intent) return { intent, name: r.name };
  }
  return null;
}

/** Un número y nada más ("120", "1.500", "80,5"). */
export function isBareNumber(text: string): boolean {
  // Una sola línea y hasta 9 cifras: una lista pegada de caravanas (15 dígitos
  // por línea) no es "un número suelto".
  return /^[ \t]*(?:\d{1,3}(?:\.\d{3}){1,2}|\d{1,9})(?:,\d+)?[ \t]*$/.test(text);
}

/** Una o dos palabras, sin número y sin verbo conjugado reconocible ("norte", "el bajo"). */
export function isContextFreeFragment(text: string): boolean {
  const words = normLex(text).trim().split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= 2 && !/\d/.test(text) && !BOUGHT_RE.test(words.join(' ')) && !SOLD_RE.test(words.join(' '))
    && registrationCommandOf(text) === null;
}
