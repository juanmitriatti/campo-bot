/**
 * Órdenes de aplicación (dic 2026): el pedido al contratista.
 *  - "orden de aplicación" / "receta de aplicación" abre el formulario, sin IA;
 *  - el formulario guarda la orden y devuelve el PDF; NO registra ninguna labor;
 *  - la superficie no pasa la del lote; sin propietario se toma el productor del campo;
 *  - el PDF dice quién la generó; los datos quedan para consultar y filtrar;
 *  - otro usuario no la ve.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { setSetting } from '../../../services/settings.service.js';
import { submitForm } from '../../../forms/form-submit.service.js';
import { applicationOrderService, normalizeOrderProducts } from '../../../domain/application-orders/application-order.service.js';
import { buildApplicationOrderPdf, productTotal } from '../../../services/reports/application-order-pdf.js';
import { APPLICATION_ORDER_RE, APPLICATION_ORDER_LIST_RE } from '../../../utils/lexicon.js';
import type { BotResponseItem } from '../../../types/index.js';

const dbAvailable = !!process.env.DATABASE_URL;
const norm = (t: string) => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

describe('reglas', () => {
  it('pedir una orden abre el formulario; hablar de plata o de una labor hecha, no', () => {
    for (const t of ['orden de aplicación', 'podes crearme una receta de aplicacion para un campo', 'quiero generar una orden de aplicación para el lote norte', 'receta agronómica'])
      expect(APPLICATION_ORDER_RE.test(norm(t)), t).toBe(true);
    for (const t of ['pagué la receta agronómica 50 mil', 'fumigué el norte con glifosato', 'orden de compra de gasoil'])
      expect(APPLICATION_ORDER_RE.test(norm(t)), t).toBe(false);
    for (const t of ['mis órdenes de aplicación', 'ver las recetas de aplicación', 'ordenes de aplicacion'])
      expect(APPLICATION_ORDER_LIST_RE.test(norm(t)), t).toBe(true);
    expect(APPLICATION_ORDER_LIST_RE.test(norm('orden de aplicación'))).toBe(false);
  });
  it('los productos sin nombre se descartan y la unidad solo vale con dosis', () => {
    expect(normalizeOrderProducts([{ product: ' glifosato ', dose: 2, unit: 'lt/ha' }, { product: '', dose: 5, unit: 'kg/ha' }, { product: 'aceite', dose: null, unit: 'lt/ha' }]))
      .toEqual([{ product: 'glifosato', dose: 2, unit: 'lt/ha' }, { product: 'aceite', dose: null, unit: null }]);
  });
  it('el total a preparar sale de la dosis por hectárea', () => {
    expect(productTotal(2, 'lt/ha', 50)).toBe('100 lt');
    expect(productTotal(200, 'kg/ha', 65)).toMatch(/^13\.000 kg$/);
    expect(productTotal(null, null, 50)).toBe('—');
  });
});

describe.skipIf(!dbAvailable)('órdenes de aplicación', () => {
  let h: PipelineHarness;
  let other: PipelineHarness;
  let fieldId: number;
  let norte: number;

  const formToken = (items: BotResponseItem[]): string | null => {
    for (const i of items) for (const b of i.interactive?.buttons ?? []) {
      const url = (b as { webAppUrl?: string }).webAppUrl;
      if (url?.includes('/form/')) return url.split('/form/')[1];
    }
    return null;
  };
  const orders = () => h.q(`SELECT * FROM application_orders WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId]);
  const openForm = async () => {
    const calls = h.fakeAgent.calls.length;
    const token = formToken(await h.send('podes crearme una receta de aplicacion para un campo'));
    expect(h.fakeAgent.calls.length).toBe(calls); // sin IA
    expect(token).toBeTruthy();
    return token!;
  };

  beforeAll(async () => {
    await setSetting('PUBLIC_URL', 'https://campo.test');
    h = await createPipelineHarness('ordenes');
    other = await createPipelineHarness('ordenes2');
    await h.q(`UPDATE users SET name = 'Matías', last_name = 'Di Plácido' WHERE id = $1`, [h.userId]);
    fieldId = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Mariani') RETURNING id`, [h.userId]))[0] as { id: number }).id;
    norte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 65) RETURNING id`, [fieldId]))[0] as { id: number }).id;
    await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 40)`, [fieldId]);
  });
  afterAll(async () => {
    await h?.q(`DELETE FROM application_orders WHERE user_id = $1`, [h.userId]);
    await h?.cleanup();
    await other?.cleanup();
    await setSetting('PUBLIC_URL', '');
  });
  beforeEach(async () => {
    h.fakeAgent.reset();
    await h.send('cancelar');
    await h.q(`DELETE FROM application_orders WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
  });

  it('el formulario guarda la orden, devuelve el PDF y no registra ninguna labor', async () => {
    const token = await openForm();
    const done = await submitForm(token, {
      plot_id: String(norte), hectares: '50', contractor: 'Cooperativa de Ascensión', owner: 'Miguel Ávila',
      product_1: 'urea', dose_1: '200', unit_1: 'kg/ha', product_2: 'glifosato', dose_2: '2', unit_2: 'lt/ha',
      notes: 'Aplicación aérea',
    });
    expect(done.ok, JSON.stringify(done)).toBe(true);
    if (!done.ok) return;
    expect(done.message).toMatch(/Orden de aplicación N\.º 1[\s\S]*Norte[\s\S]*50 ha[\s\S]*urea — 200 kg\/ha[\s\S]*Cooperativa de Ascensión[\s\S]*Miguel Ávila/);
    expect(done.message).toMatch(/la labor no quedó registrada/);
    expect(done.response?.attachment?.filename).toMatch(/^Orden de aplicacion 1 - Norte\.pdf$/);
    expect(done.response?.attachment?.buffer.subarray(0, 4).toString()).toBe('%PDF');

    const saved = await orders();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      order_number: 1, plot_name: 'Norte', field_name: 'Mariani', contractor: 'Cooperativa de Ascensión', owner_name: 'Miguel Ávila',
      generated_by: 'Matías Di Plácido', notes: 'Aplicación aérea',
    });
    expect(Number(saved[0].hectares)).toBe(50);
    expect(saved[0].products).toEqual([{ product: 'urea', dose: 200, unit: 'kg/ha' }, { product: 'glifosato', dose: 2, unit: 'lt/ha' }]);
    // Es un pedido: no hay fumigación ni fertilización cargada.
    expect(await h.q(`SELECT id FROM domain_events WHERE user_id = $1`, [h.userId])).toEqual([]);
  });

  it('sin superficie toma el lote entero; sin propietario, el productor del campo; el número es correlativo', async () => {
    const { PeopleService } = await import('../../../domain/people/people.service.js');
    await new PeopleService().assignToField(Number(h.userId), fieldId, { person: { kind: 'persona', firstName: 'Miguel', lastName: 'Avila' } } as never, 'productor');
    const first = await applicationOrderService.create(Number(h.userId), { plotId: norte, contractor: 'Pérez', products: [{ product: 'urea', dose: null, unit: null }] });
    const second = await applicationOrderService.create(Number(h.userId), { plotId: norte, contractor: 'Pérez', products: [{ product: 'MAP', dose: 80, unit: 'kg/ha' }] });
    expect(first).toMatchObject({ order_number: 1, hectares: 65, owner_name: 'Miguel Avila' });
    expect(second.order_number).toBe(2);
  });

  it('más superficie que el lote se rechaza en el formulario y no guarda nada', async () => {
    const token = await openForm();
    const done = await submitForm(token, { plot_id: String(norte), hectares: '90', contractor: 'Pérez', product_1: 'urea' });
    expect(done.ok).toBe(false);
    if (!done.ok) expect(done.error).toMatch(/tiene 65 ha/);
    expect(await orders()).toEqual([]);
  });

  it('una dosis sin unidad o sin producto se rechaza con el motivo', async () => {
    const token = await openForm();
    const done = await submitForm(token, { plot_id: String(norte), contractor: 'Pérez', product_1: 'urea', dose_1: '200' });
    expect(done.ok).toBe(false);
    if (!done.ok) expect(done.error).toMatch(/unidad de la dosis 1/);
    expect(await orders()).toEqual([]);
  });

  it('el PDF se arma de nuevo desde los datos guardados y dice quién la generó', async () => {
    const order = await applicationOrderService.create(Number(h.userId), { plotId: norte, hectares: 50, contractor: 'Pérez', products: [{ product: 'urea', dose: 200, unit: 'kg/ha' }] });
    const again = await applicationOrderService.getForUser(Number(h.userId), order.id);
    expect(again?.generated_by).toBe('Matías Di Plácido');
    const pdf = await buildApplicationOrderPdf(again!);
    expect(pdf.buffer.length).toBeGreaterThan(800);
    expect(pdf.filename).toBe('Orden de aplicacion 1 - Norte.pdf');
  });

  it('se filtran por productor, producto, año y fecha; otro usuario no las ve ni las borra', async () => {
    const uid = Number(h.userId);
    const a = await applicationOrderService.create(uid, { plotId: norte, contractor: 'Cooperativa', ownerName: 'Miguel Ávila', products: [{ product: 'Urea', dose: 200, unit: 'kg/ha' }], applicationDate: '2026-12-15' });
    await applicationOrderService.create(uid, { plotId: norte, contractor: 'Pérez', ownerName: 'Carlos Condi', products: [{ product: 'glifosato', dose: 2, unit: 'lt/ha' }], applicationDate: '2025-10-02' });
    const count = async (f: Parameters<typeof applicationOrderService.list>[1]) => (await applicationOrderService.list(uid, f)).total;
    expect(await count({})).toBe(2);
    expect(await count({ q: 'avila' })).toBe(1);        // sin tilde encuentra «Ávila»
    expect(await count({ q: 'cooperativa' })).toBe(1);
    expect(await count({ product: 'UREA' })).toBe(1);
    expect(await count({ year: 2025 })).toBe(1);
    expect(await count({ from: '2026-12-01', to: '2026-12-31' })).toBe(1);
    expect(await count({ product: 'atrazina' })).toBe(0);

    const stranger = Number(other.userId);
    expect((await applicationOrderService.list(stranger, {})).total).toBe(0);
    expect(await applicationOrderService.getForUser(stranger, a.id)).toBeNull();
    expect(await applicationOrderService.remove(stranger, a.id)).toBe(false);
    expect(await applicationOrderService.remove(uid, a.id)).toBe(true);
    expect(await count({})).toBe(1);
  });

  it('«mis órdenes de aplicación» las lista sin IA y el botón devuelve el PDF', async () => {
    const order = await applicationOrderService.create(Number(h.userId), { plotId: norte, contractor: 'Pérez', products: [{ product: 'urea', dose: 200, unit: 'kg/ha' }] });
    const calls = h.fakeAgent.calls.length;
    const list = await h.send('mis órdenes de aplicación');
    expect(h.fakeAgent.calls.length).toBe(calls);
    expect(h.allText(list)).toMatch(/Órdenes de aplicación\* \(1\)[\s\S]*N\.º 1[\s\S]*Norte[\s\S]*urea/);
    const pdf = await h.tap(`apporder_pdf_${order.id}`);
    expect(pdf.some(i => (i as { _attachment?: { filename: string } })._attachment?.filename === 'Orden de aplicacion 1 - Norte.pdf')).toBe(true);
    // El botón de la orden de otro usuario no devuelve nada suyo.
    const stolen = await other.tap(`apporder_pdf_${order.id}`);
    expect(other.allText(stolen)).toMatch(/No encontré esa orden/);
  });
});
