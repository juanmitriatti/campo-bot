/**
 * Notas de Juan (dic 2026) sobre dos conversaciones que dejaban datos mal:
 *  - «Dos lluvias y una corrección»: una corrección solo toca un registro si
 *    puede identificarlo sin dudas; el contexto no alcanza para modificar.
 *  - «Dos gastos en un mensaje»: interpretar → preparar → persistir, y cada
 *    gasto con SU categoría.
 * Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { getTodayISO } from '../../../utils/date.js';
import { correctionDateRole } from '../../../utils/lexicon.js';

const dbAvailable = !!process.env.DATABASE_URL;

describe('la fecha en una corrección: cuál registro o a dónde moverlo', () => {
  it('distingue referencia de destino', () => {
    expect(correctionDateRole('no, lo de hoy fueron 25')).toBe('target');
    expect(correctionDateRole('la de ayer eran 12 mm')).toBe('target');
    expect(correctionDateRole('ayer fueron 18')).toBe('target');
    expect(correctionDateRole('lo del lunes eran 30')).toBe('target');
    expect(correctionDateRole('era de ayer, no de hoy')).toBe('move');
    expect(correctionDateRole('no fue hoy, fue ayer')).toBe('move');
    expect(correctionDateRole('pasala a ayer')).toBe('move');
    expect(correctionDateRole('no, eran 25')).toBeNull();
  });
});

describe.skipIf(!dbAvailable)('correcciones y registros identificados', () => {
  let h: PipelineHarness;
  let tala: number;
  let esperanza: number;
  const today = getTodayISO();
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

  const rain = async () => (await h.q(
    `SELECT r.rainfall_date::text AS d, r.millimeters::float AS mm, f.name FROM rainfall r JOIN fields f ON f.id = r.field_id
      WHERE r.user_id = $1 ORDER BY 1, 3`, [h.userId])).map(r => `${r.d === today ? 'hoy' : r.d === yesterday ? 'ayer' : r.d}:${r.name}:${r.mm}`);
  /** Dos lluvias; la de AYER queda como la última cargada (así fallaba en prod). */
  const seedRain = async () => {
    await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm, updated_at) VALUES ($1, $2, 30, $3, 30, NOW() - interval '2 minutes')`, [h.userId, tala, today]);
    await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm, updated_at) VALUES ($1, $2, 15, $3, 15, NOW())`, [h.userId, tala, yesterday]);
  };
  const expenses = async () => (await h.q(
    `SELECT category, amount::float AS a FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId])).map(r => `${r.category}:${r.a}`);

  beforeAll(async () => {
    h = await createPipelineHarness('identified');
    tala = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Tala') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    esperanza = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 100), ($1, 'Norte', 120)`, [esperanza]);
  });
  afterAll(async () => { await h?.cleanup(); });
  beforeEach(async () => {
    await h.send('cancelar');
    await h.q(`DELETE FROM rainfall WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    await h.q(`UPDATE user_settings SET confirm_before_save = true WHERE user_id = $1`, [h.userId]);
  });

  describe('lluvia: «lo de hoy fueron 25»', () => {
    it('corrige la lluvia de HOY y no toca la de ayer (aunque ayer sea la última cargada)', async () => {
      await seedRain();
      h.fakeAgent.enqueueTool('edit_last_rainfall', { new_mm: 25, new_date: today });
      const r = h.allText(await h.send('no, lo de hoy fueron 25'));
      expect(r).toMatch(/Lluvia del [\d/]+ en El Tala corregida[\s\S]*30mm -> \*25mm\*/);
      expect(await rain()).toEqual(['ayer:El Tala:15', 'hoy:El Tala:25']);
    });

    it('igual cuando el agente NO manda la fecha (así llega en prod): «hoy» sale del mensaje', async () => {
      await seedRain();
      h.fakeAgent.enqueueTool('edit_last_rainfall', { new_mm: 25 });
      await h.send('no, lo de hoy fueron 25');
      expect(await rain()).toEqual(['ayer:El Tala:15', 'hoy:El Tala:25']);
    });

    it('la consulta de la semana no hereda el lote de la conversación anterior', async () => {
      await seedRain();
      // El usuario venía hablando del lote Norte de OTRO campo.
      h.fakeAgent.enqueueTool('log_tillage', { implement: 'rastra', plot: 'Norte' });
      await h.send('pasé la rastra en el norte');
      h.fakeAgent.enqueueTool('rainfall_report', { period: 'week', view: 'aggregate', aggregate_metric: 'mm' });
      const r = h.allText(await h.send('cuánto llovió esta semana'));
      expect(r).not.toMatch(/lote Norte/);
      expect(r).not.toMatch(/No hay lluvias/);
    });

    it('sin lluvia cargada ese día no modifica nada y lo dice', async () => {
      await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm) VALUES ($1, $2, 15, $3, 15)`, [h.userId, tala, yesterday]);
      h.fakeAgent.enqueueTool('edit_last_rainfall', { new_mm: 25, new_date: today });
      expect(h.allText(await h.send('no, lo de hoy fueron 25'))).toMatch(/No tengo ninguna lluvia cargada el[\s\S]*no cambié nada/);
      expect(await rain()).toEqual(['ayer:El Tala:15']);
    });

    it('dos campos con lluvia ese día: pregunta cuál y corrige solo ese', async () => {
      await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm) VALUES ($1, $2, 30, $4, 30), ($1, $3, 20, $4, 20)`, [h.userId, tala, esperanza, today]);
      h.fakeAgent.enqueueTool('edit_last_rainfall', { new_mm: 25, new_date: today });
      const ask = await h.send('no, lo de hoy fueron 25');
      expect(h.allText(ask)).toMatch(/tengo lluvia cargada en 2 campos[\s\S]*Todavía no cambié nada/);
      expect(await rain()).toEqual(['hoy:El Tala:30', 'hoy:La Esperanza:20']);
      const pick = h.allButtons(ask).find(b => /La Esperanza/.test(b.title))!;
      expect(h.allText(await h.tap(pick.id))).toMatch(/20mm -> \*25mm\*/);
      expect(await rain()).toEqual(['hoy:El Tala:30', 'hoy:La Esperanza:25']);
    });

    it('«era de ayer, no de hoy» sigue moviendo la última carga', async () => {
      await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm) VALUES ($1, $2, 30, $3, 30)`, [h.userId, tala, today]);
      h.fakeAgent.enqueueTool('edit_last_rainfall', { new_date: yesterday });
      await h.send('era de ayer, no de hoy');
      expect(await rain()).toEqual(['ayer:El Tala:30']);
    });

    it('una fecha que el mensaje no nombra se descarta: no mueve nada', async () => {
      await h.q(`INSERT INTO rainfall (user_id, field_id, millimeters, rainfall_date, last_added_mm) VALUES ($1, $2, 30, $3, 30)`, [h.userId, tala, today]);
      h.fakeAgent.enqueueTool('edit_last_rainfall', { new_mm: 25, new_date: yesterday });
      await h.send('no, eran 25');
      expect(await rain()).toEqual(['hoy:El Tala:25']);
    });
  });

  describe('dos gastos en un mensaje', () => {
    const two = () => h.fakeAgent.enqueue([
      { toolName: 'log_expense', toolInput: { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Sur' } },
      // El agente repite la categoría del primero: el detalle dice otra cosa.
      { toolName: 'log_expense', toolInput: { amount: 120000, category: 'Combustible', description: 'semillas', plot: 'Sur' } },
    ]);

    it('se muestran juntos y no se guarda nada hasta «Confirmar todo»; cada uno con su categoría', async () => {
      two();
      const card = await h.send('gasté 80 lucas en gasoil y 120 en semillas en el sur');
      expect(h.allText(card)).toMatch(/¿Confirmo estos 2 registros\?[\s\S]*\*Combustible\*[\s\S]*\$80\.000[\s\S]*\*Semillas\*[\s\S]*\$120\.000[\s\S]*Todavía no guardé nada/);
      expect(await expenses()).toEqual([]);
      const ok = h.allButtons(card).find(b => b.title === 'Confirmar todo')!;
      await h.tap(ok.id);
      expect(await expenses()).toEqual(['Combustible:80000', 'Semillas:120000']);
      // Doble toque: no se guardan dos veces.
      await h.tap(ok.id);
      expect(await expenses()).toEqual(['Combustible:80000', 'Semillas:120000']);
    });

    it('«Cancelar» no guarda ninguno', async () => {
      two();
      const card = await h.send('gasté 80 lucas en gasoil y 120 en semillas en el sur');
      const no = h.allButtons(card).find(b => b.title === 'Cancelar')!;
      expect(h.allText(await h.tap(no.id))).toMatch(/no guardé ninguno/);
      expect(await expenses()).toEqual([]);
    });

    it('con la confirmación desactivada se guardan directo, también con su categoría', async () => {
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      two();
      await h.send('gasté 80 lucas en gasoil y 120 en semillas en el sur');
      expect(await expenses()).toEqual(['Combustible:80000', 'Semillas:120000']);
    });

    it('sin categoría del agente, cada gasto la saca de SU detalle, no del mensaje entero', async () => {
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      h.fakeAgent.enqueue([
        { toolName: 'log_expense', toolInput: { amount: 80000, description: 'gasoil', plot: 'Sur' } },
        { toolName: 'log_expense', toolInput: { amount: 120000, description: 'semillas', plot: 'Sur' } },
      ]);
      await h.send('gasté 80 lucas en gasoil y 120 en semillas en el sur');
      expect(await expenses()).toEqual(['Combustible:80000', 'Semillas:120000']);
    });
  });
});
