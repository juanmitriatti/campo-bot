/**
 * Respuesta ÚNICA de un alta de hacienda, venga del chat o del formulario.
 *
 * Antes había dos armados: el handler escribía su texto (con la pregunta de
 * precio pegada) y el submit del formulario lo recortaba con una regex y le
 * agregaba la suya. Resultado: por formulario se perdían los botones del alta,
 * la pregunta decía "20 vaca", una compra de dos categorías salía como dos
 * altas sueltas y el precio se pedía "por cabeza" aunque en el formulario se
 * hubiera elegido "por kilo".
 *
 * Acá cada alta es un dato (`LivestockEntry`) y el texto, la pregunta de precio
 * y los botones salen de un solo lugar. Regla nueva de presentación = acá.
 */
import type { InteractiveButton } from '../../types/index.js';
import { headsLabel } from './livestock.types.js';
import { buildPostActionButtons } from './livestock-post-actions.js';

/** Cómo se informa el precio que falta. 'weight': el precio por kilo ya se dijo, faltan los kilos. */
export type PriceAsk = 'head' | 'kg' | 'total' | 'weight';

export interface LivestockEntry {
  /** "Vaca Angus": categoría con su raza, como se muestra. */
  label: string;
  category: string;
  count: number;
  groupTotal: number;
  created: boolean;
  /** "Norte (La Esperanza)". */
  place: string;
  isPurchase: boolean;
  financial: { amount: number; currency: string } | null;
  /** Falta el precio de esta compra: cómo preguntarlo. null = no se pregunta. */
  priceAsk: PriceAsk | null;
  movementId?: string;
  groupId?: string;
  plotId?: number | null;
  corralId?: number | null;
  /** Avisos propios del alta (capacidad del corral, sugerencia de feedlot). */
  notes: string[];
}

export const PRICE_SKIP_ID = 'lv_price_skip';

const money = (amount: number, currency: string) =>
  `${currency === 'USD' ? 'US$ ' : '$'}${amount.toLocaleString('es-AR')}`;

/** La pregunta de precio de UNA alta, con la unidad en la que se va a leer la respuesta. */
export function priceQuestion(e: Pick<LivestockEntry, 'count' | 'category' | 'priceAsk'>): string {
  const what = headsLabel(e.count, e.category);
  switch (e.priceAsk) {
    case 'weight':
      return `⚖️ ¿Cuántos kilos pesaron en total los ${what}? (el precio fue por kilo)`;
    case 'kg':
      return `💰 ¿A cuánto fue el *kilo vivo* en la compra de ${what}? (ej: "4000 el kilo")`;
    case 'total':
      return `💰 ¿Cuánto pagaste *en total* por la compra de ${what}?`;
    default:
      return `💰 ¿A cuánto fue la compra de ${what}? Decime el precio *por cabeza* (ej: "350 mil" o "1500 USD").`;
  }
}

/**
 * Botones de un alta. Con la pregunta de precio abierta, el primero es la
 * salida explícita «Sin precio» (WhatsApp admite 3: ocupa el lugar de «Pesar
 * grupo»). `single`: «Deshacer» solo cuando hay UNA alta que deshacer.
 */
export function entryButtons(e: LivestockEntry, opts: { asking: boolean; single: boolean }): InteractiveButton[] {
  const post = buildPostActionButtons('add', {
    groupId: e.groupId,
    movementId: opts.single ? e.movementId : undefined,
    plotId: e.plotId ?? null,
    corralId: e.corralId ?? null,
  });
  if (!opts.asking) return opts.single ? post : post.filter(b => b.id.startsWith('lv_post_stock_'));
  return [
    { id: PRICE_SKIP_ID, title: 'Sin precio' },
    ...post.filter(b => !b.id.startsWith('lv_post_weigh_')),
  ].slice(0, 3);
}

function single(e: LivestockEntry): string {
  return (
    `🐄 *Hacienda registrada*\n\n` +
    `  ${e.label}${e.created ? ' (nuevo grupo)' : ''}\n` +
    `  ➕ ${headsLabel(e.count, 'animal')}\n` +
    `  📊 Total del grupo: *${e.groupTotal}*\n` +
    `  📍 ${e.place}` +
    (e.financial ? `\n  💸 Gasto registrado: ${money(e.financial.amount, e.financial.currency)} (Hacienda)` : '')
  );
}

function several(entries: LivestockEntry[]): string {
  const bought = entries.some(e => e.isPurchase || e.financial);
  const samePlace = entries.every(e => e.place === entries[0].place);
  const lines = entries.map((e) => {
    const paid = e.financial
      ? ` — ${money(e.financial.amount, e.financial.currency)} (${money(Math.round((e.financial.amount / e.count) * 100) / 100, e.financial.currency)} por cabeza)`
      : e.priceAsk ? ' — precio pendiente' : '';
    return `• ${headsLabel(e.count, e.category)}${paid}${samePlace ? '' : ` · ${e.place}`}`;
  });
  const total = entries.reduce((n, e) => n + e.count, 0);
  const byCurrency = new Map<string, number>();
  for (const e of entries) if (e.financial) byCurrency.set(e.financial.currency, (byCurrency.get(e.financial.currency) ?? 0) + e.financial.amount);
  const pending = entries.filter(e => e.priceAsk).map(e => headsLabel(e.count, e.category));
  const spent = [...byCurrency].map(([cur, amount]) => money(amount, cur)).join(' + ');
  const moneyLine = spent
    ? `\n💸 Gasto registrado: ${spent}${pending.length ? ` — falta el precio de ${pending.join(' y ')}.` : ''}`
    : '';
  return (
    `🐄 *${bought ? 'Compra de hacienda registrada' : 'Hacienda registrada'}*\n\n` +
    `${lines.join('\n')}\n` +
    `*Total:* ${headsLabel(total, 'animal')}` +
    (samePlace ? `\n📍 ${entries[0].place}` : '') +
    moneyLine
  );
}

/**
 * Texto y botones de una o varias altas hechas en la misma operación. La
 * pregunta de precio (la de la primera que la necesite) va en el mismo
 * mensaje; las demás quedan en la cola del llamador.
 */
export function renderEntries(
  entries: LivestockEntry[],
  opts: { ask?: boolean } = {},
): { body: string; buttons: InteractiveButton[]; asking: LivestockEntry | null } {
  const asking = opts.ask === false ? null : entries.find(e => e.priceAsk) ?? null;
  const notes = entries.flatMap(e => e.notes).filter(Boolean);
  const body =
    (entries.length === 1 ? single(entries[0]) : several(entries)) +
    (asking ? `\n\n${priceQuestion(asking)}\n_Si todavía no lo sabés, tocá *Sin precio*: el alta ya quedó registrada._` : '') +
    (notes.length ? `\n\n${notes.join('\n\n')}` : '');
  const anchor = asking ?? entries[0];
  return { body, buttons: entryButtons(anchor, { asking: !!asking, single: entries.length === 1 }), asking };
}
