/**
 * La sesión de un ingeniero por audio (prod, 9 dic 2026), paso a paso:
 *  - "el productor es Miguel Ávila" junto al alta del campo se perdía;
 *  - "Lote único" quedaba «úNico»;
 *  - "el cultivo que está sembrado es maíz y la última labor fue una
 *    fertilización aérea con el avión de la cooperativa" guardó una
 *    fertilización con «urea» (nadie la nombró), sin la siembra y sin el detalle;
 *  - "la dosis fueron doscientos kilos por hectárea" no quedó nunca (3 intentos);
 *  - "¿Qué corregimos?" era un texto suelto.
 * Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { standingCropPhrase, producerStatement, productStatedIn } from '../../../utils/lexicon.js';
import { addStatedFacts } from '../../../ai/agent-response-mapper.js';
import { doseStatement } from '../../../domain/agronomy/activity-continuation.js';
import { extractSlots } from '../../../middleware/slot-extractor.js';

const dbAvailable = !!process.env.DATABASE_URL;
const SAID = 'el cultivo que esta sembrado es maiz y la ultima labor que se realizo es una fertilizacion aerea con el altina de la cooperativa de ascension';
const DOSE = 'la dosis de urea que se aplico por hectarea fueron doscientos kilos por hectarea';

describe('reglas', () => {
  it('un cultivo afirmado como sembrado se reconoce; una consulta no', () => {
    expect(standingCropPhrase(SAID)).toMatch(/^maiz/);
    expect(standingCropPhrase('las hectareas son 56 y esta sembrado con el cultivo de soja')).toMatch(/soja/);
    expect(standingCropPhrase('el lote tiene trigo sembrado')).toMatch(/trigo/);
    expect(standingCropPhrase('qué cultivo está sembrado en el norte?')).toBeNull();
    expect(standingCropPhrase('fumigué el maíz')).toBeNull();
  });
  it('el productor dicho junto al campo: el nombre corta en la cláusula siguiente', () => {
    expect(producerStatement('El nombre del campo es Mariani, el productor es Miguel avila y la localidad es vedia')).toBe('Miguel avila');
    expect(producerStatement('el nombre del campo es repeto el productor es carlos condi las hectareas son cincuenta y seis y esta sembrado con soja')).toBe('carlos condi');
    expect(producerStatement('el productor se llama Juan de la Cruz')).toBe('Juan de la Cruz');
    expect(producerStatement('creá el campo Mariani en Vedia')).toBeNull();
  });
  it('un producto vale solo si el mensaje lo nombra', () => {
    expect(productStatedIn('urea', SAID)).toBe(false);
    expect(productStatedIn('urea', 'fertilicé con urea')).toBe(true);
    expect(productStatedIn('glifosato', 'tiré glifo en el norte')).toBe(true);
    expect(productStatedIn('Roundup', 'fumigué con round up')).toBe(true);
    expect(productStatedIn('2,4-D', 'apliqué 2 4 d')).toBe(true);
    expect(productStatedIn('atrazina', 'fumigué con glifosato')).toBe(false);
  });
  it('lo afirmado se suma solo junto a otros registros', () => {
    const fert = { toolName: 'log_fertilization', toolInput: { plot: 'Único', field: 'Mariani' }, toolUseId: 'a' };
    const added = addStatedFacts([fert], SAID);
    expect(added.map(c => c.toolName)).toEqual(['sow_crop', 'log_fertilization']);
    expect(added[0].toolInput).toMatchObject({ crop: 'maíz', plot: 'Único', stated_standing: true });
    // Una consulta no se convierte en una siembra.
    const query = { toolName: 'active_crop', toolInput: {}, toolUseId: 'b' };
    expect(addStatedFacts([query], 'el cultivo sembrado es maiz')).toEqual([query]);
    // Ya viene la siembra: no se duplica.
    const sow = { toolName: 'sow_crop', toolInput: { crop: 'soja' }, toolUseId: 'c' };
    expect(addStatedFacts([sow], 'esta sembrado con soja')).toEqual([sow]);
    const field = { toolName: 'add_field', toolInput: { field: 'Mariani', city: 'Vedia' }, toolUseId: 'd' };
    expect(addStatedFacts([field], 'El nombre del campo es Mariani, el productor es Miguel avila y la localidad es vedia').map(c => c.toolName))
      .toEqual(['add_field', 'set_field_person']);
  });
  it('la dosis en letras y el producto sin preposición se leen', () => {
    expect(extractSlots(DOSE)).toMatchObject({ product: 'urea', quantity: 200, unit: 'kg/ha' });
    expect(extractSlots('urea 200 kg/ha')).toMatchObject({ product: 'urea', quantity: 200, unit: 'kg/ha' });
    expect(extractSlots('un litro y medio').quantity).toBeUndefined();
    expect(doseStatement(DOSE)).toMatchObject({ quantity: 200, unit: 'kg/ha', product: 'urea' });
    expect(doseStatement('apliqué 200 kilos de urea por hectárea')).toBeNull();
    expect(doseStatement('gasté 200 mil')).toBeNull();
    // Kilos que no son de un insumo: un pesaje no es la dosis de la fumigación anterior.
    expect(doseStatement('pesé los novillos, promedio 380 kg')).toBeNull();
    expect(doseStatement('los novillos promedio 19000 kg')).toBeNull();
    expect(doseStatement('rindió 3500 kg')).toBeNull();
  });
});

describe.skipIf(!dbAvailable)('sesión del ingeniero', () => {
  let h: PipelineHarness;
  const plots = async () => (await h.q(`SELECT p.name FROM plots p JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 AND p.deleted_at IS NULL ORDER BY p.id`, [h.userId])).map(r => r.name);
  const crops = async () => (await h.q(`SELECT pc.crop, p.name FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 ORDER BY pc.id`, [h.userId])).map(r => `${String(r.crop).toLowerCase()}@${r.name}`);
  const labors = async () => (await h.q(
    `SELECT event_type, product, quantity::float AS q, unit, COALESCE(notes, '') AS notes FROM domain_events
      WHERE user_id = $1 AND deleted_at IS NULL AND event_type <> 'planting' ORDER BY id`, [h.userId]));

  beforeAll(async () => { h = await createPipelineHarness('ingeniero'); });
  afterAll(async () => { await h?.cleanup(); });
  beforeEach(async () => {
    h.fakeAgent.reset();
    await h.send('cancelar');
    await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
  });

  it('el productor dicho junto al alta del campo queda asignado', async () => {
    h.fakeAgent.enqueueTool('add_field', { field: 'Mariani', city: 'Vedia' });
    await h.send('El nombre del campo es Mariani, el productor es Miguel avila y la localidad es vedia');
    const people = await h.q(
      `SELECT pe.first_name, pe.last_name, f.name AS field FROM field_people fp JOIN people pe ON pe.id = fp.person_id JOIN fields f ON f.id = fp.field_id
        WHERE f.user_id = $1 AND fp.deleted_at IS NULL`, [h.userId]);
    expect(people.map(p => `${p.first_name} ${p.last_name} @ ${p.field}`.toLowerCase())).toEqual(['miguel avila @ mariani']);
  });

  it('«Lote único» queda «Único», no «úNico»', async () => {
    const ask = await h.tap('cmd_agregar_lote');
    expect(h.allText(ask)).toMatch(/Cómo se llama el lote/);
    await h.send('Lote único, 65 hectáreas');
    expect(await plots()).toEqual(['Único']);
  });

  it('«agregar lote Fondo 30 hectáreas» (sin coma): la superficie no queda en el nombre', async () => {
    await h.send('agregar lote Fondo 30 hectáreas');
    const rows = await h.q(`SELECT p.name, p.area_hectares::float AS ha FROM plots p JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 AND p.name ILIKE 'Fondo%'`, [h.userId]);
    expect(rows).toEqual([{ name: 'Fondo', ha: 30 }]);
    await h.q(`DELETE FROM plots WHERE id IN (SELECT p.id FROM plots p JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 AND p.name = 'Fondo')`, [h.userId]);
  });

  it('«está sembrado maíz y la última labor fue una fertilización aérea»: registra la siembra, no inventa el producto y guarda el detalle', async () => {
    h.fakeAgent.enqueueTool('log_fertilization', { crop: 'maíz', plot: 'Único', field: 'Mariani', product: 'urea', description: 'fertilización aérea con avión de la cooperativa de Ascensión' });
    const reply = h.allText(await h.send(SAID));
    // La siembra queda registrada y se dice qué se supuso.
    expect(await crops()).toEqual(['maíz@Único']);
    expect(reply).toMatch(/Siembra registrada[\s\S]*no cuándo[\s\S]*corregir siembra/);
    // La fertilización no se guarda con un producto que nadie nombró: se pregunta, con ejemplos.
    expect(await labors()).toEqual([]);
    expect(reply).toMatch(/Fertilización[\s\S]*¿qué producto\?[\s\S]*urea[\s\S]*MAP/);
    expect(reply).toMatch(/avión de la cooperativa/);

    // La respuesta con el producto y la dosis en letras cierra la labor completa.
    const done = h.allText(await h.send(DOSE));
    expect(done).toMatch(/Fertilización\* registrada[\s\S]*urea[\s\S]*200 kg\/ha[\s\S]*avión de la cooperativa/);
    const saved = await labors();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ event_type: 'fertilization', product: 'urea', q: 200, unit: 'kg/ha' });
    expect(saved[0].notes).toMatch(/avión de la cooperativa/);
  });

  it('el cultivo ya figuraba: afirmarlo de nuevo no abre otra campaña', async () => {
    h.fakeAgent.enqueueTool('log_tillage', { product: 'rolo', plot: 'Único' });
    await h.send('el cultivo que está sembrado es maíz y pasé el rolo en el único');
    expect(await crops()).toEqual(['maíz@Único']);
  });

  describe('la dosis dicha después', () => {
    beforeEach(async () => { await h.q(`DELETE FROM domain_events WHERE user_id = $1 AND event_type <> 'planting'`, [h.userId]); });

    it('completa la labor recién guardada aunque el modelo mande una corrección sin dato', async () => {
      h.fakeAgent.enqueueTool('log_fertilization', { product: 'urea', plot: 'Único' });
      await h.send('fertilicé con urea el único');
      expect((await labors())[0]).toMatchObject({ product: 'urea', q: null });
      h.fakeAgent.enqueueTool('edit_last_activity', { crop: 'maíz', activity_filter: 'fertilization' });
      const reply = h.allText(await h.send('la dosis fueron doscientos kilos por hectarea'));
      expect(reply).not.toMatch(/Qué corregimos|Ya figuraba/);
      const saved = await labors();
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ product: 'urea', q: 200, unit: 'kg/ha' });
    });

    it('una labor nueva con su dosis sigue siendo otra labor', async () => {
      h.fakeAgent.enqueueTool('log_fertilization', { product: 'urea', plot: 'Único' });
      await h.send('fertilicé con urea el único');
      h.fakeAgent.enqueueTool('log_spraying', { product: 'glifosato', quantity: 2, unit: 'lt/ha', plot: 'Único' });
      await h.send('apliqué 2 litros por hectárea de glifosato en el único');
      const saved = await labors();
      expect(saved.map(e => `${e.event_type}:${e.q ?? '-'}`)).toEqual(['fertilization:-', 'spraying:2']);
    });

    it('«¿Qué corregimos?» queda abierta y la respuesta corrige', async () => {
      await h.q(`INSERT INTO domain_events (user_id, plot_id, event_type, product, quantity, unit, event_date, created_at)
                 SELECT $1, p.id, 'fertilization', 'urea', 100, 'kg/ha', CURRENT_DATE, NOW() - interval '2 hours' FROM plots p JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 LIMIT 1`, [h.userId]);
      h.fakeAgent.enqueueTool('edit_last_activity', { activity_filter: 'fertilization' });
      expect(h.allText(await h.send('corregime la fertilización'))).toMatch(/Qué corregimos/);
      const calls = h.fakeAgent.calls.length;
      await h.send('eran 150 kg/ha');
      expect(h.fakeAgent.calls.length).toBe(calls); // la contesta el sistema, sin el modelo
      expect((await labors())[0]).toMatchObject({ q: 150, unit: 'kg/ha' });
    });
  });
});
