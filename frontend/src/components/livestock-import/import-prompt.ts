/**
 * Cuántas veces se le ofrece importar la hacienda desde una planilla.
 *
 * Es una comodidad del navegador (como los avisos descartados de "Para
 * revisar"), no un dato: vive en localStorage, por usuario. Si el storage falla
 * (ventana privada), simplemente no se muestra: nunca molesta de más.
 */
export const MAX_PROMPTS = 3;

export interface PromptState {
  /** Veces que se mostró. */
  shown: number;
  /** "No volver a mostrar" o ya entró al importador. */
  stopped: boolean;
}

/** Lo mínimo que se usa de Storage (así se prueba sin navegador). */
export interface Stores {
  local: Pick<Storage, 'getItem' | 'setItem'>;
  session: Pick<Storage, 'getItem' | 'setItem'>;
}

const browserStores = (): Stores => ({ local: localStorage, session: sessionStorage });
const keyOf = (userId: number) => `campo:importPrompt:${userId}`;
const sessionKeyOf = (userId: number) => `campo:importPromptSession:${userId}`;

export function readPromptState(userId: number, stores: Stores = browserStores()): PromptState {
  try {
    const raw = JSON.parse(stores.local.getItem(keyOf(userId)) ?? 'null') as Partial<PromptState> | null;
    return { shown: Math.max(0, Number(raw?.shown) || 0), stopped: raw?.stopped === true };
  } catch {
    // Sin storage no se puede contar: se trata como ya mostrado.
    return { shown: MAX_PROMPTS, stopped: true };
  }
}

function writePromptState(userId: number, state: PromptState, stores: Stores): void {
  try { stores.local.setItem(keyOf(userId), JSON.stringify(state)); } catch { /* sin memoria */ }
}

/** ¿Corresponde mostrarlo ahora? Una vez por sesión del navegador, hasta MAX_PROMPTS. */
export function shouldShowPrompt(userId: number, stores: Stores = browserStores()): boolean {
  try {
    const state = readPromptState(userId, stores);
    if (state.stopped || state.shown >= MAX_PROMPTS) return false;
    return stores.session.getItem(sessionKeyOf(userId)) === null;
  } catch {
    return false;
  }
}

/** Cuenta una vista: se llama cuando el aviso realmente se abre. */
export function markPromptShown(userId: number, stores: Stores = browserStores()): void {
  const state = readPromptState(userId, stores);
  writePromptState(userId, { ...state, shown: state.shown + 1 }, stores);
  try { stores.session.setItem(sessionKeyOf(userId), '1'); } catch { /* sin memoria */ }
}

const cardKeyOf = (userId: number) => `campo:importCard:${userId}`;

/** La tarjeta del Resumen: se descarta una vez y no vuelve (sin storage, tampoco se muestra). */
export function isCardDismissed(userId: number, stores: Stores = browserStores()): boolean {
  try { return stores.local.getItem(cardKeyOf(userId)) !== null; } catch { return true; }
}

export function dismissCard(userId: number, stores: Stores = browserStores()): void {
  try { stores.local.setItem(cardKeyOf(userId), '1'); } catch { /* sin memoria */ }
}

/** El usuario dijo que no, o ya fue al importador: no se vuelve a ofrecer. */
export function stopPrompt(userId: number, stores: Stores = browserStores()): void {
  writePromptState(userId, { ...readPromptState(userId, stores), stopped: true }, stores);
}
