import { useCallback, useEffect, useRef, useState } from 'react';
import {
  commitImport, downloadRejected, downloadTemplate, fetchImports, previewImport, undoImport,
  type ImportKind, type ImportOptions, type ImportRecord, type ImportSummary, type Preview, type ValueItem,
} from '../../api/livestockImport';
import { ApiError } from '../../api/client';
import ReviewStep from './ReviewStep';
import { btnGhost, btnPrimary, card, input } from './styles';

const STEPS = ['Subir', 'Columnas', 'Valores', 'Revisar', 'Listo'];
const FIELD_TITLE: Record<ValueItem['field'], string> = { category: 'Categoría', location: 'Lote o corral', breed: 'Raza' };
const MAX_BYTES = 10 * 1024 * 1024;

const newRequestId = () =>
  (typeof crypto !== 'undefined' && 'randomUUID' in crypto) ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

// ── Columnas recordadas (comodidad del navegador, no es un dato) ──
const rememberKey = (p: Preview) => `campo:importMap:${p.kind}:${p.columns.map(c => c.header).join('|')}`;
function remembered(p: Preview): Record<string, string> | null {
  try {
    const raw = localStorage.getItem(rememberKey(p));
    return raw ? JSON.parse(raw) as Record<string, string> : null;
  } catch { return null; }
}

interface Props {
  onSeeAnimals: () => void;
  onSeeGroups: () => void;
  onGoToFields?: () => void;
}

