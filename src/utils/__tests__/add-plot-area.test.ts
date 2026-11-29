import { describe, it, expect } from 'vitest';
import { parseCommand } from '../parser.js';

/** Ejemplo de /guia: la superficie quedaba dentro del nombre del lote. */
describe('alta de lote con superficie (regex)', () => {
  const p = (t: string) => parseCommand(t) as Record<string, unknown> | null;
  it('«agregar lote Loma 85 hectáreas en La Esperanza» separa nombre y superficie', () => {
    expect(p('agregar lote Loma 85 hectáreas en La Esperanza')).toMatchObject({ command: 'add_plot', plotName: 'Loma', hectares: 85 });
    expect(p('agregar lote Bajo de 40 ha en La Esperanza')).toMatchObject({ plotName: 'Bajo', hectares: 40 });
  });
  it('las formas que ya andaban no cambian', () => {
    expect(p('agregar lote 2 de 100 hectáreas al campo Sur')).toMatchObject({ plotName: '2', fieldName: 'Sur', hectares: 100 });
    const plain = p('crear lote 3 en sur')!;
    expect(plain).toMatchObject({ command: 'add_plot', plotName: '3' });
    expect(plain.hectares).toBeUndefined();
  });
});
