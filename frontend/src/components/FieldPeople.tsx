/**
 * Productor agropecuario de un campo: la persona o sociedad que lo trabaja (un campo puede tener varios).
 *
 * Chips "Juan Pérez · Productor" con × para quitar (con confirmación); al tocar el nombre se ve el contacto
 * (los miembros del campo también lo ven). Un SELECTOR lista los productores que el usuario ya tiene en su
 * agenda (ordenados por apellido / razón social, con búsqueda si hay muchos): elegir uno lo asigna al toque.
 * Al pie: "Sin productor" (quita, con confirmación) y "+ Nuevo productor…" (alta con nombre y apellido, o
 * razón social, y lo asigna). Solo el dueño del campo ve el selector y las ×; un miembro ve los chips en
 * solo lectura. Optimista con rollback si la API falla.
 */
import { useEffect, useRef, useState } from 'react';
import {
  ROLE_LABEL, EMPTY_PERSON_FORM, listFieldPeople, listPeople, assignPerson, unlinkPerson,
  selectableProductors, productorErrorMessage, similarCandidates, type SimilarProducer,
  type FieldPersonDto, type PersonForm, type PersonWithFields, type TreePerson,
} from '../api/fieldPeople';
import PersonFormFields from './PersonFormFields';
import SimilarProducerPrompt from './SimilarProducerPrompt';

const chipBase = 'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs';
const SEARCH_FROM = 6;

type Confirm = { kind: 'one'; linkId: number } | { kind: 'all' } | null;

function labelOf(f: PersonForm): string {
  return f.kind === 'sociedad' ? f.businessName.trim() : `${f.firstName.trim()} ${f.lastName.trim()}`.trim();
}

