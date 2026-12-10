/** Gastos e ingresos de un período: resumen por categoría y cada movimiento. */
import { pool } from '../../config/db.js';
import { accessibleFieldsSql } from '../../domain/shared/accessible-fields.js';
import { getFxSource, usdEquivalentSql, FX_SOURCE_LABEL } from '../fx-rate.service.js';
import { ReportDoc, type Column } from './layout.js';
import { ars, both, day, fileSafe, num, usd } from './format.js';
import type { ReportScope } from './scope.js';
import type { BuiltReport, ReportPeriod } from './types.js';

interface Movement {
  kind: 'expense' | 'income';
  date: string;
  amount: number;
  currency: 'ARS' | 'USD';
  category: string;
  detail: string;
  plot: string | null;
  usdEq: number | null;
}

async function movements(scope: ReportScope, period: ReportPeriod, fxSource: string, plotId: number | null): Promise<Movement[]> {
  const side = (table: 'expenses' | 'incomes', kind: 'expense' | 'income') => {
    const dateCol = kind === 'expense' ? 'expense_date' : 'income_date';
    return `SELECT '${kind}' AS kind, t.${dateCol}::text AS date, t.amount::numeric AS amount,
              COALESCE(t.currency, 'ARS') AS currency,
              COALESCE(NULLIF(TRIM(t.category), ''), 'Sin categoría') AS category,
              COALESCE(NULLIF(TRIM(t.description), ''), NULLIF(TRIM(t.product), ''), t.category, '—') AS detail,
              p.name AS plot, t.id,
              ${usdEquivalentSql('t.amount', "COALESCE(t.currency, 'ARS')", `t.${dateCol}`, '$6')} AS usd_eq
         FROM ${table} t
         LEFT JOIN plots p ON p.id = t.plot_id
        WHERE (t.user_id = $1 OR COALESCE(t.field_id, p.field_id) IN (${accessibleFieldsSql(1)}))
          AND t.deleted_at IS NULL
          AND t.${dateCol} BETWEEN $2::date AND $3::date
          AND (COALESCE(t.field_id, p.field_id) = ANY($4::int[])
               OR ($5::boolean AND t.field_id IS NULL AND t.plot_id IS NULL))
          AND ($7::int IS NULL OR t.plot_id = $7)`;
  };
  const { rows } = await pool.query(
    `${side('expenses', 'expense')} UNION ALL ${side('incomes', 'income')} ORDER BY date, id`,
    [scope.userId, period.from, period.to, scope.fieldIds, scope.includeUnassigned, fxSource, plotId],
  );
  return rows.map(r => ({
    kind: r.kind,
    date: String(r.date),
    amount: Number(r.amount),
    currency: String(r.currency).toUpperCase() === 'USD' ? 'USD' : 'ARS',
    category: String(r.category),
    detail: String(r.detail),
    plot: r.plot ? String(r.plot) : null,
    usdEq: r.usd_eq == null ? null : Number(r.usd_eq),
  }));
}

const sum = (rows: Movement[], currency: 'ARS' | 'USD') =>
  rows.filter(r => r.currency === currency).reduce((s, r) => s + r.amount, 0);

/** "fertilizantes" y "Fertilizantes" son la misma categoría. */
function byCategory(rows: Movement[]): Array<{ name: string; ARS: number; USD: number; eq: number }> {
  const map = new Map<string, { name: string; ARS: number; USD: number; eq: number }>();
  for (const r of rows) {
    const key = r.category.toLocaleLowerCase('es-AR');
    const row = map.get(key) ?? { name: r.category.charAt(0).toLocaleUpperCase('es-AR') + r.category.slice(1), ARS: 0, USD: 0, eq: 0 };
    row[r.currency] += r.amount;
    row.eq += r.usdEq ?? 0;
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => b.eq - a.eq || b.ARS - a.ARS);
}

