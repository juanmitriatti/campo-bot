import { Calendar } from 'lucide-react';
import type { ScopeFilters } from '../hooks/useScopeFilters';

const dayLabel = (iso: string) => {
  if (!iso) return '…';
  const [y, m, d] = iso.split('-').map(Number);
  return `${d}/${m}/${String(y).slice(2)}`;
};

const dateInput = 'border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 rounded-md px-2 py-1.5 text-sm';
const link = 'text-sm text-campo-700 dark:text-campo-400 hover:underline min-h-[32px]';

/**
 * Qué período muestra la tabla, en palabras, con la salida para cambiar las
 * fechas a mano. `note` aclara diferencias con el Resumen.
 */
export default function ScopeBar({ scope, note }: { scope: ScopeFilters; note?: string }) {
  const chipOk = 'bg-campo-50 dark:bg-campo-900/30 text-campo-800 dark:text-campo-300 border-campo-200 dark:border-campo-800';
  const chipCustom = 'bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800';

  const text = scope.custom
    ? 'Fechas personalizadas'
    : scope.unresolved
    ? 'No pude resolver la campaña · sin filtro de fecha'
    : scope.allCampaigns
      ? 'Todas las campañas · sin filtro de fecha'
      : `Campaña ${scope.campaignLabel} · ${dayLabel(scope.campaignFrom)} – ${dayLabel(scope.campaignTo)}`;

  return (
    <div className="w-full space-y-2">
      <div className="flex items-center flex-wrap gap-x-3 gap-y-1">
        <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-medium ${scope.custom || scope.unresolved ? chipCustom : chipOk}`}>
          <Calendar className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          {text}
        </span>
        {!scope.editingDates && (
          <button type="button" onClick={scope.editDates} className={link}>Cambiar fechas</button>
        )}
        {scope.editingDates && (
          <button type="button" onClick={scope.resetDates} className={link}>
            {scope.allCampaigns ? 'Quitar fechas' : `Volver a la campaña ${scope.campaignLabel}`}
          </button>
        )}
      </div>

      {scope.editingDates && (
        <div className="flex flex-wrap gap-3">
          <label className="flex flex-col text-xs text-gray-500 dark:text-gray-300 gap-1">
            Desde
            <input type="date" value={scope.dateFrom} onChange={e => scope.setDates(e.target.value, scope.dateTo)} className={dateInput} />
          </label>
          <label className="flex flex-col text-xs text-gray-500 dark:text-gray-300 gap-1">
            Hasta
            <input type="date" value={scope.dateTo} onChange={e => scope.setDates(scope.dateFrom, e.target.value)} className={dateInput} />
          </label>
        </div>
      )}

      {note && !scope.custom && !scope.allCampaigns && !scope.unresolved && (
        <p className="text-xs text-gray-500 dark:text-gray-400">{note}</p>
      )}
    </div>
  );
}
