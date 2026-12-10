import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiRequest } from '../api/client';
import TabHeader from './TabHeader';

/** Órdenes de aplicación generadas (el pedido al contratista). Se guardan los datos; el PDF se arma al descargarlo. */
interface OrderProduct { product: string; dose: number | null; unit: string | null }
interface Order {
  id: number;
  number: number;
  fieldName: string;
  plotName: string;
  crop: string | null;
  hectares: number;
  contractor: string;
  ownerName: string | null;
  products: OrderProduct[];
  applicationDate: string | null;
  notes: string | null;
  generatedBy: string;
  createdAt: string;
  mine: boolean;
}
interface ListResponse { orders: Order[]; total: number }

const PAGE = 50;
const fmtDay = (iso: string) => { const [y, m, d] = iso.slice(0, 10).split('-'); return `${d}/${m}/${y}`; };
const fmtCreated = (iso: string) => new Date(iso).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
const fmtNum = (n: number) => n.toLocaleString('es-AR', { maximumFractionDigits: 2 });
export const productLine = (p: OrderProduct) => (p.dose != null ? `${p.product} — ${fmtNum(p.dose)} ${p.unit ?? ''}`.trim() : p.product);

const inputCls = 'w-full rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm text-gray-800 dark:text-gray-100 px-2 py-1.5';
const labelCls = 'block text-xs text-gray-500 dark:text-gray-300 mb-1';

