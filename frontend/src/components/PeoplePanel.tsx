/**
 * Agenda de productores agropecuarios (personas y sociedades) de tus
 * campos, con los campos donde está cada una. Se edita y se borra solo lo que
 * cargaste vos; lo que ves por un campo compartido es de solo lectura.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import {
  ROLE_LABEL, EMPTY_PERSON_FORM, listPeople, createPerson, updatePerson, deletePerson, personToForm,
  similarCandidates, type SimilarProducer, type PersonForm, type PersonWithFields,
} from '../api/fieldPeople';
import PersonFormFields from './PersonFormFields';
import SimilarProducerPrompt from './SimilarProducerPrompt';

export default function PeoplePanel() {
  const [people, setPeople] = useState<PersonWithFields[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [form, setForm] = useState<PersonForm>(EMPTY_PERSON_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [similar, setSimilar] = useState<SimilarProducer[] | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (query: string) => {
    const mine = ++seq.current;
    try {
      const r = await listPeople(query);
      if (mine === seq.current) { setPeople(r); setError(null); }
    } catch (e) {
      if (mine === seq.current) setError(e instanceof Error ? e.message : 'Error al cargar las personas');
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void load(q), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, load]);

  const startEdit = (p: PersonWithFields) => { setEditing(p.id); setForm(personToForm(p)); setFormError(null); setConfirmDelete(null); };
  const startNew = () => { setEditing('new'); setForm(EMPTY_PERSON_FORM); setFormError(null); setSimilar(null); setConfirmDelete(null); };

  const save = async (opts: { allowSimilar?: boolean } = {}) => {
    setBusy(true);
    setFormError(null);
    setSimilar(null);
    try {
      if (editing === 'new') await createPerson(form, opts);
      else if (editing != null) await updatePerson(editing, form);
      setEditing(null);
      await load(q);
    } catch (e) {
      const found = similarCandidates(e);
      if (found) setSimilar(found);
      else setFormError(e instanceof Error ? e.message : 'No pude guardar');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: number) => {
    setBusy(true);
    try {
      await deletePerson(id);
      setConfirmDelete(null);
      await load(q);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No pude borrar');
    } finally {
      setBusy(false);
    }
  };

  const editor = (
    <div className="rounded-lg border border-campo-300 dark:border-campo-700 bg-white dark:bg-gray-800 p-4 space-y-3 max-w-xl">
      <p className="text-sm font-medium text-gray-800 dark:text-gray-100">{editing === 'new' ? 'Nuevo productor' : 'Editar productor'}</p>
      <PersonFormFields value={form} onChange={v => { setForm(v); setSimilar(null); }} autoFocus />
      {similar && editing === 'new' && (
        <SimilarProducerPrompt candidates={similar} busy={busy}
          onUse={c => { setEditing(null); setSimilar(null); setQ(c.label); }}
          onCreate={() => void save({ allowSimilar: true })} />
      )}
      {formError && <p className="text-xs text-red-600 dark:text-red-400">{formError}</p>}
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={() => void save()} className="text-sm bg-campo-600 text-white rounded-md px-4 py-2 disabled:opacity-50 hover:bg-campo-700 font-medium">
          {busy ? 'Guardando…' : 'Guardar'}
        </button>
        <button type="button" onClick={() => { setEditing(null); setSimilar(null); }} className="text-sm text-gray-500 dark:text-gray-400 px-3 py-2">Cancelar</button>
      </div>
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder="Buscar por nombre, apellido o razón social"
          aria-label="Buscar persona"
          className="flex-1 min-w-[220px] border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 rounded-md px-3 py-2 text-sm focus:ring-2 focus:ring-campo-500 outline-none"
        />
        {editing == null && (
          <button type="button" onClick={startNew} className="inline-flex items-center gap-1 text-sm font-medium text-campo-700 dark:text-campo-400 hover:underline">
            <Plus className="w-4 h-4" /> Nuevo productor
          </button>
        )}
      </div>

      {editing === 'new' && editor}
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {loading && <div className="flex justify-center py-8"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-campo-600" /></div>}
      {!loading && people.length === 0 && (
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-6 text-center text-sm text-gray-500 dark:text-gray-400">
          {q ? 'No encontré a nadie con ese nombre.' : 'Todavía no cargaste productores. Podés asignarle un productor agropecuario a cada campo desde la pestaña Campos.'}
        </div>
      )}

      {people.map(p => (
        <div key={p.id} className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700 p-4">
          {editing === p.id ? editor : (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {p.label}
                    {p.kind === 'sociedad' && <span className="ml-2 text-[10px] font-medium rounded px-1.5 py-0.5 bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">sociedad</span>}
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 flex flex-wrap gap-x-3">
                    {p.kind === 'sociedad' && (p.firstName || p.lastName) && <span>Contacto: {[p.firstName, p.lastName].filter(Boolean).join(' ')}</span>}
                    {p.taxId && <span>{p.taxId.length === 11 ? 'CUIT/CUIL' : 'DNI'} <span className="font-mono">{p.taxId}</span></span>}
                    {p.phoneLabel && <span>📞 {p.phoneLabel}</span>}
                    {p.email && <span>✉️ {p.email}</span>}
                  </p>
                  {p.notes && <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 whitespace-pre-line">{p.notes}</p>}
                </div>
                {p.canEdit && (
                  <div className="flex gap-3 text-xs shrink-0">
                    <button type="button" onClick={() => startEdit(p)} className="text-campo-700 dark:text-campo-400 hover:underline">Editar</button>
                    <button type="button" onClick={() => setConfirmDelete(p.id)} className="text-red-600 dark:text-red-400 hover:underline">Borrar</button>
                  </div>
                )}
              </div>
              <p className="mt-2 text-xs flex flex-wrap gap-1.5">
                {p.fields.length === 0
                  ? <span className="text-gray-400">No figura en ningún campo todavía.</span>
                  : p.fields.map(f => (
                    <span key={f.link_id} className="inline-flex gap-1 rounded-full border border-gray-300 dark:border-gray-600 px-2.5 py-1 text-gray-700 dark:text-gray-200">
                      <span className="font-medium">{f.field_name}</span><span className="text-gray-400">· {ROLE_LABEL[f.role]}</span>
                    </span>
                  ))}
              </p>
              {confirmDelete === p.id && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-700 dark:text-gray-200">
                  <span>
                    ¿Borrar a {p.label}? {p.fields.length > 0 ? `Está en ${p.fields.length === 1 ? '1 campo' : `${p.fields.length} campos`} y se saca de todos.` : ''} No se puede deshacer.
                  </span>
                  <button type="button" disabled={busy} onClick={() => void remove(p.id)} className="rounded bg-red-600 text-white px-2 py-1 disabled:opacity-50">Sí, borrar</button>
                  <button type="button" onClick={() => setConfirmDelete(null)} className="text-gray-500">No</button>
                </div>
              )}
            </>
          )}
        </div>
      ))}
    </div>
  );
}
