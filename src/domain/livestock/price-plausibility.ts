/**
 * ¿El precio por cabeza es creíble?
 *
 * "no, eran 900" contestando "¿a cuánto fue la compra?" es un precio válido
 * de forma, pero $900 por vaca casi seguro es un error (faltó "mil", o era la
 * cantidad). No se bloquea: se pregunta antes de escribir plata, igual que un
 * rinde o una dosis improbables (botones [Sí, es correcto] / [Corregir]).
 *
 * El piso es configurable por moneda en /admin (grupo agronomy); 0 lo apaga.
 * Es un piso único y bajo a propósito: una tabla por categoría envejece con la
 * inflación y solo interesa atrapar el error de unidades, no opinar del precio.
 */
import { getSetting } from '../../services/settings.service.js';

export async function isSuspiciousHeadPrice(pricePerHead: number, currency: string): Promise<boolean> {
  if (!(pricePerHead > 0)) return false;
  const key = currency === 'USD' ? 'LIVESTOCK_MIN_HEAD_PRICE_USD' : 'LIVESTOCK_MIN_HEAD_PRICE_ARS';
  const floor = Number(await getSetting(key));
  return Number.isFinite(floor) && floor > 0 && pricePerHead < floor;
}
