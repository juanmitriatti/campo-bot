import { describe, it, expect, vi, beforeEach } from 'vitest';

const createMock = vi.fn().mockResolvedValue('tok-nuevo');
const findMock = vi.fn();
const markUsedMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../../services/form-session.service.js', () => ({
  formSessionService: {
    create: (...a: unknown[]) => createMock(...a),
    find: (...a: unknown[]) => findMock(...a),
    markUsed: (...a: unknown[]) => markUsedMock(...a),
  },
}));
const getSettingMock = vi.fn();
vi.mock('../../services/settings.service.js', () => ({
  getSetting: (...a: unknown[]) => getSettingMock(...a),
}));
vi.mock('../form-options.js', () => ({
  computeFormOptions: async () => ({
    plots: [{ id: 7, name: 'Norte', fieldId: 1, fieldName: 'La Esperanza', activeCrop: 'soja' }],
    fields: [{ id: 1, name: 'La Esperanza' }], corrals: [], crops: ['soja'],
    lists: { plots: [{ id: '7', title: 'Norte · soja' }], crops: [{ id: 'soja', title: 'Soja' }] },
  }),
}));
vi.mock('../form-flow-link.js', () => ({ flowMarkerFor: async () => ({}) }));

const { reofferRejectedFlow } = await import('../flow-reoffer.js');

/**
 * Prod 29 nov 2026: el error de validación llegaba como texto suelto después
 * de cerrar el formulario y había que cargar todo de nuevo.
 */
describe('reabrir el Flow que el servidor rechazó', () => {
  const session = (prefill: Record<string, unknown> = {}) => ({
    token: 'tok-viejo', user_id: 9, action: 'harvest_crop', prefill, phone: '5493415550000', used_at: null,
  });
  const typed = { flow_token: 'tok-viejo', plot_id: '7', event_date: '2026-11-29', yield_kg: '13', humidity_pct: '14' };

  beforeEach(() => {
    createMock.mockClear(); findMock.mockReset(); markUsedMock.mockClear(); getSettingMock.mockReset();
    getSettingMock.mockImplementation(async (k: string) =>
      k === 'WHATSAPP_FORM_PROVIDER' ? 'meta_flow' : k === 'WHATSAPP_FLOW_ID_HARVEST' ? 'flow_h' : k === 'WHATSAPP_FLOW_MODE' ? 'published' : null);
  });

  it('vuelve el mismo formulario con lo cargado y el error arriba; el viejo queda cerrado', async () => {
    findMock.mockResolvedValue(session());
    const items = await reofferRejectedFlow('tok-viejo', typed, 'Rinde total (kg) debe ser al menos 100.');
    expect(items).toHaveLength(1);
    const it0 = items![0] as { interactive: { type: string; body: string; fallbackText?: string; flow: { flowId: string; flowToken: string; data: Record<string, unknown> } } };
    expect(it0.interactive.type).toBe('flow');
    expect(it0.interactive.body).toMatch(/No lo guardé[\s\S]*al menos 100[\s\S]*Tus datos siguen cargados/);
    expect(it0.interactive.fallbackText).toMatch(/al menos 100/);
    expect(it0.interactive.flow.flowToken).toBe('tok-nuevo');
    expect(it0.interactive.flow.data).toMatchObject({ plot_id_init: '7', yield_kg_init: '13', humidity_pct_init: '14', event_date_init: '2026-11-29' });
    expect(markUsedMock).toHaveBeenCalledWith('tok-viejo');
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ prefill: expect.objectContaining({ __reoffers: 1 }) }));
  });

  it('no reabre sin fin: a la tercera el error va por texto (invariante 6)', async () => {
    findMock.mockResolvedValue(session({ __reoffers: 2 }));
    expect(await reofferRejectedFlow('tok-viejo', typed, 'error')).toBeNull();
    expect(createMock).not.toHaveBeenCalled();
    expect(markUsedMock).not.toHaveBeenCalled();
  });

  it('sin Flow disponible o con el token ya usado no reabre', async () => {
    findMock.mockResolvedValue({ ...session(), used_at: '2026-11-29' });
    expect(await reofferRejectedFlow('tok-viejo', typed, 'error')).toBeNull();
    findMock.mockResolvedValue(session());
    getSettingMock.mockImplementation(async () => null);
    expect(await reofferRejectedFlow('tok-viejo', typed, 'error')).toBeNull();
  });
});
