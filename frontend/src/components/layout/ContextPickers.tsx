import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Calendar, Check, ChevronDown, Layers, Map as MapIcon, MapPin } from 'lucide-react';
import { useSelectedField } from '../../hooks/useSelectedField';
import { useSelectedCampaign } from '../../hooks/useSelectedCampaign';
import { useOverviewData, type CampaignRef } from '../../hooks/useOverviewData';
import { useOverviewTab } from '../../hooks/useOverviewTab';
import { useUserFields, type UserField } from '../../hooks/useUserFields';
import { SCOPED_VIEWS, type DashboardView } from './nav-model';
import { apiRequest } from '../../api/client';

// Con muchos campos el menú se vuelve largo: aparece un buscador por nombre de campo o de persona.
const SEARCH_FROM = 8;

const pillBase = 'flex items-center gap-1 sm:gap-1.5 rounded-full h-8 sm:h-9 pl-2 sm:pl-2.5 pr-1.5 sm:pr-2 text-[13px] sm:text-sm whitespace-nowrap';
const pillDimmed = `${pillBase} bg-campo-800/50 text-campo-200 font-medium`;

function MenuItem({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={onClick}
      className={`w-full flex items-center justify-between gap-3 px-3 py-2 min-h-[44px] text-left text-sm hover:bg-gray-50 dark:hover:bg-gray-700 ${
        selected ? 'bg-campo-50 dark:bg-campo-900/30' : ''
      }`}
    >
      <span className="min-w-0">{children}</span>
      {selected && <Check className="w-4 h-4 shrink-0 text-campo-600 dark:text-campo-400" aria-hidden="true" />}
    </button>
  );
}

