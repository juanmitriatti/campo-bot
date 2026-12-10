import fs from "fs";
import path from "path";
import { pool } from "../config/db.js";
import { getWeekNumber, getNowArgentina } from "./observations.js";
import { getSetting } from "./settings.service.js";
import { logError } from "./error-logger.js";
import { buildReport } from "./reports/index.js";

async function getReportsDir() {
  const storagePath = await getSetting('REPORTS_STORAGE_PATH');
  return path.resolve(process.cwd(), storagePath || 'data/reports');
}

/**
 * Cuaderno de campo de un campo (o un lote), guardado en el historial de
 * Reportes. El PDF lo arma `services/reports`.
 *
 * @param {number} userId
 * @param {number} fieldId
 * @param {number|null} [plotId]
 * @param {{ desde?: string, hasta?: string, season?: number }} [opts]
 */
export async function generateWeeklyReport(userId, fieldId, plotId = null, { desde, hasta, season } = {}) {
  try {
    const built = await buildReport('notebook', { userId, fieldId, plotId, desde, hasta, season });
    if (!built.ok) return { empty: built.message };

    const { weekNumber, year } = getWeekNumber(getNowArgentina());
    const reportsDir = await getReportsDir();
    fs.mkdirSync(reportsDir, { recursive: true });
    const pdfPath = path.join(reportsDir, `${userId}_${fieldId}${plotId ? `_P${plotId}` : ''}_${Date.now()}.pdf`);
    fs.writeFileSync(pdfPath, built.buffer);
    const saved = await pool.query(
      `INSERT INTO agronomic_reports (user_id, field_id, plot_id, week_number, year, pdf_path)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [userId, fieldId, plotId, weekNumber, year, pdfPath]
    );
    return { reportId: saved.rows[0].id, pdfPath, filename: built.filename, weekNumber, year, built };
  } catch (err) {
    logError('agro-report', 'REPORT_GENERATION_ERROR', err, { userId, context: { fieldId, action: 'generateWeeklyReport' } });
    throw err;
  }
}

/**
 * Get all agronomic reports for a given end user (self + shared fields).
 * Joins field + plot names for display in the user dashboard.
 */
export async function getReportsByUserId(userId) {
  const result = await pool.query(
    `SELECT r.id, r.field_id, r.plot_id, r.week_number, r.year, r.pdf_path, r.created_at,
            f.name AS field_name,
            p.name AS plot_name
     FROM agronomic_reports r
     LEFT JOIN fields f ON r.field_id = f.id
     LEFT JOIN plots p ON r.plot_id = p.id
     WHERE r.user_id = $1
        OR r.field_id IN (
             SELECT field_id FROM field_members WHERE user_id = $1
           )
     ORDER BY r.created_at DESC`,
    [userId]
  );
  return result.rows;
}

/**
 * Fetch a report by id, scoped to the given user (self-owned or shared field).
 * Returns null when the report doesn't exist or the user can't access it.
 */
export async function getReportByIdForUser(reportId, userId) {
  const result = await pool.query(
    `SELECT r.id, r.user_id, r.field_id, r.plot_id, r.week_number, r.year, r.pdf_path, r.created_at,
            f.name AS field_name,
            p.name AS plot_name
     FROM agronomic_reports r
     LEFT JOIN fields f ON r.field_id = f.id
     LEFT JOIN plots p ON r.plot_id = p.id
     WHERE r.id = $1
       AND (
         r.user_id = $2
         OR r.field_id IN (SELECT field_id FROM field_members WHERE user_id = $2)
       )`,
    [reportId, userId]
  );
  return result.rows[0] || null;
}

/**
 * Get all agronomic reports for a field.
 */
export async function getReportsByField(fieldId) {
  const result = await pool.query(
    `SELECT r.*, u.name AS user_name
     FROM agronomic_reports r
     LEFT JOIN users u ON r.user_id = u.id
     WHERE r.field_id = $1
     ORDER BY r.created_at DESC`,
    [fieldId]
  );
  return result.rows;
}

/**
 * Get all agronomic reports.
 */
export async function getAllReports() {
  const result = await pool.query(
    `SELECT r.*, u.name AS user_name, f.name AS field_name
     FROM agronomic_reports r
     LEFT JOIN users u ON r.user_id = u.id
     LEFT JOIN fields f ON r.field_id = f.id
     ORDER BY r.created_at DESC`
  );
  return result.rows;
}

/**
 * Get a single report by ID.
 */
export async function getReportById(reportId) {
  const result = await pool.query(
    `SELECT r.*, u.name AS user_name, f.name AS field_name
     FROM agronomic_reports r
     LEFT JOIN users u ON r.user_id = u.id
     LEFT JOIN fields f ON r.field_id = f.id
     WHERE r.id = $1`,
    [reportId]
  );
  return result.rows[0] || null;
}

/**
 * Clean up old PDF report files and DB records older than `days` days.
 * Returns the number of files deleted.
 */
export async function cleanupOldReports(days = 30) {
  try {
    const result = await pool.query(
      `SELECT id, pdf_path FROM agronomic_reports WHERE created_at < NOW() - $1::interval`,
      [`${days} days`]
    );

    let deleted = 0;
    for (const row of result.rows) {
      if (row.pdf_path) {
        try {
          fs.unlinkSync(row.pdf_path);
          deleted++;
        } catch {
          // File already gone — continue
        }
      }
    }

    if (result.rows.length > 0) {
      const ids = result.rows.map(r => r.id);
      await pool.query(
        `DELETE FROM agronomic_reports WHERE id = ANY($1)`,
        [ids]
      );
    }

    return deleted;
  } catch (err) {
    logError('agro-report', 'CLEANUP_ERROR', err, { context: { days } });
    return 0;
  }
}
