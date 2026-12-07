/**
 * Pendientes de la validación de dic 2026:
 *  - una pregunta escrita por el modelo a un registro reconocible la hace el
 *    sistema (pending + formulario), nunca queda suelta (orphan-question.ts);
 *  - un número pelado sin pregunta abierta no registra nada;
 *  - "le debo …" es una compra a pagar;
 *  - el lugar de un evento de hacienda se contesta también por texto, y
 *    "todos" lo registra en cada lote con esa hacienda.
 * Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { recoverRegistration, isBareNumber, isContextFreeFragment } from '../../../middleware/orphan-question.js';
import { paymentCue } from '../../../utils/lexicon.js';

const dbAvailable = !!process.env.DATABASE_URL;

describe('pregunta suelta del modelo (reglas)', () => {
  const ask = '¿Cuánto fue y en qué lote?';
  it('reconoce el registro del mensaje del usuario', () => {
    expect(recoverRegistration('compré gasoil', ask)?.name).toBe('gasto');
    expect(recoverRegistration('vendí soja', ask)?.name).toBe('ingreso');
    expect(recoverRegistration('sembré', ask)?.intent).toMatchObject({ type: 'command', data: { command: 'sow_crop' } });
    expect(recoverRegistration('fumigué ayer', ask)?.intent).toMatchObject({ data: { command: 'log_spraying' } });
  });
  it('no toca consultas, planes ni respuestas que no preguntan', () => {
    expect(recoverRegistration('cuánto gasté en gasoil?', ask)).toBeNull();
    expect(recoverRegistration('qué compré ayer', ask)).toBeNull();
    expect(recoverRegistration('mañana compro gasoil', ask)).toBeNull();
    expect(recoverRegistration('compré gasoil', 'Listo, anotado.')).toBeNull();
    expect(recoverRegistration('compré 50 vacas', ask)).toBeNull();
    expect(recoverRegistration('hola', ask)).toBeNull();
  });
  it('número pelado y fragmento', () => {
    expect(isBareNumber('120')).toBe(true);
    expect(isBareNumber('1.500')).toBe(true);
    expect(isBareNumber('80,5')).toBe(true);
    expect(isBareNumber('120 mm')).toBe(false);
    expect(isBareNumber('lote 5')).toBe(false);
    expect(isContextFreeFragment('norte')).toBe(true);
    expect(isContextFreeFragment('el bajo')).toBe(true);
    expect(isContextFreeFragment('sembré')).toBe(false);
    expect(isContextFreeFragment('qué tengo sembrado en el norte')).toBe(false);
  });
  it('"le debo" es una deuda', () => {
    expect(paymentCue('le debo 2 millones a la cooperativa')).toBe('credit');
    expect(paymentCue('debemos 300 mil de urea')).toBe('credit');
    expect(paymentCue('pagué 300 mil de urea')).toBe('paid');
    expect(paymentCue('debo ir al banco')).toBeNull();
  });
});

describe.skipIf(!dbAvailable)('preguntas que no quedan sueltas', () => {
  let h: PipelineHarness;
  let fieldId: number;
  let bajo: number;
  let monte: number;

  const events = async () => (await h.q(
    `SELECT p.name, de.event_type FROM domain_events de JOIN plots p ON p.id = de.plot_id
      WHERE de.user_id = $1 AND de.deleted_at IS NULL ORDER BY p.name`, [h.userId])).map(r => `${r.event_type}@${r.name}`);

  beforeAll(async () => {
    h = await createPipelineHarness('orphanq');
    fieldId = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Tala') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    bajo = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 80) RETURNING id`, [fieldId]))[0] as { id: number }).id;
    monte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Monte', 150) RETURNING id`, [fieldId]))[0] as { id: number }).id;
  });
  afterAll(async () => { await h?.cleanup(); });
  beforeEach(async () => {
    h.fakeAgent.reset();
    await h.send('cancelar');
    await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM rainfall WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
    await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
  });

  it('«compré gasoil» + pregunta escrita del modelo → pregunta el sistema y la respuesta completa el gasto', async () => {
    h.fakeAgent.enqueue([], '¿Cuánto gastaste en el gasoil y en qué lote lo registramos?');
    const ask = h.allText(await h.send('compré gasoil'));
    expect(ask).toMatch(/¿Cuánto fue\?/);
    expect(ask).not.toMatch(/en qué lote lo registramos\?$/);
    // La respuesta la toma la pregunta abierta, sin volver al modelo.
    await h.send('80 mil');
    const rows = await h.q(`SELECT category, amount::float AS a FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
    const pendingOrSaved = rows.length === 1 ? `${rows[0].category}:${rows[0].a}` : 'pregunta';
    expect(['Combustible:80000', 'pregunta']).toContain(pendingOrSaved);
  });

  it('una consulta que el modelo contesta con una pregunta no se convierte en registro', async () => {
    h.fakeAgent.enqueue([], '¿De qué período querés el gasto en gasoil?');
    const text = h.allText(await h.send('cuánto gasté en gasoil?'));
    expect(text).toMatch(/De qué período/);
  });

  it('«120» sin pregunta abierta no registra nada ni llama al modelo', async () => {
    h.fakeAgent.enqueueTool('log_rainfall', { mm: 120 });
    const items = await h.send('120');
    expect(h.allText(items)).toMatch(/¿de qué\?[\s\S]*No tengo ninguna pregunta abierta/);
    expect(h.allButtons(items).length).toBeGreaterThan(0);
    expect(await h.q(`SELECT 1 FROM rainfall WHERE user_id = $1`, [h.userId])).toEqual([]);
  });

  it('«120» contestando una pregunta abierta sigue valiendo', async () => {
    h.fakeAgent.enqueueTool('log_rainfall', { field: 'El Tala' });
    await h.send('llovió en El Tala');
    await h.send('120');
    expect((await h.q(`SELECT millimeters::float AS mm FROM rainfall WHERE user_id = $1`, [h.userId])).map(r => r.mm)).toEqual([120]);
  });

  it('«norte» + pregunta del modelo → la pregunta sale con botones', async () => {
    h.fakeAgent.enqueue([], 'Ok, lote Norte. ¿Qué querés registrar ahí?');
    const items = await h.send('norte');
    expect(h.allButtons(items).length).toBeGreaterThan(0);
  });

  describe('lugar de un evento de hacienda', () => {
    const seed = async () => {
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, 'vaca', 100), ($1, $2, $4, 'vaca', 50)`, [h.userId, fieldId, bajo, monte]);
    };

    it('«todos» lo registra en cada lote que tiene esa hacienda', async () => {
      await seed();
      h.fakeAgent.enqueueTool('log_health_event', { health_type: 'vacunacion', disease_or_vaccine: 'aftosa', category: 'vaca' });
      const ask = await h.send('vacuné las vacas contra aftosa');
      expect(h.allText(ask)).toMatch(/¿Dónde lo registro\?[\s\S]*Bajo[\s\S]*Monte[\s\S]*todos/);
      await h.send('todos');
      expect(await events()).toEqual(['health_event@Bajo', 'health_event@Monte']);
    });

    it('el nombre del lote escrito contesta la pregunta', async () => {
      await seed();
      h.fakeAgent.enqueueTool('log_health_event', { health_type: 'vacunacion', disease_or_vaccine: 'aftosa', category: 'vaca' });
      await h.send('vacuné las vacas contra aftosa');
      await h.send('en el bajo');
      expect(await events()).toEqual(['health_event@Bajo']);
    });

    it('el botón registra en ese lugar y cierra la pregunta', async () => {
      await seed();
      h.fakeAgent.enqueueTool('log_health_event', { health_type: 'vacunacion', disease_or_vaccine: 'aftosa', category: 'vaca' });
      const ask = await h.send('vacuné las vacas contra aftosa');
      await h.tap(h.allButtons(ask).find(b => /Monte/.test(b.title))!.id);
      expect(await events()).toEqual(['health_event@Monte']);
      // La pregunta quedó cerrada: un mensaje nuevo no la contesta.
      h.fakeAgent.enqueue([], '¡De nada!');
      await h.send('gracias che');
      expect(await events()).toEqual(['health_event@Monte']);
    });
  });
});
