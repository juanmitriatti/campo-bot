import { useState, useEffect, useCallback } from 'react';

export type OverviewTab = 'resumen' | 'agronomico' | 'ganadero';

const VALID_TABS: ReadonlyArray<OverviewTab> = ['resumen', 'agronomico', 'ganadero'];

function readTabFromUrl(): OverviewTab {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('overview');
  if (raw && (VALID_TABS as ReadonlyArray<string>).includes(raw)) {
    return raw as OverviewTab;
  }
  return 'resumen';
}

function writeTabToUrl(tab: OverviewTab) {
  const params = new URLSearchParams(window.location.search);
  if (tab === 'resumen') {
    params.delete('overview');
  } else {
    params.set('overview', tab);
  }
  const qs = params.toString();
  const next = `${window.location.pathname}${qs ? '?' + qs : ''}${window.location.hash}`;
  window.history.replaceState(null, '', next);
}

// Compartido (como campo y campaña): los selectores de la barra necesitan saber
// en qué pestaña del Resumen está el usuario.
const subscribers = new Set<(t: OverviewTab) => void>();

export function useOverviewTab(): [OverviewTab, (tab: OverviewTab) => void] {
  const [tab, setTabState] = useState<OverviewTab>(readTabFromUrl);

  useEffect(() => {
    subscribers.add(setTabState);
    setTabState(readTabFromUrl());
    // Keep state synced with browser back/forward navigation
    const onPop = () => setTabState(readTabFromUrl());
    window.addEventListener('popstate', onPop);
    return () => {
      subscribers.delete(setTabState);
      window.removeEventListener('popstate', onPop);
    };
  }, []);

  const setTab = useCallback((next: OverviewTab) => {
    writeTabToUrl(next);
    for (const fn of subscribers) fn(next);
  }, []);

  return [tab, setTab];
}
