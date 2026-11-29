import { describe, it, expect } from 'vitest';
import { FORM_DEFINITIONS, flowDefinition, type FormField } from '../form-definitions.js';
import { intRangePattern, numberPattern, helperText, flowFieldRules, FLOW_RULE_LIMITS } from '../flow-field-rules.js';
import { buildWhatsAppFlowJson } from '../whatsapp-flow-generator.js';
import { parseNumberAR } from '../../utils/number-ar.js';

/**
 * Validación dentro del WhatsApp Flow (prod 29 nov 2026: "Rinde total (kg) debe
 * ser al menos 100" llegaba como mensaje suelto DESPUÉS de cerrar el formulario).
 */
describe('reglas de campo del Flow', () => {
  it('intRangePattern acepta exactamente los enteros del rango', () => {
    for (const [lo, hi] of [[0, 50], [1, 1500], [100, 30000], [1000, 60000], [7, 7], [0, 9], [95, 105], [100, 100000000]]) {
      const re = new RegExp(`^(${intRangePattern(lo, hi)})$`);
      const probes = new Set<number>([lo, hi, lo - 1, hi + 1, lo + 1, hi - 1, 0, 9, 10, 99, 100, 999, 1000, 9999, 59999, 60001, Math.floor((lo + hi) / 2)]);
      for (const n of probes) {
        if (n < 0) continue;
        expect(re.test(String(n)), `${n} en [${lo}, ${hi}]`).toBe(n >= lo && n <= hi);
      }
      expect(re.test(`0${lo}`), 'cero a la izquierda').toBe(false);
    }
  });

  it('el caso de prod: rinde total 13 no pasa, 130000 y "130.000" sí', () => {
    const f = FORM_DEFINITIONS.harvest_crop.fields.find(x => x.key === 'yield_kg')!;
    const re = new RegExp(numberPattern(f)!);
    expect(re.test('13')).toBe(false);
    expect(re.test('99')).toBe(false);
    expect(re.test('100')).toBe(true);
    expect(re.test('130000')).toBe(true);
    expect(re.test('130.000')).toBe(true);
    expect(re.test('')).toBe(true); // es opcional
    expect(re.test('abc')).toBe(false);
    expect(helperText(f)).toBe('Mínimo 100. Va en kilos: 130 toneladas = 130000.');
  });

  it('lo que el patrón rechaza, el servidor también (nunca frena un valor válido)', () => {
    const numeric: FormField[] = [];
    for (const def of Object.values(FORM_DEFINITIONS)) {
      for (const f of flowDefinition(def).fields) {
        if (f.type === 'number') numeric.push(f);
        for (const sub of f.fields ?? []) if (sub.type === 'number') numeric.push(sub);
      }
    }
    expect(numeric.length).toBeGreaterThan(10);
    const samples = ['0', '1', '5', '13', '50', '99', '100', '150', '999', '1000', '1500', '4200', '28000', '60000', '60001',
      '130000', '1.500', '28.000', '130.000', '1.250.000', '80,5', '0,5', '0.5', '12,25', '1500000', '99999999'];
    for (const f of numeric) {
      const pattern = numberPattern(f);
      if (!pattern) continue;
      const re = new RegExp(pattern);
      for (const s of samples) {
        const n = parseNumberAR(s);
        const serverOk = n !== null && (!f.integer || Number.isInteger(n)) && (f.min === undefined || n >= f.min) && (f.max === undefined || n <= f.max);
        if (serverOk) expect(re.test(s), `${f.key}: "${s}" es válido y el Flow lo frenaba`).toBe(true);
      }
      // Un entero pelado fuera de rango nunca llega al servidor.
      if (f.min !== undefined && f.min >= 2) expect(re.test(String(Math.ceil(f.min) - 1)), `${f.key} bajo el mínimo`).toBe(false);
      if (f.max !== undefined) expect(re.test(String(Math.floor(f.max) + 1)), `${f.key} sobre el máximo`).toBe(false);
    }
  });

  it('entero: sin decimales; obligatorio: vacío no pasa', () => {
    const re = new RegExp(numberPattern({ min: 1, max: 5000, integer: true, required: true })!);
    expect(re.test('40')).toBe(true);
    expect(re.test('40,5')).toBe(false);
    expect(re.test('')).toBe(false);
    expect(re.test('0')).toBe(false);
  });

  it('todo TextInput con patrón lleva helper-text dentro del límite de Meta', () => {
    type Child = { type: string; name?: string; pattern?: string; 'helper-text'?: string; 'max-chars'?: number };
    let withPattern = 0;
    for (const def of Object.values(FORM_DEFINITIONS)) {
      const flow = buildWhatsAppFlowJson(def) as { screens: Array<{ layout: { children: Child[] } }> };
      for (const c of flow.screens[0].layout.children) {
        if (c['helper-text']) expect(c['helper-text'].length, `${def.action}.${c.name}`).toBeLessThanOrEqual(FLOW_RULE_LIMITS.helperText);
        if (!c.pattern) continue;
        withPattern++;
        expect(c['helper-text'], `${def.action}.${c.name}`).toBeTruthy();
        expect(() => new RegExp(c.pattern!)).not.toThrow();
      }
    }
    expect(withPattern).toBeGreaterThan(10);
  });

  it('texto: el largo de la columna viaja como max-chars', () => {
    expect(flowFieldRules({ key: 'notes', label: 'Observaciones', type: 'text', required: false, maxLength: 500 })).toEqual({ 'max-chars': 500 });
  });
});
