// El registro que una corrección o un borrado identificó sin dudas.
//
// "El último gasto / ingreso / actividad / lluvia" se busca en muchos lugares
// (el handler, la vista previa del borrado, el servicio que edita). Cuando el
// mensaje nombra CUÁL registro ("el gasto de ayer"), `record-reference.ts` lo
// resuelve una vez y lo fija acá: mientras corre ese comando, todas las
// búsquedas de "el último" de ese tipo devuelven ESE registro. Así ninguna
// consulta puede caer por su cuenta en el más reciente.
//
// Sin dependencias, para que lo pueda importar la capa de datos.
import { AsyncLocalStorage } from 'node:async_hooks';

export type PinKind = 'expense' | 'income' | 'event' | 'rainfall';
export interface RecordPin { kind: PinKind; id: number }

const store = new AsyncLocalStorage<RecordPin>();

export function runWithPin<T>(pin: RecordPin | null | undefined, fn: () => Promise<T>): Promise<T> {
  return pin ? store.run(pin, fn) : fn();
}

/** Id fijado para este tipo de registro en el comando en curso, o null. */
export function pinnedId(kind: PinKind): number | null {
  const pin = store.getStore();
  return pin && pin.kind === kind ? pin.id : null;
}
