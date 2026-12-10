/** El menú de reportes del chat: qué trae cada PDF y las consultas rápidas sin PDF. */
import type { HandlerResponse } from '../../types/index.js';
import { REPORTS, reportsIntroText, type ReportInfo } from './catalog.js';
import { FeatureGate } from '../../domain/billing/feature-gate.js';
import { asUserId, type UserId } from '../../types/index.js';

const featureGate = new FeatureGate();

/** Los PDF que el plan del usuario incluye. */
export async function availableReports(userId: UserId): Promise<ReportInfo[]> {
  const allowed = await Promise.all(REPORTS.map(r => featureGate.hasFeature(asUserId(userId as number), r.feature)));
  return REPORTS.filter((_, i) => allowed[i]);
}

export async function reportsMenu(userId: UserId): Promise<HandlerResponse> {
  const reports = await availableReports(userId);
  return {
    messages: [],
    interactive: {
      type: 'list',
      body: reportsIntroText(reports),
      buttonText: 'Elegir reporte',
      sections: [
        ...(reports.length ? [{ title: 'En PDF', rows: reports.map(r => ({ id: r.buttonId, title: r.title, description: r.summary })) }] : []),
        {
          title: 'Rápidos, en el chat',
          rows: [
            { id: 'cmd_resumen_mensual', title: 'Resultado del mes', description: 'Ingresos menos gastos del mes' },
            { id: 'cmd_reporte_semanal', title: 'Resumen semanal', description: 'Movimientos de la semana' },
            { id: 'cmd_reporte_lluvia', title: 'Lluvias', description: 'Acumulados por campo y período' },
            { id: 'cmd_historial_lote', title: 'Historial de lote', description: 'Lo que se hizo en un lote' },
            { id: 'cmd_exportar_csv', title: 'Planilla (CSV)', description: 'Tus datos para abrir en Excel' },
          ],
        },
      ],
    },
  };
}
