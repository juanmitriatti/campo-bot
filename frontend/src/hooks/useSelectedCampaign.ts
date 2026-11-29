import { useEffect, useState, useCallback } from 'react';

/** Año de campaña, 'all' = todas, null = la actual (la resuelve el servidor). */
export type SeasonSelection = number | 'all' | null;

/**
 * Reads/writes ?season=YYYY|all in the URL. `null` means "the current campaign",
 * which the server resolves — the frontend deliberately does not compute the
 * campaign window itself (utils/campaign-range.ts owns that definition).
 *
 * Same module-level shared-store shape as useSelectedField, for the same reason:
 * history.replaceState fires no event, so components would not see each other's
 * writes without it.
 */
function readFromUrl(): SeasonSelection {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('season');
  if (!raw) return null;
  if (raw === 'all') return 'all';
  const n = parseInt(raw, 10);
  return isNaN(n) ? null : n;
}

function writeToUrl(season: SeasonSelection) {
  const params = new URLSearchParams(window.location.search);
  if (season == null) params.delete('season');
  else params.set('season', String(season));
  const qs = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? '?' + qs : ''}${window.location.hash}`);
}

let current: SeasonSelection = readFromUrl();
const subscribers = new Set<(v: SeasonSelection) => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    current = readFromUrl();
    for (const fn of subscribers) fn(current);
  });
}

export function useSelectedCampaign(): [SeasonSelection, (season: SeasonSelection) => void] {
  const [season, setLocal] = useState<SeasonSelection>(current);

  useEffect(() => {
    subscribers.add(setLocal);
    if (season !== current) setLocal(current);
    return () => { subscribers.delete(setLocal); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = useCallback((v: SeasonSelection) => {
    current = v;
    writeToUrl(v);
    for (const fn of subscribers) fn(v);
  }, []);

  return [season, set];
}
