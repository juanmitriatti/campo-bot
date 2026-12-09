import type { Finding } from '../../hooks/useReviewFindings';
import type { LivestockSubTab } from '../LivestockTab';

/**
 * A dónde lleva cada aviso de "Para revisar": la pantalla donde se ve (o se
 * corrige) lo que el aviso dice. El tipo de `ref` no alcanza — un lote con dos
 * siembras se revisa en Actividades, y uno con la superficie mal en Campos.
 *
 * Regla nueva en el backend con ref a lote o campo = su caso acá.
 */
export type ReviewTarget =
  | { view: 'activities'; highlightId: number }
  | { view: 'activities'; plotId: number; eventType: string }
  | { view: 'expenses'; highlightId: number }
  | { view: 'livestock'; subTab: LivestockSubTab }
  | { view: 'fields'; plotId?: number; fieldId?: number };

export function reviewTarget(finding: Pick<Finding, 'rule' | 'ref'>): ReviewTarget | null {
  const { rule, ref } = finding;
  if (!ref) return null;
  switch (rule) {
    case 'overlapping_plantings':
      return { view: 'activities', plotId: ref.id, eventType: 'planting' };
    case 'yield_below_expected':
      return { view: 'activities', plotId: ref.id, eventType: 'harvest' };
    case 'livestock_group_vs_individuals':
      return { view: 'livestock', subTab: 'groups' };
    case 'corral_overcapacity':
      return { view: 'livestock', subTab: 'feedlot' };
    case 'animal_event_after_exit':
      return { view: 'livestock', subTab: 'animals' };
  }
  if (ref.type === 'activity') return { view: 'activities', highlightId: ref.id };
  if (ref.type === 'expense') return { view: 'expenses', highlightId: ref.id };
  return ref.type === 'plot' ? { view: 'fields', plotId: ref.id } : { view: 'fields', fieldId: ref.id };
}
