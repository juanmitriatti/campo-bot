import { useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useOverviewData } from '../../hooks/useOverviewData';
import { downloadTemplate } from '../../api/livestockImport';
import { dismissCard, isCardDismissed } from './import-prompt';
import { btnPrimary } from './styles';

interface Props {
  onImport: () => void;
  onGoToFields?: () => void;
}

/**
 * Tarjeta del Resumen para quien todavía no cargó hacienda. Se va sola apenas
 * hay hacienda, y se puede descartar. Mira TODOS los campos (no el filtro de la
 * pantalla): con un campo vacío elegido no tiene que decir "no tenés hacienda".
 */
export default function ImportCard({ onImport, onGoToFields }: Props) {
  const { user } = useAuth();
  const { data } = useOverviewData(null, null);
  const [dismissed, setDismissed] = useState(() => (user ? isCardDismissed(user.id) : true));
  const [error, setError] = useState<string | null>(null);

  if (!user || !data || dismissed || data.counts.livestock > 0) return null;
  const hasLots = data.plots.length > 0;

  const close = () => { dismissCard(user.id); setDismissed(true); };
  const template = async () => {
    setError(null);
    try { await downloadTemplate('animal'); } catch (err) { setError(err instanceof Error ? err.message : 'No pude bajar la plantilla.'); }
  };

  return (
    <section
      aria-label="Cargar hacienda"
      className="relative rounded-xl border border-campo-300 dark:border-campo-800 bg-gradient-to-br from-campo-50 to-white dark:from-campo-900/30 dark:to-gray-800 p-4 sm:p-5"
    >
      <button
        type="button"
        onClick={close}
        aria-label="Descartar"
        className="absolute top-2 right-2 w-9 h-9 grid place-items-center rounded-full text-gray-400 hover:bg-white dark:hover:bg-gray-700 hover:text-gray-600"
      >
        ✕
      </button>
      <div className="flex flex-col sm:flex-row sm:items-center gap-4 pr-8">
        <div className="w-14 h-14 rounded-2xl bg-campo-600 text-white grid place-items-center text-2xl shrink-0" aria-hidden="true">📊</div>
        <div className="min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-campo-700 dark:text-campo-400">Para empezar más rápido</div>
          <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
            {hasLots ? 'Traé tu hacienda de una vez desde un Excel' : 'Primero tus lotes, después tu hacienda'}
          </h2>
          <p className="text-sm text-gray-600 dark:text-gray-300 mt-0.5">
            {hasLots
              ? 'Subí la planilla que ya usás (Excel o CSV), mirás qué se va a cargar y qué hay que corregir, y recién ahí confirmás. Se puede deshacer.'
              : 'La planilla de hacienda se carga sobre tus lotes y corrales. Creá al menos un lote y ya podés importar todo junto.'}
          </p>
          {hasLots && (
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
              <li>✓ Por animal o por grupo</li>
              <li>✓ Nada se guarda sin revisar</li>
              <li>✓ 5.000 filas de una</li>
            </ul>
          )}
        </div>
      </div>
      <div className="mt-4 flex flex-col sm:flex-row gap-2 sm:items-center">
        {hasLots ? (
          <>
            <button type="button" className={btnPrimary} onClick={onImport}>📊 Cargar desde una planilla</button>
            <button type="button" onClick={() => void template()} className="min-h-[44px] rounded-lg px-3 text-sm text-campo-700 dark:text-campo-400 hover:underline">
              Bajar la plantilla
            </button>
          </>
        ) : (
          onGoToFields && <button type="button" className={btnPrimary} onClick={onGoToFields}>🗺 Crear mi primer lote</button>
        )}
        <button type="button" onClick={close} className="sm:ml-auto text-xs text-gray-400 hover:text-gray-600 underline">No me interesa</button>
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
