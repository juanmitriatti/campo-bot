import { describe, it, expect } from 'vitest';
import { reviewTarget } from './review-target';

describe('a dónde lleva un aviso de "Para revisar"', () => {
  it('dos cultivos en un lote: a las siembras de ese lote, no a Campos', () => {
    expect(reviewTarget({ rule: 'overlapping_plantings', ref: { type: 'plot', id: 7 } }))
      .toEqual({ view: 'activities', plotId: 7, eventType: 'planting' });
  });

  it('rinde bajo: a las cosechas del lote', () => {
    expect(reviewTarget({ rule: 'yield_below_expected', ref: { type: 'plot', id: 7 } }))
      .toEqual({ view: 'activities', plotId: 7, eventType: 'harvest' });
  });

  it('los avisos de hacienda van a Hacienda', () => {
    const ref = { type: 'field' as const, id: 3 };
    expect(reviewTarget({ rule: 'livestock_group_vs_individuals', ref })).toEqual({ view: 'livestock', subTab: 'groups' });
    expect(reviewTarget({ rule: 'corral_overcapacity', ref })).toEqual({ view: 'livestock', subTab: 'feedlot' });
    expect(reviewTarget({ rule: 'animal_event_after_exit', ref })).toEqual({ view: 'livestock', subTab: 'animals' });
  });

  it('superficie y campos a medio cargar siguen en Campos, apuntando al que es', () => {
    expect(reviewTarget({ rule: 'outlier_plot_area', ref: { type: 'plot', id: 7 } })).toEqual({ view: 'fields', plotId: 7 });
    expect(reviewTarget({ rule: 'hollow_fields', ref: { type: 'field', id: 3 } })).toEqual({ view: 'fields', fieldId: 3 });
  });

  it('actividad y gasto resaltan la fila; sin ref no hay destino', () => {
    expect(reviewTarget({ rule: 'harvest_before_planting', ref: { type: 'activity', id: 9 } })).toEqual({ view: 'activities', highlightId: 9 });
    expect(reviewTarget({ rule: 'expense_without_plot', ref: { type: 'expense', id: 4 } })).toEqual({ view: 'expenses', highlightId: 4 });
    expect(reviewTarget({ rule: 'hollow_fields', ref: null })).toBeNull();
  });
});
