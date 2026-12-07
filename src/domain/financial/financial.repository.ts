import { pinnedId } from '../../utils/record-pin.js';
import {
  saveExpense as _saveExpense,
  saveIncome as _saveIncome,
  getLastExpense as _getLastExpense,
  getLastIncome as _getLastIncome,
  deleteExpense as _deleteExpense,
  deleteIncome as _deleteIncome,
  updateExpenseAmount as _updateExpenseAmount,
  updateExpenseFields as _updateExpenseFields,
  updateIncomeFields as _updateIncomeFields,
  findExpenseByCriteria as _findExpenseByCriteria,
  findIncomeByCriteria as _findIncomeByCriteria,
  findExpenseByFilter as _findExpenseByFilter,
  getMonthlyReport as _getMonthlyReport,
  getMonthlyReportByPlot as _getMonthlyReportByPlot,
  getMonthlyReportForMonth as _getMonthlyReportForMonth,
  getWeeklyReport as _getWeeklyReport,
  getDateRangeReport as _getDateRangeReport,
  getMonthlyExpenses as _getMonthlyExpenses,
  getMonthlyIncomeReport as _getMonthlyIncomeReport,
  getMonthlyIncomeForMonth as _getMonthlyIncomeForMonth,
  getMonthlyResult as _getMonthlyResult,
  getMonthlyResultByCurrency as _getMonthlyResultByCurrency,
  getFieldResult as _getFieldResult,
  getFieldReport as _getFieldReport,
  setBudget as _setBudget,
  getBudget as _getBudget,
  getCategoryMonthlyTotal as _getCategoryMonthlyTotal,
  checkBudgetAlert as _checkBudgetAlert,
  saveUnparsedMessage as _saveUnparsedMessage,
} from '../../services/expenses.js';
import { PlotRepository } from '../plots/plot.repository.js';
import type {
  UserId,
  ParsedExpense,
  ParsedIncome,
  ExpenseRow,
  IncomeRow,
  FieldRow,
  PlotRow,
  CategoryTotal,
  MonthlyResult,
  FieldInfoData,
  PlotInfoData,
} from '../../types/index.js';

export class FinancialRepository {
  private plots: PlotRepository;

  constructor(plotRepo?: PlotRepository) {
    this.plots = plotRepo ?? new PlotRepository();
  }

  // --- Expenses ---

  async saveExpense(userId: UserId, data: ParsedExpense, fieldId: number | null = null, plotId: number | null = null): Promise<{ id: number }> {
    const result = await _saveExpense(userId, data, fieldId, plotId);
    return { id: result.id };
  }

  async getLastExpense(userId: UserId): Promise<ExpenseRow | null> {
    const row = await _getLastExpense(userId);
    if (!row) return null;
    row.amount = Number(row.amount);
    return row as ExpenseRow;
  }

  async deleteExpense(expenseId: number): Promise<void> {
    await _deleteExpense(expenseId);
  }

  async updateExpenseAmount(expenseId: number, newAmount: number): Promise<void> {
    await _updateExpenseAmount(expenseId, newAmount);
  }

  async findExpenseByFilter(userId: UserId, filter: string): Promise<ExpenseRow | null> {
    const row = await _findExpenseByFilter(userId, filter);
    if (!row) return null;
    row.amount = Number(row.amount);
    return row as ExpenseRow;
  }