/** Pastilla con menú desplegable. Cierra al clickear afuera o con Escape. */
function Dropdown({ label, ariaLabel, className, title, children }: {
  label: ReactNode;
  ariaLabel: string;
  className: string;
  title?: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="sm:relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title}
        className={className}
      >
        {label}
        <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" aria-hidden="true" />
      </button>
      {open && (
        // En celular el menú se ancla a la barra (no a la pastilla) para no
        // salirse de la pantalla.
        <div
          role="menu"
          className="absolute left-2 right-2 top-14 sm:left-0 sm:right-auto sm:top-full sm:mt-2 sm:w-72 max-h-[70vh] overflow-y-auto bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 rounded-xl border border-gray-200 dark:border-gray-700 shadow-xl py-1.5 z-50"
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

/**
 * Items del menú de campos. Cada campo muestra debajo, en gris, su dueño /
 * productor; y con más de 8 campos hay un buscador que
 * filtra en el servidor (la normalización de nombres vive en un solo lugar). La
 * selección sigue siendo UN campo.
 */
function FieldMenuItems({ fields, fieldId, onPick }: {
  fields: UserField[];
  fieldId: number | null;
  onPick: (id: number | null) => void;
}) {
  const [q, setQ] = useState('');
  const [matchIds, setMatchIds] = useState<Set<number> | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const text = q.trim();
    if (!text) { setMatchIds(null); return; }
    const mine = ++seq.current;
    const t = setTimeout(() => {
      apiRequest<{ fields: Array<{ id: number }> }>('/fields-tree?q=' + encodeURIComponent(text))
        .then(r => { if (mine === seq.current) setMatchIds(new Set(r.fields.map(f => f.id))); })
        .catch(() => { if (mine === seq.current) setMatchIds(null); });
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const shown = matchIds ? fields.filter(f => matchIds.has(f.id)) : fields;
  return (
    <>
      {fields.length > SEARCH_FROM && (
        <div className="px-3 pb-1.5">
          <input
            value={q}
            onChange={e => setQ(e.target.value)}
            placeholder="Buscar campo o persona"
            aria-label="Buscar campo o persona"
            className="w-full border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 rounded-md px-2 py-1.5 text-sm focus:ring-2 focus:ring-campo-500 outline-none"
          />
        </div>
      )}
      {!q.trim() && (
        <MenuItem selected={fieldId == null} onClick={() => onPick(null)}>
          <span className="flex items-center gap-2"><Layers className="w-3.5 h-3.5 shrink-0" />Todos los campos</span>
        </MenuItem>
      )}
      {shown.map(f => (
        <MenuItem key={f.id} selected={f.id === fieldId} onClick={() => onPick(f.id)}>
          <span className="flex items-center gap-2"><MapPin className="w-3.5 h-3.5 shrink-0" />{f.name}</span>
          {f.peopleLabel && <span className="block pl-[22px] text-xs text-gray-400 dark:text-gray-500 truncate">{f.peopleLabel}</span>}
        </MenuItem>
      ))}
      {q.trim() && matchIds && shown.length === 0 && (
        <p className="px-3 py-2 text-sm text-gray-400">Ningún campo coincide.</p>
      )}
    </>
  );
}

const dayLabel = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d}/${m}/${String(y).slice(2)}`;
};
const rangeLabel = (c: CampaignRef) =>
  `${dayLabel(`${c.seasonYear}-09-01`)} – ${dayLabel(`${c.seasonYear + 1}-08-31`)}`;

/**
 * Campo y campaña, en la barra: es el contexto de lo que se está mirando y vale
 * para todas las pestañas. En las vistas que no dependen de ellos se atenúan.
 */
export default function ContextPickers({ view }: { view: DashboardView }) {
  const { fields, loading } = useUserFields();
  const [fieldId, setFieldId] = useSelectedField();
  const [season, setSeason] = useSelectedCampaign();
  const [overviewTab] = useOverviewTab();
  const { data } = useOverviewData(fieldId, season);
  // La lista de campañas se conserva mientras carga la nueva selección: sin
  // esto el selector parpadea en cada cambio.
  const [campaigns, setCampaigns] = useState<CampaignRef[]>([]);
  useEffect(() => { if (data?.campaigns) setCampaigns(data.campaigns); }, [data]);

  // La URL puede traer un campo al que ya no se tiene acceso.
  useEffect(() => {
    if (loading || fields.length === 0 || fieldId == null) return;
    if (!fields.some(f => f.id === fieldId)) setFieldId(null);
  }, [loading, fields, fieldId, setFieldId]);

  if (loading || fields.length === 0) return null;

  const unscoped = !SCOPED_VIEWS.has(view);
  // Hacienda del Resumen: el campo filtra, la campaña no.
  const noSeason = unscoped || (view === 'overview' && overviewTab === 'ganadero');

  const field = fields.find(f => f.id === fieldId) ?? null;
  // Las campañas vienen de la más nueva a la más vieja: la primera es la actual
  // (salvo una elegida en la URL, que el servidor también incluye).
  const selected = season === 'all' ? null : campaigns.find(c => c.seasonYear === (season ?? campaigns[0]?.seasonYear)) ?? null;
  const seasonLong = season === 'all' ? 'Todas las campañas' : selected ? `Campaña ${selected.label}` : 'Campaña';
  const seasonShort = season === 'all' ? 'Todas' : selected?.label ?? '…';

  const unscopedNote = (
    <p className="mx-3 my-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300 text-xs px-2.5 py-2">
      Esta vista no depende de esta selección: el cambio se ve en Resumen, Análisis, Actividades, Cosechas, Gastos e Ingresos.
    </p>
  );

  const seasonLabel = (
    <>
      <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span className="hidden sm:inline">{seasonLong}</span>
      <span className="sm:hidden">{seasonShort}</span>
    </>
  );

  return (
    <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
      <Dropdown
        ariaLabel={`Campo: ${field?.name ?? 'Todos los campos'}`}
        title={unscoped ? 'Esta vista no depende del campo elegido' : undefined}
        className={unscoped ? pillDimmed : `${pillBase} bg-campo-800/70 hover:bg-campo-800 border border-campo-500/50 text-white font-medium`}
        label={
          <>
            <MapIcon className="w-4 h-4 shrink-0 text-campo-200" aria-hidden="true" />
            <span className="hidden sm:inline max-w-[170px] truncate">{field?.name ?? 'Todos los campos'}</span>
            <span className="sm:hidden max-w-[72px] truncate">{field?.name ?? 'Campos'}</span>
          </>
        }
      >
        {close => (
          <>
            <FieldMenuItems fields={fields} fieldId={fieldId} onPick={id => { setFieldId(id); close(); }} />
            {unscoped && unscopedNote}
          </>
        )}
      </Dropdown>

      {campaigns.length === 1 && season !== 'all' ? (
        // Con una sola campaña no hay nada que elegir.
        <span className={noSeason ? pillDimmed : `${pillBase} bg-white text-campo-800 font-semibold`}>{seasonLabel}</span>
      ) : campaigns.length > 0 && (
        <Dropdown
          ariaLabel={seasonLong}
          title={noSeason ? 'Esta vista no depende de la campaña' : undefined}
          className={noSeason ? pillDimmed : `${pillBase} bg-white text-campo-800 hover:bg-campo-50 font-semibold shadow-sm`}
          label={seasonLabel}
        >
          {close => (
            <>
              <p className="px-3 pt-1 pb-2 text-[11px] uppercase tracking-wider font-semibold text-gray-400">
                Campaña agrícola · 1 sep → 31 ago
              </p>
              {campaigns.map((c, i) => (
                <MenuItem
                  key={c.seasonYear}
                  selected={season !== 'all' && selected?.seasonYear === c.seasonYear}
                  onClick={() => { setSeason(i === 0 ? null : c.seasonYear); close(); }}
                >
                  <span className="block font-semibold">
                    Campaña {c.label}
                    {i === 0 && (
                      <span className="ml-2 text-[10px] font-medium rounded px-1.5 py-0.5 bg-campo-100 dark:bg-campo-900/60 text-campo-700 dark:text-campo-300">actual</span>
                    )}
                  </span>
                  <span className="block text-xs text-gray-400">{rangeLabel(c)}</span>
                </MenuItem>
              ))}
              <div className="my-1 border-t border-gray-100 dark:border-gray-700" />
              <MenuItem selected={season === 'all'} onClick={() => { setSeason('all'); close(); }}>
                <span className="block font-semibold">Todas las campañas</span>
                <span className="block text-xs text-gray-400">Histórico completo</span>
              </MenuItem>
              {noSeason && unscopedNote}
            </>
          )}
        </Dropdown>
      )}
    </div>
  );
}
