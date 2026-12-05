/** Contrato de /api/auth/livestock/import (ver domain/livestock/import). */
import { apiDownload, apiRequest, apiUpload } from './client';

export type ImportKind = 'animal' | 'group';
export type RowStatus = 'ok' | 'warn' | 'error' | 'duplicate' | 'excluded';

export interface ImportOptions {
  sheet?: string;
  headerRow?: number;
  kind?: ImportKind;
  mapping?: Record<string, string>;
  defaultLocation?: string;
  valueMap?: { category?: Record<string, string>; location?: Record<string, string>; breed?: Record<string, string> };
  edits?: Record<string, Record<string, string>>;
  excluded?: number[];
  includeDuplicates?: number[];
  countedMode?: 'existing' | 'new';
}

export interface TargetDef { key: string; label: string; required?: boolean; identifier?: boolean; hint?: string }
export interface ColumnInfo { index: number; header: string; samples: string[]; suggested: string; confidence: 'alta' | 'media' | 'baja' | '' }
export interface ValueItem {
  field: 'category' | 'location' | 'breed';
  key: string;
  raw: string;
  rows: number;
  resolved: string;
  how: string;
  options: Array<{ value: string; label: string }>;
}
export interface PreviewRow {
  row: number;
  status: RowStatus;
  issues: Array<{ field: string; level: 'error' | 'warn'; message: string }>;
  display: Record<string, string>;
}
export interface GroupChange {
  locationRef: string;
  locationLabel: string;
  category: string;
  breed: string | null;
  before: number;
  after: number;
  tagged?: number;
  animals?: number;
}
export interface Preview {
  sheets: string[];
  sheet: string;
  headerRow: number;
  kind: ImportKind;
  columns: ColumnInfo[];
  targets: TargetDef[];
  mapping: Record<string, string>;
  missingRequired: string[];
  values: ValueItem[];
  rows: PreviewRow[];
  totals: { rows: number; ok: number; warn: number; error: number; duplicate: number; excluded: number; importable: number };
  changes: { newAnimals: number; updatedAnimals: number; heads: number; groups: GroupChange[]; notes: string[] };
  massError: { count: number; field: string } | null;
  /** Huella de lo revisado: el servidor no guarda si cambió. */
  signature: string;
  locations: Array<{ ref: string; label: string }>;
}
export interface ImportSummary {
  importId: string;
  kind: ImportKind;
  fileName: string;
  imported: number;
  newAnimals: number;
  updatedAnimals: number;
  heads: number;
  groups: GroupChange[];
  notImported: number;
  alreadyApplied?: boolean;
}
export interface ImportRecord {
  id: string;
  fileName: string;
  kind: ImportKind;
  status: 'applied' | 'undone';
  createdAt: string;
  canUndo: boolean;
  summary: ImportSummary;
}

const BASE = '/api/auth/livestock/import';

function form(file: File, options: ImportOptions, extra: Record<string, string> = {}): FormData {
  const data = new FormData();
  data.append('file', file);
  data.append('options', JSON.stringify(options));
  for (const [k, v] of Object.entries(extra)) data.append(k, v);
  return data;
}

export const previewImport = (file: File, options: ImportOptions) =>
  apiUpload<Preview>(`${BASE}/preview`, form(file, options), { mutates: false });

export const commitImport = (file: File, options: ImportOptions, requestId: string, confirmPartial: boolean, signature: string) =>
  apiUpload<ImportSummary>(`${BASE}/commit`, form(file, options, { request_id: requestId, confirm_partial: String(confirmPartial), signature }));

export const downloadRejected = (file: File, options: ImportOptions) =>
  apiDownload(`${BASE}/errors-file`, 'filas-no-importadas.xlsx', form(file, options));

export const downloadTemplate = (kind: ImportKind) =>
  apiDownload(`${BASE}/template?kind=${kind}`, `plantilla-hacienda-por-${kind === 'group' ? 'grupo' : 'animal'}.xlsx`);

export const fetchImports = () => apiRequest<{ imports: ImportRecord[] }>('/livestock/import/history');

export const undoImport = (id: string) =>
  apiRequest<{ animalsRemoved: number; animalsRestored: number; movements: number }>(`/livestock/import/${id}/undo`, { method: 'POST' });
