/**
 * Cuaderno de campo: qué se hizo en cada lote (labores, dosis, observaciones,
 * monitoreos). Sin plata: es el que se le pasa al agrónomo.
 */
import { pool } from '../../config/db.js';
import { accessibleFieldsSql } from '../../domain/shared/accessible-fields.js';
import { displayCrop, eventLabel } from '../overview.service.js';
import { ReportDoc } from './layout.js';
import { day, fileSafe, num, qty } from './format.js';
import type { ReportScope } from './scope.js';
import type { BuiltReport, ReportPeriod } from './types.js';

const SEVERITY = ['', 'ausente', 'leve', 'moderada', 'alta', 'severa'];

export async function buildNotebookReport(scope: ReportScope, period: ReportPeriod, plotId: number | null = null): Promise<BuiltReport> {
  const access = accessibleFieldsSql(1);
  const params = [scope.userId, period.from, period.to, scope.fieldIds, scope.includeUnassigned && plotId == null, plotId];

  const [events, observations, scoutings, plots, rain] = await Promise.all([
    pool.query(
      `SELECT d.event_type, d.event_date::text AS date, d.crop, d.product, d.quantity, d.unit, d.implement, d.notes,
              d.harvest_hectares, d.animal_category, d.animals_affected, d.plot_id
         FROM domain_events d
         LEFT JOIN plots pl ON pl.id = d.plot_id
         LEFT JOIN corrals cr ON cr.id = d.corral_id
         LEFT JOIN feedlots fl ON fl.id = cr.feedlot_id
        WHERE (d.user_id = $1 OR COALESCE(pl.field_id, fl.field_id) IN (${access}))
          AND pl.deleted_at IS NULL
          AND d.deleted_at IS NULL AND d.event_date BETWEEN $2::date AND $3::date
          AND (COALESCE(pl.field_id, fl.field_id) = ANY($4::int[])
               OR ($5::boolean AND d.plot_id IS NULL AND d.corral_id IS NULL))
          AND ($6::int IS NULL OR d.plot_id = $6)
        ORDER BY d.event_date, d.id`,
      params,
    ),
    pool.query(
      `SELECT COALESCE(o.observation_date, o.created_at::date)::text AS date, o.observation_text AS text, o.plot_id
         FROM agro_observations o
         LEFT JOIN plots pl ON pl.id = o.plot_id
        WHERE (o.user_id = $1 OR COALESCE(o.field_id, pl.field_id) IN (${access}))
          AND pl.deleted_at IS NULL
          AND COALESCE(o.observation_date, o.created_at::date) BETWEEN $2::date AND $3::date
          AND (COALESCE(o.field_id, pl.field_id) = ANY($4::int[])
               OR ($5::boolean AND o.field_id IS NULL AND o.plot_id IS NULL))
          AND ($6::int IS NULL OR o.plot_id = $6)
        ORDER BY 1, o.id`,
      params,
    ),
    pool.query(
      `SELECT s.scouting_date::text AS date, s.stage_code, s.weed_coverage_pct, s.weed_species, s.pest_species,
              s.pest_severity_1_5, s.pest_affected_pct, s.emergence_pct, s.plant_density_m2, s.notes, s.plot_id
         FROM crop_scoutings s
         JOIN plots pl ON pl.id = s.plot_id
        WHERE pl.field_id IN (${access}) AND s.deleted_at IS NULL AND pl.deleted_at IS NULL
          AND s.scouting_date BETWEEN $2::date AND $3::date
          AND pl.field_id = ANY($4::int[])
          AND ($5::int IS NULL OR s.plot_id = $5)
        ORDER BY s.scouting_date, s.id`,
      [scope.userId, period.from, period.to, scope.fieldIds, plotId],
    ),
    pool.query(
      `SELECT p.id, p.name, p.area_hectares, f.name AS field_name,
              (SELECT string_agg(c.crop, ' → ' ORDER BY c.start_date, c.id) FROM plot_crops c
                WHERE c.plot_id = p.id AND c.start_date <= $3::date AND (c.end_date IS NULL OR c.end_date >= $2::date)) AS crops
         FROM plots p JOIN fields f ON f.id = p.field_id
        WHERE p.field_id = ANY($1::int[]) AND p.deleted_at IS NULL AND f.deleted_at IS NULL
          AND ($4::int IS NULL OR p.id = $4)
        ORDER BY f.name, p.name`,
      [scope.fieldIds, period.from, period.to, plotId],
    ),
    // La lluvia no se suma entre campos: MAX por campo y día, promedio entre campos (como el Resumen).
    pool.query(
      `SELECT COALESCE(AVG(total), 0)::numeric AS mm FROM (
         SELECT field_id, SUM(mm) AS total FROM (
           SELECT r.field_id, r.rainfall_date, MAX(r.millimeters) AS mm FROM rainfall r
            WHERE r.field_id = ANY($1::int[]) AND r.rainfall_date BETWEEN $2::date AND $3::date
            GROUP BY r.field_id, r.rainfall_date) d
          GROUP BY field_id) f`,
      [scope.fieldIds, period.from, period.to],
    ),
  ]);

  const onePlot = plotId != null ? plots.rows[0] : null;
  const where = onePlot ? `Lote ${onePlot.name} · ${onePlot.field_name}` : scope.label;
  if (!events.rows.length && !observations.rows.length && !scoutings.rows.length) {
    return { ok: false, message: `No tengo labores ni observaciones de ${period.label.toLocaleLowerCase('es-AR')} en ${where}.` };
  }

  const mm = Math.round(Number(rain.rows[0]?.mm ?? 0));
  // Solo la superficie de los lotes que aparecen en el cuaderno.
  const used = new Set([...events.rows, ...observations.rows, ...scoutings.rows].map(r => Number(r.plot_id)));
  const hectares = plots.rows.filter(p => used.has(Number(p.id))).reduce((s, p) => s + Number(p.area_hectares ?? 0), 0);
  const doc = await ReportDoc.create(
    'Cuaderno de campo',
    [where, period.label, hectares ? `${num(hectares)} ha` : null, mm ? `${num(mm)} mm de lluvia` : null].filter(Boolean).join(' · '),
    scope.owner,
  );

  const manyFields = scope.fieldNames.length > 1;
  const groups: Array<{ id: number | null; title: string }> = plots.rows.map(p => ({
    id: Number(p.id),
    title: [
      manyFields ? `${p.field_name} / ${p.name}` : p.name,
      p.crops ? String(p.crops).split(' → ').map(c => displayCrop(c) ?? c).join(' → ') : null,
      p.area_hectares ? `${num(Number(p.area_hectares))} ha` : null,
    ].filter(Boolean).join(' · '),
  }));
  groups.push({ id: null, title: 'Sin lote' });

  let labors = 0;
  for (const g of groups) {
    const mine = <T extends { plot_id: number | null }>(rows: T[]) =>
      rows.filter(r => (r.plot_id == null ? null : Number(r.plot_id)) === g.id);
    const ev = mine(events.rows);
    const obs = mine(observations.rows);
    const sc = mine(scoutings.rows);
    if (!ev.length && !obs.length && !sc.length) continue;
    doc.section(g.title);
    if (ev.length) {
      labors += ev.length;
      doc.table(
        [
          { label: 'Fecha', w: 13 }, { label: 'Labor', w: 15 }, { label: 'Cultivo o producto', w: 28 },
          { label: 'Dosis o cantidad', w: 19, align: 'right' }, { label: 'Notas', w: 25 },
        ],
        ev.map(r => [
          day(r.date),
          eventLabel(r.event_type),
          [r.product, r.product ? null : displayCrop(r.crop), r.animal_category].filter(Boolean).join(' · ') || '—',
          r.quantity != null ? `${qty(Number(r.quantity))} ${r.unit ?? ''}`.trim() : r.animals_affected ? `${num(Number(r.animals_affected))} animales` : '—',
          [r.implement, r.harvest_hectares ? `${qty(Number(r.harvest_hectares))} ha` : null, r.notes].filter(Boolean).join(' · ') || '',
        ]),
      );
    }
    for (const s of sc) {
      const parts = [
        s.stage_code,
        s.pest_species ? `${s.pest_species}${s.pest_severity_1_5 ? ` ${SEVERITY[s.pest_severity_1_5]}` : ''}${s.pest_affected_pct != null ? ` (${qty(Number(s.pest_affected_pct))}% afectado)` : ''}` : null,
        s.weed_coverage_pct != null ? `${qty(Number(s.weed_coverage_pct))}% de maleza${s.weed_species?.length ? ` (${s.weed_species.join(', ')})` : ''}` : null,
        s.emergence_pct != null ? `emergencia ${qty(Number(s.emergence_pct))}%` : null,
        s.plant_density_m2 != null ? `${qty(Number(s.plant_density_m2))} plantas/m²` : null,
        s.notes,
      ].filter(Boolean);
      doc.text(`Monitoreo ${day(s.date)}: ${parts.join(' · ')}`);
    }
    for (const o of obs) doc.text(`Observación ${day(o.date)}: ${o.text}`);
  }

  const { buffer, pages } = await doc.finish('Armado con lo que se registró en el período.');
  const noteCount = observations.rows.length + scoutings.rows.length;
  return {
    ok: true,
    buffer,
    pages,
    filename: fileSafe(`Cuaderno de campo ${period.label} ${where}`) + '.pdf',
    summary: [
      `📋 Cuaderno de campo · ${where} · ${period.label}`,
      `${labors} ${labors === 1 ? 'registro' : 'registros'} de labores y ${noteCount} ${noteCount === 1 ? 'observación' : 'observaciones'}. No incluye plata.`,
    ].join('\n'),
  };
}
