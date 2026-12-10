/**
 * Qué reportes en PDF existen y qué trae cada uno. Fuente ÚNICA: el menú del
 * chat, la ayuda, los botones y la pestaña Reportes del dashboard salen de acá,
 * para que lo que se promete sea lo mismo en todos lados.
 *
 * Reporte nuevo = una entrada acá + su generador en `index.ts`.
 */
export type ReportKind = 'campaign' | 'money' | 'notebook';

export interface ReportInfo {
  kind: ReportKind;
  /** ≤20 caracteres: es también el título del botón de WhatsApp. */
  title: string;
  /** ≤72 caracteres: descripción de la fila de lista de WhatsApp. */
  summary: string;
  /** Lo que se va a encontrar adentro. */
  includes: string[];
  /** A quién le suele servir. */
  usefulFor: string;
  /** Cómo pedirlo por chat. */
  example: string;
  buttonId: string;
  /** Feature del plan que lo habilita. */
  feature: 'agronomy' | 'expenses';
}

export const REPORTS: readonly ReportInfo[] = [
  {
    kind: 'campaign',
    title: 'Resultado campaña',
    summary: 'Cuánto ganaste o perdiste, lote por lote y en qué se gastó',
    includes: [
      'Margen total y por hectárea, en dólares',
      'Cada lote: cultivo, rinde, ingresos, gastos y margen',
      'En qué se fue la plata',
    ],
    usefulFor: 'Para decidir qué sembrar y dónde',
    example: 'mandame el resultado de la campaña',
    buttonId: 'cmd_pdf_campania',
    feature: 'agronomy',
  },
  {
    kind: 'money',
    title: 'Gastos e ingresos',
    summary: 'Todo lo que entró y salió, por categoría, en pesos y dólares',
    includes: [
      'Totales del período en pesos y en dólares',
      'Resumen por categoría',
      'Cada movimiento con fecha, detalle y lote',
    ],
    usefulFor: 'Para el contador',
    example: 'pasame los gastos de noviembre en pdf',
    buttonId: 'cmd_pdf_gastos',
    feature: 'expenses',
  },
  {
    kind: 'notebook',
    title: 'Cuaderno de campo',
    summary: 'Qué se hizo en cada lote: labores, dosis y observaciones. Sin plata',
    includes: [
      'Siembras, aplicaciones, labores y cosechas por lote',
      'Productos y dosis',
      'Observaciones, monitoreos y lluvia',
    ],
    usefulFor: 'Para el agrónomo',
    example: 'mandame el cuaderno de campo',
    buttonId: 'cmd_pdf_cuaderno',
    feature: 'agronomy',
  },
];

export function reportInfo(kind: ReportKind): ReportInfo {
  return REPORTS.find(r => r.kind === kind)!;
}

/** El mensaje que presenta los tres: se lee sin abrir ninguna lista. */
export function reportsIntroText(available: readonly ReportInfo[] = REPORTS): string {
  const blocks = available.map(r => `*${r.title}*\n${r.summary}. ${r.usefulFor}.`);
  return `📊 *Reportes en PDF*\n\n${blocks.join('\n\n')}`;
}
