/**
 * Notas de Juan (dic 2026), segunda tanda:
 *  - el día que nombra una corrección o un borrado ("el gasto de ayer") dice
 *    CUÁL registro, en todos los dominios (record-reference.ts);
 *  - de la tarjeta de varios gastos se puede corregir uno solo;
 *  - gasto e ingreso van siempre al formulario antes de guardar;
 *  - dos altas de hacienda en un mensaje salen en un solo resumen;
 *  - "llovió" sin milímetros los pregunta; "cuánto gasté ayer" es solo ayer.
 * Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { setSetting } from '../../../services/settings.service.js';
import { setFormFirstForTests } from '../../../forms/form-first.js';
import { submitForm } from '../../../forms/form-submit.service.js';
import { getTodayISO } from '../../../utils/date.js';
import { referencedDay } from '../../../domain/shared/record-reference.js';
import { resolveNamedDay } from '../../../utils/query-period.js';
import type { BotResponseItem } from '../../../services/message-pipeline.js';

const dbAvailable = !!process.env.DATABASE_URL;
const today = getTodayISO();
const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

describe('el día de referencia (regla única)', () => {
  it('distingue el día que identifica del día que es dato nuevo', () => {
    expect(referencedDay('el gasto de ayer eran 90 mil')).toBe(yesterday);
    expect(referencedDay('borrá el gasto de ayer')).toBe(yesterday);
    expect(referencedDay('lo de hoy fueron 25')).toBe(today);
    expect(referencedDay('el gasto era de ayer')).toBeNull();
    expect(referencedDay('no, eran 90 mil')).toBeNull();
  });
  it('una consulta que nombra un día cubre solo ese día', () => {
    expect(resolveNamedDay('cuánto gasté ayer')).toMatchObject({ desde: yesterday, hasta: yesterday });
    expect(resolveNamedDay('cuánto gasté hoy')).toMatchObject({ desde: today, hasta: today });
    expect(resolveNamedDay('cuánto gasté desde ayer')).toBeNull();
    expect(resolveNamedDay('cuánto gasté esta semana')).toBeNull();
    expect(resolveNamedDay('cuánto gasté')).toBeNull();
  });
});

describe.skipIf(!dbAvailable)('registro identificado, revisión y resúmenes', () => {
  let h: PipelineHarness;
  let fieldId: number;
  let sur: number;

  const expenses = async () => (await h.q(
    `SELECT category, amount::float AS a, expense_date::text AS d FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId]))
    .map(r => `${r.d === today ? 'hoy' : r.d === yesterday ? 'ayer' : r.d}:${r.category}:${r.a}`);
  const addExpense = (category: string, amount: number, day: string) => h.q(
    `INSERT INTO expenses (user_id, field_id, plot_id, amount, category, description, currency, expense_date)
     VALUES ($1, $2, $3, $4, $5::text, $5::text, 'ARS', $6::date)`, [h.userId, fieldId, sur, amount, category, day]);
  const formToken = (items: BotResponseItem[]): string | null => {
    for (const i of items) for (const b of i.interactive?.buttons ?? []) {
      const url = (b as { webAppUrl?: string }).webAppUrl;
      if (url?.includes('/form/')) return url.split('/form/')[1];
    }
    return null;
  };

  beforeAll(async () => {
    await setSetting('PUBLIC_URL', 'https://campo.test');
    h = await createPipelineHarness('refreview');
    fieldId = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    sur = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 100) RETURNING id`, [fieldId]))[0] as { id: number }).id;
    await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 80)`, [fieldId]);
  });
  afterAll(async () => {
    setFormFirstForTests(null);
    await h?.cleanup();
    await setSetting('PUBLIC_URL', '');
  });
  beforeEach(async () => {
    setFormFirstForTests([]);
    h.fakeAgent.reset();
    await h.send('cancelar');
    await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM form_sessions WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM rainfall WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
    await h.q(`UPDATE user_settings SET confirm_before_save = true WHERE user_id = $1`, [h.userId]);
  });

  describe('«el gasto de ayer»', () => {
    it('corrige el gasto de AYER aunque el último cargado sea el de hoy', async () => {
      await addExpense('Combustible', 100000, yesterday);
      await addExpense('Semillas', 50000, today);
      h.fakeAgent.enqueueTool('edit_last_expense', { new_amount: 90000 });
      await h.send('el gasto de ayer eran 90 mil');
      expect(await expenses()).toEqual(['ayer:Combustible:90000', 'hoy:Semillas:50000']);
    });

    it('el día que el agente manda como fecha nueva es la referencia: no lo mueve', async () => {
      await addExpense('Combustible', 100000, yesterday);
      await addExpense('Semillas', 50000, today);
      h.fakeAgent.enqueueTool('edit_last_expense', { new_amount: 90000, new_date: yesterday });
      await h.send('el gasto de ayer eran 90 mil');
      expect(await expenses()).toEqual(['ayer:Combustible:90000', 'hoy:Semillas:50000']);
    });

    it('sin gasto ese día no cambia nada y lo dice', async () => {
      await addExpense('Semillas', 50000, today);
      h.fakeAgent.enqueueTool('edit_last_expense', { new_amount: 90000 });
      expect(h.allText(await h.send('el gasto de ayer eran 90 mil'))).toMatch(/No tengo ningún gasto cargado el[\s\S]*no cambié nada/);
      expect(await expenses()).toEqual(['hoy:Semillas:50000']);
    });

    it('dos gastos ese día: pregunta cuál y corrige solo ese', async () => {
      await addExpense('Combustible', 100000, yesterday);
      await addExpense('Semillas', 50000, yesterday);
      h.fakeAgent.enqueueTool('edit_last_expense', { new_amount: 90000 });
      const ask = await h.send('el gasto de ayer eran 90 mil');
      expect(h.allText(ask)).toMatch(/tengo 2 gastos\. ¿Cuál corrijo\? Todavía no cambié nada/);
      expect(await expenses()).toEqual(['ayer:Combustible:100000', 'ayer:Semillas:50000']);
      await h.tap(h.allButtons(ask).find(b => /Combustible/.test(b.title))!.id);
      expect(await expenses()).toEqual(['ayer:Combustible:90000', 'ayer:Semillas:50000']);
    });

    it('lo que nombra además del día achica la lista («el gasoil de ayer»)', async () => {
      await addExpense('Combustible', 100000, yesterday);
      await addExpense('Semillas', 50000, yesterday);
      h.fakeAgent.enqueueTool('edit_last_expense', { new_amount: 90000, category_filter: 'combustible' });
      await h.send('el gasto de combustible de ayer eran 90 mil');
      expect(await expenses()).toEqual(['ayer:Combustible:90000', 'ayer:Semillas:50000']);
    });

    it('borrar: la confirmación muestra el de ayer y borra ese', async () => {
      await addExpense('Combustible', 100000, yesterday);
      await addExpense('Semillas', 50000, today);
      h.fakeAgent.enqueueTool('delete_last_expense', {});
      const ask = await h.send('borrá el gasto de ayer');
      expect(h.allText(ask)).toMatch(/Combustible/);
      expect(h.allText(ask)).not.toMatch(/Semillas/);
      await h.tap(h.allButtons(ask).find(b => b.title === 'Confirmar')!.id);
      expect(await expenses()).toEqual(['hoy:Semillas:50000']);
    });

    it('sin día nombrado sigue siendo el último', async () => {
      await addExpense('Combustible', 100000, yesterday);
      await addExpense('Semillas', 50000, today);
      h.fakeAgent.enqueueTool('edit_last_expense', { new_amount: 60000 });
      await h.send('no, eran 60 mil');
      expect(await expenses()).toEqual(['ayer:Combustible:100000', 'hoy:Semillas:60000']);
    });
  });

  describe('tarjeta de varios gastos: corregir uno', () => {
    const two = () => h.fakeAgent.enqueue([
      { toolName: 'log_expense', toolInput: { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Sur' } },
      { toolName: 'log_expense', toolInput: { amount: 120000, category: 'Semillas', description: 'semillas', plot: 'Sur' } },
    ]);

    it('el elegido sale a su propia tarjeta y el resto queda esperando', async () => {
      two();
      const card = await h.send('gasté 80 lucas en gasoil y 120 en semillas en el sur');
      const edit = h.allButtons(card).find(b => b.title === 'Corregir uno')!;
      const picker = await h.tap(edit.id);
      expect(h.allText(picker)).toMatch(/¿Cuál corregimos\?/);
      const split = await h.tap(h.allButtons(picker).find(b => /Semillas/.test(b.title))!.id);
      const text = h.allText(split);
      expect(text).toMatch(/¿Confirmo este registro\?[\s\S]*Combustible/);
      expect(text).toMatch(/Semillas/);
      expect(await expenses()).toEqual([]);

      // La corrección escrita le habla al que salió de la tarjeta.
      await h.send('no, eran 130 mil');
      await h.tap(h.allButtons(split).find(b => b.title === 'Confirmar' && b.id.startsWith('mbatch_ok_'))!.id);
      expect(await expenses()).toEqual(['hoy:Combustible:80000']);
      await h.tap(h.allButtons(split).find(b => b.id.startsWith('confirm_pending'))!.id);
      expect((await expenses()).sort()).toEqual(['hoy:Combustible:80000', 'hoy:Semillas:130000']);
    });

    it('una tarjeta ya partida no se puede confirmar entera', async () => {
      two();
      const card = await h.send('gasté 80 lucas en gasoil y 120 en semillas en el sur');
      const picker = await h.tap(h.allButtons(card).find(b => b.title === 'Corregir uno')!.id);
      await h.tap(h.allButtons(picker).find(b => /Semillas/.test(b.title))!.id);
      await h.tap(h.allButtons(card).find(b => b.title === 'Confirmar todo')!.id);
      expect(await expenses()).toEqual([]);
    });
  });

  describe('gasto: formulario antes de guardar', () => {
    it('un gasto completo va al formulario cargado y se guarda al enviarlo', async () => {
      setFormFirstForTests(['log_expense', 'log_income']);
      h.fakeAgent.enqueueTool('log_expense', { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Sur' });
      const items = await h.send('gasté 80 lucas en gasoil en el sur');
      expect(h.allText(items)).toMatch(/Revisá los datos y tocá \*Registrar\*[\s\S]*Todavía no guardé nada/);
      expect(await expenses()).toEqual([]);
      const token = formToken(items)!;
      expect(token).toBeTruthy();
      const done = await submitForm(token, { amount: '80000', currency: 'ARS', category: 'Combustible', plot_id: String(sur), event_date: today });
      expect(done.ok).toBe(true);
      expect(await expenses()).toEqual(['hoy:Combustible:80000']);
    });

    it('una corrección con el formulario sin enviar no toca el gasto anterior', async () => {
      await addExpense('Semillas', 50000, today);
      setFormFirstForTests(['log_expense']);
      h.fakeAgent.enqueueTool('log_expense', { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Sur' });
      await h.send('gasté 80 lucas en gasoil en el sur');
      h.fakeAgent.enqueueTool('edit_last_expense', { new_amount: 90000 });
      // El formulario sin enviar es el borrador: vuelve cargado con el monto nuevo.
      expect(h.allText(await h.send('no, eran 90 mil'))).toMatch(/\$90\.000[\s\S]*Todavía no guardé nada/);
      expect(await expenses()).toEqual(['hoy:Semillas:50000']);
    });

    it('apagado, sigue la tarjeta de siempre', async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'Sur' });
      const items = await h.send('gasté 80 lucas en gasoil en el sur');
      expect(h.allButtons(items).some(b => b.id.startsWith('confirm_pending'))).toBe(true);
    });
  });

  describe('hacienda y lluvia', () => {
    it('dos altas en un mensaje salen en UN resumen con las dos categorías', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'add_livestock', toolInput: { category: 'vaca', count: 100, plot: 'Bajo' } },
        { toolName: 'add_livestock', toolInput: { category: 'ternero', count: 80, plot: 'Bajo' } },
      ]);
      const text = h.allText(await h.send('tengo 100 vacas y 80 terneros en el bajo'));
      expect(text).toMatch(/100 vacas/);
      expect(text).toMatch(/80 terneros/);
      expect(text).toMatch(/180 animales/);
    });

    it('«llovió» sin milímetros los pregunta y sigue con la respuesta', async () => {
      // El modelo real a veces inventa los mm (0 o 1) cuando el mensaje no trae número.
      h.fakeAgent.enqueueTool('log_rainfall', { field: 'La Esperanza', mm: 1 });
      const ask = h.allText(await h.send('llovió en La Esperanza'));
      expect(ask).toMatch(/¿Cuántos milímetros llovieron\?/);
      expect(ask).not.toMatch(/undefined/);
      await h.send('20');
      const rows = await h.q(`SELECT millimeters::float AS mm FROM rainfall WHERE user_id = $1`, [h.userId]);
      expect(rows.map(r => r.mm)).toEqual([20]);
    });
  });

  describe('consultas', () => {
    it('«cuánto gasté ayer» no trae lo de hoy aunque el agente mande days:2', async () => {
      await addExpense('Combustible', 100000, yesterday);
      await addExpense('Semillas', 50000, today);
      h.fakeAgent.enqueueTool('financial_report', { days: 2, type: 'expenses' });
      const text = h.allText(await h.send('cuánto gasté ayer'));
      expect(text).toMatch(/100\.000/);
      expect(text).not.toMatch(/Semillas/);
    });

    it('«¿y en total?» no arrastra el lote de la consulta anterior', async () => {
      await addExpense('Combustible', 100000, today);
      await h.q(`INSERT INTO expenses (user_id, field_id, amount, category, description, currency, expense_date) VALUES ($1, $2, 70000, 'Semillas', 'Semillas', 'ARS', $3)`, [h.userId, fieldId, today]);
      h.fakeAgent.enqueueTool('financial_report', { plot: 'Sur', period: 'all' });
      const text = h.allText(await h.send('y en total?'));
      expect(text).not.toMatch(/lote Sur/);
      expect(text).toMatch(/170\.000/);
    });
  });
});
