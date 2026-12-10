/**
 * Productor agropecuario del campo: frases del usuario (lexicon, invariante 4) y ruteo del parser. El
 * `list_fields` genérico tenía regex sin anclar: "cuántos campos tiene Pérez" listaba TODOS los campos.
 * Un solo rol visible: dueño, apoderado, productor, arrendatario y cliente son TODOS el productor.
 */
import { describe, it, expect } from 'vitest';
import { extractFieldsOfPerson, fieldPersonRoleCue, asksForContactData } from '../lexicon.js';
import { parseCommand } from '../parser.js';

describe('fieldPersonRoleCue (un solo rol visible: productor)', () => {
  it('todos los sinónimos son el productor agropecuario', () => {
    for (const t of ['el dueño del campo', 'es la propietaria', 'Ana es apoderada', 'el productor es Pérez', 'el arrendatario',
      'Pérez lo trabaja', 'cliente Pérez en La Esperanza', 'ya no trabaja La Esperanza', 'dueño y apoderado']) {
      expect(fieldPersonRoleCue(t), t).toBe('productor');
    }
  });
  it('sin ninguna de esas palabras no hay rol', () => {
    expect(fieldPersonRoleCue('el campo La Esperanza es de Juan')).toBeNull();
  });
});

describe('asksForContactData', () => {
  it('pide cargar teléfono / CUIT / email', () => {
    for (const t of ['cargale el teléfono y el CUIT a Juan Pérez', 'agregale el mail a Rosa', 'anotá el DNI de Pérez', 'actualizá el celular de García']) {
      expect(asksForContactData(t), t).toBe(true);
    }
    for (const t of ['el campo La Esperanza es de Juan Pérez', 'los campos de Pérez', 'llamó por teléfono']) {
      expect(asksForContactData(t), t).toBe(false);
    }
  });
});

describe('extractFieldsOfPerson', () => {
  const ok: Array<[string, string, string | null]> = [
    ['los campos de perez', 'perez', null],
    ['campos de garcia', 'garcia', null],
    ['listame los campos de perez', 'perez', null],
    ['que campos tengo de garcia', 'garcia', null],
    ['que campos tiene garcia?', 'garcia', null],
    ['cuantos campos tiene perez', 'perez', null],
    ['campos a nombre de juan perez', 'juan perez', null],
    ['los campos de la esperanza sa', 'esperanza sa', null],
    ['campos donde perez es apoderado', 'perez', 'productor'],
    ['los campos de perez como productor', 'perez', 'productor'],
    ['los campos del productor perez', 'perez', 'productor'],
  ];
  for (const [text, person, role] of ok) {
    it(`«${text}» → ${person}${role ? ` (${role})` : ''}`, () => {
      const r = extractFieldsOfPerson(text);
      expect(r?.role ?? null).toBe(role);
      expect(r?.person).toBe(person);
    });
  }

  const no = [
    'mis campos', 'que campos tengo', 'cuantos campos tengo', 'ver campos', 'campos de mi familia',
    'los campos de la zona', 'campos del grupo norte', 'lotes del campo norte', 'campos de 300 ha',
    'info del campo la esperanza', 'el campo la esperanza es de juan perez',
  ];
  for (const text of no) {
    it(`«${text}» no es "los campos de una persona"`, () => {
      expect(extractFieldsOfPerson(text)).toBeNull();
    });
  }
});

describe('parseCommand → list_fields', () => {
  it('con persona: lleva `person` y NO cae en el listado genérico', () => {
    expect(parseCommand('Los campos de Pérez')).toMatchObject({ command: 'list_fields', person: 'perez' });
    expect(parseCommand('¿Cuántos campos tiene García?')).toMatchObject({ command: 'list_fields', person: 'garcia' });
    expect(parseCommand('qué campos tengo de García')).toMatchObject({ command: 'list_fields', person: 'garcia' });
    expect(parseCommand('campos donde Pérez es apoderado')).toMatchObject({ command: 'list_fields', person: 'perez' });
  });
  it('sin persona: el listado de siempre, sin `person`', () => {
    for (const t of ['mis campos', 'qué campos tengo', 'cuántos campos tengo', 'ver mis campos']) {
      const r = parseCommand(t);
      expect(r?.command, t).toBe('list_fields');
      expect(r?.person, t).toBeUndefined();
    }
  });
});