export async function buildMoneyReport(scope: ReportScope, period: ReportPeriod, plotId: number | null = null): Promise<BuiltReport> {
  const fxSource = await getFxSource();
  const rows = await movements(scope, period, fxSource, plotId);
  const lot = plotId != null ? (await pool.query(`SELECT name FROM plots WHERE id = $1 AND field_id = ANY($2::int[])`, [plotId, scope.fieldIds])).rows[0]?.name : null;
  const where = lot ? `Lote ${lot} · ${scope.label}` : scope.label;
  if (!rows.length) {
    return { ok: false, message: `No tengo gastos ni ingresos de ${period.label.toLocaleLowerCase('es-AR')} en ${where}.` };
  }
  const expenses = rows.filter(r => r.kind === 'expense');
  const incomes = rows.filter(r => r.kind === 'income');
  const exp = { ARS: sum(expenses, 'ARS'), USD: sum(expenses, 'USD') };
  const inc = { ARS: sum(incomes, 'ARS'), USD: sum(incomes, 'USD') };
  const eqSum = (list: Movement[]) => list.reduce((s, r) => s + (r.usdEq ?? 0), 0);
  const resultEq = eqSum(incomes) - eqSum(expenses);
  const missing = rows.filter(r => r.usdEq == null).length;

  const doc = await ReportDoc.create('Gastos e ingresos', `${period.label} · ${where} · ${day(period.from)} al ${day(period.to)}`, scope.owner);
  doc.kpis([
    { label: 'Resultado, todo en dólares', value: usd(resultEq), hint: both(inc.ARS - exp.ARS, inc.USD - exp.USD), main: true },
    { label: 'Ingresos', value: usd(eqSum(incomes)), hint: both(inc.ARS, inc.USD) },
    { label: 'Gastos', value: usd(eqSum(expenses)), hint: both(exp.ARS, exp.USD) },
  ]);

  const money = (n: number, f: (v: number) => string) => (n ? f(n) : '—');
  for (const [title, list, total] of [['Gastos por categoría', expenses, exp], ['Ingresos por categoría', incomes, inc]] as const) {
    if (!list.length) continue;
    doc.section(title);
    doc.table(
      [{ label: 'Categoría', w: 52 }, { label: 'Pesos', w: 24, align: 'right' }, { label: 'Dólares', w: 24, align: 'right' }],
      byCategory(list).map(c => [c.name, money(c.ARS, ars), money(c.USD, usd)]),
      { total: ['Total', money(total.ARS, ars), money(total.USD, usd)] },
    );
  }

  const columns: Column[] = [
    { label: 'Fecha', w: 12 }, { label: 'Detalle', w: 33 }, { label: 'Categoría', w: 17 }, { label: 'Lote', w: 12 },
    { label: 'Pesos', w: 15, align: 'right' }, { label: 'Dólares', w: 11, align: 'right' },
  ];
  doc.section(`Movimientos (${rows.length})`);
  doc.table(columns, rows.map(r => {
    const signed = `${r.kind === 'expense' ? '−' : '+'}${num(r.amount)}`;
    return [day(r.date), r.detail, r.category, r.plot ?? '—', r.currency === 'ARS' ? signed : '', r.currency === 'USD' ? signed : ''];
  }));
  if (missing) doc.notice([`${missing} movimiento(s) en pesos no tienen cotización de su fecha y no entran en los totales en dólares.`]);

  const { buffer, pages } = await doc.finish(`Pesos pasados a ${FX_SOURCE_LABEL[fxSource]} del día de cada operación.`);
  return {
    ok: true,
    buffer,
    pages,
    filename: fileSafe(`Gastos e ingresos ${period.label} ${where}`) + '.pdf',
    summary: [
      `💰 ${period.label} · ${where}`,
      `Ingresos: ${both(inc.ARS, inc.USD)}`,
      `Gastos: ${both(exp.ARS, exp.USD)}`,
    ].join('\n'),
  };
}
