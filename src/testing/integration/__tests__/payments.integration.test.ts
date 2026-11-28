/**
 * Comprar, deber y pagar (nov 2026, nota de Juan sobre «Gasto sin monto»).
 * El gasto es lo comprado; la condición de pago y cada pago van aparte
 * (payment.service.ts, migración 148). Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';

const dbAvailable = !!process.env.DATABASE_URL;

describe.skipIf(!dbAvailable)('comprar, deber y pagar', () => {
  let h: PipelineHarness;
  const rows = async () => (await h.q(
    `SELECT amount::float AS amount, paid_amount::float AS paid, payment_status AS status
       FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId]))
    .map(r => `${r.amount}/${r.paid}/${r.status}`);
  const payments = async () => (await h.q(
    `SELECT amount::float AS a FROM expense_payments WHERE user_id = $1 ORDER BY id`, [h.userId])).map(r => r.a);
  const buy = (extra: Record<string, unknown> = {}) =>
    h.fakeAgent.enqueueTool('log_expense', { amount: 800000, category: 'Fertilizantes', description: 'urea', plot: 'Norte', ...extra });
  const option = (items: unknown[], title: string) => h.allButtons(items as never).find(b => b.title === title)!;

  beforeAll(async () => {
    h = await createPipelineHarness('pagos');
    const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
    await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100)`, [(f[0] as { id: number }).id]);
    await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
  });
  afterAll(async () => { await h?.cleanup(); });
  beforeEach(async () => {
    await h.send('cancelar');
    await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
  });

  it('«gasté / pagué»: queda pagado sin preguntar y sin ruido', async () => {
    h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Combustible', description: 'gasoil', plot: 'Norte' });
    const items = await h.send('pagué 50 mil de gasoil en el Norte');
    expect(h.allText(items)).not.toMatch(/Cómo fue el pago/);
    expect(await rows()).toEqual(['50000/50000/paid']);
    expect(await payments()).toEqual([50000]);
  });

  it('una compra sin decir cómo se pagó: se guarda y se pregunta; no se asume pagada', async () => {
    buy();
    const items = await h.send('compré urea por 800 mil para el Norte');
    expect(h.allText(items)).toMatch(/Gasto registrado[\s\S]*¿Cómo fue el pago de los \*\$800\.000\*\?/);
    expect(h.allButtons(items).map(b => b.title)).toEqual(['Pagado', 'A crédito', 'Pago parcial', 'Pendiente de pago']);
    expect(await rows()).toEqual(['800000/0/unknown']);
    const credit = option(items, 'A crédito');
    expect(h.allText(await h.tap(credit.id))).toMatch(/queda como deuda de \*\$800\.000\* \(a crédito\)/);
    expect(await rows()).toEqual(['800000/0/credit']);
    // La misma pregunta no se contesta dos veces (ni con otra opción).
    expect(h.allText(await h.tap(option(items, 'Pagado').id))).toMatch(/ya fue procesada/);
    expect(await rows()).toEqual(['800000/0/credit']);
  });

  it('«a crédito» dicho en el mensaje: queda como deuda sin preguntar', async () => {
    buy();
    const items = await h.send('compré urea a crédito por 800 mil para el Norte');
    expect(h.allText(items)).toMatch(/A crédito: quedan \*\$800\.000\* como deuda/);
    expect(h.allText(items)).not.toMatch(/Cómo fue el pago/);
    expect(await rows()).toEqual(['800000/0/credit']);
    expect(await payments()).toEqual([]);
  });

  it('pago parcial y pagos posteriores: la compra no se duplica y el saldo baja', async () => {
    buy();
    const items = await h.send('compré urea por 800 mil para el Norte');
    expect(h.allText(await h.tap(option(items, 'Pago parcial').id))).toMatch(/¿Cuánto pagaste hasta ahora\?/);
    expect(h.allText(await h.send('300 mil'))).toMatch(/Pago registrado: \*\$300\.000\*[\s\S]*saldo de \*\$500\.000\*/);
    expect(await rows()).toEqual(['800000/300000/partial']);

    // "mis deudas" la lista con su saldo; se paga el resto desde ahí.
    const debts = await h.send('mis deudas');
    expect(h.allText(debts)).toMatch(/Compras a pagar\* — \$500\.000[\s\S]*debés \$500\.000 de \$800\.000/);
    expect(h.allText(await h.tap(h.allButtons(debts)[0].id))).toMatch(/¿Cuánto pagaste de esa compra\?/);
    // Más de lo que se debe: no se registra, se vuelve a preguntar.
    expect(h.allText(await h.send('900 mil'))).toMatch(/más de lo que debés[\s\S]*\$500\.000/);
    expect(h.allText(await h.send('500 mil'))).toMatch(/Esa compra quedó paga/);
    expect(await rows()).toEqual(['800000/800000/paid']);
    expect(await payments()).toEqual([300000, 500000]);
    expect(h.allText(await h.send('mis deudas'))).toMatch(/No tenés compras pendientes de pago/);
  });

  it('«pagué 300 mil de la urea» con esa compra a pagar: pregunta si es ESE pago, no carga otro gasto', async () => {
    buy();
    await h.send('compré urea a crédito por 800 mil para el Norte');
    h.fakeAgent.enqueueTool('log_expense', { amount: 300000, category: 'Fertilizantes', description: 'urea', plot: 'Norte' });
    const ask = await h.send('pagué 300 mil de la urea');
    expect(h.allText(ask)).toMatch(/Tenés una compra a pagar[\s\S]*¿Estos \*\$300\.000\* son el pago de esa deuda o es otro gasto\?/);
    expect(await rows()).toEqual(['800000/0/credit']);
    expect(h.allText(await h.tap(option(ask, 'Es de esa deuda').id))).toMatch(/Pago registrado[\s\S]*saldo de \*\$500\.000\*[\s\S]*No cargué un gasto nuevo/);
    // Sigue habiendo UN solo gasto: lo comprado no cambió.
    expect(await rows()).toEqual(['800000/300000/partial']);

    // La otra salida: sí era un gasto distinto.
    h.fakeAgent.enqueueTool('log_expense', { amount: 100000, category: 'Fertilizantes', description: 'urea', plot: 'Norte' });
    const again = await h.send('pagué 100 mil de urea');
    await h.tap(option(again, 'Es otro gasto').id);
    expect(await rows()).toEqual(['800000/300000/partial', '100000/100000/paid']);
  });

  it('el reporte aclara que lo comprado no es lo pagado cuando hay deudas', async () => {
    buy();
    await h.send('compré urea a crédito por 800 mil para el Norte');
    h.fakeAgent.enqueueTool('financial_report', {});
    expect(h.allText(await h.send('cuánto gasté este mes'))).toMatch(/pendiente de pago \$800\.000 \(1 compra\)[\s\S]*mis deudas/);
  });
});