export default function ApplicationOrdersTable() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const [product, setProduct] = useState('');
  const [year, setYear] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(0);

  const years = useMemo(() => {
    const now = new Date().getFullYear();
    return Array.from({ length: 6 }, (_, i) => String(now + 1 - i));
  }, []);

  const query = useMemo(() => {
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    if (product.trim()) p.set('product', product.trim());
    if (year) p.set('year', year);
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    p.set('limit', String(PAGE));
    p.set('offset', String(page * PAGE));
    return p.toString();
  }, [q, product, year, from, to, page]);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await apiRequest<ListResponse>(`/application-orders?${query}`);
      setOrders(res.orders);
      setTotal(res.total);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'No pude cargar las órdenes');
    } finally {
      setLoading(false);
    }
  }, [query]);

  // Un respiro entre tecla y consulta: los filtros de texto disparan al dejar de escribir.
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  const resetPage = <T,>(set: (v: T) => void) => (v: T) => { setPage(0); set(v); };
  const filtering = !!(q.trim() || product.trim() || year || from || to);

  const download = async (o: Order) => {
    setBusy(o.id);
    setError(null);
    try {
      const token = localStorage.getItem('accessToken');
      const res = await fetch(`/api/auth/application-orders/${o.id}/pdf`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `Error ${res.status} al descargar`);
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `orden-de-aplicacion-${o.number}-${o.plotName.replace(/[^\w-]+/g, '-')}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'No pude descargar el PDF');
    } finally {
      setBusy(null);
    }
  };

  const remove = async (o: Order) => {
    if (!window.confirm(`¿Borrar la orden N.º ${o.number} del lote ${o.plotName}? No se puede deshacer.`)) return;
    setBusy(o.id);
    try {
      await apiRequest(`/application-orders/${o.id}`, { method: 'DELETE' });
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'No pude borrar la orden');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="p-4 md:p-6">
      <TabHeader
        title="Órdenes de aplicación"
        description="El pedido que le pasás al contratista: lote, superficie, productos y dosis. Se generan desde el chat y quedan guardadas acá."
        botHint="orden de aplicación"
      />

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-4">
        <div className="col-span-2">
          <label className={labelCls} htmlFor="ord-q">Productor, contratista o lote</label>
          <input id="ord-q" className={inputCls} value={q} onChange={e => resetPage(setQ)(e.target.value)} placeholder="Buscar…" />
        </div>
        <div>
          <label className={labelCls} htmlFor="ord-product">Producto</label>
          <input id="ord-product" className={inputCls} value={product} onChange={e => resetPage(setProduct)(e.target.value)} placeholder="Ej: glifosato" />
        </div>
        <div>
          <label className={labelCls} htmlFor="ord-year">Año</label>
          <select id="ord-year" className={inputCls} value={year} onChange={e => resetPage(setYear)(e.target.value)}>
            <option value="">Todos</option>
            {years.map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2 col-span-2 md:col-span-1">
          <div>
            <label className={labelCls} htmlFor="ord-from">Desde</label>
            <input id="ord-from" type="date" className={inputCls} value={from} onChange={e => resetPage(setFrom)(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="ord-to">Hasta</label>
            <input id="ord-to" type="date" className={inputCls} value={to} onChange={e => resetPage(setTo)(e.target.value)} />
          </div>
        </div>
      </div>

      {error && (
        <div className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-md p-3 mb-3">
          {error}
        </div>
      )}

      {loading && orders.length === 0 && <div className="text-sm text-gray-500 dark:text-gray-300">Cargando órdenes…</div>}

      {!loading && orders.length === 0 && !error && (
        <div className="text-sm text-gray-600 dark:text-gray-300 border border-dashed border-gray-300 dark:border-gray-600 rounded-md p-4">
          {filtering
            ? 'No hay órdenes con esos filtros.'
            : 'Todavía no generaste ninguna orden. Escribile al bot "orden de aplicación" y te abre el formulario.'}
        </div>
      )}

      {orders.length > 0 && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-gray-500 dark:text-gray-300 border-b border-gray-200 dark:border-gray-700">
                  <th className="py-2 pr-3">N.º</th>
                  <th className="py-2 pr-3">Generada</th>
                  <th className="py-2 pr-3">Lote</th>
                  <th className="py-2 pr-3 text-right">Superficie</th>
                  <th className="py-2 pr-3">Qué aplicar</th>
                  <th className="py-2 pr-3 hidden md:table-cell">Propietario</th>
                  <th className="py-2 pr-3 hidden md:table-cell">Contratista</th>
                  <th className="py-2 pr-3 hidden lg:table-cell">Aplicación</th>
                  <th className="py-2 pr-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody>
                {orders.map(o => (
                  <tr key={o.id} className="border-b border-gray-100 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700 align-top">
                    <td className="py-2 pr-3 font-medium text-gray-800 dark:text-gray-100 tabular-nums">{o.number}</td>
                    <td className="py-2 pr-3 text-gray-600 dark:text-gray-300 whitespace-nowrap">
                      {fmtCreated(o.createdAt)}
                      <div className="text-xs text-gray-400 dark:text-gray-400">{o.generatedBy}</div>
                    </td>
                    <td className="py-2 pr-3 text-gray-800 dark:text-gray-100">
                      {o.plotName}
                      <div className="text-xs text-gray-500 dark:text-gray-300">{o.fieldName}{o.crop ? ` · ${o.crop}` : ''}</div>
                    </td>
                    <td className="py-2 pr-3 text-right text-gray-700 dark:text-gray-200 tabular-nums whitespace-nowrap">{fmtNum(o.hectares)} ha</td>
                    <td className="py-2 pr-3 text-gray-700 dark:text-gray-200">
                      {o.products.map((p, i) => <div key={i}>{productLine(p)}</div>)}
                    </td>
                    <td className="py-2 pr-3 text-gray-600 dark:text-gray-300 hidden md:table-cell">{o.ownerName ?? '—'}</td>
                    <td className="py-2 pr-3 text-gray-600 dark:text-gray-300 hidden md:table-cell">{o.contractor}</td>
                    <td className="py-2 pr-3 text-gray-600 dark:text-gray-300 hidden lg:table-cell whitespace-nowrap">{o.applicationDate ? fmtDay(o.applicationDate) : 'A coordinar'}</td>
                    <td className="py-2 pr-3 text-right whitespace-nowrap">
                      <button onClick={() => download(o)} disabled={busy === o.id} className="text-campo-600 hover:text-campo-800 text-xs font-medium disabled:opacity-50">
                        {busy === o.id ? 'Un momento…' : 'PDF'}
                      </button>
                      {o.mine && (
                        <button onClick={() => remove(o)} disabled={busy === o.id} className="ml-3 text-red-600 hover:text-red-800 dark:text-red-400 text-xs font-medium disabled:opacity-50">
                          Borrar
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between mt-3 text-xs text-gray-500 dark:text-gray-300">
            <span>{total === 1 ? '1 orden' : `${total} órdenes`}</span>
            {total > PAGE && (
              <span className="flex items-center gap-3">
                <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0} className="disabled:opacity-40">← Anteriores</button>
                <span>Página {page + 1} de {Math.ceil(total / PAGE)}</span>
                <button onClick={() => setPage(p => p + 1)} disabled={(page + 1) * PAGE >= total} className="disabled:opacity-40">Siguientes →</button>
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