export default function ImportWizard({ onSeeAnimals, onSeeGroups, onGoToFields }: Props) {
  const [step, setStep] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [options, setOptions] = useState<ImportOptions>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remember, setRemember] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [result, setResult] = useState<ImportSummary | null>(null);
  // Se acepta UN aviso concreto: si aparece otro, se vuelve a preguntar.
  const [acceptedMass, setAcceptedMass] = useState<string | null>(null);
  const [history, setHistory] = useState<ImportRecord[]>([]);
  const [confirmUndo, setConfirmUndo] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Mismo id en un reintento: el servidor no carga dos veces.
  const requestId = useRef(newRequestId());
  const sequence = useRef(0);

  const loadHistory = useCallback(() => {
    fetchImports().then(r => setHistory(r.imports)).catch(() => {});
  }, []);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  const run = async (target: File, next: ImportOptions): Promise<Preview | null> => {
    const mine = ++sequence.current;
    setBusy(true);
    setError(null);
    try {
      const data = await previewImport(target, next);
      if (mine !== sequence.current) return null;
      setPreview(data);
      setOptions(next);
      requestId.current = newRequestId();
      return data;
    } catch (err) {
      if (mine === sequence.current) setError(err instanceof Error ? err.message : 'No pude leer la planilla.');
      return null;
    } finally {
      if (mine === sequence.current) setBusy(false);
    }
  };

  const massAccepted = Boolean(preview?.massError && acceptedMass === preview.massError.field);
  const update = (next: ImportOptions) => { if (file) void run(file, next); };

  const pick = async (picked: File | undefined) => {
    if (!picked) return;
    setResult(null);
    setNotice(null);
    setPreview(null);
    setStep(0);
    setAcceptedMass(null);
    if (picked.size > MAX_BYTES) { setFile(null); setError('El archivo pesa más de 10 MB. Dividilo en partes.'); return; }
    setFile(picked);
    const first = await run(picked, {});
    const saved = first && remembered(first);
    if (first && saved) void run(picked, { kind: first.kind, mapping: saved });
  };

  const goColumns = () => setStep(1);
  const goAfterColumns = () => {
    if (!preview) return;
    if (remember) {
      try { localStorage.setItem(rememberKey(preview), JSON.stringify(preview.mapping)); } catch { /* sin memoria */ }
    }
    setStep(preview.values.length > 0 ? 2 : 3);
  };

  const doImport = async () => {
    if (!file || !preview) return;
    setBusy(true);
    setError(null);
    try {
      const summary = await commitImport(file, options, requestId.current, massAccepted, preview.signature);
      setResult(summary);
      setStep(4);
      loadHistory();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'No pude importar. No se cargó nada.';
      // Cambió algo mientras revisaba: se vuelve a mostrar lo actual.
      if (err instanceof ApiError && err.code === 'CHANGED') await run(file, options);
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  const undo = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await undoImport(id);
      setNotice('Importación deshecha: el rodeo quedó como estaba.');
      setConfirmUndo(null);
      if (result?.importId === id) reset();
      loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No pude deshacer.');
      setConfirmUndo(null);
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    sequence.current++;
    setStep(0); setFile(null); setPreview(null); setOptions({}); setResult(null); setAcceptedMass(null);
  };

  const download = async (fn: () => Promise<void>) => {
    setError(null);
    try { await fn(); } catch (err) { setError(err instanceof Error ? err.message : 'No pude descargar el archivo.'); }
  };

  const undoControl = (id: string, label: string) => confirmUndo === id ? (
    <span className="inline-flex flex-wrap items-center gap-2 text-sm">
      <span className="text-gray-700 dark:text-gray-200">¿Sacar todo lo que entró?</span>
      <button type="button" className="font-semibold text-red-600 underline" disabled={busy} onClick={() => void undo(id)}>Sí, deshacer</button>
      <button type="button" className="underline text-gray-500" onClick={() => setConfirmUndo(null)}>No</button>
    </span>
  ) : (
    <button type="button" className="text-sm font-medium text-red-600 dark:text-red-400 underline" onClick={() => setConfirmUndo(id)}>{label}</button>
  );

  const noLocations = preview && preview.locations.length === 0;
  const pendingValues = preview?.values.filter(v => !v.resolved).length ?? 0;
  const identifierNeeded = preview?.targets.some(t => t.identifier) ?? false;
  const assigned = new Set(preview ? Object.values(preview.mapping).filter(Boolean) : []);

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-6xl">
      <ol className="flex flex-wrap items-center gap-2 text-sm" aria-label="Pasos">
        {STEPS.map((name, i) => (
          <li key={name} className="flex items-center gap-2" aria-current={i === step ? 'step' : undefined}>
            <span className={`w-7 h-7 rounded-full grid place-items-center text-xs font-bold ${
              i < step ? 'bg-campo-600 text-white' : i === step ? 'bg-campo-100 dark:bg-campo-900/50 text-campo-800 dark:text-campo-300 ring-2 ring-campo-600' : 'bg-gray-200 dark:bg-gray-700 text-gray-500 dark:text-gray-400'
            }`}>{i < step ? '✓' : i + 1}</span>
            <span className={i === step ? 'font-semibold' : 'text-gray-500 dark:text-gray-400'}>{name}</span>
            {i < STEPS.length - 1 && <span className="w-5 h-px bg-gray-300 dark:bg-gray-600" />}
          </li>
        ))}
      </ol>

      {error && <div role="alert" className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/30 px-4 py-3 text-sm text-red-700 dark:text-red-300">{error}</div>}
      {notice && <div role="status" className="rounded-lg border border-campo-200 dark:border-campo-800 bg-campo-50 dark:bg-campo-900/30 px-4 py-3 text-sm text-campo-800 dark:text-campo-200">{notice}</div>}
      {noLocations && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/30 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
          Todavía no tenés lotes ni corrales. Creá uno en <b>Campos y lotes</b> antes de importar: la planilla no crea lotes.
          {onGoToFields && (
            <button type="button" onClick={onGoToFields} className="ml-2 font-semibold underline">Ir a Campos y lotes →</button>
          )}
        </div>
      )}

      {/* ── 1. Subir ── */}
      {step === 0 && (
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="lg:col-span-2 space-y-4">
            <div className={`${card} p-5`}>
              <h3 className="text-lg font-semibold">Cargá tu hacienda desde una planilla</h3>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Excel (.xlsx) o CSV. Antes de guardar vas a ver qué se carga y qué hay que corregir.</p>
              <label
                onDragOver={e => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={e => { e.preventDefault(); setDragging(false); void pick(e.dataTransfer.files[0]); }}
                className={`mt-4 flex flex-col items-center gap-1 rounded-xl border-2 border-dashed p-6 cursor-pointer text-center ${
                  dragging ? 'border-campo-600 bg-campo-50 dark:bg-campo-900/30' : 'border-campo-300 dark:border-campo-800'
                }`}
              >
                <span className="text-3xl" aria-hidden="true">📊</span>
                <span className="font-semibold">{file ? file.name : 'Elegí o arrastrá tu planilla'}</span>
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {busy ? 'Leyendo…' : preview ? `${preview.totals.rows} filas · encabezados en la fila ${preview.headerRow}` : 'Hasta 5.000 filas y 10 MB'}
                </span>
                <input type="file" accept=".xlsx,.xlsm,.csv,.txt,.xls" className="sr-only" onChange={e => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
              </label>
              {preview && (
                <div className="grid sm:grid-cols-2 gap-3 mt-4">
                  {preview.sheets.length > 1 && (
                    <label className="flex flex-col gap-1 text-xs text-gray-500 dark:text-gray-400">
                      Hoja
                      <select value={preview.sheet} onChange={e => update({ sheet: e.target.value })} className={input}>
                        {preview.sheets.map(s => <option key={s}>{s}</option>)}
                      </select>
                    </label>
                  )}
                  <label className="flex flex-col gap-1 text-xs text-gray-500 dark:text-gray-400">
                    Los encabezados están en la fila
                    <select
                      value={preview.headerRow}
                      onChange={e => update({ sheet: options.sheet, headerRow: Number(e.target.value) })}
                      className={input}
                    >
                      {Array.from({ length: Math.max(10, preview.headerRow) }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </label>
                </div>
              )}
            </div>

            {preview && (
              <div className={`${card} p-5`}>
                <h3 className="font-semibold">¿Qué tiene cada fila de tu planilla?</h3>
                <p className="text-xs text-gray-500 dark:text-gray-400">Lo detectamos por las columnas; cambialo si no es así.</p>
                <div className="grid sm:grid-cols-2 gap-3 mt-3">
                  {([
                    ['animal', '🏷️ Un animal por fila', 'Con caravana. Se crea la ficha de cada animal.'],
                    ['group', '🐄 Un grupo por fila', 'Categoría y cantidad, sin caravanas. Ej.: "Vacas · 120 · Norte".'],
                  ] as Array<[ImportKind, string, string]>).map(([kind, title, help]) => (
                    <button
                      key={kind}
                      type="button"
                      aria-pressed={preview.kind === kind}
                      onClick={() => update({ sheet: options.sheet, headerRow: options.headerRow, kind })}
                      className={`text-left rounded-xl border-2 p-4 ${preview.kind === kind ? 'border-campo-600 bg-campo-50 dark:bg-campo-900/30' : 'border-gray-200 dark:border-gray-700'}`}
                    >
                      <div className="font-semibold">{title}</div>
                      <div className="text-sm text-gray-600 dark:text-gray-300 mt-1">{help}</div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="space-y-4">
            <div className={`${card} p-4`}>
              <div className="font-semibold text-sm">¿No tenés planilla?</div>
              <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">Bajá una plantilla con las columnas armadas y completala.</p>
              <div className="flex flex-col gap-2 mt-3">
                <button type="button" className={btnGhost} onClick={() => void download(() => downloadTemplate('animal'))}>⬇ Plantilla por animal</button>
                <button type="button" className={btnGhost} onClick={() => void download(() => downloadTemplate('group'))}>⬇ Plantilla por grupo</button>
              </div>
            </div>
            <div className={`${card} p-4 text-sm text-gray-600 dark:text-gray-300 space-y-2`}>
              <div className="font-semibold text-gray-800 dark:text-gray-100">Sirve la planilla que ya usás</div>
              <p>Las columnas no tienen que llamarse igual: en el paso siguiente decís cuál es cuál.</p>
              <p>Si tu Excel es .xls (antiguo), guardalo como .xlsx o CSV.</p>
            </div>
          </div>

          {preview && (
            <div className="lg:col-span-3 flex justify-end">
              <button type="button" className={btnPrimary} disabled={busy || !!noLocations} onClick={goColumns}>Siguiente: columnas →</button>
            </div>
          )}

          {history.length > 0 && (
            <div className={`${card} lg:col-span-3 p-4`}>
              <div className="font-semibold text-sm mb-2">Importaciones anteriores</div>
              <ul className="divide-y divide-gray-100 dark:divide-gray-700">
                {history.map(h => (
                  <li key={h.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span>
                      {new Date(h.createdAt).toLocaleDateString('es-AR')} · <span className="font-mono">{h.fileName}</span>
                      <span className="text-gray-500 dark:text-gray-400"> · {h.summary.imported ?? 0} filas</span>
                    </span>
                    {h.status === 'undone'
                      ? <span className="text-gray-400">Deshecha</span>
                      : h.canUndo ? undoControl(h.id, 'Deshacer') : <span className="text-gray-400">Importada</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* ── 2. Columnas ── */}
      {step === 1 && preview && (
        <>
          <div className="grid gap-4 lg:grid-cols-3">
            <div className={`${card} lg:col-span-2`}>
              <div className="p-4 border-b border-gray-100 dark:border-gray-700">
                <h3 className="font-semibold">¿Qué dato tiene cada columna?</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400">Las sugerimos por el nombre y el contenido. Revisalas.</p>
              </div>
              <div className="divide-y divide-gray-100 dark:divide-gray-700">
                {preview.columns.map(column => {
                  const value = preview.mapping[String(column.index)] ?? '';
                  return (
                    <div key={column.index} className="grid sm:grid-cols-2 gap-2 items-center p-4">
                      <div className="min-w-0">
                        <div className="font-semibold font-mono text-sm">{column.header}</div>
                        <div className="text-xs text-gray-400 truncate">{column.samples.map(s => `«${s}»`).join(' · ') || 'vacía'}</div>
                      </div>
                      <div>
                        <select
                          aria-label={`Dato de la columna ${column.header}`}
                          value={value}
                          onChange={e => update({
                            ...options, kind: preview.kind, edits: {},
                            mapping: { ...preview.mapping, [column.index]: e.target.value },
                          })}
                          className={`${input} w-full ${value ? 'border-campo-300 dark:border-campo-700' : ''}`}
                        >
                          <option value="">— No importar —</option>
                          {([['Obligatorios', true], ['Opcionales', false]] as const).map(([group, required]) => (
                            <optgroup key={group} label={group}>
                              {preview.targets.filter(t => Boolean(t.required || t.identifier) === required).map(t => (
                                <option key={t.key} value={t.key} disabled={value !== t.key && assigned.has(t.key)}>
                                  {t.label}{t.required ? ' *' : ''}{value !== t.key && assigned.has(t.key) ? ' (ya usada)' : ''}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                        {value && value === column.suggested && column.confidence && (
                          <div className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">sugerido · confianza {column.confidence}</div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="space-y-4">
              <div className={`${card} p-4`}>
                <div className="font-semibold text-sm mb-2">Obligatorios</div>
                <ul className="space-y-1.5 text-sm">
                  {[
                    ...(identifierNeeded ? [['Una caravana (electrónica o visual)', 'Una caravana (electrónica o visual)'] as const] : []),
                    ...preview.targets.filter(t => t.required).map(t => [t.label, t.label] as const),
                  ].map(([name, label]) => {
                    const done = !preview.missingRequired.includes(name);
                    return (
                      <li key={label} className="flex gap-2">
                        <span className={done ? 'text-campo-600' : 'text-red-500'}>{done ? '✓' : '○'}</span>
                        <span className={done ? '' : 'text-red-700 dark:text-red-400 font-medium'}>{label}</span>
                      </li>
                    );
                  })}
                </ul>
                <label className="block mt-3 pt-3 border-t border-gray-100 dark:border-gray-700 text-xs text-gray-500 dark:text-gray-400">
                  Si la planilla no dice el lote, todos van a
                  <select
                    value={options.defaultLocation ?? ''}
                    onChange={e => update({ ...options, kind: preview.kind, mapping: preview.mapping, defaultLocation: e.target.value || undefined })}
                    className={`${input} mt-1 w-full`}
                  >
                    <option value="">— Elegir —</option>
                    {preview.locations.map(l => <option key={l.ref} value={l.ref}>{l.label}</option>)}
                  </select>
                </label>
              </div>
              <p className="text-xs text-gray-500 dark:text-gray-400">El resto es opcional. Las columnas en «No importar» se ignoran.</p>
              <label className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
                Recordar estas columnas para la próxima planilla
              </label>
            </div>
          </div>
          <div className="flex flex-wrap justify-between gap-3">
            <button type="button" className={btnGhost} onClick={() => setStep(0)}>← Atrás</button>
            <div className="flex items-center gap-3">
              {preview.missingRequired.length > 0 && <span className="text-sm text-red-600 dark:text-red-400">Falta asignar: {preview.missingRequired.join(', ')}</span>}
              <button type="button" className={btnPrimary} disabled={busy || preview.missingRequired.length > 0} onClick={goAfterColumns}>
                {busy ? 'Revisando…' : 'Siguiente →'}
              </button>
            </div>
          </div>
        </>
      )}

      {/* ── 3. Valores ── */}
      {step === 2 && preview && (
        <>
          <div className={`${card} p-4 text-sm`}>
            <div className="font-semibold">Hay valores escritos distinto a como los guardamos</div>
            <p className="text-gray-600 dark:text-gray-300">Confirmá cómo se leen. Se aplica a todas las filas que los tengan.</p>
          </div>
          {(['category', 'location', 'breed'] as const).map(field => {
            const items = preview.values.filter(v => v.field === field);
            if (items.length === 0) return null;
            return (
              <div key={field} className={card}>
                <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-700 text-sm font-semibold">{FIELD_TITLE[field]}</div>
                <div className="divide-y divide-gray-100 dark:divide-gray-700">
                  {items.map(item => (
                    <div key={item.key} className="grid sm:grid-cols-2 gap-2 items-center px-4 py-3">
                      <div className="text-sm"><span className="font-mono font-semibold">«{item.raw}»</span> <span className="text-gray-400">{item.rows === 1 ? '1 fila' : `${item.rows} filas`}</span></div>
                      <div className="flex items-center gap-2">
                        <select
                          aria-label={`Cómo leer ${item.raw}`}
                          value={item.resolved}
                          onChange={e => update({
                            ...options,
                            valueMap: { ...options.valueMap, [field]: { ...options.valueMap?.[field], [item.key]: e.target.value } },
                          })}
                          className={`${input} flex-1 ${item.resolved ? '' : 'border-red-400 dark:border-red-700'}`}
                        >
                          {!item.resolved && <option value="">— Elegí —</option>}
                          {item.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                        <span className={`text-[11px] ${item.resolved ? 'text-gray-400' : 'text-red-600 dark:text-red-400 font-medium'}`}>{item.how}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
          <p className="text-xs text-gray-500 dark:text-gray-400">No se crean lotes ni corrales desde una planilla: si falta uno, crealo en Campos y lotes o elegí otro.</p>
          <div className="flex flex-wrap justify-between gap-3">
            <button type="button" className={btnGhost} onClick={() => setStep(1)}>← Atrás</button>
            <div className="flex items-center gap-3">
              {pendingValues > 0 && <span className="text-sm text-red-600 dark:text-red-400">Sin decidir: {pendingValues}. Esas filas no entran.</span>}
              <button type="button" className={btnPrimary} disabled={busy} onClick={() => setStep(3)}>Siguiente: revisar →</button>
            </div>
          </div>
        </>
      )}

      {/* ── 4. Revisar ── */}
      {step === 3 && preview && preview.massError && !massAccepted && (
        <div className={`${card} p-6 max-w-2xl`}>
          <h3 className="text-lg font-semibold">{preview.massError.count} de {preview.totals.rows} filas tienen error en {preview.massError.field}</h3>
          <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
            Cuando el mismo dato falla en más de la mitad, lo más probable es que una columna esté mal asignada, así que no importamos la parte sana sin que lo revises.
          </p>
          <div className="flex flex-wrap gap-2 mt-4">
            <button type="button" className={btnPrimary} onClick={() => setStep(1)}>Revisar las columnas</button>
            <button type="button" className={btnGhost} onClick={() => setAcceptedMass(preview.massError!.field)}>Ver las filas igual</button>
          </div>
        </div>
      )}
      {step === 3 && preview && (!preview.massError || massAccepted) && file && (
        <ReviewStep
          preview={preview}
          options={options}
          busy={busy}
          onOptions={next => { if (file) void run(file, next); }}
          onBack={() => setStep(preview.values.length > 0 ? 2 : 1)}
          onImport={() => void doImport()}
          onDownloadRejected={() => void download(() => downloadRejected(file, options))}
        />
      )}

      {/* ── 5. Listo ── */}
      {step === 4 && result && file && (
        <div className={`${card} p-6 max-w-xl text-center mx-auto`}>
          <div className="text-4xl" aria-hidden="true">✅</div>
          <h3 className="text-xl font-semibold mt-2">Hacienda importada</h3>
          <p className="text-gray-600 dark:text-gray-300 mt-1">
            {result.imported === 1 ? '1 fila' : `${result.imported} filas`} de <span className="font-mono">{result.fileName}</span>
          </p>
          <ul className="text-sm text-left mt-4 space-y-1.5 bg-gray-50 dark:bg-gray-900 rounded-lg p-4">
            {result.kind === 'animal' && <li>🏷️ {result.newAnimals} {result.newAnimals === 1 ? 'animal nuevo' : 'animales nuevos'} con caravana</li>}
            {result.updatedAnimals > 0 && <li>✏️ {result.updatedAnimals} {result.updatedAnimals === 1 ? 'animal completado' : 'animales completados'}</li>}
            <li>🐄 {result.heads} {result.heads === 1 ? 'cabeza sumada' : 'cabezas sumadas'} al rodeo</li>
            {result.notImported > 0 && <li className="text-gray-500 dark:text-gray-400">{result.notImported === 1 ? '1 fila no se importó' : `${result.notImported} filas no se importaron`}</li>}
          </ul>
          <div className="flex flex-wrap justify-center gap-2 mt-5">
            <button type="button" className={btnPrimary} onClick={result.kind === 'animal' ? onSeeAnimals : onSeeGroups}>
              {result.kind === 'animal' ? 'Ver los animales' : 'Ver el rodeo'}
            </button>
            {result.notImported > 0 && (
              <button type="button" className={btnGhost} onClick={() => void download(() => downloadRejected(file, options))}>⬇ Filas no importadas</button>
            )}
            <button type="button" className={btnGhost} onClick={reset}>Importar otra planilla</button>
          </div>
          <div className="mt-5 pt-4 border-t border-gray-100 dark:border-gray-700 text-sm text-gray-500 dark:text-gray-400">
            ¿Te equivocaste de planilla? {undoControl(result.importId, 'Deshacer esta importación')}
            <div className="text-xs mt-1">Disponible 7 días. Saca todo lo que entró y deja el rodeo como estaba.</div>
          </div>
        </div>
      )}
    </div>
  );
}
