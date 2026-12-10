/** Antes de crear un productor parecido a uno que ya está: "¿Quisiste decir …?" — usar ese o crear igual. */
import type { SimilarProducer } from '../api/fieldPeople';

export default function SimilarProducerPrompt({ candidates, busy, onUse, onCreate }: {
  candidates: SimilarProducer[];
  busy?: boolean;
  onUse: (c: SimilarProducer) => void;
  onCreate: () => void;
}) {
  return (
    <div role="alert" className="rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 p-2 space-y-1.5 text-xs text-gray-700 dark:text-gray-200">
      <p>¿Quisiste decir {candidates.map(c => c.label).join(' o ')}? Ya lo tenés cargado.</p>
      <div className="flex flex-wrap gap-2">
        {candidates.map(c => (
          <button key={c.id} type="button" disabled={busy} onClick={() => onUse(c)}
            className="rounded bg-campo-600 text-white px-2 py-1 hover:bg-campo-700 disabled:opacity-50">Usar {c.label}</button>
        ))}
        <button type="button" disabled={busy} onClick={onCreate}
          className="rounded border border-gray-300 dark:border-gray-600 px-2 py-1 disabled:opacity-50">Crear igual</button>
      </div>
    </div>
  );
}
