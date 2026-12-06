import { useEffect, useRef } from 'react';
import { btnGhost, btnPrimary } from './styles';

interface Props {
  onImport: () => void;
  onLater: () => void;
  onNever: () => void;
}

/**
 * Ofrece importar la hacienda desde una planilla a quien todavía no cargó nada.
 * Se cierra con Escape o tocando afuera; "Ahora no" lo vuelve a mostrar en otra
 * visita (hasta 3), "No volver a mostrar" lo apaga.
 */
export default function ImportPrompt({ onImport, onLater, onNever }: Props) {
  const primary = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    primary.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onLater(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onLater]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4"
      onMouseDown={e => { if (e.target === e.currentTarget) onLater(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-prompt-title"
        className="w-full sm:max-w-md bg-white dark:bg-gray-800 rounded-t-2xl sm:rounded-2xl shadow-xl p-6"
      >
        <div className="text-4xl" aria-hidden="true">📊</div>
        <h2 id="import-prompt-title" className="mt-2 text-lg font-bold text-gray-900 dark:text-gray-100">
          ¿Tenés tu hacienda en un Excel?
        </h2>
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">
          Cargala toda de una vez, en vez de ir de a una. Subís la planilla, te mostramos qué se va a cargar y qué hay que
          corregir, y recién ahí confirmás. Podés deshacerlo si te equivocás.
        </p>
        <ul className="mt-3 space-y-1 text-sm text-gray-600 dark:text-gray-300">
          <li>✓ Sirve el Excel (.xlsx) o CSV que ya usás</li>
          <li>✓ Por animal, con caravana, o por grupo ("120 vacas en Norte")</li>
          <li>✓ Nada se guarda hasta que lo revisás</li>
        </ul>
        <div className="mt-5 flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <button type="button" className={btnGhost} onClick={onLater}>Ahora no</button>
          <button type="button" ref={primary} className={btnPrimary} onClick={onImport}>Importar desde una planilla</button>
        </div>
        <button
          type="button"
          onClick={onNever}
          className="mt-3 block mx-auto text-xs text-gray-500 dark:text-gray-400 underline"
        >
          No volver a mostrar
        </button>
      </div>
    </div>
  );
}