export default function FieldPeople({ fieldId, fieldName, people, canEdit, onChanged }: {
  fieldId: number;
  fieldName: string;
  people: TreePerson[];
  canEdit: boolean;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<TreePerson[]>(people);
  const [openLink, setOpenLink] = useState<number | null>(null);
  const [details, setDetails] = useState<FieldPersonDto[] | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [open, setOpen] = useState(false);
  const [agenda, setAgenda] = useState<PersonWithFields[] | null>(null);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<PersonForm>(EMPTY_PERSON_FORM);
  const [error, setError] = useState<string | null>(null);
  const [similar, setSimilar] = useState<SimilarProducer[] | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);

  // La lista que manda el servidor pisa lo optimista (y el detalle de contacto se vuelve a pedir).
  useEffect(() => { setItems(people); setDetails(null); }, [people]);

  // Cierra el desplegable al tocar afuera o con Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const openSelector = async () => {
    setError(null);
    setConfirm(null);
    setOpen(o => !o);
    if (agenda === null) {
      try { setAgenda(await listPeople()); } catch (e) { setAgenda([]); setError(productorErrorMessage(e)); }
    }
  };

  const toggleChip = async (linkId: number) => {
    setConfirm(null);
    if (openLink === linkId) { setOpenLink(null); return; }
    setOpenLink(linkId);
    if (!details) {
      try { setDetails(await listFieldPeople(fieldId)); } catch (e) { setError(productorErrorMessage(e)); }
    }
  };

  /** Asigna una persona de la agenda: el chip aparece YA; si la API falla, vuelve atrás con el motivo. */
  const assignExisting = async (p: PersonWithFields) => {
    const prev = items;
    setError(null);
    setOpen(false);
    setItems([...items, { link_id: -Date.now(), person_id: p.id, kind: p.kind, role: 'productor', label: p.label }]);
    try {
      await assignPerson(fieldId, { personId: p.id });
      setAgenda(null); // la agenda cambia (campos de la persona): se vuelve a pedir al abrir
      onChanged();
    } catch (e) {
      setItems(prev);
      setError(productorErrorMessage(e));
    }
  };

  /** Alta de un productor nuevo (nombre y apellido, o razón social) y asignación. */
  const createAndAssign = async (opts: { allowSimilar?: boolean; useId?: number; useLabel?: string } = {}) => {
    setBusy(true);
    setError(null);
    try {
      await assignPerson(fieldId, opts.useId ? { personId: opts.useId } : { form }, { allowSimilar: opts.allowSimilar });
      setCreating(false);
      setOpen(false);
      setSimilar(null);
      setForm(EMPTY_PERSON_FORM);
      setItems(cur => [...cur, { link_id: -Date.now(), person_id: opts.useId ?? -1, kind: form.kind, role: 'productor', label: opts.useLabel ?? labelOf(form) }]);
      setAgenda(null);
      onChanged();
    } catch (e) {
      const found = similarCandidates(e);
      if (found) setSimilar(found);
      else setError(productorErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  /** Quita un vínculo (o todos): optimista, con rollback. */
  const unlink = async (which: Confirm) => {
    if (!which) return;
    const prev = items;
    const targets = which.kind === 'all' ? items.filter(i => i.link_id > 0) : items.filter(i => i.link_id === which.linkId);
    setConfirm(null);
    setOpenLink(null);
    setError(null);
    setItems(items.filter(i => !targets.some(t => t.link_id === i.link_id)));
    const results = await Promise.allSettled(targets.map(t => unlinkPerson(fieldId, t.link_id)));
    const failed = results.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) {
      setItems(prev);
      setError(productorErrorMessage(failed.reason));
    }
    onChanged();
  };

  const options = selectableProductors(agenda ?? [], items.map(i => i.person_id));
  const needle = q.trim().toLowerCase();
  const shown = needle ? options.filter(p => p.label.toLowerCase().includes(needle)) : options;
  const detail = (linkId: number) => details?.find(d => d.linkId === linkId) ?? null;
  const confirmed = confirm?.kind === 'one' ? items.find(i => i.link_id === confirm.linkId) : null;

  return (
    <div className="mt-2 text-xs" ref={box}>
      <div className="flex items-center gap-1.5 flex-wrap">
        {(items.length > 0 || canEdit) && <span className="text-gray-500 dark:text-gray-400" title="Productor agropecuario">👤</span>}
        {items.map(p => (
          <span key={p.link_id} className={`${chipBase} ${openLink === p.link_id
            ? 'bg-campo-50 dark:bg-campo-900/30 border-campo-400 text-campo-800 dark:text-campo-200'
            : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200'}`}>
            <button type="button" onClick={() => void toggleChip(p.link_id)} aria-expanded={openLink === p.link_id}
              className="inline-flex items-center gap-1 hover:underline">
              <span className="font-medium">{p.label}</span>
              <span className="text-gray-400">· {ROLE_LABEL[p.role]}</span>
            </button>
            {canEdit && p.link_id > 0 && (
              <button type="button" onClick={() => { setConfirm({ kind: 'one', linkId: p.link_id }); setOpen(false); }}
                aria-label={`Quitar a ${p.label}`} title="Quitar" className="text-gray-400 hover:text-red-600 leading-none px-0.5">×</button>
            )}
          </span>
        ))}
        {canEdit && (
          <button type="button" onClick={() => void openSelector()} aria-haspopup="listbox" aria-expanded={open}
            className="inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-gray-600 px-2.5 py-1 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700">
            {items.length === 0 ? 'Productor agropecuario' : '+ Otro productor'} <span aria-hidden="true">▾</span>
          </button>
        )}
      </div>

      {confirm && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-gray-700 dark:text-gray-200">
          <span>{confirm.kind === 'all'
            ? `¿Quitar ${items.length === 1 ? 'al productor' : 'a todos los productores'} de ${fieldName}?`
            : `¿Quitar a ${confirmed?.label ?? 'este productor'} como productor de ${fieldName}?`}</span>
          <button type="button" onClick={() => void unlink(confirm)} className="rounded bg-red-600 text-white px-2 py-1">Sí, quitar</button>
          <button type="button" onClick={() => setConfirm(null)} className="text-gray-500">No</button>
        </div>
      )}

      {openLink != null && (() => {
        const d = detail(openLink);
        const chip = items.find(p => p.link_id === openLink);
        if (!chip) return null;
        return (
          <div className="mt-2 max-w-md rounded-md border border-gray-200 dark:border-gray-700 p-3 space-y-1 text-gray-600 dark:text-gray-300">
            <p className="font-medium text-gray-800 dark:text-gray-100">{chip.label} · {ROLE_LABEL[chip.role]}</p>
            {!d ? <p className="text-gray-400">Cargando…</p> : (
              <>
                {d.kind === 'sociedad' && (d.firstName || d.lastName) && <p>Contacto: {[d.firstName, d.lastName].filter(Boolean).join(' ')}</p>}
                {d.taxId && <p>{d.kind === 'sociedad' || d.taxId.length === 11 ? 'CUIT/CUIL' : 'DNI'}: <span className="font-mono">{d.taxId}</span></p>}
                {d.phoneLabel && <p>Teléfono: {d.phoneLabel}</p>}
                {d.email && <p>Email: {d.email}</p>}
                {d.notes && <p className="whitespace-pre-line">Notas: {d.notes}</p>}
                {!d.taxId && !d.phoneLabel && !d.email && !d.notes && <p className="text-gray-400">Sin más datos cargados.</p>}
              </>
            )}
          </div>
        );
      })()}

      {canEdit && open && (
        <div className="relative">
          <div role="listbox" aria-label="Productor agropecuario"
            className="absolute z-20 mt-1 w-72 max-w-[90vw] rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg p-2 space-y-1">
            {!creating ? (
              <>
                {agenda === null && <p className="px-2 py-1 text-gray-400">Cargando…</p>}
                {agenda !== null && options.length > SEARCH_FROM && (
                  <input value={q} onChange={e => setQ(e.target.value)} autoFocus placeholder="Buscar productor" aria-label="Buscar productor"
                    className="w-full border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 rounded-md px-2 py-1.5 text-sm focus:ring-2 focus:ring-campo-500 outline-none" />
                )}
                <ul className="max-h-52 overflow-y-auto">
                  {shown.map(p => (
                    <li key={p.id}>
                      <button type="button" role="option" aria-selected={false} onClick={() => void assignExisting(p)}
                        className="w-full text-left px-2 py-1.5 rounded hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-800 dark:text-gray-100">
                        {p.label}{p.kind === 'sociedad' && <span className="ml-1 text-[10px] text-gray-400">sociedad</span>}
                      </button>
                    </li>
                  ))}
                  {agenda !== null && shown.length === 0 && (
                    <li className="px-2 py-1 text-gray-400">{needle ? 'Nadie coincide con esa búsqueda.' : 'No tenés otros productores cargados.'}</li>
                  )}
                </ul>
                <div className="border-t border-gray-100 dark:border-gray-700 pt-1">
                  {items.length > 0 && (
                    <button type="button" onClick={() => { setConfirm({ kind: 'all' }); setOpen(false); }}
                      className="w-full text-left px-2 py-1.5 rounded hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-300">Sin productor</button>
                  )}
                  <button type="button" onClick={() => { setCreating(true); setError(null); }}
                    className="w-full text-left px-2 py-1.5 rounded hover:bg-gray-50 dark:hover:bg-gray-700 text-campo-700 dark:text-campo-400 font-medium">+ Nuevo productor…</button>
                </div>
              </>
            ) : (
              <div className="space-y-2 p-1">
                <PersonFormFields value={form} onChange={v => { setForm(v); setSimilar(null); }} autoFocus />
                {similar && (
                  <SimilarProducerPrompt candidates={similar} busy={busy}
                    onUse={c => void createAndAssign({ useId: c.id, useLabel: c.label })}
                    onCreate={() => void createAndAssign({ allowSimilar: true })} />
                )}
                <div className="flex gap-2">
                  <button type="button" disabled={busy} onClick={() => void createAndAssign()}
                    className="bg-campo-600 text-white rounded-md px-3 py-1.5 disabled:opacity-50 hover:bg-campo-700">{busy ? 'Guardando…' : 'Guardar productor'}</button>
                  <button type="button" onClick={() => { setCreating(false); setSimilar(null); }} className="text-gray-500 dark:text-gray-400">← Volver</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {error && <p role="alert" className="mt-1 text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
