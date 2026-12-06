import { describe, it, expect } from 'vitest';
import { MAX_PROMPTS, dismissCard, isCardDismissed, markPromptShown, readPromptState, shouldShowPrompt, stopPrompt, type Stores } from './import-prompt';

const memory = () => {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
};
const fresh = (): Stores => ({ local: memory(), session: memory() });

describe('aviso de importar hacienda', () => {
  it('se muestra una vez por sesión y hasta 3 veces en total', () => {
    const stores = fresh();
    expect(shouldShowPrompt(1, stores)).toBe(true);
    markPromptShown(1, stores);
    expect(shouldShowPrompt(1, stores)).toBe(false); // misma sesión: no vuelve a molestar
    for (let visit = 2; visit <= MAX_PROMPTS; visit++) {
      stores.session = memory(); // otra visita
      expect(shouldShowPrompt(1, stores)).toBe(true);
      markPromptShown(1, stores);
    }
    stores.session = memory();
    expect(readPromptState(1, stores).shown).toBe(MAX_PROMPTS);
    expect(shouldShowPrompt(1, stores)).toBe(false);
  });

  it('"no volver a mostrar" lo apaga, y cada usuario tiene su cuenta', () => {
    const stores = fresh();
    stopPrompt(1, stores);
    expect(shouldShowPrompt(1, stores)).toBe(false);
    expect(shouldShowPrompt(2, stores)).toBe(true);
  });

  it('la tarjeta del Resumen se descarta una vez y no vuelve', () => {
    const stores = fresh();
    expect(isCardDismissed(1, stores)).toBe(false);
    dismissCard(1, stores);
    expect(isCardDismissed(1, stores)).toBe(true);
    expect(isCardDismissed(2, stores)).toBe(false);
  });

  it('un storage roto nunca lo muestra', () => {
    const broken = { getItem: () => { throw new Error('bloqueado'); }, setItem: () => { throw new Error('bloqueado'); } };
    expect(shouldShowPrompt(9, { local: broken, session: broken })).toBe(false);
    expect(() => markPromptShown(9, { local: broken, session: broken })).not.toThrow();
    expect(isCardDismissed(9, { local: broken, session: broken })).toBe(true);
  });
});
