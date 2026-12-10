export type BuiltReport =
  | { ok: true; buffer: Buffer; filename: string; pages: number; summary: string }
  | { ok: false; message: string };

export interface ReportPeriod {
  from: string;
  to: string;
  /** "Noviembre 2026", "Campaña 2025/26". */
  label: string;
}
