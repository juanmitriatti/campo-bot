import type { CampaignHistoryRow } from '../../hooks/useOverviewData';

const money = (v: number, prefix: string) =>
  `${v < 0 ? '−' : v > 0 ? '+' : ''}${prefix}${Math.abs(Math.round(v)).toLocaleString('es-AR')}`;

const tone = (v: number) =>
  v < 0 ? 'text-red-600 dark:text-red-400' : v > 0 ? 'text-campo-700 dark:text-campo-400' : 'text-gray-400';

/**
 * Resumen de "Todas las campañas": una fila por campaña. No se suman entre sí:
 * el resultado y el margen por cultivo se leen campaña por campaña.
 */
export default function CampaignHistory({ rows, onOpen }: {
  rows: CampaignHistoryRow[];
  onOpen: (seasonYear: number, isCurrent: boolean) => void;
}) {
  const th = 'px-4 py-2 font-semibold';
  const td = 'px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap';
  return (
    <div className="space-y-2">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Resumen histórico</h2>
      <p className="text-sm text-gray-500 dark:text-gray-400">
        Una fila por campaña, con la plata atribuida a cada una. Tocá una para abrir su resumen.
      </p>
      <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl overflow-x-auto">
        <table className="w-full text-sm min-w-[560px]">
          <thead className="bg-gray-50 dark:bg-gray-900 text-[11px] uppercase tracking-wider text-gray-500 dark:text-gray-400">
            <tr>
              <th className={`${th} text-left`}>Campaña</th>
              <th className={`${th} text-left`}>Cultivos</th>
              <th className={`${th} text-right`}>Pesos</th>
              <th className={`${th} text-right`}>Dólares</th>
              <th className={`${th} text-right`}>Todo en US$</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                key={r.seasonYear}
                onClick={() => onOpen(r.seasonYear, i === 0)}
                className="border-t border-gray-100 dark:border-gray-700 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/50"
              >
                <td className="px-4 py-3 whitespace-nowrap">
                  <button type="button" className="font-semibold text-gray-900 dark:text-gray-100">{r.label}</button>
                  {i === 0 && (
                    <span className="ml-2 text-[10px] rounded px-1.5 py-0.5 bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300">en curso</span>
                  )}
                </td>
                <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                  {r.crops.length > 0 ? r.crops.join(' · ') : r.movements > 0 ? '—' : 'Sin movimientos'}
                </td>
                <td className={`${td} ${tone(r.resultARS)}`}>{money(r.resultARS, '$ ')}</td>
                <td className={`${td} ${tone(r.resultUSD)}`}>{money(r.resultUSD, 'US$ ')}</td>
                <td className={`${td} font-semibold ${tone(r.resultUSDEq ?? 0)}`}>
                  {r.resultUSDEq == null ? '—' : money(r.resultUSDEq, 'US$ ')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
