/**
 * Comandos de las órdenes de aplicación:
 *   - `create_application_order`: lo arma el formulario (nunca el modelo); guarda
 *     la orden y devuelve el PDF adjunto.
 *   - `list_application_orders`: las últimas, con un botón por orden para pedir
 *     el PDF de nuevo.
 *   - `application_order_pdf`: el PDF de una orden ya guardada.
 * Generar una orden NO registra ninguna labor (plan ≠ registro, invariante 12).
 */
import { applicationOrderService, ApplicationOrderError, type ApplicationOrderRow, type OrderProduct } from './application-order.service.js';
import { buildApplicationOrderPdf } from '../../services/reports/application-order-pdf.js';
import { formatDateAR } from '../../utils/date.js';
import { dismissButton } from '../../middleware/dismiss-button.js';
import type { HandlerResponse, ParsedCommand, UserId } from '../../types/index.js';

/** Botones "¿ya se aplicó?": `apporder_reg_<s|f>_<id>` registra la labor desde la orden. */
export const ORDER_LABOR_BUTTON_RE = /^apporder_reg_(s|f)_(\d+)$/;

/** La pregunta que acompaña a una orden recién generada. */
function askIfApplied(order: ApplicationOrderRow): HandlerResponse['interactive'] {
  return {
    type: 'buttons',
    body: '¿La aplicación ya se hizo? Si querés, la registro como labor en el lote con estos productos y dosis.',
    buttons: [
      { id: `apporder_reg_s_${order.id}`, title: 'Fue fumigación' },
      { id: `apporder_reg_f_${order.id}`, title: 'Fue fertilización' },
      dismissButton('Todavía no', '👍 Queda como pedido. Cuando se haga, contámelo y la registro.'),
    ],
  };
}

export const APPLICATION_ORDER_COMMANDS = new Set(['create_application_order', 'list_application_orders', 'application_order_pdf']);

const doseLabel = (p: OrderProduct) => (p.dose != null ? ` — ${p.dose.toLocaleString('es-AR')} ${p.unit ?? ''}`.trimEnd() : '');

function summary(o: ApplicationOrderRow): string {
  return [
    `📄 *Orden de aplicación N.º ${o.order_number}*`,
    `📍 lote ${o.plot_name} (${o.field_name}) · ${o.hectares.toLocaleString('es-AR')} ha`,
    ...o.products.map(p => `🧴 ${p.product}${doseLabel(p)}`),
    `👷 Contratista: ${o.contractor}`,
    o.owner_name ? `👤 Propietario: ${o.owner_name}` : null,
    o.application_date ? `📅 Aplicación: ${formatDateAR(o.application_date)}` : null,
  ].filter(Boolean).join('\n');
}

export class ApplicationOrderHandler {
  async handleCommand(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const c = cmd as Record<string, unknown>;
    switch (cmd.command) {
      case 'create_application_order': {
        try {
          const order = await applicationOrderService.create(Number(userId), {
            plotId: Number(c.plotId),
            hectares: typeof c.hectares === 'number' ? c.hectares : null,
            contractor: String(c.contractor ?? ''),
            ownerName: (c.ownerName as string | null) ?? null,
            products: (c.products as OrderProduct[]) ?? [],
            applicationDate: (c.applicationDate as string | null) ?? null,
            notes: (c.notes as string | null) ?? null,
          });
          const reply = await this.withPdf(order, [
            summary(order),
            '_Te mando el PDF para pasarle al contratista. Queda guardada: la ves en el panel, en *Órdenes de aplicación*._',
          ].join('\n\n'));
          // La orden es un pedido: la labor se registra solo si el usuario lo pide.
          return { ...reply, interactive: askIfApplied(order) };
        } catch (err) {
          if (err instanceof ApplicationOrderError) return { messages: [`❌ ${err.message}`], saveFailed: true } as HandlerResponse;
          throw err;
        }
      }

      case 'application_order_pdf': {
        const id = Number(c.orderId);
        const order = Number.isInteger(id) ? await applicationOrderService.getForUser(Number(userId), id) : null;
        if (!order) return { messages: ['No encontré esa orden de aplicación. Escribí *mis órdenes de aplicación* para ver las que tenés.'] };
        return this.withPdf(order, summary(order));
      }

      case 'list_application_orders': {
        const { orders, total } = await applicationOrderService.list(Number(userId), { limit: 8 });
        if (orders.length === 0) {
          return { messages: ['Todavía no generaste ninguna orden de aplicación. Escribí *orden de aplicación* y te abro el formulario.'] };
        }
        const lines = orders.map(o =>
          `• *N.º ${o.order_number}* · ${formatDateAR(o.created_at)} · ${o.plot_name} (${o.field_name}) · ${o.products.map(p => p.product).join(', ')}`);
        const body = [
          `📄 *Órdenes de aplicación* (${total})`, '', ...lines, '',
          total > orders.length ? `_Son las últimas ${orders.length}: el resto está en el panel._` : null,
          'Tocá una para recibir el PDF de nuevo.',
        ].filter(v => v !== null).join('\n');
        return {
          messages: [],
          interactive: {
            type: 'list', body, buttonText: 'Ver órdenes',
            sections: [{
              title: 'Órdenes',
              rows: orders.map(o => ({
                // El id viaja en el botón (no vence) y se valida contra el usuario al leer la orden.
                id: `apporder_pdf_${o.id}`,
                title: `N.º ${o.order_number} · ${o.plot_name}`.slice(0, 24),
                description: `${formatDateAR(o.created_at)} · ${o.products.map(p => p.product).join(', ')}`.slice(0, 72),
              })),
            }],
          },
        };
      }

      default:
        return { messages: ['No pude procesar ese pedido de órdenes de aplicación.'] };
    }
  }

  private async withPdf(order: ApplicationOrderRow, text: string): Promise<HandlerResponse> {
    const built = await buildApplicationOrderPdf(order);
    return {
      messages: [text],
      attachment: { buffer: built.buffer, filename: built.filename, mime: 'application/pdf', caption: `Orden de aplicación N.º ${order.order_number}` },
    };
  }
}
