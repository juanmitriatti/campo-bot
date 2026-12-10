/** Números y fechas como se leen en los PDFs. */
const int = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 });
const dec = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 3 });

/** `|| 0`: -0,3 redondea a "-0", que no existe. */
export const num = (n: number) => int.format(Math.round(n) || 0);
/** Con decimales: una dosis de 0,25 lt/ha NUNCA se redondea a 0. */
export const qty = (n: number) => dec.format(n);
export const ars = (n: number) => `${Math.round(n) < 0 ? '−' : ''}$${int.format(Math.abs(Math.round(n)))}`;
export const usd = (n: number) => `${Math.round(n) < 0 ? '−' : ''}USD ${int.format(Math.abs(Math.round(n)))}`;

/** "$1.200 + USD 300"; sin movimientos, "$0". */
export function both(pesos: number, dollars: number): string {
  const parts: string[] = [];
  if (Math.round(pesos) !== 0) parts.push(ars(pesos));
  if (Math.round(dollars) !== 0) parts.push(usd(dollars));
  return parts.join(' + ').replace('+ −', '− ') || '$0';
}

/** 'YYYY-MM-DD' → 'DD/MM/YYYY' sin pasar por Date (no corre un día por zona horaria). */
export function day(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

export function fileSafe(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim();
}
