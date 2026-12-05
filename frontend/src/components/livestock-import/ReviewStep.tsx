import { useMemo, useState } from 'react';
import type { ImportOptions, Preview, PreviewRow, RowStatus } from '../../api/livestockImport';
import { CATEGORY_LABELS } from '../../api/animals';
import { btnGhost, btnPrimary, card, input } from './styles';

const PAGE = 50;
const STATUS_TEXT: Record<RowStatus, string> = {
  ok: '✓ Lista', warn: '⚠️ Con aviso', error: '⛔ Con error', duplicate: '↺ Ya cargada', excluded: 'Afuera',
};

interface Props {
  preview: Preview;
  options: ImportOptions;
  busy: boolean;
  onOptions: (next: ImportOptions) => void;
  onBack: () => void;
  onImport: () => void;
  onDownloadRejected: () => void;
}

export default function ReviewStep({ preview, options, busy, onOptions, onBack, onImport, onDownloadRejected }: Props) {
  const [filter, setFilter] = useState<RowStatus | 'all'>('all');
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState<{ row: number; field: string; value: string } | null>(null);
  const { totals, changes, rows } = preview;

  // Columnas de la tabla: los datos asignados, en el orden del sistema.
  const mapped = new Set(Object.values(preview.mapping).filter(Boolean));
  if (options.defaultLocation) mapped.add('location');
  const columns = preview.targets.filter(t => mapped.has(t.key));

  const filtered = useMemo(() => (filter === 'all' ? rows : rows.filter(r => r.status === filter)), [rows, filter]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * PAGE, (current + 1) * PAGE);
  const left = totals.rows - totals.importable;
  const hasTagged = preview.kind === 'animal' && changes.groups.some(g => g.before > 0);

  const toggleList = (key: 'excluded' | 'includeDuplicates', row: number) => {
    const set = new Set(options[key] ?? []);
    if (set.has(row)) set.delete(row); else set.add(row);
    onOptions({ ...options, [key]: [...set] });
  };

  const saveCell = () => {
    if (!editing) return;
    const edits = { ...(options.edits ?? {}) };
    edits[editing.row] = { ...(edits[editing.row] ?? {}), [editing.field]: editing.value };
    onOptions({ ...options, edits });
    setEditing(null);
  };

  const chip = (key: RowStatus | 'all', label: string, count: number) => (
    <button
      type="button"
      onClick={() => { setFilter(key); setPage(0); }}
      aria-pressed={filter === key}
      className={`rounded-full border px-3 py-1.5 text-sm font-medium ${
        filter === key
          ? 'border-campo-600 bg-campo-50 text-campo-800 dark:bg-campo-900/30 dark:text-campo-300'
          : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
      }`}
    >
      {label} <b>{count}</b>
    </button>
  );

  const issueFor = (r: PreviewRow, field: string) => r.issues.find(i => i.field === field);

  return (
    <div className="space-y-4">
      <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        {([
          ['Filas', totals.rows, ''],
          ['Se importan', totals.importable, 'text-campo-700 dark:text-campo-400'],
          ['Con aviso', totals.warn, 'text-amber-600 dark:text-amber-400'],
          ['Con error', totals.error, totals.error ? 'text-red-600 dark:text-red-400' : ''],
        ] as const).map(([label, value, tone]) => (
          <div key={label} className={`${card} p-3`}>
            <div className="text-xs text-gray-500 dark:text-gray-400">{label}</div>
            <div className={`text-2xl font-bold font-mono tabular-nums ${tone}`}>{value.toLocaleString('es-AR')}</div>
          </div>
        ))}
      </div>

      <div className={`${card} p-4 text-sm space-y-3`}>
        <div className="font-semibold">Qué va a cambiar</div>
        {preview.kind === 'animal' && (
          <p>
            🏷️ <b>{changes.newAnimals}</b> {changes.newAnimals === 1 ? 'animal nuevo' : 'animales nuevos'} con su caravana
            {changes.updatedAnimals > 0 && <> · ✏️ <b>{changes.updatedAnimals}</b> que ya tenías {changes.updatedAnimals === 1 ? 'se completa' : 'se completan'} (no se duplica)</>}
          </p>
        )}
        {hasTagged && (
          <fieldset className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
            <legend className="px-1 text-xs text-gray-500 dark:text-gray-400">Estos animales, ¿ya estaban contados en tu rodeo?</legend>
            {([
              ['existing', 'Sí, ya los tenía cargados por cantidad', 'Reciben la caravana; solo se suma lo que pase de lo que había.'],
              ['new', 'No, son nuevos', 'Se suman todos al rodeo.'],
            ] as const).map(([value, title, help]) => (
              <label key={value} className="flex gap-2 py-1 cursor-pointer">
                <input
                  type="radio"
                  name="countedMode"
                  checked={(options.countedMode ?? 'existing') === value}
                  onChange={() => onOptions({ ...options, countedMode: value })}
                />
                <span><b className="font-medium">{title}.</b> <span className="text-gray-500 dark:text-gray-400">{help}</span></span>
              </label>
            ))}
          </fieldset>
        )}
        <ul className="grid sm:grid-cols-2 gap-x-6 gap-y-1">
          {changes.groups.map(g => (
            <li key={`${g.locationRef}|${g.category}|${g.breed}`}>
              🐄 {CATEGORY_LABELS[g.category] ?? g.category}{g.breed ? ` ${g.breed}` : ''} en {g.locationLabel}:{' '}
              <b className="font-mono">{g.before} → {g.after}</b>
              {!!g.tagged && <span className="text-gray-500 dark:text-gray-400"> ({g.tagged} ya contados)</span>}
            </li>
          ))}
        </ul>
        {changes.notes.map(note => (
          <p key={note} className="rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300 px-3 py-2">{note}</p>
        ))}
        <p className="text-xs text-gray-500 dark:text-gray-400">No se registra como compra: no genera gastos.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {chip('all', 'Todas', totals.rows)}
        {totals.error > 0 && chip('error', '⛔ Errores', totals.error)}
        {totals.warn > 0 && chip('warn', '⚠️ Avisos', totals.warn)}
        {totals.duplicate > 0 && chip('duplicate', 'Ya cargadas', totals.duplicate)}
        {totals.excluded > 0 && chip('excluded', 'Afuera', totals.excluded)}
        <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">Tocá una celda para corregirla</span>
      </div>

      {editing && (
        <form
          onSubmit={e => { e.preventDefault(); saveCell(); }}
          className={`${card} p-3 flex flex-wrap items-end gap-2`}
        >
          <label className="flex-1 min-w-[220px] text-xs text-gray-500 dark:text-gray-400">
            Fila {editing.row} · {preview.targets.find(t => t.key === editing.field)?.label}
            <input
              autoFocus
              value={editing.value}
              onChange={e => setEditing({ ...editing, value: e.target.value })}
              className={`${input} mt-1 w-full font-mono`}
            />
          </label>
          <button type="submit" className={btnPrimary} disabled={busy}>Guardar</button>
          <button type="button" className={btnGhost} onClick={() => setEditing(null)}>Cancelar</button>
        </form>
      )}

      <div className={`${card} overflow-x-auto`}>
        <table className="w-full text-sm">
          <thead className="bg-gray-50 dark:bg-gray-900 text-[11px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
            <tr>
              <th className="px-3 py-2 text-left">Fila</th>
              <th className="px-3 py-2 text-left min-w-[260px]">Estado</th>
              {columns.map(c => <th key={c.key} className="px-3 py-2 text-left whitespace-nowrap">{c.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {visible.map(r => (
              <tr key={r.row} className={`border-t border-gray-100 dark:border-gray-700 align-top ${r.status === 'excluded' ? 'opacity-50' : ''}`}>
                <td className="px-3 py-2 font-mono text-gray-400">{r.row}</td>
                <td className="px-3 py-2 text-xs">
                  <div className={r.status === 'error' ? 'text-red-700 dark:text-red-400 font-medium' : r.status === 'warn' ? 'text-amber-700 dark:text-amber-400' : r.status === 'ok' ? 'text-campo-700 dark:text-campo-400' : 'text-gray-500'}>
                    {STATUS_TEXT[r.status]}
                  </div>
                  {r.issues.map((i, n) => (
                    <div key={n} className={i.level === 'error' ? 'text-red-700 dark:text-red-400' : 'text-gray-600 dark:text-gray-300'}>{i.message}</div>
                  ))}
                  {r.status === 'duplicate' && preview.kind === 'group' && (
                    <button type="button" className="underline text-gray-600 dark:text-gray-300" onClick={() => toggleList('includeDuplicates', r.row)}>
                      Cargarla igual
                    </button>
                  )}
                  {(r.status !== 'ok' && r.status !== 'duplicate') || (options.excluded ?? []).includes(r.row) ? (
                    <button type="button" className="underline text-gray-600 dark:text-gray-300" onClick={() => toggleList('excluded', r.row)}>
                      {(options.excluded ?? []).includes(r.row) ? 'Volver a incluir' : 'No importar'}
                    </button>
                  ) : null}
                </td>
                {columns.map(c => {
                  const issue = issueFor(r, c.key);
                  const tone = issue
                    ? issue.level === 'error'
                      ? 'bg-red-50 dark:bg-red-900/30 ring-1 ring-inset ring-red-300 dark:ring-red-700'
                      : 'bg-amber-50 dark:bg-amber-900/30 ring-1 ring-inset ring-amber-300 dark:ring-amber-700'
                    : '';
                  return (
                    <td key={c.key} className={`px-3 py-2 whitespace-nowrap ${tone}`}>
                      <button
                        type="button"
                        title={issue?.message ?? 'Corregir'}
                        onClick={() => setEditing({ row: r.row, field: c.key, value: r.display[c.key] ?? '' })}
                        className="text-left min-w-[2rem]"
                      >
                        {r.display[c.key] || <span className="text-gray-300 dark:text-gray-600">—</span>}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {pages > 1 && (
          <div className="flex items-center justify-between px-3 py-2 border-t border-gray-100 dark:border-gray-700 text-xs text-gray-500">
            <button type="button" className="underline disabled:opacity-40" disabled={current === 0} onClick={() => setPage(current - 1)}>← Anteriores</button>
            <span>{current * PAGE + 1}–{Math.min(filtered.length, (current + 1) * PAGE)} de {filtered.length}</span>
            <button type="button" className="underline disabled:opacity-40" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>Siguientes →</button>
          </div>
        )}
      </div>

      {left > 0 && (
        <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/30 p-4 text-sm text-red-800 dark:text-red-300">
          <b>{left === 1 ? '1 fila no se va a importar.' : `${left} filas no se van a importar.`}</b> Las podés corregir acá arriba o
          bajarlas y subirlas después: las que ya entraron se reconocen y no se cargan dos veces.
        </div>
      )}

      <div className="flex flex-wrap justify-between gap-3">
        <button type="button" className={btnGhost} onClick={onBack}>← Atrás</button>
        <div className="flex flex-wrap gap-3">
          {left > 0 && <button type="button" className={btnGhost} onClick={onDownloadRejected}>⬇ Bajar las que no entran (.xlsx)</button>}
          <button type="button" className={btnPrimary} disabled={busy || totals.importable === 0} onClick={onImport}>
            {busy ? 'Procesando…'
              : totals.importable === 0 ? 'No hay filas para importar'
              : left > 0 ? `Importar ${totals.importable === 1 ? 'la fila que está bien' : `las ${totals.importable} filas que están bien`}`
              : `Importar ${totals.importable === 1 ? '1 fila' : `${totals.importable} filas`}`}
          </button>
        </div>
      </div>
      {totals.warn > 0 && <p className="text-right text-xs text-gray-500 dark:text-gray-400">Las filas con aviso entran como se ven en la tabla.</p>}
    </div>
  );
}
