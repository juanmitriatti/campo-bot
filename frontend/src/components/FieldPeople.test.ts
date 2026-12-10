/**
 * Selector de productor agropecuario por campo (dashboard → Campos y lotes).
 * Render del estado cerrado (SSR): el DUEÑO ve el selector y las × de los chips; un MIEMBRO ve solo los
 * chips en lectura; sin productor nadie ve texto de relleno ("sin productor"). Más los helpers puros del
 * selector (agenda propia ordenada por apellido / razón social) y los mensajes de error en español.
 */
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import FieldPeople from './FieldPeople';
import SimilarProducerPrompt from './SimilarProducerPrompt';
import { similarCandidates } from '../api/fieldPeople';
import { selectableProductors, productorErrorMessage, productorSortKey, type PersonWithFields, type TreePerson } from '../api/fieldPeople';

(globalThis as { React?: unknown }).React = React; // el JSX del componente asume React en scope bajo vitest

const tree: TreePerson[] = [
  { link_id: 1, person_id: 10, kind: 'persona', role: 'productor', label: 'Juan Pérez' },
  { link_id: 2, person_id: 11, kind: 'sociedad', role: 'productor', label: 'Agro Sur S.A.' },
];
const render = (people: TreePerson[], canEdit: boolean) =>
  renderToStaticMarkup(React.createElement(FieldPeople, { fieldId: 5, fieldName: 'La Esperanza', people, canEdit, onChanged: () => {} }));

describe('FieldPeople — render cerrado', () => {
  it('dueño: chips "Nombre · Productor" con ×, y el selector para sumar otro (sin lista abierta)', () => {
    const html = render(tree, true);
    expect(html).toContain('Juan Pérez');
    expect(html).toContain('Agro Sur S.A.');
    expect(html).toContain('· Productor');
    expect(html).toContain('aria-label="Quitar a Juan Pérez"');
    expect(html).toContain('+ Otro productor');
    expect(html).not.toContain('role="listbox"'); // cerrado
    expect(html).not.toMatch(/sin productor/i);
  });

  it('dueño, campo sin productor: el selector dice "Productor agropecuario" y no hay chips', () => {
    const html = render([], true);
    expect(html).toContain('Productor agropecuario');
    expect(html).not.toContain('Quitar a');
    expect(html).not.toMatch(/sin productor/i);
  });

  it('miembro: chips de solo lectura, sin × ni selector', () => {
    const html = render(tree, false);
    expect(html).toContain('Juan Pérez');
    expect(html).not.toContain('Quitar a');
    expect(html).not.toContain('Otro productor');
    expect(html).not.toContain('role="listbox"');
  });

  it('miembro, campo sin productor: no renderiza nada de relleno', () => {
    const html = render([], false);
    expect(html).not.toMatch(/productor/i);
    expect(html).not.toContain('👤');
  });
});

const person = (id: number, first: string | null, last: string | null, business: string | null, canEdit = true): PersonWithFields => ({
  id, kind: business ? 'sociedad' : 'persona', firstName: first, lastName: last, businessName: business,
  label: business ?? `${first} ${last}`, taxId: null, phone: null, phoneLabel: null, email: null, notes: null, canEdit, fields: [],
});

describe('selectableProductors', () => {
  const agenda = [person(1, 'Juan', 'Pérez', null), person(2, null, null, 'Agro Sur S.A.'), person(3, 'Ana', 'Álvarez', null), person(4, 'Luis', 'Díaz', null, false)];
  it('solo la agenda propia, ordenada por apellido / razón social (la Á va con la A), sin los ya asignados', () => {
    expect(selectableProductors(agenda, []).map((p) => p.label)).toEqual(['Agro Sur S.A.', 'Ana Álvarez', 'Juan Pérez']);
    expect(selectableProductors(agenda, [2]).map((p) => p.id)).toEqual([3, 1]);
  });
  it('clave de orden sin acentos ni mayúsculas', () => {
    expect(productorSortKey(person(9, 'Ana', 'Álvarez', null))).toBe('alvarez ana');
  });
});

describe('"¿Quisiste decir…?" antes de crear un productor parecido', () => {
  it('ofrece usar el que ya está o crear igual', () => {
    const html = renderToStaticMarkup(React.createElement(SimilarProducerPrompt, { candidates: [{ id: 1, label: 'Juan Pérez' }], onUse: () => {}, onCreate: () => {} }));
    expect(html).toContain('¿Quisiste decir Juan Pérez?');
    expect(html).toContain('Usar Juan Pérez');
    expect(html).toContain('Crear igual');
  });
  it('lee los candidatos del error de la API', () => {
    expect(similarCandidates({ code: 'PERSON_SIMILAR', data: { candidates: [{ id: 1, label: 'Juan Pérez' }] } })).toEqual([{ id: 1, label: 'Juan Pérez' }]);
    expect(similarCandidates({ code: 'PERSON_EXISTS' })).toBeNull();
  });
});

describe('productorErrorMessage', () => {
  it('mensajes claros en español por código', () => {
    expect(productorErrorMessage({ status: 403 })).toMatch(/Solo quien compartió/);
    expect(productorErrorMessage({ status: 404 })).toMatch(/ya no existe/);
    expect(productorErrorMessage(Object.assign(new Error('Ya figura'), { status: 409 }))).toBe('Ya figura');
    expect(productorErrorMessage(new Error('boom'))).toMatch(/No pude guardar/);
  });
});
