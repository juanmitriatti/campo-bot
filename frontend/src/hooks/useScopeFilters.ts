import { useEffect, useRef, useState, useCallback } from 'react';
import { useSelectedField } from './useSelectedField';
import { useSelectedCampaign } from './useSelectedCampaign';
import { useOverviewData } from './useOverviewData';

export interface ScopeFilters {
  /** Campo de la barra, como valor de filtro ('' = todos). */
  fieldId: string;
  dateFrom: string;
  dateTo: string;
  /** false mientras no se sabe la ventana de la campaña: no pedir datos todavía. */
  ready: boolean;
  /** No se pudo saber la ventana de la campaña: se muestra todo y se avisa. */
  unresolved: boolean;
  allCampaigns: boolean;
  campaignLabel: string;
  campaignFrom: string;
  campaignTo: string;
  /** El usuario cambió las fechas a mano en esta vista. */
  custom: boolean;
  /** Mostrar los inputs de fecha. */
  editingDates: boolean;
  editDates: () => void;
  setDates: (from: string, to: string) => void;
  /** Volver a las fechas de la campaña elegida. */
  resetDates: () => void;
}

/**
 * El filtro de una tabla = el campo y la campaña de la barra, en vivo. Las
 * fechas propias de la tabla son una excepción que se borra al cambiar de
 * campaña. La ventana la resuelve el servidor (utils/campaign-range.ts).
 */
export function useScopeFilters(): ScopeFilters {
  const [selectedField] = useSelectedField();
  const [season] = useSelectedCampaign();
  const { data, error } = useOverviewData(selectedField, season);
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null);
  const [editing, setEditing] = useState(false);

  const lastSeason = useRef(season);
  useEffect(() => {
    if (lastSeason.current === season) return;
    lastSeason.current = season;
    setCustom(null);
    setEditing(false);
  }, [season]);

  const all = season === 'all';
  const campaignFrom = all ? '' : data?.campaign.from ?? '';
  const campaignTo = all ? '' : data?.campaign.to ?? '';

  const resetDates = useCallback(() => { setCustom(null); setEditing(false); }, []);

  return {
    fieldId: selectedField != null ? String(selectedField) : '',
    dateFrom: custom ? custom.from : campaignFrom,
    dateTo: custom ? custom.to : campaignTo,
    // Si el Resumen falla, la tabla igual carga (sin filtro de fecha).
    ready: all || custom != null || data != null || error != null,
    unresolved: !all && custom == null && data == null && error != null,
    allCampaigns: all,
    campaignLabel: all ? 'Todas' : data?.campaign.label ?? '',
    campaignFrom,
    campaignTo,
    custom: custom != null,
    editingDates: editing || custom != null,
    editDates: () => setEditing(true),
    setDates: (from, to) => setCustom({ from, to }),
    resetDates,
  };
}