  async findLastExpenseByCategory(userId: UserId, categoryFilter: string | null): Promise<(ExpenseRow & { field_name: string | null; plot_name: string | null }) | null> {
    const { pool } = await import('../../config/db.js');
    const params: any[] = [userId];
    let where = `e.user_id = $1 AND e.deleted_at IS NULL`;
    // Con un registro identificado (record-reference), "el último" es ESE.
    const pinnedExpense = pinnedId('expense');
    if (pinnedExpense) {
      params.push(pinnedExpense);
      where += ` AND e.id = $${params.length}`;
      categoryFilter = null;
    }
    if (categoryFilter) {
      // Match the referent against category OR description OR product, so two
      // expenses in the same category (e.g. "grasa" vs "repuestos", both
      // Maquinaria) are still distinguishable by what the user actually named.
      params.push(`%${categoryFilter}%`);
      // FIN-20: el referente también vale por su categoría canónica ("gasoil"
      // → Combustible); antes "el último gasto de gasoil" no lo encontraba.
      const { detectarCategoria } = await import('../../utils/parser.js');
      const canonical = detectarCategoria(categoryFilter);
      params.push(canonical && canonical !== 'Otros' ? canonical : null);
      where += ` AND (e.category ILIKE $${params.length - 1} OR e.description ILIKE $${params.length - 1} OR e.product ILIKE $${params.length - 1}
                      OR LOWER(e.category) = LOWER($${params.length}::text))`;
    }
    const result = await pool.query(
      `SELECT e.*, f.name AS field_name, p.name AS plot_name
       FROM expenses e
       LEFT JOIN fields f ON f.id = e.field_id
       LEFT JOIN plots p ON p.id = e.plot_id
       WHERE ${where}
       ORDER BY e.id DESC LIMIT 1`,
      params,
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    row.amount = Number(row.amount);
    return row;
  }

  async updateExpensePlot(expenseId: number, fieldId: number | null, plotId: number | null): Promise<void> {
    const { pool } = await import('../../config/db.js');
    await pool.query(
      `UPDATE expenses SET field_id = $2, plot_id = $3, updated_at = NOW() WHERE id = $1`,
      [expenseId, fieldId, plotId],
    );
  }

  // --- Incomes ---

  async saveIncome(userId: UserId, data: ParsedIncome, fieldId: number | null = null, plotId: number | null = null): Promise<{ id: number }> {
    const result = await _saveIncome(userId, data, fieldId, plotId);
    return { id: result.id };
  }

  async getLastIncome(userId: UserId): Promise<IncomeRow | null> {
    const row = await _getLastIncome(userId);
    if (!row) return null;
    row.amount = Number(row.amount);
    return row as IncomeRow;
  }

  /** Most recent income, optionally filtered by category (mirror of the expense side). */
  async findLastIncomeByCategory(userId: UserId, categoryFilter: string | null): Promise<IncomeRow | null> {
    const { pool } = await import('../../config/db.js');
    const params: unknown[] = [userId];
    let where = `i.user_id = $1 AND i.deleted_at IS NULL`;
    const pinnedIncome = pinnedId('income');
    if (pinnedIncome) {
      params.push(pinnedIncome);
      where += ` AND i.id = $${params.length}`;
      categoryFilter = null;
    }
    if (categoryFilter) {
      params.push(`%${categoryFilter}%`);
      where += ` AND (i.category ILIKE $${params.length} OR i.description ILIKE $${params.length} OR i.product ILIKE $${params.length} OR i.buyer ILIKE $${params.length})`;
    }
    const result = await pool.query(
      `SELECT i.* FROM incomes i WHERE ${where} ORDER BY i.id DESC LIMIT 1`,
      params,
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    row.amount = Number(row.amount);
    return row as IncomeRow;
  }

  async deleteIncome(incomeId: number): Promise<void> {
    await _deleteIncome(incomeId);
  }

  // --- Structured edit / find ---

  async findExpenseByCriteria(userId: UserId, criteria: { amount?: number | null; category?: string | null; date?: string | null }): Promise<ExpenseRow | null> {
    const row = await _findExpenseByCriteria(userId, criteria);
    if (!row) return null;
    row.amount = Number(row.amount);
    return row as ExpenseRow;
  }

  async findIncomeByCriteria(userId: UserId, criteria: { amount?: number | null; category?: string | null; date?: string | null }): Promise<IncomeRow | null> {
    const row = await _findIncomeByCriteria(userId, criteria);
    if (!row) return null;
    row.amount = Number(row.amount);
    return row as IncomeRow;
  }

  async updateExpenseFields(expenseId: number, fields: { amount?: number | null; category?: string | null; expenseDate?: string | null; fieldId?: number | null; plotId?: number | null; currency?: string | null }): Promise<void> {
    await _updateExpenseFields(expenseId, fields);
  }

  async updateIncomeFields(incomeId: number, fields: { amount?: number | null; category?: string | null; incomeDate?: string | null; fieldId?: number | null; plotId?: number | null; unitPrice?: number | null; priceStatus?: string | null; currency?: string | null }): Promise<void> {
    await _updateIncomeFields(incomeId, fields);
  }

  // --- Reports ---

  async getMonthlyReport(userId: UserId): Promise<Array<CategoryTotal & { currency: string }>> {
    const rows = await _getMonthlyReport(userId);
    return rows.map((r: any) => ({ category: r.category, total: Number(r.total), currency: r.currency || 'ARS' }));
  }

  async getMonthlyReportByPlot(userId: UserId): Promise<Array<{ plot_name: string; field_name: string; currency: string; expense_total: number; income_total: number }>> {
    const rows = await _getMonthlyReportByPlot(userId);
    return rows.map((r: any) => ({
      plot_name: r.plot_name,
      field_name: r.field_name,
      currency: r.currency || 'ARS',
      expense_total: Number(r.expense_total),
      income_total: Number(r.income_total),
    }));
  }

  async getMonthlyReportForMonth(userId: UserId, month: number, year: number): Promise<Array<CategoryTotal & { currency: string }>> {
    const rows = await _getMonthlyReportForMonth(userId, month, year);
    return rows.map((r: any) => ({ category: r.category, total: Number(r.total), currency: r.currency || 'ARS' }));
  }

  async getWeeklyReport(userId: UserId): Promise<Array<CategoryTotal & { currency: string }>> {
    const rows = await _getWeeklyReport(userId);
    return rows.map((r: any) => ({ category: r.category, total: Number(r.total), currency: r.currency || 'ARS' }));
  }

  async getDateRangeReport(userId: UserId, desde: Date, hasta: Date, opts?: { fieldName?: string | null; plotName?: string | null; category?: string | null; type?: 'expenses' | 'incomes' | 'both' }) {
    return _getDateRangeReport(userId, desde, hasta, opts);
  }

  async getMonthlyExpenses(userId: UserId): Promise<ExpenseRow[]> {
    const rows = await _getMonthlyExpenses(userId);
    return rows as unknown as ExpenseRow[];
  }

  async getMonthlyIncomeReport(userId: UserId): Promise<CategoryTotal[]> {
    const rows = await _getMonthlyIncomeReport(userId);
    return rows.map((r: CategoryTotal) => ({ category: r.category, total: Number(r.total) }));
  }

  async getMonthlyIncomeForMonth(userId: UserId, month: number, year: number): Promise<CategoryTotal[]> {
    const rows = await _getMonthlyIncomeForMonth(userId, month, year);
    return rows.map((r: CategoryTotal) => ({ category: r.category, total: Number(r.total) }));
  }

  // --- Results ---

  async getMonthlyResult(userId: UserId): Promise<MonthlyResult> {
    const result = await _getMonthlyResult(userId);
    return { ingresos: Number(result.ingresos), gastos: Number(result.gastos) };
  }

  async getMonthlyResultByCurrency(userId: UserId): Promise<Record<string, { ingresos: number; gastos: number }>> {
    return _getMonthlyResultByCurrency(userId);
  }

  async getFieldResult(userId: UserId, fieldName: string): Promise<MonthlyResult & { byCurrency: Record<string, { ingresos: number; gastos: number }> }> {
    const result: any = await _getFieldResult(userId, fieldName);
    return { ingresos: Number(result.ingresos), gastos: Number(result.gastos), byCurrency: result.byCurrency || {} };
  }

  async getFieldReport(userId: UserId, fieldName: string): Promise<Array<CategoryTotal & { currency: string }>> {
    const rows = await _getFieldReport(userId, fieldName);
    return rows.map((r: any) => ({ category: r.category, total: Number(r.total), currency: r.currency || 'ARS' }));
  }

  // --- Budgets ---

  async setBudget(userId: UserId, category: string, amount: number, currency: string = 'ARS'): Promise<void> {
    await _setBudget(userId, category, amount, currency);
  }

  async getBudget(userId: UserId, category: string): Promise<{ monthly_limit: string; currency?: string } | null> {
    return _getBudget(userId, category);
  }

  async getCategoryMonthlyTotal(userId: UserId, category: string, currency: string = 'ARS'): Promise<number> {
    return _getCategoryMonthlyTotal(userId, category, currency);
  }

  async checkBudgetAlert(total: number, limit: number, category: string, userName: string | null, userId: UserId, globalSettings?: { budget_alert_80?: boolean; budget_alert_100?: boolean } | null, currency: string = 'ARS'): Promise<string | null> {
    return _checkBudgetAlert(total, limit, category, userName, userId, globalSettings, currency);
  }

  // --- Fields (delegated to PlotRepository) ---

  async getOrCreateField(userId: UserId, name: string): Promise<FieldRow> {
    return this.plots.getOrCreateField(userId, name);
  }

  async setFieldCity(userId: UserId, fieldName: string, city: string, province?: string | null): Promise<number> {
    return this.plots.setFieldCity(userId, fieldName, city, province);
  }

  async getFieldByName(userId: UserId, fieldName: string): Promise<FieldRow | null> {
    return this.plots.getFieldByName(userId, fieldName);
  }

  async getUserFieldsWithCity(userId: UserId): Promise<{ name: string; city: string; province: string | null }[]> {
    return this.plots.getUserFieldsWithCity(userId);
  }

  async getUserFields(userId: UserId): Promise<{ id: number; name: string; city: string | null; province: string | null; location_method: string | null; plot_count: number; total_hectares: string | number }[]> {
    return this.plots.getUserFields(userId);
  }

  async getUserFieldCount(userId: UserId): Promise<number> {
    return this.plots.getUserFieldCount(userId);
  }

  async deleteField(userId: UserId, fieldName: string): Promise<boolean> {
    return this.plots.deleteField(userId, fieldName);
  }

  async restoreField(userId: UserId, fieldName: string): Promise<FieldRow | null> {
    return this.plots.restoreField(userId, fieldName);
  }

  async renameField(userId: UserId, oldName: string, newName: string): Promise<boolean> {
    return this.plots.renameField(userId, oldName, newName);
  }

  async renamePlot(userId: UserId, oldName: string, newName: string, fieldName?: string | null): Promise<{ id: number; oldName: string; newName: string; fieldName: string } | null> {
    return this.plots.renamePlot(userId, oldName, newName, fieldName);
  }

  async getFieldInfo(userId: UserId, fieldName: string): Promise<FieldInfoData | null> {
    return this.plots.getFieldInfo(userId, fieldName);
  }

  // --- Plots (delegated to PlotRepository) ---

  async getOrCreatePlot(fieldId: number, name: string): Promise<PlotRow> {
    return this.plots.getOrCreatePlot(fieldId, name);
  }

  async getPlotsByField(fieldId: number): Promise<PlotRow[]> {
    return this.plots.getPlotsByField(fieldId);
  }

  async findPlotByNameAcrossFields(userId: UserId, plotName: string): Promise<Array<PlotRow & { field_name: string }>> {
    return this.plots.findPlotByNameAcrossFields(userId, plotName);
  }

  async findAllUserPlots(userId: UserId): Promise<Array<{ id: number; name: string; field_id: number; field_name: string; area_hectares: number | null }>> {
    return this.plots.findAllUserPlots(userId);
  }

  async deletePlot(plotId: number, userId: UserId): Promise<boolean> {
    return this.plots.deletePlot(plotId, userId);
  }

  async restorePlot(userId: UserId, plotName: string, fieldName: string): Promise<PlotRow | null> {
    return this.plots.restorePlot(userId, plotName, fieldName);
  }

  async setPlotArea(plotId: number, hectares: number, userId: number): Promise<boolean> {
    return this.plots.setPlotArea(plotId, hectares, userId);
  }

  async setPlotGrupo(plotId: number, grupo: string, userId: number): Promise<boolean> {
    return this.plots.setPlotGrupo(plotId, grupo, userId);
  }

  async findPlotsByGrupo(userId: UserId, grupo: string): Promise<Array<PlotRow & { field_name: string }>> {
    return this.plots.findPlotsByGrupo(userId, grupo);
  }

  async getPlotInfo(userId: UserId, plotName: string, fieldName?: string | null): Promise<PlotInfoData | null> {
    return this.plots.getPlotInfo(userId, plotName, fieldName);
  }

  async getPlotReport(userId: UserId, plotName: string): Promise<{ rows: Array<CategoryTotal & { currency: string }>; plotName: string; fieldName: string; incomeTotal: number; incomeByCurrency: Record<string, number> } | null> {
    return this.plots.getPlotReport(userId, plotName);
  }

  async getPlotResult(userId: UserId, plotName: string): Promise<{ ingresos: number; gastos: number; byCurrency: Record<string, { ingresos: number; gastos: number }>; plotName: string; fieldName: string } | null> {
    return this.plots.getPlotResult(userId, plotName);
  }

  // --- Unparsed ---

  async saveUnparsedMessage(userId: UserId, message: string): Promise<void> {
    await _saveUnparsedMessage(userId, message);
  }
}
