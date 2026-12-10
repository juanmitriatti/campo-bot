import { describe, it, expect } from 'vitest';
import { TOOL_DEFINITIONS, TOOL_NAMES } from '../tool-definitions.js';
import { classifyDomain } from '../../domain/router.js';
import { FeatureGate } from '../../domain/billing/feature-gate.js';
import { AgentResponseMapper } from '../agent-response-mapper.js';
import { DESTRUCTIVE_COMMANDS } from '../../domain/destructive-commands.js';

/**
 * Invariante 2 para las personas del campo (dic 2026): comando nuevo = schema + set del router + handler
 * + el cuarto registro (`commandToFeature`). Quitar a una persona NO es una tool aparte (presupuesto del
 * bloque de tools): es `set_field_person(remove:true)`, que el mapper manda a `unlink_field_person`, un
 * comando destructivo que pasa por la confirmación de los borrados.
 */
describe('personas del campo — registros (invariante 2)', () => {
  it('set_field_person tiene schema chico (una línea + contraste) y es la ÚNICA tool nueva', () => {
    const tool = TOOL_DEFINITIONS.find((t) => t.name === 'set_field_person');
    expect(tool).toBeDefined();
    expect(TOOL_NAMES.has('set_field_person')).toBe(true);
    expect(TOOL_NAMES.has('unlink_field_person')).toBe(false); // no se le ofrece al modelo
    expect(JSON.stringify(tool).length).toBeLessThan(900); // presupuesto del bloque de tools
    expect(tool!.input_schema.required).toEqual(['person']);
  });

  it('los dos comandos ruteán al dominio de personas y están gateados por "fields"', () => {
    for (const c of ['set_field_person', 'unlink_field_person']) {
      expect(classifyDomain(c), c).toBe('field_people');
      expect(FeatureGate.commandToFeature(c), c).toBe('fields');
    }
    expect(FeatureGate.commandToFeature('open_form_field_person')).toBe('fields');
    expect(classifyDomain('open_form_field_person')).toBe('system');
  });

  it('quitar es destructivo: pasa por la confirmación', () => {
    expect(DESTRUCTIVE_COMMANDS.has('unlink_field_person')).toBe(true);
    expect(DESTRUCTIVE_COMMANDS.has('set_field_person')).toBe(false);
  });

  describe('mapeo', () => {
    const mapper = new AgentResponseMapper();
    const map = (toolName: string, toolInput: Record<string, unknown>, text: string) => {
      const [r] = mapper.mapToParseResults({ toolCalls: [{ toolName, toolInput }], text: null, truncated: false } as never, text, {});
      return ((r?.intent as { data?: Record<string, unknown> })?.data ?? {});
    };

    it('traslada campo y persona; el rol nunca viaja (único rol: productor)', () => {
      const d = map('set_field_person', { field: 'La Esperanza', person: 'Juan Pérez', role: 'dueno' }, 'el campo La Esperanza es de Juan Pérez');
      expect(d).toMatchObject({ command: 'set_field_person', fieldName: 'La Esperanza', person: 'Juan Pérez' });
      expect(d.role).toBeUndefined();
    });

    it('el schema de set_field_person no tiene rol (menos tokens en el bloque de tools)', () => {
      const tool = TOOL_DEFINITIONS.find((t) => t.name === 'set_field_person')!;
      expect(Object.keys(tool.input_schema.properties as object).sort()).toEqual(['field', 'person', 'remove']);
      const list = TOOL_DEFINITIONS.find((t) => t.name === 'list_fields')!;
      expect(Object.keys(list.input_schema.properties as object)).toEqual(['person']);
    });

    it('remove:true va a unlink_field_person (otro comando, con confirmación)', () => {
      const d = map('set_field_person', { field: 'La Esperanza', person: 'Pérez', remove: true }, 'Pérez ya no trabaja La Esperanza');
      expect(d.command).toBe('unlink_field_person');
    });

    it('pedir cargar teléfono / CUIT marca contactForm (abre el formulario; el modelo no ve el dato)', () => {
      const d = map('set_field_person', { person: 'Juan Pérez' }, 'cargale el teléfono y el CUIT a Juan Pérez');
      expect(d.contactForm).toBe(true);
    });
  });
});
