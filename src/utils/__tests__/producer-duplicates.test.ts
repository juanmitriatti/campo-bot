/** Antes de crear un productor se compara con la agenda; y una asignación nueva no contesta preguntas abiertas. */
import { describe, it, expect } from 'vitest';
import { compareProducerNames } from '../entity-matcher.js';
import { isFieldPersonAssignment, sameEntityAnswer } from '../lexicon.js';

describe('compareProducerNames', () => {
  it('mismo, salvo acentos / mayúsculas / orden / forma societaria que a uno le falta', () => {
    for (const [a, b] of [
      ['Agro Sur', 'Agro Sur SA'], ['agro sur s.a.', 'Agro Sur SA'], ['Agro Sur S.R.L.', 'Agro Sur'], ['Agro Sur SAS', 'agro sur'],
      ['juan perez', 'Juan Pérez'], ['Pérez Juan', 'Juan Pérez'],
    ]) expect(compareProducerNames(a, b), `${a} / ${b}`).toBe('same');
  });
  it('parecido (tipeo, audio, espacios, otra forma societaria): se pregunta', () => {
    for (const [a, b] of [
      ['Juan Peres', 'Juan Pérez'], ['Juan Peressz', 'Juan Peres'], ['AgroSur', 'Agro Sur SA'], ['Agro Sur SRL', 'Agro Sur SA'],
      ['Jorge Gonsales', 'Jorge González'],
    ]) expect(compareProducerNames(a, b), `${a} / ${b}`).toBe('similar');
  });
  it('otra persona', () => {
    for (const [a, b] of [
      ['Ana Gómez', 'Ana Pérez'], ['Juan Pérez', 'Pedro Pérez'], ['Agro Norte', 'Agro Sur SA'], ['Pérez', 'Juan Pérez'], ['Luis Díaz', 'Rosa Quiroga'],
    ]) expect(compareProducerNames(a, b), `${a} / ${b}`).toBeNull();
  });
});

describe('isFieldPersonAssignment', () => {
  it('asignaciones completas, con su campo', () => {
    for (const t of [
      'el campo El Ombú lo trabaja Agro Sur', 'La Esperanza lo trabaja Juan Peres', 'el campo La Esperanza es de Juan Pérez',
      'el productor de El Ombú es Rosa Quiroga', 'Pérez ya no trabaja La Esperanza',
    ]) expect(isFieldPersonAssignment(t), t).toBe(true);
  });
  it('respuestas a una pregunta y consultas no lo son', () => {
    for (const t of ['Juan Pérez', 'Pérez', 'lo trabaja Juan Pérez', 'el campo La Esperanza', 'sí, es ese', 'quién lo trabaja?', 'los campos de Pérez']) {
      expect(isFieldPersonAssignment(t), t).toBe(false);
    }
  });
});

describe('sameEntityAnswer', () => {
  it('sí / no / ninguna', () => {
    for (const t of ['sí', 'si, es ese', 'es el mismo', 'dale']) expect(sameEntityAnswer(t), t).toBe('yes');
    for (const t of ['no', 'no, es otro', 'es otra']) expect(sameEntityAnswer(t), t).toBe('no');
    expect(sameEntityAnswer('fumigué el norte')).toBeNull();
  });
});
