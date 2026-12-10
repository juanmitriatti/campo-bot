import { useEffect, useState } from 'react';
import { apiDownload, apiRequest } from '../api/client';
import { useSelectedField } from '../hooks/useSelectedField';
import { useSelectedCampaign } from '../hooks/useSelectedCampaign';

interface ReportInfo {
  kind: 'campaign' | 'money' | 'notebook';
  title: string;
  summary: string;
  includes: string[];
  usefulFor: string;
  example: string;
  available: boolean;
}

/** Los reportes en PDF: qué trae cada uno y su descarga. La lista la manda el servidor. */
export default function ReportCards() {
  const [fieldId] = useSelectedField();
  const [season] = useSelectedCampaign();
  const [reports, setReports] = useState<ReportInfo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ kind: string; message: string } | null>(null);

  useEffect(() => {
    apiRequest<{ reports: ReportInfo[] }>('/reports/catalog').then(r => setReports(r.reports)).catch(() => setReports([]));
  }, []);
  // Un "no tengo datos" de otro campo o campaña no queda pegado.
  useEffect(() => { setError(null); }, [fieldId, season]);

  const download = async (report: ReportInfo) => {
    setBusy(report.kind);
    setError(null);
    const params = new URLSearchParams({ field_id: fieldId != null ? String(fieldId) : 'all' });
    if (season != null) params.set('season', String(season));
    try {
      await apiDownload(`/api/auth/reports/download/${report.kind}?${params}`, `${report.title}.pdf`);
    } catch (err) {
      setError({ kind: report.kind, message: err instanceof Error ? err.message : 'No pude generar el reporte.' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 mb-6">
      {reports.map(r => (
        <section key={r.kind} className="flex flex-col rounded-xl border border-gray-200 dark:border-gray-700 p-4">
          <h3 className="font-semibold text-gray-900 dark:text-gray-100">{r.title}</h3>
          <p className="text-xs text-campo-700 dark:text-campo-400 mt-0.5">{r.usefulFor}</p>
          <ul className="mt-2 mb-3 space-y-1 text-sm text-gray-600 dark:text-gray-300 flex-1">
            {r.includes.map(item => <li key={item}>• {item}</li>)}
          </ul>
          <button
            type="button"
            onClick={() => void download(r)}
            disabled={!r.available || busy !== null}
            className="min-h-[44px] rounded-lg bg-campo-600 hover:bg-campo-700 px-4 text-sm font-semibold text-white disabled:opacity-50"
          >
            {busy === r.kind ? 'Armando…' : r.available ? 'Descargar PDF' : 'No incluido en tu plan'}
          </button>
          <p className="mt-2 text-[11px] text-gray-400 dark:text-gray-500">Por chat: “{r.example}”</p>
          {error?.kind === r.kind && <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">{error.message}</p>}
        </section>
      ))}
    </div>
  );
}
