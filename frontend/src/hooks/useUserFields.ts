import { useState, useEffect } from 'react';
import { apiRequest } from '../api/client';
import { onMutation } from '../api/mutations';

export interface UserField {
  id: number;
  name: string;
  /** "Juan Pérez" o "Juan Pérez y 1 más": dueño, apoderado o productor (solo nombres). */
  peopleLabel: string | null;
}

interface MapDataResponse {
  fields: Array<{ id: number; name: string; people_label?: string | null }>;
}

export function useUserFields() {
  const [fields, setFields] = useState<UserField[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Un campo creado o renombrado tiene que aparecer en el selector de la barra.
  const [tick, setTick] = useState(0);
  useEffect(() => onMutation(() => setTick(t => t + 1)), []);

  useEffect(() => {
    let cancelled = false;
    apiRequest<MapDataResponse>('/map-data')
      .then(json => {
        if (cancelled) return;
        const sorted = [...json.fields]
          .map(f => ({ id: f.id, name: f.name, peopleLabel: f.people_label ?? null }))
          .sort((a, b) => a.name.localeCompare(b.name, 'es'));
        setFields(sorted);
      })
      .catch(err => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Error al cargar campos');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [tick]);

  return { fields, loading, error };
}
