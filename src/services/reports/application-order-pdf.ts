/**
 * PDF de una orden de aplicación. Se arma SIEMPRE desde la fila guardada
 * (`application_orders`): el del chat y el del panel son el mismo documento.
 * No es la receta agronómica oficial, y el PDF lo dice.
 */
import { ReportDoc } from './layout.js';
import { day, fileSafe, qty } from './format.js';
import { formatDateAR } from '../../utils/date.js';
import type { ApplicationOrderRow } from '../../domain/application-orders/application-order.service.js';

const cap = (s: string | null) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** Total del producto para la superficie de la orden, cuando la dosis es por hectárea. */
export function productTotal(dose: number | null, unit: string | null, hectares: number): string {
  if (dose == null || !unit || !unit.endsWith('/ha')) return '—';
  return `${qty(Math.round(dose * hectares * 100) / 100)} ${unit.slice(0, -3)}`;
}

export function orderFilename(order: ApplicationOrderRow): string {
  return `${fileSafe(`Orden de aplicacion ${order.order_number} - ${order.plot_name}`)}.pdf`;
}

export async function buildApplicationOrderPdf(order: ApplicationOrderRow): Promise<{ buffer: Buffer; filename: string }> {
  const generated = formatDateAR(order.created_at);
  const doc = await ReportDoc.create(
    `Orden de aplicación N.º ${order.order_number}`,
    `${order.field_name} · lote ${order.plot_name}`,
    null,
  );

  doc.kpis([
    { label: 'Lote', value: order.plot_name, hint: order.field_name, main: true },
    { label: 'Superficie a aplicar', value: `${qty(order.hectares)} ha` },
    { label: 'Cultivo', value: cap(order.crop) ?? '—' },
    { label: 'Fecha de aplicación', value: order.application_date ? day(order.application_date) : 'A coordinar' },
  ]);

  doc.section('Quiénes');
  doc.table(
    [{ label: 'Propietario / productor', w: 50 }, { label: 'Contratista / aplicador', w: 50 }],
    [[order.owner_name ?? '—', order.contractor]],
  );

  doc.section('Qué aplicar');
  doc.table(
    [
      { label: 'Producto', w: 44 }, { label: 'Dosis', w: 20, align: 'right' },
      { label: 'Superficie', w: 16, align: 'right' }, { label: 'Total a preparar', w: 20, align: 'right' },
    ],
    order.products.map(p => [
      p.product,
      p.dose != null ? `${qty(p.dose)} ${p.unit ?? ''}`.trim() : '—',
      `${qty(order.hectares)} ha`,
      productTotal(p.dose, p.unit, order.hectares),
    ]),
  );

  if (order.notes) {
    doc.section('Indicaciones');
    doc.text(order.notes);
  }

  doc.text(`Generado por ${order.generated_by} el ${generated}.`, { muted: true });
  doc.notice([
    'Esta orden es un pedido de trabajo para el aplicador. No reemplaza la receta agronómica que exige cada provincia',
    'ni el marbete del producto: las dosis y condiciones de uso las define y firma el profesional responsable.',
  ]);

  const { buffer } = await doc.finish(`Orden de aplicación N.º ${order.order_number} · ${order.field_name} / ${order.plot_name}`);
  return { buffer, filename: orderFilename(order) };
}
