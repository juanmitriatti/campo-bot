/**
 * Resultado de campaña: ¿gané o perdí, y dónde? Los números son los del
 * Resumen del dashboard (`getOverview`): el PDF y la pantalla no pueden decir
 * cosas distintas.
 */
import { normalizeEntityName } from '../../utils/entity-matcher.js';
import type { CropMarginRow } from '../overview.service.js';
import { ReportDoc } from './layout.js';
import { ars, both, day, fileSafe, num, usd } from './format.js';
import { campaignName, pickCampaign, type ReportScope } from './scope.js';
import type { BuiltReport } from './types.js';

/** "Resultado de la soja": la plata que la campaña le atribuye a ese cultivo. */
async function buildCropReport(scope: ReportScope, season: number | null, asked: string): Promise<BuiltReport> {
  const crop = normalizeEntityName(asked);
  const mine = (d: { cropMarginsUSDEq: CropMarginRow[] }) =>
    d.cropMarginsUSDEq.filter(r => r.crop && normalizeEntityName(r.crop).startsWith(crop));
  const { range, data } = await pickCampaign(scope, season, d => mine(d).length > 0);
  const rows = mine(data);
  if (!rows.length) {
    return { ok: false, message: `No tengo ${asked} en la campaña ${campaignName(range)} de ${scope.label}.` };
  }
  const sum = (f: (r: CropMarginRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  const income = sum(r => r.income);
  const expense = sum(r => r.expense);
  const hectares = sum(r => r.hectares);
  const result = income - expense;
  const perHa = hectares > 0 ? result / hectares : null;

  const doc = await ReportDoc.create(
    `Resultado de campaña ${campaignName(range)} · ${asked}`,
    `${scope.label}${hectares ? ` · ${num(hectares)} ha` : ''} · ${day(range.from)} al ${day(range.to)}`,
    scope.owner,
  );
  doc.kpis([
    { label: `${result < 0 ? 'Pérdida' : 'Margen'}, todo en dólares`, value: usd(result), hint: perHa != null ? `${usd(perHa)} por hectárea` : undefined, main: true },
    { label: 'Ingresos', value: usd(income) },
    { label: 'Gastos', value: usd(expense) },
  ]);
  doc.section('Por cultivo (en dólares)');
  doc.table(
    [
      { label: 'Cultivo', w: 28 }, { label: 'ha', w: 12, align: 'right' }, { label: 'Ingresos', w: 15, align: 'right' },
      { label: 'Gastos', w: 15, align: 'right' }, { label: 'Margen', w: 15, align: 'right' }, { label: 'Por ha', w: 15, align: 'right' },
    ],
    rows.map(r => [r.crop!, r.hectares ? num(r.hectares) : '—', num(r.income), num(r.expense), num(r.result), r.hectares ? num(r.result / r.hectares) : '—']),
  );
  const { buffer, pages } = await doc.finish(`Pesos pasados a ${data.moneyUSDEq.source} del día de cada operación.`);
  return {
    ok: true,
    buffer,
    pages,
    filename: fileSafe(`Campaña ${campaignName(range).replace('/', '-')} ${asked} ${scope.label}`) + '.pdf',
    summary: `🌱 Campaña ${campaignName(range)} · ${asked}\n${result < 0 ? 'Pérdida' : 'Margen'}: *${usd(result)}*${perHa != null ? ` (${usd(perHa)}/ha)` : ''}`,
  };
}

export async function buildCampaignReport(
  scope: ReportScope,
  season: number | null,
  only: { plotId?: number | null; crop?: string | null } = {},
): Promise<BuiltReport> {
  const crop = only.crop ? normalizeEntityName(only.crop) : null;
  const filtered = only.plotId != null || crop != null;
  if (crop != null && only.plotId == null) return buildCropReport(scope, season, only.crop!);
  const { range, data, skippedCurrent } = await pickCampaign(
    scope, season,
    only.plotId != null ? d => d.plots.some(p => p.id === only.plotId && (p.crop || p.spendUSDEq || p.incomeUSDEq)) : undefined,
  );
  const plots = data.plots
    .filter(p => p.crop || p.harvestKg != null || p.spendUSDEq || p.incomeUSDEq)
    .filter(p => only.plotId == null || p.id === only.plotId);
  const total = (f: (p: (typeof plots)[number]) => number) => plots.reduce((s, p) => s + f(p), 0);
  // Acotado a un lote o cultivo, los totales son los de esas filas.
  const m = filtered
    ? {
        ARS: { ...data.money.ARS, income: total(p => p.incomeARS), expense: total(p => p.spendARS) },
        USD: { ...data.money.USD, income: total(p => p.incomeUSD), expense: total(p => p.spendUSD) },
      }
    : data.money;
  const eq = filtered
    ? { ...data.moneyUSDEq, income: total(p => p.incomeUSDEq), expense: total(p => p.spendUSDEq), result: total(p => p.incomeUSDEq - p.spendUSDEq) }
    : data.moneyUSDEq;
  const what = only.plotId != null && plots[0] ? `lote ${plots[0].name}` : '';
  const movements = m.ARS.incomeCount + m.USD.incomeCount + m.ARS.expenseCount + m.USD.expenseCount;
  if (!plots.length && (filtered || !movements)) {
    const target = filtered ? `ese lote en ${scope.label}` : scope.label;
    return { ok: false, message: `No tengo cultivos, gastos ni ingresos de la campaña ${campaignName(range)} de ${target}.` };
  }

  const hectares = plots.reduce((s, p) => s + (p.areaHectares ?? 0), 0);
  const perHa = hectares > 0 ? eq.result / hectares : null;
  const manyFields = scope.fieldNames.length > 1;

  const doc = await ReportDoc.create(
    `Resultado de campaña ${campaignName(range)}`,
    `${scope.label}${what ? ` · ${what}` : ''}${hectares ? ` · ${num(hectares)} ha` : ''} · ${day(range.from)} al ${day(range.to)}`,
    scope.owner,
  );

  doc.kpis([
    { label: `${eq.result < 0 ? 'Pérdida' : 'Margen'}, todo en dólares`, value: usd(eq.result), hint: perHa != null ? `${usd(perHa)} por hectárea` : undefined, main: true },
    { label: 'Ingresos', value: usd(eq.income), hint: both(m.ARS.income, m.USD.income) },
    { label: 'Gastos', value: usd(eq.expense), hint: both(m.ARS.expense, m.USD.expense) },
  ]);

  if (plots.length) {
    doc.section('Lote por lote (en dólares)');
    const rows = plots.map(p => {
      const result = p.incomeUSDEq - p.spendUSDEq;
      return [
        manyFields ? `${p.name} (${p.fieldName})` : p.name,
        p.crop ?? '—',
        p.areaHectares ? num(p.areaHectares) : '—',
        p.yieldKgPerHa != null ? num(p.yieldKgPerHa) : '—',
        num(p.incomeUSDEq),
        num(p.spendUSDEq),
        num(result),
        p.areaHectares ? num(result / p.areaHectares) : '—',
      ];
    });
    // Lo que no es de ningún lote (estructura, hacienda, ventas sin lote): así
    // la tabla cierra contra el total de arriba.
    const restIncome = eq.income - plots.reduce((s, p) => s + p.incomeUSDEq, 0);
    const restSpend = eq.expense - plots.reduce((s, p) => s + p.spendUSDEq, 0);
    if (!filtered && (Math.abs(restIncome) >= 1 || Math.abs(restSpend) >= 1)) {
      rows.push(['Sin lote', 'Estructura y otros', '—', '—', num(restIncome), num(restSpend), num(restIncome - restSpend), '—']);
    }
    doc.table(
      [
        { label: 'Lote', w: 17 }, { label: 'Cultivo', w: 17 }, { label: 'ha', w: 7, align: 'right' },
        { label: 'Rinde kg/ha', w: 12, align: 'right' }, { label: 'Ingresos', w: 12, align: 'right' },
        { label: 'Gastos', w: 12, align: 'right' }, { label: 'Margen', w: 12, align: 'right' }, { label: 'Por ha', w: 9, align: 'right' },
      ],
      rows,
      { total: ['Total', '', hectares ? num(hectares) : '—', '—', num(eq.income), num(eq.expense), num(eq.result), perHa != null ? num(perHa) : '—'] },
    );
  }

  // Categorías y ventas son del campo entero: acotado, no se muestran.
  const categories = filtered ? [] : data.categoriesUSDEq;
  if (categories.length) {
    const total = categories.reduce((s, c) => s + c.total, 0);
    const top = categories.slice(0, 7);
    const rest = categories.slice(7).reduce((s, c) => s + c.total, 0);
    if (rest > 0) top.push({ category: 'Resto', total: rest });
    doc.section('En qué se gastó (en dólares)');
    doc.bars(top.map(c => ({ label: c.category, value: c.total, text: `${num(c.total)} · ${Math.round((c.total / total) * 100)}%` })));
  }

  const sales = filtered ? [] : [
    ...data.incomeProducts.ARS.map(s => ({ ...s, money: ars })),
    ...data.incomeProducts.USD.map(s => ({ ...s, money: usd })),
  ];
  if (sales.length) {
    doc.section('Qué vendiste');
    doc.table(
      [{ label: 'Producto', w: 40 }, { label: 'Toneladas', w: 18, align: 'right' }, { label: 'Precio por tonelada', w: 22, align: 'right' }, { label: 'Total', w: 20, align: 'right' }],
      sales.map(s => [s.name, s.kg ? (s.kg / 1000).toLocaleString('es-AR', { maximumFractionDigits: 1 }) : '—', s.pricePerTn ? s.money(s.pricePerTn) : '—', s.money(s.total)]),
    );
  }

  const notices: string[] = [];
  if (skippedCurrent && season == null) notices.push('La campaña en curso todavía no tiene cosecha ni ventas: este es el resultado de la última que sí.');
  const unsold = plots.filter(p => p.harvestKg != null && !p.incomeUSDEq).map(p => p.name);
  if (unsold.length) notices.push(`Cosechado y sin ventas cargadas: ${unsold.join(', ')}. El margen puede mejorar cuando las cargues.`);
  if (eq.missing > 0) notices.push(`${eq.missing} movimiento(s) en pesos no tienen cotización de su fecha y no entran en los totales en dólares.`);
  // El resultado incluye la hacienda (igual que el Resumen): decirlo, porque una
  // compra grande de animales hace ver mal a un cultivo que anduvo bien.
  const cattle = categories.find(c => c.category.toLocaleLowerCase('es-AR') === 'hacienda');
  if (cattle) notices.push(`Los gastos incluyen ${usd(cattle.total)} de compra de hacienda.`);
  const noArea = plots.filter(p => !p.areaHectares).map(p => p.name);
  if (noArea.length) notices.push(`Sin superficie cargada: ${noArea.join(', ')}. No entran en el cálculo por hectárea.`);
  doc.notice(notices);

  const { buffer, pages } = await doc.finish(`Pesos pasados a ${eq.source} del día de cada operación.`);

  const best = plots
    .filter(p => p.areaHectares && p.incomeUSDEq > 0)
    .map(p => ({ p, perHa: (p.incomeUSDEq - p.spendUSDEq) / p.areaHectares! }))
    .sort((a, b) => b.perHa - a.perHa)[0];
  const lines = [
    `🌱 Campaña ${campaignName(range)} · ${scope.label}`,
    `${eq.result < 0 ? 'Pérdida' : 'Margen'}: *${usd(eq.result)}*${perHa != null ? ` (${usd(perHa)}/ha)` : ''}`,
  ];
  if (best && plots.length > 1) lines.push(`El mejor lote: *${best.p.name}* (${best.p.crop ?? 'sin cultivo'}, ${usd(best.perHa)}/ha).`);
  if (skippedCurrent && season == null) lines.push('_La campaña en curso todavía no tiene ventas ni cosecha: te mando la última._');

  return {
    ok: true,
    buffer,
    pages,
    filename: fileSafe(`Campaña ${campaignName(range).replace('/', '-')} ${scope.label}`) + '.pdf',
    summary: lines.join('\n'),
  };
}
