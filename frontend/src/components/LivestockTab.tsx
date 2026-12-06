import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useOverviewData } from '../hooks/useOverviewData';
import ImportPrompt from './livestock-import/ImportPrompt';
import { markPromptShown, shouldShowPrompt, stopPrompt } from './livestock-import/import-prompt';
import LivestockTable from './LivestockTable';
import LivestockHistoryPanel from './LivestockHistoryPanel';
import FeedlotPanel from './FeedlotPanel';
import LivestockEventsPanel from './LivestockEventsPanel';
import AnimalsPanel from './AnimalsPanel';
import ImportWizard from './livestock-import/ImportWizard';
import TabHeader from './TabHeader';

export type LivestockSubTab = 'groups' | 'animals' | 'import' | 'history' | 'health' | 'repro' | 'weighing' | 'feedlot';

// "Grupos" va primero a propósito: es el modelo principal y el que usa la
// mayoría. "Animales" es la capa individual, opcional (invariante 16).
const TABS: { key: LivestockSubTab; label: string }[] = [
  { key: 'groups', label: 'Grupos' },
  { key: 'animals', label: 'Animales' },
  { key: 'import', label: 'Importar planilla' },
  { key: 'history', label: 'Historial' },
  { key: 'health', label: 'Sanidad' },
  { key: 'repro', label: 'Reproducción' },
  { key: 'weighing', label: 'Pesaje' },
  { key: 'feedlot', label: 'Feedlot' },
];

export default function LivestockTab({ initialSubTab = 'groups', onGoToFields }: { initialSubTab?: LivestockSubTab; onGoToFields?: () => void }) {
  const [subTab, setSubTab] = useState<LivestockSubTab>(initialSubTab);

  // Primeras visitas sin hacienda cargada: se ofrece traerla desde una planilla.
  // Solo si ya tiene lotes (la planilla no los crea) y no llegó ya al importador.
  const { user } = useAuth();
  const { data: overview } = useOverviewData(null, null);
  const [promptOpen, setPromptOpen] = useState(false);
  const userId = user?.id ?? null;
  const emptyWithLots = overview != null && overview.counts.livestock === 0 && overview.plots.length > 0;
  useEffect(() => {
    if (userId == null || !emptyWithLots || initialSubTab === 'import' || promptOpen) return;
    if (shouldShowPrompt(userId)) {
      markPromptShown(userId);
      setPromptOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, emptyWithLots]);
  const closePrompt = (stop: boolean) => {
    if (stop && userId != null) stopPrompt(userId);
    setPromptOpen(false);
  };

  return (
    <div>
      <div className="px-6 pt-4 flex items-start justify-between gap-3 flex-wrap">
        <TabHeader
          title="Hacienda"
          description="Tu rodeo: categorías, movimientos, sanidad, pesadas."
          botHint="compré 40 terneros a 500 mil por cabeza"
        />
        {subTab !== 'import' && (
          <button
            type="button"
            onClick={() => setSubTab('import')}
            className="min-h-[40px] rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 text-sm font-semibold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            📊 Importar planilla
          </button>
        )}
      </div>
      <div className="px-6 pb-2 flex gap-4 text-sm border-b border-gray-100 dark:border-gray-700 overflow-x-auto">
        {TABS.map(t => (
          <button
            key={t.key}
            onClick={() => setSubTab(t.key)}
            className={`pb-2 font-medium border-b-2 transition-colors whitespace-nowrap ${
              subTab === t.key
                ? 'border-campo-600 text-campo-700 dark:text-campo-400'
                : 'border-transparent text-gray-500 dark:text-gray-300 hover:text-gray-700 dark:hover:text-gray-100'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {promptOpen && (
        <ImportPrompt
          onImport={() => { closePrompt(true); setSubTab('import'); }}
          onLater={() => closePrompt(false)}
          onNever={() => closePrompt(true)}
        />
      )}
      {subTab === 'groups' && <LivestockTable />}
      {subTab === 'animals' && <AnimalsPanel onImport={() => setSubTab('import')} />}
      {subTab === 'import' && <ImportWizard onGoToFields={onGoToFields} onSeeAnimals={() => setSubTab('animals')} onSeeGroups={() => setSubTab('groups')} />}
      {subTab === 'history' && <LivestockHistoryPanel />}
      {subTab === 'health' && (
        <LivestockEventsPanel
          type="health_event"
          title="Sanidad — vacunaciones, desparasitaciones, tratamientos"
          emptyHint='No hay eventos sanitarios. Pedile al bot: "vacuné 80 vacas con aftosa".'
        />
      )}
      {subTab === 'repro' && (
        <LivestockEventsPanel
          type="repro_event"
          title="Reproducción — servicios, destetes, inseminaciones"
          emptyHint='No hay eventos reproductivos. Pedile al bot: "eché el toro con 50 vacas" o "desteté 40 terneros".'
        />
      )}
      {subTab === 'weighing' && (
        <LivestockEventsPanel
          type="weighing"
          title="Pesaje — peso promedio y GDPV"
          emptyHint='No hay pesajes. Pedile al bot: "pesé los novillos, 380 kg promedio".'
        />
      )}
      {subTab === 'feedlot' && <FeedlotPanel />}
    </div>
  );
}
