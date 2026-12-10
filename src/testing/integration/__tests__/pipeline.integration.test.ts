/**
 * Tests de integración del pipeline COMPLETO con agente falso — cero API.
 * Cubren la clase de bugs que el eval (con API real) solo encuentra caro y
 * flaky: interacciones entre interceptores, mapper, validator, compound
 * executor y handlers contra la DB real.
 *
 * Requiere DB (Docker local :5433 o CI). Si no hay DB, se saltea entera.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { submitForm } from '../../../forms/form-submit.service.js';
import { setSetting } from '../../../services/settings.service.js';
import { conversationLockStore } from '../../../middleware/conversation-lock-store.js';
import { formConversationStore } from '../../../forms/conversation/form-conversation.service.js';

let dbAvailable = true;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pool: any;
try {
  const mod = await import('../../../config/db.js');
  pool = mod.pool;
  await pool.query('SELECT 1');
} catch {
  dbAvailable = false;
  console.warn('[pipeline.integration] DB no disponible — suite salteada');
}

describe.skipIf(!dbAvailable)('pipeline integration (FakeAgent, sin API)', () => {
  describe('compound multi-siembra con lotes con artículo (regresión "El Bajo", Jun 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('compound-siembra');
      // Setup por SQL: campo + 4 lotes (3 con artículo en el nombre REAL)
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Ombú') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      for (const name of ['La Loma', 'El Bajo', 'La Cañada', 'El Monte']) {
        await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, $2)`, [fid, name]);
      }
    });
    afterAll(async () => h?.cleanup());

    it('3 sow_crop en compound persisten en SUS lotes — sin pendings ni pérdida', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { crop: 'maíz', plot: 'El Bajo', field: 'El Ombú' } },
        { toolName: 'sow_crop', toolInput: { crop: 'trigo', plot: 'La Cañada', field: 'El Ombú' } },
        { toolName: 'sow_crop', toolInput: { crop: 'girasol', plot: 'El Monte', field: 'El Ombú' } },
      ]);
      const items = await h.send('sembré maíz en El Bajo, trigo en La Cañada y girasol en El Monte');
      const text = h.allText(items);

      expect(text).not.toContain('¿En qué lote');
      expect(text).not.toContain('acciones pendientes');

      const crops = await h.q(
        `SELECT pc.crop, p.name AS plot FROM plot_crops pc
         JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
         WHERE f.user_id = $1 ORDER BY pc.id`,
        [h.userId],
      );
      const byPlot = Object.fromEntries(crops.map(c => [c.plot, c.crop]));
      expect(byPlot['El Bajo']).toMatch(/ma[ií]z/i);
      expect(byPlot['La Cañada']).toMatch(/trigo/i);
      expect(byPlot['El Monte']).toMatch(/girasol/i);
    });
  });

  describe('pending de slot se consume SIN volver al agente', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('pending-slot');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Santa Rosa') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('sow_crop sin cultivo → pregunta con pending; "soja" la consume el slot-extractor (0 llamadas extra al agente)', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { plot: 'Norte', field: 'Santa Rosa' }); // agente omite crop
      const ask = await h.send('sembré en el lote Norte');
      expect(h.allText(ask)).toMatch(/qué cultivo/i);
      const callsAfterAsk = h.fakeAgent.calls.length;

      // La respuesta corta debe consumirla el pending-processor, NUNCA el agente
      const done = await h.send('soja');
      expect(h.fakeAgent.calls.length).toBe(callsAfterAsk); // agente NO llamado
      expect(h.allText(done)).toMatch(/soja/i);

      const crops = await h.q(
        `SELECT pc.crop FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id
         JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1`,
        [h.userId],
      );
      expect(crops.length).toBe(1);
      expect(String(crops[0].crop)).toMatch(/soja/i);
    });
  });

  describe('hacienda ambigua lote-vs-feedlot → botones determinísticos (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('feedlot-btn');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'A1')`, [fid]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'A2')`, [fid]);
    });
    afterAll(async () => h?.cleanup());

    it('add_livestock ambiguo → botones Lote/Feedlot; tap feedlot → autocrea y ubica', async () => {
      h.fakeAgent.enqueueTool('add_livestock', {
        category: 'vaca', count: 50,
        // sin plot ni corral — como manda la regla de prompt
      });
      const ask = await h.send('tengo 50 vacas, no sé si van en un lote o en un feedlot');
      const buttons = h.allButtons(ask);
      const feedlotBtn = buttons.find(b => b.id.startsWith('lv_loc_feedlot_'));
      expect(feedlotBtn, `esperaba botón lv_loc_feedlot_*, hay: ${buttons.map(b => b.id).join(',')}`).toBeTruthy();
      expect(buttons.some(b => b.id.startsWith('lv_loc_lote_'))).toBe(true);

      const placed = await h.tap(feedlotBtn!.id);
      expect(h.allText(placed)).toMatch(/corral/i);

      const groups = await h.q(
        `SELECT category, count, corral_id, plot_id FROM livestock_groups WHERE user_id = $1 AND deleted_at IS NULL`,
        [h.userId],
      );
      expect(groups.length).toBe(1);
      expect(Number(groups[0].count)).toBe(50);
      expect(groups[0].corral_id).not.toBeNull();
      expect(groups[0].plot_id).toBeNull();
    });
  });

  describe('bugs rojos Jul 2026 — botones vencidos y stock fantasma', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('stale-buttons');
    });
    afterAll(async () => h?.cleanup());

    it('tap "Sí, descontar" con store vacío NO confirma descuento falso', async () => {
      const items = await h.tap('stock_deduct_yes_glifosato');
      const text = h.allText(items);
      expect(text).not.toContain('Stock descontado');
      expect(text).toMatch(/NO fue descontado/i);
    });

    it('tap de botón desconocido/vencido responde (nunca silencio)', async () => {
      const items = await h.tap('bap2_tokenvencido123_99');
      expect(items.length).toBeGreaterThan(0);
      expect(h.allText(items)).toMatch(/venció|expiró/i);
    });

    it('tap flow_* sin flow activo responde (nunca silencio)', async () => {
      const items = await h.tap('flow_plot_norte');
      expect(items.length).toBeGreaterThan(0);
      expect(h.allText(items)).toMatch(/venció|expiró/i);
    });

    it('confirm_destructive sin pending dice que NO borró nada', async () => {
      const items = await h.tap('confirm_destructive_x');
      expect(h.allText(items)).toMatch(/no borré nada/i);
    });
  });

  describe('Ronda 1 — auditoría profunda (Jul 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;
    let sojaPlotId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('ronda1');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Ronda') RETURNING id`, [h.userId]);
      fieldId = (f[0] as { id: number }).id;
      const p1 = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'R1') RETURNING id`, [fieldId]);
      sojaPlotId = (p1[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'R2')`, [fieldId]);
    });
    afterAll(async () => h?.cleanup());

    it('R1.2: tap del category picker con token vencido → mensaje honesto (no crash mudo)', async () => {
      const cat = await h.q(
        `INSERT INTO user_categories (user_id, kind, name) VALUES ($1, 'expense', 'Combustible') RETURNING id`,
        [h.userId],
      );
      const items = await h.tap(`cat_pick_exp_TOKENVENCIDO123_${(cat[0] as { id: number }).id}`);
      const text = h.allText(items);
      expect(items.length).toBeGreaterThan(0); // nunca silencio
      expect(text).toMatch(/venció/i);
      expect(text).toMatch(/no se guardó nada/i);
    });

    it('R1.3: pivot durante "¿cuántos litros?" NO se come el mensaje ni descuenta', async () => {
      const { pendingStockDeductionStore } = await import('../../../services/message-pipeline.js');
      pendingStockDeductionStore.set(h.phone, { product: 'glifosato', unit: 'lt', awaitingQuantity: true });

      h.fakeAgent.enqueueTool('log_expense', { amount: 80000, category: 'Combustible', description: 'gasoil', plot: 'R1' });
      const items = await h.send('gasté 80 mil en gasoil en R1');
      const text = h.allText(items);
      expect(text).toMatch(/Dejé sin descontar/i);            // aviso del descuento diferido
      expect(h.fakeAgent.calls.length).toBeGreaterThan(0);     // el mensaje SÍ se procesó
      expect(text).not.toMatch(/Stock descontado/i);           // y NO descontó 80000 lt
      pendingStockDeductionStore.clear(h.phone);
    });

    it('R1.3b: "vendí 10 novillos" ya no cancela por el substring "no"', async () => {
      const { pendingStockDeductionStore } = await import('../../../services/message-pipeline.js');
      pendingStockDeductionStore.set(h.phone, { product: 'glifosato', unit: 'lt', awaitingQuantity: true });
      h.fakeAgent.enqueueTool('remove_livestock', { category: 'novillo', count: 10 });
      const items = await h.send('vendí 10 novillos');
      const text = h.allText(items);
      expect(text).not.toMatch(/OK, no se descontó/i); // antes: cancel accidental por "NOvillos"
      expect(text).toMatch(/Dejé sin descontar/i);     // ahora: pivot con aviso
      pendingStockDeductionStore.clear(h.phone);
    });

    it('R1.4: pivot durante "¿en qué localidad?" procesa el mensaje (antes se perdía)', async () => {
      const { pendingCityStore } = await import('../../../services/message-pipeline.js');
      pendingCityStore.set(h.phone, { fieldName: 'La Ronda' });
      h.fakeAgent.enqueueTool('log_expense', { amount: 200000, category: 'Semillas', description: 'semilla', plot: 'R1' });
      const items = await h.send('gasté 200 mil en semilla en R1');
      const text = h.allText(items);
      expect(text).toMatch(/Dejé pendiente la ubicación/i);   // el aviso sigue
      expect(h.fakeAgent.calls.some(c => c.text.includes('200'))).toBe(true); // y el gasto SE PROCESÓ
      pendingCityStore.clear(h.phone);
    });

    it('R1.5: "coseché 3000 kg" sin señal NO hereda el lote del contexto — pregunta', async () => {
      // contexto apuntando a R1 (como si la última consulta lo hubiera tocado)
      await h.q(
        `INSERT INTO conversation_state (user_id, last_field_id, last_plot_id, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_field_id = $2, last_plot_id = $3, updated_at = NOW()`,
        [h.userId, fieldId, sojaPlotId],
      );
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', yield_kg: 3000 }); // sin plot
      const items = await h.send('coseché 3000 kg de soja');
      const text = h.allText(items);
      // Sin señal de contexto y con 2 lotes → debe PREGUNTAR, no escribir en R1
      expect(text).toMatch(/qué lote/i);
      const harvests = await h.q(`SELECT COUNT(*)::int AS n FROM domain_events WHERE user_id = $1 AND event_type = 'harvest'`, [h.userId]);
      expect((harvests[0] as { n: number }).n).toBe(0);
    });

    it('R1.5b: "cerrá la campaña" por contexto pide confirmación (no cierra a ciegas)', async () => {
      // aislar del test anterior: cancelar el pending de cosecha + cola limpia
      const { pendingActStore } = await import('../../../services/message-pipeline.js');
      pendingActStore.clear(h.phone);
      h.fakeAgent.reset();
      // campaña activa en R1 + contexto apuntando ahí (el ask de R1.5 limpió
      // last_plot_id — lo re-seteamos para simular "recién hablé de R1")
      await h.q(
        `INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'soja', 2025, 'gruesa', NOW())`,
        [sojaPlotId],
      );
      await h.q(
        `UPDATE conversation_state SET last_field_id = $2, last_plot_id = $3, updated_at = NOW() WHERE user_id = $1`,
        [h.userId, fieldId, sojaPlotId],
      );
      h.fakeAgent.enqueueTool('close_campaign', {}); // sin plot ni field
      const items = await h.send('cerrá la campaña');
      const buttons = h.allButtons(items);
      expect(h.allText(items)).toMatch(/¿Cierro la campaña de \*Soja\*/i);
      expect(buttons.some(b => b.id === 'campaign_close_yes_ctx')).toBe(true);
      // sigue activa hasta confirmar
      const active = await h.q(`SELECT COUNT(*)::int AS n FROM plot_crops WHERE plot_id = $1 AND end_date IS NULL`, [sojaPlotId]);
      expect((active[0] as { n: number }).n).toBe(1);
      // confirmar con el botón cierra
      const done = await h.tap('campaign_close_yes_ctx');
      expect(h.allText(done)).toMatch(/cerrada/i);
      const after = await h.q(`SELECT COUNT(*)::int AS n FROM plot_crops WHERE plot_id = $1 AND end_date IS NULL`, [sojaPlotId]);
      expect((after[0] as { n: number }).n).toBe(0);
    });

    it('R1.6: compound "sembré soja en R2 y maíz en R2" NO pisa — saltea con aviso', async () => {
      const { pendingActStore } = await import('../../../services/message-pipeline.js');
      pendingActStore.clear(h.phone);
      h.fakeAgent.reset();
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { crop: 'soja', plot: 'R2', hectares: 10 } },
        { toolName: 'sow_crop', toolInput: { crop: 'maíz', plot: 'R2', hectares: 130 } },
      ]);
      const items = await h.send('sembré 10 ha de soja en R2 y 130 ha de maíz en R2');
      const text = h.allText(items);
      expect(text).toMatch(/Siembra registrada/i);          // la soja entró
      expect(text).toMatch(/No sembré \*Maíz\*/i);           // el maíz se salteó con aviso
      expect(text).not.toMatch(/Cerré la campaña anterior/i); // NADA se pisó
      const r2 = await h.q(
        `SELECT pc.crop FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id
         WHERE p.name = 'R2' AND p.field_id = $1 AND pc.end_date IS NULL`,
        [fieldId],
      );
      expect(r2.length).toBe(1);
      expect(String((r2[0] as { crop: string }).crop)).toMatch(/soja/i);
    });
  });

  describe('Ronda 2 — integridad de datos (Jul 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('ronda2');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Dos Rondas') RETURNING id`, [h.userId]);
      fieldId = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'D1')`, [fieldId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'D2')`, [fieldId]);
    });
    afterAll(async () => h?.cleanup());

    it('R2.1: "no, era en lote D2" tras un GASTO corrige el gasto (no una actividad vieja)', async () => {
      const d1 = await h.q(`SELECT id FROM plots WHERE field_id = $1 AND name = 'D1'`, [fieldId]);
      const d1Id = (d1[0] as { id: number }).id;
      // actividad VIEJA en D1 (ayer) + gasto RECIÉN en D1
      await h.q(
        `INSERT INTO domain_events (user_id, plot_id, event_type, event_date, created_at) VALUES ($1, $2, 'spraying', NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day')`,
        [h.userId, d1Id],
      );
      await h.q(
        `INSERT INTO expenses (user_id, field_id, plot_id, amount, currency, category, description) VALUES ($1, $2, $3, 80000, 'ARS', 'Combustible', 'gasoil')`,
        [h.userId, fieldId, d1Id],
      );

      const items = await h.send('no, era en lote D2');
      expect(h.fakeAgent.calls.length).toBe(0); // determinístico, sin agente

      const exp = await h.q(`SELECT p.name AS plot FROM expenses e JOIN plots p ON p.id = e.plot_id WHERE e.user_id = $1`, [h.userId]);
      expect(String((exp[0] as { plot: string }).plot)).toBe('D2');  // el GASTO se movió
      const act = await h.q(`SELECT p.name AS plot FROM domain_events d JOIN plots p ON p.id = d.plot_id WHERE d.user_id = $1`, [h.userId]);
      expect(String((act[0] as { plot: string }).plot)).toBe('D1');  // la actividad NO se tocó
      void items;
    });

    it('R2.2: delete del agente confirma con preview antes de borrar', async () => {
      h.fakeAgent.enqueueTool('delete_last_activity', {});
      const ask = await h.send('borrá la última actividad');
      const text = h.allText(ask);
      expect(text).toMatch(/¿Confirmás eliminar esta fumigación\?/i);
      expect(text).toMatch(/🗑️ Fumigación/i); // preview del objetivo, con la etiqueta en castellano
      // NO borró todavía
      let acts = await h.q(`SELECT COUNT(*)::int AS n FROM domain_events WHERE user_id = $1`, [h.userId]);
      expect((acts[0] as { n: number }).n).toBe(1);
      // Confirmar borra
      const done = await h.tap('confirm_destructive_delete_last_activity');
      expect(h.allText(done)).toMatch(/eliminad|borrad|borré/i);
      acts = await h.q(`SELECT COUNT(*)::int AS n FROM domain_events WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      expect((acts[0] as { n: number }).n).toBe(0); // soft-deleted
    });

    it('R2.4: plotNames numéricos del LLM no crashean — se coercionan a strings', async () => {
      h.fakeAgent.enqueueTool('add_plots_batch', { field: 'Dos Rondas', plotNames: [7, 8], hectares: [50, 60] });
      const items = await h.send('agregá los lotes 7 y 8');
      const text = h.allText(items);
      expect(text).toMatch(/Lotes creados|creado/i);
      const plots = await h.q(`SELECT name FROM plots WHERE field_id = $1 AND name IN ('7','8') ORDER BY name`, [fieldId]);
      expect(plots.length).toBe(2);
    });

    it('R2.5: el contexto NO hereda un lote borrado', async () => {
      const { plotDiscovery } = await import('../../../services/message-pipeline.js');
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Borrado') RETURNING id`, [fieldId]);
      const pid = (p[0] as { id: number }).id;
      await h.q(
        `INSERT INTO conversation_state (user_id, last_field_id, last_plot_id, updated_at) VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_field_id = $2, last_plot_id = $3, updated_at = NOW()`,
        [h.userId, fieldId, pid],
      );
      await h.q(`UPDATE plots SET deleted_at = NOW() WHERE id = $1`, [pid]);
      const resolved = await plotDiscovery.resolveFromNames(h.userId, null, null);
      expect(resolved.plotId).not.toBe(pid); // jamás el borrado
    });
  });

  describe('guard anti-pisada de campaña (regresión "me cerró la campaña", Jul 2026)', () => {
    let h: PipelineHarness;
    let plotId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('sow-guard');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'los aromos') RETURNING id`, [h.userId]);
      const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, '3b', 140) RETURNING id`, [(f[0] as { id: number }).id]);
      plotId = (p[0] as { id: number }).id;
    });
    afterAll(async () => h?.cleanup());

    it('sembrar cultivo distinto en lote con campaña activa PREGUNTA (no cierra en silencio)', async () => {
      // 1. Siembra soja 10 ha en 3b
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: '3b', hectares: 10 });
      await h.send('sembré 10 ha de soja en 3b');

      // 2. Maíz en el MISMO lote (heredado/explícito) → guard con botones
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'maíz', plot: '3b', hectares: 130 });
      const ask = await h.send('y sembré 130 ha de maíz en 3b');
      const buttons = h.allButtons(ask);
      expect(h.allText(ask)).toMatch(/ya tiene una campaña de \*soja\* activa[\s\S]*¿Qué pasó con la campaña de soja\?/i);
      const yesBtn = buttons.find(b => b.id.startsWith('sow_replace_') && b.id !== 'sow_replace_cancel');
      expect(yesBtn, 'botón Sí, reemplazar').toBeTruthy();
      expect(buttons.some(b => b.id === 'sow_replace_cancel')).toBe(true);

      // La soja SIGUE activa (nada se cerró todavía)
      let active = await h.q(`SELECT crop FROM plot_crops WHERE plot_id = $1 AND end_date IS NULL`, [plotId]);
      expect(active.length).toBe(1);
      expect(String(active[0].crop)).toMatch(/soja/i);

      // 3. Cancelar → sin cambios
      const cancel = await h.tap('sow_replace_cancel');
      expect(h.allText(cancel)).toMatch(/no toqué nada/i);
      active = await h.q(`SELECT crop FROM plot_crops WHERE plot_id = $1 AND end_date IS NULL`, [plotId]);
      expect(String(active[0].crop)).toMatch(/soja/i);

      // 4. Reintento y confirmo reemplazo → maíz activa + nota de cierre
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'maíz', plot: '3b', hectares: 130 });
      const ask2 = await h.send('sembré 130 ha de maíz en 3b');
      const yes2 = h.allButtons(ask2).find(b => b.id.startsWith('sow_replace_') && b.id !== 'sow_replace_cancel')!;
      const done = await h.tap(yes2.id);
      expect(h.allText(done)).toMatch(/Siembra registrada/i);
      expect(h.allText(done)).toMatch(/Campaña anterior de soja cerrada sin cosecha. Motivo: pérdida del cultivo/i);
      // El motivo queda guardado en la campaña cerrada (no se cierra en silencio).
      const closed = await h.q(`SELECT close_reason, harvested_at FROM plot_crops WHERE plot_id = $1 AND end_date IS NOT NULL`, [plotId]);
      expect(closed[0].close_reason).toBe('perdida');
      expect(closed[0].harvested_at).toBeNull();
      active = await h.q(`SELECT crop FROM plot_crops WHERE plot_id = $1 AND end_date IS NULL`, [plotId]);
      expect(active.length).toBe(1);
      expect(String(active[0].crop)).toMatch(/ma[ií]z/i);
    });
  });

  // Análisis de cosecha (12 oct 2026): sembrar soja detrás de un trigo
  // preguntaba "¿Reemplazo esa campaña?" y nada marcaba la soja como 2da.
  describe('trigo → soja de 2da (doble cultivo)', () => {
    let h: PipelineHarness;
    let plotId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('soja-2da');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'la rotación') RETURNING id`, [h.userId]);
      const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 80) RETURNING id`, [(f[0] as { id: number }).id]);
      plotId = (p[0] as { id: number }).id;
    });
    afterAll(async () => h?.cleanup());

    const campaigns = () => h.q(
      `SELECT crop, season_type, season_year, crop_order, harvested_at, end_date FROM plot_crops WHERE plot_id = $1 ORDER BY start_date, id`,
      [plotId],
    );

    it('"trigo" en minúscula es campaña fina y se rotula 2025/26', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'trigo', plot: 'Bajo', event_date: '2025-06-10' });
      const text = h.allText(await h.send('sembré trigo en el Bajo el 10 de junio'));
      expect(text).toMatch(/Campaña 2025\/26/);
      const [c] = await campaigns();
      expect(c.season_type).toBe('fina');
      expect(Number(c.season_year)).toBe(2025);
    });

    it('soja sobre el trigo SIN cosecha registrada ofrece "ya se cosechó" y la registra de 2da', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Bajo', event_date: '2025-12-15' });
      const ask = await h.send('sembré soja en el Bajo el 15 de diciembre');
      expect(h.allText(ask)).toMatch(/sin cosecha registrada[\s\S]*¿Qué pasó con la campaña de trigo\?/);
      const yes = h.allButtons(ask).find(b => b.id.startsWith('sow_after_harvest_'));
      expect(yes).toBeTruthy();
      const done = h.allText(await h.tap(yes!.id));
      expect(done).toMatch(/Soja de 2da/);
      const rows = await campaigns();
      expect(rows).toHaveLength(2);
      expect(rows[0].harvested_at).not.toBeNull();
      expect(rows[0].end_date).not.toBeNull();
      expect(rows[1].crop_order).toBe(2);
      // Doble tap: no vuelve a registrar la siembra.
      await h.tap(yes!.id);
      expect(await campaigns()).toHaveLength(2);
    });

    it('soja sobre un trigo YA cosechado no pregunta: cierra y la marca de 2da', async () => {
      await h.q(`DELETE FROM plot_crops WHERE plot_id = $1`, [plotId]);
      await h.q(
        `INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date, harvested_at)
         VALUES ($1, 'Trigo', 2026, 'fina', '2026-06-05', '2026-11-28')`, [plotId]);
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Bajo', event_date: '2026-12-10' });
      const items = await h.send('sembré soja en el Bajo el 10 de diciembre');
      expect(h.allButtons(items).filter(btn => btn.id.startsWith('sow_'))).toHaveLength(0);
      const text = h.allText(items);
      expect(text).toMatch(/Soja de 2da/);
      expect(text).toMatch(/Cerré la campaña de Trigo \(ya cosechada\)/i);
      const rows = await campaigns();
      expect(rows[1].crop_order).toBe(2);
    });

    it('soja sobre una soja cosechada abre la campaña SIGUIENTE (no se cuelga de la vieja)', async () => {
      await h.q(`DELETE FROM plot_crops WHERE plot_id = $1`, [plotId]);
      await h.q(
        `INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date, harvested_at, sowed_hectares)
         VALUES ($1, 'Soja', 2024, 'gruesa', '2024-11-05', '2025-04-15', 80)`, [plotId]);
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Bajo', hectares: 80, event_date: '2025-11-08' });
      const text = h.allText(await h.send('sembré 80 ha de soja en el Bajo el 8 de noviembre'));
      expect(text).toMatch(/Campaña 2025\/26/);
      const rows = await campaigns();
      expect(rows).toHaveLength(2);
      expect(Number(rows[1].season_year)).toBe(2025);
      expect(rows[1].crop_order).toBe(1);
    });

    it('"soja de segunda" explícita marca la 2da aunque no haya antecesor', async () => {
      await h.q(`DELETE FROM plot_crops WHERE plot_id = $1`, [plotId]);
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja de segunda', plot: 'Bajo', event_date: '2025-12-20' });
      const text = h.allText(await h.send('sembré soja de segunda en el Bajo el 20 de diciembre'));
      expect(text).toMatch(/Soja de 2da/);
      const rows = await campaigns();
      expect(rows[0].crop).toMatch(/^soja$/i);
      expect(rows[0].crop_order).toBe(2);
    });
  });

  describe('set_field_city con ciudad ambigua muestra opciones (regresión "Junin", Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('city-ambigua');
      await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'los aromos')`, [h.userId]);
    });
    afterAll(async () => h?.cleanup());

    it('"el campo está en Junin" → lista Junín Bs As / Mendoza (no re-pregunta genérica)', async () => {
      h.fakeAgent.enqueueTool('set_field_city', { field: 'los aromos', city: 'Junin' });
      const items = await h.send('El campo esta ubicado en Junin');
      const text = h.allText(items);
      expect(text).toMatch(/varias localidades/i);
      expect(text).toContain('Junín, Buenos Aires');
      expect(text).toContain('Junín, Mendoza');
      expect(text).not.toMatch(/¿En qué ciudad\/localidad/); // la re-pregunta ciega era el bug

      // La respuesta con provincia resuelve vía el pending (sin agente)
      const callsBefore = h.fakeAgent.calls.length;
      const done = await h.send('Junín, Buenos Aires');
      expect(h.fakeAgent.calls.length).toBe(callsBefore); // consumida por el pending handler
      expect(h.allText(done)).toMatch(/ubicado en .*Junín, Buenos Aires/i);
      const row = await h.q(`SELECT city, province FROM fields WHERE user_id = $1`, [h.userId]);
      expect(row[0].city).toBe('Junín');
      expect(row[0].province).toBe('Buenos Aires');
    });
  });

  describe('primera acción diferida — onboarding no descarta el gasto (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('deferred-first');
      // usuario CERO: sin campos ni lotes
    });
    afterAll(async () => h?.cleanup());

    it('gasto sin campos → stash; al crear campo+lote se re-inyecta solo', async () => {
      // 1. Primer mensaje: gasto → el agente lo mapea, el handler bloquea y stashea
      h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Combustible', description: 'gasoil' });
      const blocked = await h.send('gasté 50 mil en gasoil');
      const blockedText = h.allText(blocked);
      // Una sola burbuja con el botón (nota de Juan, nov 2026).
      expect(blocked, blockedText).toHaveLength(1);
      expect(blockedText).toMatch(/necesitás un campo/i);
      expect(blockedText).toMatch(/retomo esto solo/i);
      expect(h.allButtons(blocked).map(x => x.id)).toContain('cmd_agregar_campo');

      // 2. Crear campo por SQL (simula el flujo de alta) — todavía sin lote
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);

      // 3. Crear el lote por el pipeline (comando trivial). El alta deja
      //    abierta la pregunta de hectáreas → el replay ESPERA su turno
      //    (fricción real Jul 2026: la pregunta de ha y el "Retomo" llegaban
      //    juntos y la respuesta del usuario era ambigua).
      h.fakeAgent.enqueueTool('add_plot', { plotName: 'Norte', field: 'La Esperanza' });
      const created = await h.send('agregar lote Norte al campo La Esperanza');
      const createdText = h.allText(created);
      expect(createdText).toMatch(/hectáreas/i); // la pregunta de ha llega SOLA
      expect(createdText).not.toMatch(/Retomo lo que me habías pedido/i);

      // 4. Respondida (salteada) la pregunta de ha → AHORA sí retoma el gasto.
      //    El replay re-corre el gasto: encolar la respuesta del agente para él.
      h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Combustible', description: 'gasoil' });
      const done = await h.send('saltar');
      const doneText = h.allText(done);
      expect(doneText).toMatch(/Retomo lo que me habías pedido/i);
      expect(doneText).toMatch(/50/); // el monto reaparece

      // 5. El stash se consumió (no re-dispara en el próximo mensaje)
      const again = await h.send('hola');
      expect(h.allText(again)).not.toMatch(/Retomo lo que me habías pedido/i);
      void f;
    });
  });

  describe('trial vencido — readonly de verdad (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('trial-gate');
      await h.q(
        `INSERT INTO subscriptions (user_id, plan_id, status, billing_period, provider, trial_ends_at)
         VALUES ($1, 2, 'trial', 'monthly', 'trial', NOW() - INTERVAL '1 day')`,
        [h.userId],
      );
    });
    afterAll(async () => h?.cleanup());

    it('"hola" y "menú" siguen funcionando (costo cero) — el gate no bloquea triviales', async () => {
      const hola = await h.send('hola');
      expect(h.allText(hola)).not.toMatch(/prueba terminó/i);
      expect(h.fakeAgent.calls.length).toBe(0); // sin IA

      const menu = await h.send('menú');
      expect(h.allText(menu)).not.toMatch(/prueba terminó/i);
      expect(h.fakeAgent.calls.length).toBe(0);
    });

    it('un registro ("gasté...") sí bloquea, con el mensaje de plan y SIN llamar al agente', async () => {
      const items = await h.send('gasté 50 mil en gasoil');
      const text = h.allText(items);
      expect(text).toMatch(/prueba terminó/i);
      expect(text).toMatch(/dashboard/i);
      expect(h.fakeAgent.calls.length).toBe(0); // la IA nunca se llamó (no gastamos plata en vencidos)
    });

    it('R3.1: "plan" funciona con trial vencido — el CTA del gate no puede estar roto', async () => {
      const items = await h.send('plan');
      const text = h.allText(items);
      expect(text).toMatch(/tu plan/i);
      expect(text).toMatch(/dashboard/);
      expect(text).not.toMatch(/prueba terminó/i); // no lo bloquea el gate
      expect(h.fakeAgent.calls.length).toBe(0); // costo cero
    });
  });

  describe('trial vencido — el gate cubre pendings y botones (auditoría oct 2026, AIS-6)', () => {
    // El gate del STEP 0 vivía dentro de classify: una respuesta a un pending,
    // un paso de flow o un tap llegaban al handler antes y seguían escribiendo
    // con la prueba vencida. Ahora corta en el borde de processTextMessage y de
    // handleInteractiveReply.
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('trial-gate-edge');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Vencida') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('un pending abierto antes de vencer NO se completa después: no se guarda nada', async () => {
      h.fakeAgent.enqueueTool('log_spraying', { plot: 'Norte' });
      const ask = await h.send('fumigué el Norte');
      expect(h.allText(ask)).toMatch(/producto|qué aplicaste|con qué/i);

      await h.q(
        `INSERT INTO subscriptions (user_id, plan_id, status, billing_period, provider, trial_ends_at)
         VALUES ($1, 2, 'trial', 'monthly', 'trial', NOW() - INTERVAL '1 day')`,
        [h.userId],
      );
      const answer = await h.send('glifosato');
      expect(h.allText(answer)).toMatch(/prueba terminó/i);
      const rows = await h.q(`SELECT 1 FROM domain_events WHERE user_id = $1`, [h.userId]);
      expect(rows).toHaveLength(0);
    });

    it('un tap que arranca una carga se bloquea; "menú" (permitido) sigue andando', async () => {
      const tap = await h.tap('flow_new_activity');
      expect(h.allText(tap)).toMatch(/prueba terminó/i);
      const menu = await h.send('menú');
      expect(h.allText(menu)).not.toMatch(/prueba terminó/i);
    });
  });

  describe('botones: tokens atados al usuario, ids validados, un solo uso (auditoría oct 2026, tanda 2)', () => {
    // Un botón lleva adentro lo que va a hacer y el servidor confiaba en él:
    // armado a mano escribía en datos de otro usuario, tocado dos veces
    // duplicaba, y uno viejo seguía ejecutando.
    let a: PipelineHarness; // víctima
    let b: PipelineHarness; // quien arma el botón
    let fieldA: number; let plotA: number; let catB: number;
    let fieldB: number; let plotB: number;

    beforeAll(async () => {
      a = await createPipelineHarness('btn-victima');
      b = await createPipelineHarness('btn-atacante');
      fieldA = (await a.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Campo Ajeno') RETURNING id`, [a.userId]))[0].id as number;
      plotA = (await a.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Lote Ajeno') RETURNING id`, [fieldA]))[0].id as number;
      fieldB = (await b.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Campo Propio') RETURNING id`, [b.userId]))[0].id as number;
      plotB = (await b.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Lote Propio') RETURNING id`, [fieldB]))[0].id as number;
      catB = (await b.q(`INSERT INTO user_categories (user_id, kind, name) VALUES ($1, 'expense', 'Combustible') RETURNING id`, [b.userId]))[0].id as number;
      await b.q(`INSERT INTO user_categories (user_id, kind, name) VALUES ($1, 'expense', 'Varios')`, [b.userId]);
    });
    // B primero: si un arreglo se rompe y B llega a escribir en el campo de A, A no se podría borrar.
    afterAll(async () => { await b?.cleanup(); await a?.cleanup(); });

    const expenseToken = async (owner: PipelineHarness, fieldId: number, plotId: number, amount: number) => {
      const { callbackPayloadStore, runWithCallbackOwner } = await import('../../../middleware/callback-payload-store.js');
      const { encodePendingExpensePayload } = await import('../../../domain/financial/financial.handler.js');
      return runWithCallbackOwner(owner.userId, () => callbackPayloadStore.set(encodePendingExpensePayload({
        data: { type: 'expense', amount, currency: 'ARS', description: 'gasoil', category: '' } as never,
        fieldId, plotId,
      })));
    };
    const expensesOf = async (h: PipelineHarness) => (await h.q(`SELECT id FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId])).length;

    it('AIS-1: el payload INLINE (sin token) con el campo de otro ya no guarda nada', async () => {
      const { encodePendingExpensePayload } = await import('../../../domain/financial/financial.handler.js');
      const inline = encodePendingExpensePayload({
        data: { type: 'expense', amount: 987654, currency: 'ARS', description: 'x', category: '' } as never,
        fieldId: fieldA, plotId: plotA,
      });
      const items = await b.tap(`cat_pick_exp_${inline}_${catB}`);
      expect(b.allText(items)).toMatch(/no se guardó nada/i);
      const leaked = await a.q(`SELECT 1 FROM expenses WHERE (field_id = $1 OR plot_id = $2)`, [fieldA, plotA]);
      expect(leaked).toHaveLength(0);
    });

    it('AIS-1: un token emitido para otro usuario no se resuelve', async () => {
      const token = await expenseToken(a, fieldA, plotA, 5000);
      const items = await b.tap(`cat_pick_exp_${token}_${catB}`);
      expect(b.allText(items)).toMatch(/no se guardó nada/i);
      expect(await expensesOf(a) + await expensesOf(b)).toBe(0);
    });

    it('AIS-1: un token propio con un lote ajeno adentro tampoco guarda', async () => {
      const token = await expenseToken(b, fieldA, plotA, 5000);
      const items = await b.tap(`cat_pick_exp_${token}_${catB}`);
      expect(b.allText(items)).toMatch(/no se guardó nada/i);
      expect(await expensesOf(b)).toBe(0);
    });

    it('FIN-9: doble toque (o otra categoría del mismo teclado) guarda UN solo gasto', async () => {
      const token = await expenseToken(b, fieldB, plotB, 7000);
      const first = await b.tap(`cat_pick_exp_${token}_${catB}`);
      expect(b.allText(first)).not.toMatch(/venció/i);
      // Con "confirmar antes de guardar" (default) el botón de categoría muestra
      // la tarjeta en vez de guardar directo (nota de Juan, nov 2026).
      expect(b.allText(first)).toMatch(/¿Confirmo gasto\?/);
      expect(await expensesOf(b)).toBe(0);
      const again = await b.tap(`cat_pick_exp_${token}_${catB}`);
      expect(b.allText(again)).toMatch(/ya fue procesada/i);
      const other = (await b.q(`SELECT id FROM user_categories WHERE user_id = $1 AND name = 'Varios'`, [b.userId]))[0].id;
      await b.tap(`cat_pick_exp_${token}_${other}`);
      await b.tap('confirm_pending');
      expect(await expensesOf(b)).toBe(1);
      // Dos gastos idénticos de verdad son dos botones distintos (nonce).
      const token2 = await expenseToken(b, fieldB, plotB, 7000);
      await b.tap(`cat_pick_exp_${token2}_${catB}`);
      await b.tap('confirm_pending');
      expect(await expensesOf(b)).toBe(2);
      await b.q(`DELETE FROM expenses WHERE user_id = $1`, [b.userId]);
    });

    it('AIS-2: el botón de ubicación de hacienda no escribe en el lote de otro ni muestra su nombre', async () => {
      const { runWithCallbackOwner } = await import('../../../middleware/callback-payload-store.js');
      const { storeLivestockPayload } = await import('../../../domain/livestock/livestock-payload.js');
      const token = runWithCallbackOwner(b.userId, () => storeLivestockPayload({
        cmd: { command: 'log_health_event', eventType: 'vacunacion', diseaseOrVaccine: 'aftosa', category: 'vaca' } as never,
        step: 'pick_loc',
      }));
      const items = await b.tap(`lv_pick_loc_health_${token}_${plotA}_null`);
      expect(b.allText(items)).not.toMatch(/Lote Ajeno|Campo Ajeno/);
      const events = await a.q(`SELECT 1 FROM domain_events WHERE plot_id = $1`, [plotA]);
      expect(events).toHaveLength(0);
    });

    it('AIS-4: el botón de lote de un documento con un lote ajeno no guarda el gasto', async () => {
      const { makeDocCallbackHandler } = await import('../../../services/document-pipeline.js');
      const { pendingDocumentStore } = await import('../../../services/message-pipeline.js');
      pendingDocumentStore.set(b.phone, {
        documentId: 1, deferredAction: 'expense',
        extraction: { line_items: [{ description: 'Glifosato', quantity: 10, unit: 'lt', total: 100000 }], total: 100000 },
      } as never);
      const handler = makeDocCallbackHandler(async () => Buffer.alloc(0));
      const items = await handler(`doc_plot_${plotA}`, { channel: 'testbot', phone: b.phone, userId: b.userId } as never);
      expect(JSON.stringify(items)).toMatch(/No encontré ese lote/);
      expect(await a.q(`SELECT 1 FROM expenses WHERE plot_id = $1`, [plotA])).toHaveLength(0);
      pendingDocumentStore.clear(b.phone);
    });

    it('CONV-4: "Sí, cargar" de una compra vieja no carga la compra pendiente; sin pendiente no dice "cargado"', async () => {
      const { pendingStockEntryStore } = await import('../../../services/message-pipeline.js');
      pendingStockEntryStore.set(b.phone, { expenseId: 222, product: 'Glifosato', quantity: 10, unit: 'lt', fieldId: fieldB });
      const old = await b.tap('stock_entry_yes_111');
      expect(b.allText(old)).toMatch(/operación anterior/i);
      expect(pendingStockEntryStore.get(b.phone)).toBeTruthy(); // la pendiente sigue viva
      pendingStockEntryStore.delete(b.phone);
      const none = await b.tap('stock_entry_yes_222');
      expect(b.allText(none)).not.toMatch(/Stock cargado/);
      expect(b.allText(none)).toMatch(/no cargué nada/i);
      const grain = await b.tap('stock_grain_yes_333');
      expect(b.allText(grain)).not.toMatch(/Grano cargado/);
    });

    it('CAM-6: un "Confirmar" de borrado viejo no vuelve a borrar el campo', async () => {
      const items = await b.tap('confirm_delete_field_Campo_Propio');
      expect(b.allText(items)).toMatch(/no borré nada/i);
      const alive = await b.q(`SELECT 1 FROM fields WHERE id = $1 AND deleted_at IS NULL`, [fieldB]);
      expect(alive).toHaveLength(1);
    });

    it('FIN-18: un confirm_pending viejo con un borrado pendiente re-muestra el borrado, sin excepción', async () => {
      const { pendingStore } = await import('../../../services/message-pipeline.js');
      pendingStore.set(b.phone, {
        type: 'expense',
        data: { type: 'expense', amount: 0, category: '', description: '', currency: 'ARS' },
        fieldId: null, fieldName: null, plotId: null, plotName: null, timestamp: Date.now(),
        _destructiveCommand: { command: 'delete_last_expense' },
      } as never);
      await b.q(`INSERT INTO expenses (user_id, amount, currency, category, expense_date) VALUES ($1, 10, 'ARS', 'Otros', CURRENT_DATE)`, [b.userId]);
      const items = await b.tap('confirm_pending');
      await b.q('DELETE FROM expenses WHERE user_id = $1 AND amount = 10', [b.userId]);
      expect(b.allText(items)).toMatch(/Seguro que querés eliminar/i);
      expect(b.allButtons(items).map(x => x.id)).toContain('confirm_destructive_delete_last_expense');
      pendingStore.clear(b.phone);
    });

    it('CONV-26: un [Confirmar] viejo a mitad de un flujo no lo mata: re-pregunta el paso', async () => {
      const ask = await b.tap('cmd_agregar_campo');
      expect(b.allText(ask)).toMatch(/Cómo se llama el campo/i);
      const stale = await b.tap('flow_confirm');
      expect(b.allText(stale)).toMatch(/Cómo se llama el campo/i);
      const next = await b.send('Establecimiento Nuevo');
      expect(b.allButtons(next).map(x => x.id)).toContain('flow_field_loc_city');
      await b.tap('flow_cancel');
    });
  });

  describe('permisos de miembro en un campo compartido (auditoría oct 2026, tanda 3)', () => {
    // Decisión de producto: un miembro crea lotes y carga datos; borrar,
    // restaurar y cambiar superficie, ubicación o grupo es del dueño. Un ex
    // miembro pierde todo lo que tenía abierto. Los chequeos estaban donde se
    // ARMABA la pregunta y no donde se escribía.
    let o: PipelineHarness; // dueño
    let m: PipelineHarness; // miembro
    let field: number; let norte: number;

    beforeAll(async () => {
      o = await createPipelineHarness('perm-duenio');
      m = await createPipelineHarness('perm-miembro');
      field = (await o.q(`INSERT INTO fields (user_id, name, city) VALUES ($1, 'La Compartida', 'Junín') RETURNING id`, [o.userId]))[0].id as number;
      await o.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [field, o.userId]);
      await o.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'member', $3)`, [field, m.userId, o.userId]);
      norte = (await o.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [field]))[0].id as number;
    });
    // El miembro primero (sus filas apuntan al campo del dueño).
    afterAll(async () => { await m?.cleanup(); await o?.cleanup(); });

    const area = async () => Number((await o.q(`SELECT area_hectares FROM plots WHERE id = $1`, [norte]))[0].area_hectares);

    it('AIS-5 / CAM-1: el miembro no borra el campo ni el lote del dueño ni con el botón de confirmar', async () => {
      const { pendingDeleteConfirmStore } = await import('../../../services/message-pipeline.js');
      pendingDeleteConfirmStore.set(m.phone, { kind: 'field', fieldName: 'La Compartida' });
      const f1 = await m.tap('confirm_delete_field_La_Compartida');
      expect(m.allText(f1)).toMatch(/Solo el dueño/i);
      pendingDeleteConfirmStore.set(m.phone, { kind: 'plot', fieldName: null, plotName: 'Norte' });
      const p1 = await m.tap('confirm_delete_plot_Norte_in_La_Compartida');
      expect(m.allText(p1)).toMatch(/Solo el dueño/i);
      expect(await o.q(`SELECT 1 FROM fields WHERE id = $1 AND deleted_at IS NULL`, [field])).toHaveLength(1);
      expect(await o.q(`SELECT 1 FROM plots WHERE id = $1 AND deleted_at IS NULL`, [norte])).toHaveLength(1);
    });

    it('CAM-2: el miembro no cambia superficie ni ubicación del dueño; sí crea un lote con su superficie inicial', async () => {
      m.fakeAgent.enqueueTool('set_plot_area', { plot: 'Norte', hectares: 5 });
      const a1 = await m.send('el norte tiene 5 hectáreas');
      expect(m.allText(a1)).toMatch(/Solo el dueño/i);
      expect(await area()).toBe(100);

      m.fakeAgent.enqueueTool('set_field_city', { field: 'La Compartida', city: 'Pergamino' });
      const c1 = await m.send('la compartida está en pergamino');
      expect(m.allText(c1)).toMatch(/Solo el dueño/i);
      expect((await o.q(`SELECT city FROM fields WHERE id = $1`, [field]))[0].city).toBe('Junín');

      m.fakeAgent.enqueueTool('add_plot', { plotName: 'Bajo', field: 'La Compartida', hectares: 30 });
      const p1 = await m.send('sumale a la compartida uno nuevo que le decimos bajo');
      expect(m.allText(p1)).toMatch(/Bajo/);
      const bajo = await o.q(`SELECT area_hectares FROM plots WHERE field_id = $1 AND name = 'Bajo'`, [field]);
      expect(Number(bajo[0]?.area_hectares)).toBe(30);
    });

    it('CAM-2: el miembro no restaura un lote que el dueño borró', async () => {
      await o.q(`INSERT INTO plots (field_id, name, deleted_at, deleted_by) VALUES ($1, 'Viejo', NOW(), 'user')`, [field]);
      m.fakeAgent.enqueueTool('restore_plot', { plot: 'Viejo', field: 'La Compartida' });
      const r1 = await m.send('restaurá el lote viejo de la compartida');
      expect(m.allText(r1)).toMatch(/Solo el dueño/i);
      expect(await o.q(`SELECT 1 FROM plots WHERE field_id = $1 AND name = 'Viejo' AND deleted_at IS NULL`, [field])).toHaveLength(0);
    });

    it('CAM-3 / AIS-7: al quitarlo se borra lo que tenía abierto, y una tarjeta vieja no guarda en el campo del dueño', async () => {
      const { pendingStore, pendingPlotAreaStore } = await import('../../../services/message-pipeline.js');
      const card = {
        type: 'expense',
        data: { type: 'expense', amount: 80000, category: 'Combustible', description: 'gasoil', currency: 'ARS' },
        fieldId: field, fieldName: 'La Compartida', plotId: norte, plotName: 'Norte', timestamp: Date.now(),
      };
      pendingStore.set(m.phone, card as never);
      pendingPlotAreaStore.set(m.phone, { plotId: norte, plotName: 'Norte', fieldName: 'La Compartida' } as never);

      const { FieldSharingService } = await import('../../../domain/sharing/field-sharing.service.js');
      const res = await new FieldSharingService().removeMemberById(o.userId, field, m.userId);
      expect(res.success).toBe(true);
      expect(pendingStore.get(m.phone)).toBeFalsy();
      expect(pendingPlotAreaStore.get(m.phone)).toBeFalsy();

      // Aunque la tarjeta sobreviviera (otra réplica, restart), confirmar no escribe.
      pendingStore.set(m.phone, card as never);
      const done = await m.send('confirmar');
      expect(m.allText(done)).toMatch(/Ya no tenés acceso/i);
      expect(await o.q(`SELECT 1 FROM expenses WHERE field_id = $1 OR plot_id = $2`, [field, norte])).toHaveLength(0);

      // Y la superficie de un lote del dueño tampoco.
      pendingPlotAreaStore.set(m.phone, { plotId: norte, plotName: 'Norte', fieldName: 'La Compartida' } as never);
      await m.send('50');
      expect(await area()).toBe(100);
      pendingStore.clear(m.phone);
      pendingPlotAreaStore.clear(m.phone);
    });

    it('CAM-24: una invitación a un campo borrado no se acepta', async () => {
      const gone = (await o.q(`INSERT INTO fields (user_id, name, deleted_at) VALUES ($1, 'Borrado', NOW()) RETURNING id`, [o.userId]))[0].id;
      await o.q(`INSERT INTO field_invites (field_id, code, created_by, expires_at) VALUES ($1, 'ZZBORR', $2, NOW() + INTERVAL '1 day')`, [gone, o.userId]);
      const { FieldSharingService } = await import('../../../domain/sharing/field-sharing.service.js');
      const r = await new FieldSharingService().acceptInvite(m.userId, 'ZZBORR');
      expect(r.success).toBe(false);
      expect(r.message).toMatch(/ya no existe/i);
      expect(await o.q(`SELECT 1 FROM field_members WHERE field_id = $1 AND user_id = $2`, [gone, m.userId])).toHaveLength(0);
      await o.q(`DELETE FROM field_invites WHERE code = 'ZZBORR'`);
    });
  });

  describe('activity_flow — consistencia de TODOS los tipos del picker (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('activity-flow-all');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Rural') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('los 7 tipos agro completan el flow (picker→lote→[producto→cantidad]→confirmar) y guardan su evento', async () => {
      // tillage/harvest saltean producto/cantidad (skipIf del flow)
      const FLOW_TYPES = [
        { id: 'spraying', asksProduct: true },
        { id: 'fertilization', asksProduct: true },
        { id: 'planting', asksProduct: true },
        { id: 'tillage', asksProduct: false },
        { id: 'harvest', asksProduct: false },
        { id: 'irrigation', asksProduct: true },
        { id: 'tacto', asksProduct: true },
      ];
      for (const t of FLOW_TYPES) {
        const start = await h.tap('flow_new_activity');
        expect(h.allText(start)).toMatch(/qué actividad/i);
        const askPlot = await h.tap(`flow_activity_${t.id}`);
        expect(h.allText(askPlot)).toMatch(/lote/i);
        let next = await h.send('Norte');
        if (t.asksProduct) {
          expect(h.allText(next)).toMatch(/producto/i);
          next = await h.tap('flow_skip'); // producto
          next = await h.tap('flow_skip'); // cantidad
        }
        // Confirmación: UNA sola pregunta (sin el doble "¿Confirmamos?")
        const confText = h.allText(next);
        expect(confText).toMatch(/Registramos la actividad/i);
        expect(confText).not.toMatch(/¿Confirmamos\?/);
        const done = await h.tap('flow_confirm');
        expect(h.allText(done)).toMatch(/Actividad registrada/i);
        const ev = await h.q(
          `SELECT id FROM domain_events WHERE user_id = $1 AND event_type = $2`,
          [h.userId, t.id],
        );
        expect(ev.length).toBe(1); // exactamente un evento por tipo
      }
    });

    it('el menú principal ofrece Nueva Actividad y respeta el tope de 10 filas de WhatsApp', async () => {
      const menu = await h.send('menú');
      const interactive = menu.find(i => i.type === 'interactive')?.interactive as
        { sections?: Array<{ rows: Array<{ id: string }> }> } | undefined;
      expect(interactive?.sections).toBeTruthy();
      const rows = (interactive!.sections ?? []).flatMap(s => s.rows);
      expect(rows.length).toBeLessThanOrEqual(10); // Cloud API rechaza >10 (fallaba mudo en WA)
      const ids = rows.map(r => r.id);
      expect(ids).toContain('flow_new_activity'); // actividades descubribles desde el menú
      expect(ids).toContain('menu_documentos');

      // La fila de documentos abre el picker factura/remito
      const docs = await h.tap('menu_documentos');
      const raw = JSON.stringify(docs);
      expect(raw).toMatch(/doc_upload_factura/);
      expect(raw).toMatch(/doc_upload_remito/);
    });

    it('el picker NO ofrece eventos de hacienda; el tap del botón viejo redirige sin evento fantasma', async () => {
      const start = await h.tap('flow_new_activity');
      const raw = JSON.stringify(start);
      expect(raw).not.toMatch(/livestock_movement|Movimiento hacienda|health_event|weighing/);

      // Tap de un botón EN VUELO de una sesión vieja (el picker anterior sí
      // ofrecía "Movimiento hacienda") → redirect amigable, no el interrogatorio
      // de producto/cantidad que vio el usuario en prod.
      const redirect = await h.tap('flow_activity_livestock_movement');
      expect(h.allText(redirect)).toMatch(/contandomelo directo/i);
      expect(h.allText(redirect)).not.toMatch(/qué producto/i);

      await h.send('cancelar');
      const ghosts = await h.q(
        `SELECT 1 FROM domain_events WHERE user_id = $1 AND event_type = 'livestock_movement'`,
        [h.userId],
      );
      expect(ghosts.length).toBe(0); // sin evento fantasma
    });
  });

  describe('consulta read-only durante un pending de actividad (repro fertilización, Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('pending-roq');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Ceibo') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [fid]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur')`, [fid]);
    });
    afterAll(async () => h?.cleanup());

    it('"qué lotes tengo…?" en medio del pending responde la consulta y RE-PREGUNTA — no guarda un registro hueco', async () => {
      // Fertilización sin producto ni lote → pending missing[product, plot]
      h.fakeAgent.enqueueTool('log_fertilization', {});
      const ask = await h.send('fertilizacion');
      const askText = h.allText(ask);
      expect(askText).toMatch(/producto|lote/i);
      // Sin botones "¿Y ahora?" compitiendo con la pregunta
      expect(askText).not.toMatch(/¿Y ahora\?/);

      // Consulta read-only en medio del pending — ANTES: pivote + "guardé a
      // nivel campo" una fertilización SIN PRODUCTO (registro hueco).
      const query = await h.send('que lotes tengo para registrar esa fertilizacion?');
      const queryText = h.allText(query);
      expect(queryText).not.toMatch(/guardé.*a nivel campo/i);
      expect(queryText).toMatch(/Norte/);
      expect(queryText).toMatch(/Sur/);

      // No se guardó ningún evento hueco
      const events = await h.q(
        `SELECT 1 FROM domain_events WHERE user_id = $1 AND event_type = 'fertilization'`,
        [h.userId],
      );
      expect(events.length).toBe(0);

      // El pending sigue vivo: la respuesta con producto+lote lo completa
      const done = await h.send('urea 200 kg en lote Norte');
      expect(h.fakeAgent.calls.length).toBe(1); // slot-processor, no agente
      const saved = await h.q(
        `SELECT product FROM domain_events WHERE user_id = $1 AND event_type = 'fertilization'`,
        [h.userId],
      );
      expect(saved.length).toBe(1);
      expect(String(saved[0].product ?? '')).toMatch(/urea/i);
      void done;
    });
  });

  describe('rinde en cosecha repetida — dedup/append persiste el yield (repro "me dio 100tn", Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('harvest-yield-append');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [fid]);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year) SELECT p.id, 'maíz', 2026 FROM plots p WHERE p.field_id = $1`, [fid]);
    });
    afterAll(async () => h?.cleanup());

    it('cosecha sin rinde + "me dio 100tn" el mismo día → el rinde SE PERSISTE (antes solo se mostraba)', async () => {
      // 1. Cosecha inicial sin rinde (crea el evento de hoy)
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'maíz', plot: 'Norte' });
      const first = await h.send('coseché el maíz del lote Norte');
      expect(h.allText(first)).toMatch(/cosecha/i);

      // 2. El rinde llega en un segundo mensaje — cae en el path de dedup
      //    (evento de cosecha de hoy ya existe). ANTES: se mostraba en la
      //    respuesta pero plot_crops.yield_kg quedaba NULL y "qué rinde tuve"
      //    decía "no registrado".
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'maíz', plot: 'Norte', yield_kg: 100000 });
      await h.send('el maiz me dio 100tn');

      const pc = await h.q(
        `SELECT pc.yield_kg FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id
         JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1`,
        [h.userId],
      );
      expect(Number(pc[0].yield_kg)).toBe(100000);

      // El EVENTO también recibe la cantidad — los gráficos del dashboard leen
      // domain_events.quantity y mostraban "Aún no hay cosechas" con el rinde
      // solo en plot_crops (visto en prod).
      const ev = await h.q(
        `SELECT quantity, unit FROM domain_events WHERE user_id = $1 AND event_type = 'harvest'`,
        [h.userId],
      );
      expect(Number(ev[0].quantity)).toBe(100000);
      expect(String(ev[0].unit)).toBe('kg');
    });
  });

  describe('Ronda 3 — copy honesto de IA caída (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('ronda3-ai-down');
    });
    afterAll(async () => h?.cleanup());

    it('R3.3: el agente FALLA → el bot admite el problema técnico (no "no entendí" ni "tope diario")', async () => {
      h.fakeAgent.enqueueError('fake anthropic 529 overloaded');
      const items = await h.send('gasté 50 mil en gasoil');
      const text = h.allText(items);
      expect(text).toMatch(/problema técnico/i);
      expect(text).not.toMatch(/no entend/i); // no culpar al usuario
      expect(text).not.toMatch(/tope diario/i); // no mentir sobre el límite
      // El momento de falla es cuando el usuario necesita soporte
      expect(text).toMatch(/Soporte: soporte@test\.local/);
    });
  });

  describe('escalera de escalamiento de pendings (anti-loop "Me falta el lote", Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('pending-escal');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'los aromos') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, '1A')`, [fid]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, '3b')`, [fid]);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year) SELECT p.id, 'soja', 2026 FROM plots p JOIN fields fl ON fl.id = p.field_id WHERE fl.user_id = $1 AND p.name = '3b'`, [h.userId]);
    });
    afterAll(async () => h?.cleanup());

    it('repro conversación real: "En otro lote" no envenena el pending — un "3b" posterior completa', async () => {
      // "quiero registrar una cosecha" → agente omite plot → "¿En qué lote?"
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja' });
      const ask = await h.send('quiero registrar una cosecha de soja');
      expect(h.allText(ask)).toMatch(/qué lote/i);
      const callsAfterAsk = h.fakeAgent.calls.length;

      // "En otro lote" se consume como nombre de lote ("otro lote") y no resuelve.
      // ANTES: el pending quedaba con data.plot="otro lote" → ni una respuesta
      // VÁLIDA posterior podía llenar el slot (loop infinito visto en prod).
      const junk = await h.send('En otro lote');
      // Nivel 1: el re-ask tiene que DECIR que no encontró ese lote y mostrar los reales
      expect(h.allText(junk)).toMatch(/no encontré/i);
      expect([h.allText(junk), ...h.allButtons(junk).map(b => b.title)].join('\n')).toMatch(/1A/);

      // La respuesta válida "3b" tiene que completar la cosecha (sin loop)
      const done = await h.send('3b');
      expect(h.fakeAgent.calls.length).toBe(callsAfterAsk); // todo determinístico
      expect(h.allText(done)).not.toMatch(/me falta el lote/i);
      const events = await h.q(
        `SELECT event_type FROM domain_events WHERE user_id = $1 AND event_type = 'harvest'`,
        [h.userId],
      );
      expect(events.length).toBe(1);
    });

    it('nivel 3: al 2do fallo el mensaje escala al AGENTE con el pending como contexto (nunca 3ra re-pregunta igual)', async () => {
      h.fakeAgent.enqueueTool('log_spraying', { product: 'glifosato', quantity: 10, unit: 'lt' }); // sin plot
      const ask = await h.send('fumigué con 10 litros de glifosato');
      expect(h.allText(ask)).toMatch(/qué lote/i);
      const callsAfterAsk = h.fakeAgent.calls.length;

      // Fallo 1: lote inexistente → razón + re-ask (determinístico, sin agente)
      const fail1 = await h.send('7c');
      expect(h.allText(fail1)).toMatch(/no encontré/i);
      expect(h.fakeAgent.calls.length).toBe(callsAfterAsk);

      // Fallo 2: NUNCA la misma pregunta por 3ra vez — escala al agente con
      // hint RESCATE + tag [contexto: ...] inline (validador acepta los tokens)
      h.fakeAgent.enqueue([], 'No tenés un lote 7c — ¿querés que lo cree en los aromos?');
      const fail2 = await h.send('7c');
      expect(h.fakeAgent.calls.length).toBe(callsAfterAsk + 1);
      const rescueCall = h.fakeAgent.calls[h.fakeAgent.calls.length - 1];
      expect(rescueCall.pendingHint).toMatch(/RESCATE DE PENDING/);
      expect(rescueCall.pendingHint).toMatch(/7c/); // el valor rechazado viaja
      expect(rescueCall.pendingHint).toMatch(/1A/); // el inventario real viaja
      expect(rescueCall.text).toMatch(/\[contexto: estaba completando log_spraying/);
      expect(h.allText(fail2)).toMatch(/7c/); // la respuesta del agente llegó al usuario
    });
  });

  describe('Ronda 3 — salida diferida de pendings (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('ronda3-deferral');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Santa Rosa') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('R3.5: "después te digo" durante un pending → ack + el pending sigue vivo y la respuesta tardía completa', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { plot: 'Norte', field: 'Santa Rosa' }); // agente omite crop
      const ask = await h.send('sembré en el lote Norte');
      expect(h.allText(ask)).toMatch(/qué cultivo/i);
      const callsAfterAsk = h.fakeAgent.calls.length;

      // Diferir NO cancela, NO se consume como cultivo, NO re-pregunta a secas
      const deferred = await h.send('después te digo');
      expect(h.fakeAgent.calls.length).toBe(callsAfterAsk); // sin agente
      expect(h.allText(deferred)).toMatch(/queda pendiente/i);
      expect(h.allText(deferred)).not.toMatch(/qué cultivo/i); // no insiste en el momento

      // La respuesta tardía completa el pending original
      const done = await h.send('soja');
      expect(h.fakeAgent.calls.length).toBe(callsAfterAsk);
      const crops = await h.q(
        `SELECT pc.crop FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id
         JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1`,
        [h.userId],
      );
      expect(crops.length).toBe(1);
      expect(String(crops[0].crop)).toMatch(/soja/i);
      expect(h.allText(done)).toMatch(/soja/i);
    });
  });

  describe('pronoun-expander ↔ validator (la interacción que causó el veto en vivo, May 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('pronoun');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Campo Sur') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Amarillo') RETURNING id`, [fid]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Verde')`, [fid]);
      // contexto reciente: el último write tocó Amarillo
      await h.q(
        `INSERT INTO conversation_state (user_id, last_field_id, last_plot_id, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_field_id = $2, last_plot_id = $3, updated_at = NOW()`,
        [h.userId, fid, (p[0] as { id: number }).id],
      );
    });
    afterAll(async () => h?.cleanup());

    it('"ahí mismo" llega al agente EXPANDIDO y el validator NO vetea el lote inyectado', async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Combustible', plot: 'Amarillo' });
      const items = await h.send('gasté 50 mil en gasoil ahí mismo');

      // 1. El agente vio el texto expandido (no el pronombre crudo)
      expect(h.fakeAgent.calls.length).toBe(1);
      expect(h.fakeAgent.calls[0].text.toLowerCase()).toContain('amarillo');

      // 2. El validator NO vetó el lote inyectado por el expander: la única
      // manifestación del bug era la re-pregunta "¿en qué lote?". Que el flow
      // siga con otros pasos (categoría, confirmación) es comportamiento
      // normal — lo prohibido es perder el lote.
      const text = h.allText(items);
      expect(text).not.toMatch(/en qué lote/i);
      // Si el INSERT ya ocurrió (sin confirm-flow), el lote debe ser Amarillo.
      const exp = await h.q(
        `SELECT e.amount, p.name AS plot FROM expenses e LEFT JOIN plots p ON p.id = e.plot_id
         WHERE e.user_id = $1 AND e.deleted_at IS NULL`,
        [h.userId],
      );
      if (exp.length > 0) {
        expect(exp[0].plot).toBe('Amarillo');
      }
    });
  });

  describe('"ese campo" tras crear un campo NO es un lote (prod 11 oct 2026, QA de ganado)', () => {
    // Prod: con el contexto en el lote 5g de otro campo, "ese campo tiene 2
    // lotes, el 1ero se llama Monte…" se expandió a "en lote 5g tiene 2 lotes…",
    // el agente pidió los lotes en el campo viejo y el override de renombre del
    // mapper lo convirtió en rename_plot("5g tiene 2 lotes, el 1ero" → …).
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('ese-campo');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Tres Bonetes') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, '5g', 5) RETURNING id`, [fid]);
      await h.q(
        `INSERT INTO conversation_state (user_id, last_field_id, last_plot_id, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_field_id = $2, last_plot_id = $3, updated_at = NOW()`,
        [h.userId, fid, (p[0] as { id: number }).id],
      );
    });
    afterAll(async () => h?.cleanup());

    it('crear el campo lo deja en contexto y "ese campo" no se expande al lote viejo', async () => {
      h.fakeAgent.enqueueTool('add_field', { field: 'La Tapera', city: 'Lincoln' });
      await h.send('tengo un campo q se llama La Tapera en Lincoln');

      const st = await h.q(
        `SELECT f.name FROM conversation_state cs JOIN fields f ON f.id = cs.last_field_id WHERE cs.user_id = $1`,
        [h.userId],
      );
      expect(st[0]?.name).toBe('La Tapera');

      h.fakeAgent.enqueueTool('add_plots_batch', { field: 'La Tapera', plotNames: ['Monte', 'Loma'], hectares: [100, 60] });
      const items = await h.send('ese campo tiene 2 lotes, el 1ero se llama Monte y tiene 100has y el otro 60has se llama Loma');

      const agentText = h.fakeAgent.calls[h.fakeAgent.calls.length - 1].text;
      expect(agentText).not.toMatch(/lote 5g/i);
      expect(h.allText(items)).not.toMatch(/No encontré el lote/i);

      const plots = await h.q(
        `SELECT p.name, f.name AS field FROM plots p JOIN fields f ON f.id = p.field_id
         WHERE f.user_id = $1 AND p.deleted_at IS NULL ORDER BY p.name`,
        [h.userId],
      );
      expect(plots.filter((r) => r.field === 'La Tapera').map((r) => r.name)).toEqual(['Loma', 'Monte']);
      expect(plots.find((r) => r.name === '5g')?.field).toBe('Tres Bonetes');
    });
  });

  describe('QA de ganado por WhatsApp (prod 12 oct 2026)', () => {
    // Prod: "compramos 50 vacas" → "¿en qué lote?" → "Monte" se registró por
    // el pending pero el turno no quedó en el historial; "Mont" ofreció crear
    // un lote con un botón de 21 caracteres que Meta rechazó; el "Monte"
    // siguiente fue al agente, que volvió a comprar las 50 vacas ($40M dos
    // veces, en silencio). Y "perdón, quise decir 20" sumó 20 a 9.
    let h: PipelineHarness;
    const waitForLog = async (text: string) => {
      for (let i = 0; i < 20; i++) {
        const r = await h.q(`SELECT tool_calls FROM conversation_logs WHERE user_id = $1 AND message_text = $2`, [h.userId, text]);
        if (r.length) return r;
        await new Promise((res) => setTimeout(res, 50));
      }
      return [];
    };

    beforeAll(async () => {
      h = await createPipelineHarness('qa-ganado');
      for (const [field, plots] of [['La Esperanza', ['Norte', 'Sur']], ['La Tapera', ['Monte', 'Loma']]] as const) {
        const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [h.userId, field]);
        const fid = (f[0] as { id: number }).id;
        await h.q(`INSERT INTO field_members (field_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING`, [fid, h.userId]);
        for (const p of plots) await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, $2, 50)`, [fid, p]);
      }
    });
    afterAll(async () => h?.cleanup());

    it('la pregunta del lote agrupa por campo y la respuesta queda en el historial', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 50, breed: 'Angus', unit_price_ars: 800000, is_purchase: true });
      const ask = h.allText(await h.send('compramos 50 vacas angus a 800mil por cabeza'));
      expect(ask).toMatch(/¿En qué lote/);
      expect(ask).toMatch(/La Tapera\*?: Monte, Loma|La Tapera\*?: Loma, Monte/);

      const done = h.allText(await h.send('Monte'));
      expect(done).toMatch(/Hacienda registrada/);
      const log = await waitForLog('Monte');
      expect(JSON.stringify(log[0]?.tool_calls ?? null)).toContain('add_livestock');
    });

    it('"Mont" resuelve a Monte y no se duplica nada', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'toro', count: 3, breed: 'Angus' });
      await h.send('agregué 3 toros Angus');
      const r = h.allText(await h.send('Mont'));
      expect(r).toMatch(/Hacienda registrada/);
      expect(r).not.toMatch(/No encontré el lote/);

      const groups = await h.q(
        `SELECT g.category, g.count, p.name FROM livestock_groups g JOIN plots p ON p.id = g.plot_id
         WHERE g.user_id = $1 AND g.deleted_at IS NULL ORDER BY g.category::text`,
        [h.userId],
      );
      expect(groups).toEqual([
        { category: 'toro', count: 3, name: 'Monte' },
        { category: 'vaca', count: 50, name: 'Monte' },
      ]);
      const exp = await h.q(`SELECT COUNT(*)::int AS n FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      expect(exp[0].n).toBe(1);
    });

    it('"perdón, quise decir 20" corrige la última alta en vez de sumar', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { plot: 'Loma', category: 'vaquillona' });
      await h.send('en 5 hectáreas de la Loma tengo vaquillonas');
      await h.send('9');
      h.fakeAgent.enqueueTool('add_livestock', { plot: 'Loma', category: 'vaquillona', count: 20 });
      const r = h.allText(await h.send('perdon, quise decir 20'));
      expect(r).toMatch(/Corregido/);

      const g = await h.q(
        `SELECT count FROM livestock_groups WHERE user_id = $1 AND category = 'vaquillona' AND deleted_at IS NULL`,
        [h.userId],
      );
      expect(g[0].count).toBe(20);
    });

    it('corregir la compra ajusta el gasto vinculado', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { plot: 'Loma', category: 'novillo', count: 10, unit_price_ars: 1000000, is_purchase: true });
      await h.send('compré 10 novillos a un palo cada uno en la Loma');
      h.fakeAgent.enqueueTool('add_livestock', { plot: 'Loma', category: 'novillo', count: 12 });
      await h.send('no, eran 12');
      const e = await h.q(
        `SELECT amount FROM expenses WHERE user_id = $1 AND deleted_at IS NULL AND description ILIKE '%novillo%'`,
        [h.userId],
      );
      expect(Number(e[0].amount)).toBe(12000000);
    });
  });

  describe('usuario nuevo por WhatsApp: varios lotes, números y cola (prod 13 oct 2026)', () => {
    // Prod: lotes «El Uno/El Dos/El Tres». "en el lote 3 apliqué glifosato" se
    // vetó en el validador y la fumigación quedó en una cola que se perdió al
    // re-enunciar la siembra; "En todos" / "En los tres lotes" se buscaron como
    // lotes; "se sembró soja en todos los lotes del campo 2…" cayó en
    // list_plots; el pending de siembra guardó amount/category inventados.
    let h: PipelineHarness;
    const sowings = async () => (await h.q(
      `SELECT p.name FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
       WHERE f.user_id = $1 AND pc.crop ILIKE 'soja%' ORDER BY p.name`, [h.userId])).map((r) => r.name);
    const sprayings = async () => (await h.q(
      `SELECT p.name FROM domain_events d JOIN plots p ON p.id = d.plot_id
       WHERE d.user_id = $1 AND d.event_type = 'spraying' AND d.deleted_at IS NULL ORDER BY p.name`, [h.userId])).map((r) => r.name);

    beforeEach(async () => {
      h = await createPipelineHarness('wa-varios-lotes');
      for (const [field, plots] of [['campo 1', ['La Esperanza', 'Los Teros']], ['campo 2', ['El Uno', 'El Dos', 'El Tres']]] as const) {
        const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [h.userId, field]);
        const fid = (f[0] as { id: number }).id;
        await h.q(`INSERT INTO field_members (field_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING`, [fid, h.userId]);
        for (const p of plots) await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, $2, 10)`, [fid, p]);
      }
    });
    afterEach(async () => h?.cleanup());

    it('"en el lote 3" valida «El Tres" y "En todos" siembra los 3 lotes del campo', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { crop: 'soja', field: 'campo 2' } },
        { toolName: 'log_spraying', toolInput: { plot: 'El Tres', product: 'glifosato', product_type: 'herbicida' } },
      ]);
      const first = h.allText(await h.send('sembre soja en todo el campo 2 y en el lote 3 aplique glifosato'));
      expect(first).toMatch(/¿En qué lote/);
      expect(await sprayings()).toEqual(['El Tres']);

      const calls = h.fakeAgent.calls.length;
      const done = h.allText(await h.send('En todos'));
      expect(h.fakeAgent.calls.length).toBe(calls);
      expect(done).not.toMatch(/No encontré el lote/);
      expect(await sowings()).toEqual(['El Dos', 'El Tres', 'El Uno']);
    });

    it('"En los tres lotes" y una lista "Lote Uno lote dos y lote tres" también', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', field: 'campo 2' });
      await h.send('Sembré soja en el campo 2');
      await h.send('En los tres lotes');
      expect(await sowings()).toEqual(['El Dos', 'El Tres', 'El Uno']);

      await h.q(`DELETE FROM plot_crops WHERE plot_id IN (SELECT p.id FROM plots p JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1)`, [h.userId]);
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'maíz', field: 'campo 2' });
      await h.send('Sembré maíz en el campo 2');
      const r = h.allText(await h.send('Lote Uno lote dos y lote tres'));
      expect(r).not.toMatch(/No encontré el lote/);
      const maiz = await h.q(`SELECT COUNT(*)::int AS n FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 AND pc.crop ILIKE 'ma%'`, [h.userId]);
      expect(maiz[0].n).toBe(3);
    });

    it('"los tres" en un campo de dos lotes no adivina', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', field: 'campo 1' });
      await h.send('Sembré soja en el campo 1');
      h.fakeAgent.enqueue([]);
      await h.send('en los tres lotes');
      expect(await sowings()).toEqual([]);
    });

    it('re-enunciar la siembra no avisa "dejé pendiente" y la fumigación encolada sobrevive', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { crop: 'soja', field: 'campo 2' } },
        { toolName: 'log_spraying', toolInput: { product: 'glifosato', product_type: 'herbicida', field: 'campo 2' } },
      ]);
      await h.send('sembré soja y fumigué con glifosato en el campo 2');

      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', field: 'campo 2' });
      const again = h.allText(await h.send('Sembré soja en el campo 2'));
      expect(again).not.toMatch(/Dejé pendiente/);
      expect(again).toMatch(/¿En qué lote/);

      const sown = h.allText(await h.send('el 1, el 2 y el 3'));
      expect(await sowings()).toEqual(['El Dos', 'El Tres', 'El Uno']);
      expect(sown).toMatch(/fumigaci[oó]n|glifosato|¿En qué lote/i);

      await h.send('lote 3');
      expect(await sprayings()).toEqual(['El Tres']);
    });

    it('"se sembró soja en todos los lotes del campo 2" con un pending abierto no es una consulta de lotes', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', field: 'campo 2' });
      await h.send('Sembré soja en el campo 2');
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { crop: 'soja', plot: 'El Uno', field: 'campo 2' } },
        { toolName: 'sow_crop', toolInput: { crop: 'soja', plot: 'El Dos', field: 'campo 2' } },
        { toolName: 'sow_crop', toolInput: { crop: 'soja', plot: 'El Tres', field: 'campo 2' } },
      ]);
      const r = h.allText(await h.send('se sembro soja en todos los lotes del campo 2 el 2 el 3 y el 1'));
      expect(r).not.toMatch(/No encontré el campo/);
      expect(await sowings()).toEqual(['El Dos', 'El Tres', 'El Uno']);
    });

    it('add_field no toma como localidad el resto de una descripción larga', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'add_field', toolInput: { field: 'campo 9' } },
        { toolName: 'add_field', toolInput: { field: 'campo 8' } },
      ]);
      const r = h.allText(await h.send('tengo dos campos en el primero tengo dos lotes la esperanza y los teros en el segundo tengo tres lotes el uno el dos y el tres'));
      expect(r).not.toMatch(/el primero tengo/);
    });

    // Prod 13 oct 2026 (después del deploy de lo de arriba): "Coseche todo de
    // campo 2" preguntó el lote, "Todos" se buscó como lote, la re-pregunta
    // listó los lotes de TODOS los campos, "Todos los lotes coseche" fue al
    // agente sin el campo y cosechó 9 lotes de 3 campos, y "Y lo que había en
    // esos lotes" quedó como cultivo.
    const harvested = async () => (await h.q(
      `SELECT p.name FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
       WHERE f.user_id = $1 AND pc.harvested_at IS NOT NULL ORDER BY p.name`, [h.userId])).map((r) => r.name);
    // Una operación sobre varios lotes se confirma antes de registrar.
    const confirmGroup = async (items: unknown[]) =>
      h.tap(h.allButtons(items as never).find(b => b.id.startsWith('opgrp_ok_'))!.id);
    const sowCampo2 = async () => {
      for (const p of ['El Uno', 'El Dos', 'El Tres']) {
        h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: p, field: 'campo 2' });
        await h.send(`sembré soja en ${p}`);
      }
      expect(await sowings()).toEqual(['El Dos', 'El Tres', 'El Uno']);
    };

    it('all_plots del agente ("Coseché todo de campo 2") cosecha los lotes de ese campo sin preguntar', async () => {
      await sowCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', { field: 'campo 2', all_plots: true });
      const ask = await h.send('Coseche todo de campo 2');
      // Primero confirma: nombra los tres lotes con su cultivo y superficie, y no registra nada.
      expect(h.allText(ask)).toMatch(/¿Confirmás la cosecha de estos 3 lotes\?[\s\S]*\*El Uno\* — Soja[\s\S]*Todavía no registré nada/);
      expect(h.allText(ask)).not.toMatch(/¿En qué lote/);
      expect(await harvested()).toEqual([]);
      const items = await confirmGroup(ask);
      const r = h.allText(items);
      expect(await harvested()).toEqual(['El Dos', 'El Tres', 'El Uno']);
      // Las tres cosechas quedan atadas a UNA operación agrupada; un segundo toque no repite.
      const groupsOf = () => h.q(`SELECT operation_group_id AS g FROM domain_events WHERE user_id = $1 AND event_type = 'harvest' AND deleted_at IS NULL`, [h.userId]);
      const groups = await groupsOf();
      expect(groups).toHaveLength(3);
      expect(new Set(groups.map(g => g.g)).size).toBe(1);
      expect(groups[0].g).not.toBeNull();
      expect(h.allText(await confirmGroup(ask))).toMatch(/ya fue procesada/);
      expect(await groupsOf()).toHaveLength(3);
      // Deshacer sin nombrar un lote borra la operación entera, con su vista previa.
      h.fakeAgent.enqueueTool('delete_last_activity', { activity_type: 'cosecha' });
      const undo = await h.send('borrá la última cosecha');
      expect(h.allText(undo)).toMatch(/¿Confirmás eliminar esta cosecha de 3 lotes\?[\s\S]*El Uno[\s\S]*operación completa/);
      expect(h.allText(await h.tap(h.allButtons(undo)[0].id))).toMatch(/Borré la operación completa: 3 lotes/);
      expect(await groupsOf()).toHaveLength(0);
      // Una sola confirmación con los tres lotes y el paso que sigue (antes: tres
      // burbujas iguales y la conversación quedaba ahí).
      expect(r).toMatch(/Cosecha registrada en 3 lotes[\s\S]*El Uno[\s\S]*¿Ya sabés cuánto rindió\?/);
      expect((items as Array<{ type: string; text?: string }>).filter(i => i.text?.includes('Cosecha registrada'))).toHaveLength(1);
    });

    // Prod 14 oct 2026: tras "Coseche los tres lotes", "Rindo 500 tn" preguntó
    // el lote con TODOS los lotes del usuario y "En todos los del campo 2" no
    // se podía repartir (era un total) → loop.
    const yields = async () => (await h.q(
      `SELECT p.name, pc.yield_kg::float AS kg FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
       WHERE f.user_id = $1 AND pc.harvested_at IS NOT NULL ORDER BY p.name`, [h.userId])).map((r) => `${r.name}:${r.kg ?? '-'}`);
    const harvestEvents = async () => Number((await h.q(
      `SELECT COUNT(*)::int AS n FROM domain_events WHERE user_id = $1 AND event_type = 'harvest' AND deleted_at IS NULL`, [h.userId]))[0].n);
    const harvestCampo2 = async () => {
      await sowCampo2();
      await h.q(`UPDATE plots SET area_hectares = 20 WHERE name = 'El Uno' AND field_id IN (SELECT id FROM fields WHERE user_id = $1)`, [h.userId]);
      h.fakeAgent.enqueueTool('harvest_crop', { field: 'campo 2', all_plots: true });
      await confirmGroup(await h.send('Coseche los tres lotes del campo 2'));
      expect(await harvested()).toEqual(['El Dos', 'El Tres', 'El Uno']);
    };

    it('"Rindió 100 tn" después de cosechar 3 lotes pregunta si es de esas y "todos" lo reparte por superficie', async () => {
      await harvestCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', yield_kg: 100000 });
      const ask = h.allText(await h.send('Rindo 100 tn'));
      expect(ask).toMatch(/Hoy cosechaste/);
      expect(ask).not.toMatch(/La Esperanza|Los Teros/);
      const calls = h.fakeAgent.calls.length;
      const r = h.allText(await h.send('En todos los del campo 2'));
      expect(h.fakeAgent.calls.length).toBe(calls);
      // (100 tn: con un techo de rinde por cultivo, 500 tn en 40 ha ya serían 12.500 kg/ha)
      expect(r).toMatch(/Repartí las \*100 tn\*/);
      // Una sola tabla con el total; no se repite "Cosecha registrada" ni un mensaje por lote.
      expect(r).toMatch(/\*Total:\* 100 tn · 40 ha · 2\.500 kg\/ha/);
      expect(r).not.toMatch(/Cosecha registrada|Rinde cargado/);
      // El Uno tiene 20 ha y los otros 10: 50 / 25 / 25.
      expect(await yields()).toEqual(['El Dos:25000', 'El Tres:25000', 'El Uno:50000']);
      expect(await harvestEvents()).toBe(3);
      // El total informado y el método de reparto quedan en la operación agrupada.
      const grp = await h.q(`SELECT total_yield_kg::float AS kg, yield_allocation AS m FROM operation_groups WHERE user_id = $1 AND kind = 'harvest' ORDER BY id DESC LIMIT 1`, [h.userId]);
      expect(grp[0]).toEqual({ kg: 100000, m: 'proportional_by_area' });
    });

    it('[Repartir en los 3] hace lo mismo, y un segundo toque no repite', async () => {
      await harvestCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', yield_kg: 100000 });
      await h.send('Rindo 100 tn');
      await h.tap('pending_all_plots');
      expect(await yields()).toEqual(['El Dos:25000', 'El Tres:25000', 'El Uno:50000']);
      expect(h.allText(await h.tap('pending_all_plots'))).toMatch(/ya no está pendiente/);
      expect(await yields()).toEqual(['El Dos:25000', 'El Tres:25000', 'El Uno:50000']);
    });

    it('all_plots con rinde total en el mismo mensaje lo reparte por superficie', async () => {
      await sowCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', { field: 'campo 2', all_plots: true, yield_kg: 300000 });
      const r = h.allText(await confirmGroup(await h.send('coseché todo el campo 2, rindió 300 tn')));
      expect(r).toMatch(/Repartí las \*300 tn\*/);
      expect(await yields()).toEqual(['El Dos:100000', 'El Tres:100000', 'El Uno:100000']);
    });

    it('sin superficie en un lote no inventa la proporción: lo explica', async () => {
      await harvestCampo2();
      await h.q(`UPDATE plots SET area_hectares = NULL WHERE name = 'El Tres' AND field_id IN (SELECT id FROM fields WHERE user_id = $1)`, [h.userId]);
      await h.q(`UPDATE plot_crops SET sowed_hectares = NULL WHERE plot_id IN (SELECT p.id FROM plots p JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 AND p.name = 'El Tres')`, [h.userId]);
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', yield_kg: 500000 });
      await h.send('Rindo 500 tn');
      const r = h.allText(await h.send('todos'));
      expect(r).toMatch(/me falta la superficie de \*El Tres\*/);
      expect(await yields()).toEqual(['El Dos:-', 'El Tres:-', 'El Uno:-']);
    });

    it('all_plots sin ninguna palabra de totalidad ("Coseché en el campo 1") se descarta y pregunta el lote', async () => {
      await sowCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', { field: 'campo 2', all_plots: true });
      const r = h.allText(await h.send('Coseché en el campo 2'));
      expect(r).toMatch(/¿En qué lote/);
      expect(await harvested()).toEqual([]);
    });

    it('all_plots en siembra con un total de hectáreas no se reparte (pregunta el lote)', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', field: 'campo 2', all_plots: true, hectares: 300 });
      const r = h.allText(await h.send('sembré 300 ha de soja en todo el campo 2'));
      expect(r).toMatch(/¿En qué lote/);
      expect(await sowings()).toEqual([]);
    });

    it('"Todos" contesta el "¿En qué lote?" de una cosecha', async () => {
      await sowCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', { field: 'campo 2' });
      expect(h.allText(await h.send('Coseché en el campo 2'))).toMatch(/¿En qué lote/);
      const calls = h.fakeAgent.calls.length;
      const r = h.allText(await h.send('Todos'));
      expect(h.fakeAgent.calls.length).toBe(calls);
      expect(r).not.toMatch(/No encontré el lote/);
      expect(await harvested()).toEqual(['El Dos', 'El Tres', 'El Uno']);
    });

    it('repetir "Cosechamos" con la pregunta abierta: sin contexto vacío, y si el agente pregunta por texto, pregunta el handler (prod 29 nov 2026)', async () => {
      await sowCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', {});
      expect(h.allText(await h.send('coseché'))).toMatch(/¿En qué lote/);
      // El agente contesta con una pregunta suelta en vez de llamar la tool.
      h.fakeAgent.enqueue([], '¿En qué lote cosechaste? Tengo: El Uno, El Dos…');
      const again = await h.send('Cosechamos');
      const last = h.fakeAgent.calls[h.fakeAgent.calls.length - 1];
      expect(last.text).not.toMatch(/\[contexto:/);
      expect(last.pendingHint ?? '').not.toMatch(/CONTEXTO DE LA ACTIVIDAD/);
      // La pregunta es la del handler (con su pending), no el texto del agente.
      expect(h.allText(again)).toMatch(/¿En qué lote/);
      expect(h.allText(again)).not.toMatch(/Tengo: El Uno/);
      const calls = h.fakeAgent.calls.length;
      await h.send('El Uno');
      expect(h.fakeAgent.calls.length).toBe(calls); // lo contestó el pending, sin agente
      expect(await harvested()).toEqual(['El Uno']);
    });

    it('re-enunciar la cosecha le pasa al agente el campo de la pregunta', async () => {
      await sowCampo2();
      h.fakeAgent.enqueueTool('harvest_crop', { field: 'campo 2' });
      await h.send('Coseché en el campo 2');
      h.fakeAgent.enqueueTool('harvest_crop', { field: 'campo 2', all_plots: true });
      const askAll = await h.send('Todos los lotes coseche');
      const last = h.fakeAgent.calls[h.fakeAgent.calls.length - 1];
      await confirmGroup(askAll);
      expect(last.text).toMatch(/\[contexto: .*campo 2/);
      expect(last.pendingHint).toMatch(/^CONTEXTO DE LA ACTIVIDAD/);
      expect(await harvested()).toEqual(['El Dos', 'El Tres', 'El Uno']);
      // El hint no queda colgado para el próximo mensaje.
      const before = h.fakeAgent.calls.length;
      h.fakeAgent.enqueue([], '¿Qué querés registrar?');
      await h.send('quiero registrar algo');
      expect(h.fakeAgent.calls.length).toBe(before + 1);
      expect(h.fakeAgent.calls[before].pendingHint ?? '').not.toMatch(/CONTEXTO DE LA ACTIVIDAD/);
    });

    it('un lote que no existe en el campo nombrado re-pregunta solo con los lotes de ese campo', async () => {
      h.fakeAgent.enqueueTool('log_spraying', { product: 'glifosato', field: 'campo 2' });
      await h.send('fumigué con glifosato en el campo 2');
      const again = await h.send('Pepito');
      // Los lotes van en el selector (títulos de fila y de sección).
      const r = [h.allText(again), ...h.allButtons(again).map(b => b.title),
        ...(again as Array<{ interactive?: { sections?: Array<{ title: string }> } }>).flatMap(i => (i.interactive?.sections ?? []).map(s => s.title))].join('\n');
      expect(r).toMatch(/El Uno/);
      expect(r).not.toMatch(/La Esperanza|Los Teros/);
    });

    it('"lo que había en esos lotes" no es un cultivo', async () => {
      h.fakeAgent.enqueueTool('harvest_crop', { plot: 'Los Teros', field: 'campo 1' });
      expect(h.allText(await h.send('coseché Los Teros'))).toMatch(/¿Qué cultivo/);
      h.fakeAgent.enqueue([]);
      const r = h.allText(await h.send('Y lo que había en esos lotes'));
      expect(r).not.toMatch(/siembra de \*Y lo que/);
      expect(r).toMatch(/cultivo/);
    });
  });

  describe('conversation lock (modo pegajoso)', () => {
    it('mantiene la conversación en la IA y libera al tope de turnos', async () => {
      const h = await createPipelineHarness('convlock-cap');
      try {
        // 5 respuestas conversacionales programadas (una por turno lockeado)
        for (let i = 0; i < 5; i++) h.fakeAgent.enqueue([], '¿Qué querés registrar? ¿un gasto, una actividad...?');

        // turno 1: mensaje ambiguo → agente conversacional → ENTRA al lock
        await h.send('quiero registrar algo');
        expect(h.fakeAgent.calls.length).toBe(1);

        // turno 2: 'si' es un comando directo, pero puede ser la RESPUESTA a la pregunta del modelo: bajo lock va al agente con hint (un saludo o 'cancelar' se resuelven solos)
        await h.send('si');
        expect(h.fakeAgent.calls.length).toBe(2);
        expect(h.fakeAgent.calls[1].pendingHint).toContain('ACLARACIÓN EN CURSO');

        // turnos 3 y 4: siguen en lock (cada 'si' va al agente)
        await h.send('si');
        await h.send('si');
        expect(h.fakeAgent.calls.length).toBe(4);

        // turno 5: alcanza el tope (default 5) → libera + ofrece menú
        const items = await h.send('si');
        expect(h.fakeAgent.calls.length).toBe(5);
        expect(h.allText(items)).toContain('menú');

        // lock liberado: el próximo 'hola' lo maneja el trivial bypass (NO al agente)
        await h.send('hola');
        expect(h.fakeAgent.calls.length).toBe(5); // no creció
        expect(conversationLockStore.has(h.phone)).toBe(false);
      } finally {
        await h.cleanup();
      }
    });

    it('una acción real resetea el contador pero sigue en lock', async () => {
      const h = await createPipelineHarness('convlock-reset');
      try {
        const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
        await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [f[0].id]);

        // turno 1: conversacional → entra al lock (turns=1)
        h.fakeAgent.enqueue([], '¿Qué querés registrar?');
        await h.send('quiero registrar algo');
        expect(conversationLockStore.get(h.phone)?.turns).toBe(1);

        // turno 2: acción real (gasto) → reset a 0, SIGUE en lock
        h.fakeAgent.enqueue([{ toolName: 'log_expense', toolInput: { amount: 5000, category: 'Combustible', description: 'gasoil' } }]);
        await h.send('gasté 5000 en gasoil');
        expect(conversationLockStore.get(h.phone)?.turns).toBe(0);
      } finally {
        await h.cleanup();
      }
    });

    it('un pending activo se resuelve antes que el lock', async () => {
      const h = await createPipelineHarness('convlock-pending');
      try {
        const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
        await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [f[0].id]);

        // entrar al lock
        h.fakeAgent.enqueue([], '¿Qué querés registrar?');
        await h.send('quiero registrar algo');

        // sow_crop SIN cultivo → deja un pending machine-readable (missing: crop)
        h.fakeAgent.enqueue([{ toolName: 'sow_crop', toolInput: { plot: 'Norte' } }]);
        await h.send('sembré en el lote Norte');

        // responder el pending: 'soja' lo consume el pending-processor ANTES de classify
        const callsBefore = h.fakeAgent.calls.length;
        await h.send('soja');
        expect(h.fakeAgent.calls.length).toBe(callsBefore); // el agente NO fue llamado
        const crops = await h.q(
          `SELECT crop FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields fi ON fi.id = p.field_id WHERE fi.user_id = $1`,
          [h.userId],
        );
        expect(crops.map(c => c.crop)).toContain('soja');
      } finally {
        await h.cleanup();
      }
    });

    it('con el kill switch apagado, no hay lock (comportamiento actual)', async () => {
      const { setSetting } = await import('../../../services/settings.service.js');
      const h = await createPipelineHarness('convlock-off');
      await setSetting('CONVERSATION_LOCK_ENABLED', 'false');
      try {
        h.fakeAgent.enqueue([], '¿Qué querés registrar?');
        await h.send('quiero registrar algo'); // conversacional, pero SIN activar lock
        const before = h.fakeAgent.calls.length;
        await h.send('hola'); // trivial bypass normal → NO va al agente
        expect(h.fakeAgent.calls.length).toBe(before);
        expect(conversationLockStore.has(h.phone)).toBe(false);
      } finally {
        await setSetting('CONVERSATION_LOCK_ENABLED', 'true');
        await h.cleanup();
      }
    });

    it('I1 regresión: con lock activo + confirm card abierta, "confirmar" va al handler determinístico (NO al agente)', async () => {
      // Verifica el fix del finding I1 del code review: cuando hay una tarjeta
      // de confirmación pendiente (pending tx de gasto/ingreso), el lock cede y
      // "confirmar" llega al handler determinístico en vez del agente.
      // confirm_before_save es true por default (migration 004, DEFAULT true).
      const h = await createPipelineHarness('convlock-confirm-yield');
      try {
        // Setup: campo + lote para que el gasto se resuelva sin preguntar.
        const [f] = await h.q(
          `INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`,
          [h.userId],
        );
        await h.q(
          `INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`,
          [f.id],
        );

        // Turno 1: mensaje ambiguo → agente conversacional → ENTRA al lock.
        h.fakeAgent.enqueue([], '¿Qué querés registrar? ¿un gasto, una actividad...?');
        await h.send('quiero registrar algo');
        expect(conversationLockStore.has(h.phone)).toBe(true);

        // Turno 2: gasto con confirm_before_save=true → el agente devuelve la tool
        // y el handler produce la tarjeta de confirmación + deja un pending tx.
        h.fakeAgent.enqueue([
          { toolName: 'log_expense', toolInput: { amount: 50000, category: 'Combustible', description: 'gasoil' } },
        ]);
        const confirmItems = await h.send('gasté 50 mil en gasoil');
        // La tarjeta de confirmación debe aparecer con los botones Confirmar/Cancelar.
        const allButtons = h.allButtons(confirmItems);
        expect(allButtons.some(b => b.id === 'confirm_pending')).toBe(true);

        // Verificar que la tarjeta de confirmación se renderizó correctamente.
        expect(h.allText(confirmItems)).toMatch(/50[\s.]?000|Combustible|gasoil/i);

        // Turno 3 (el bug): lock activo + pending tx → "confirmar" debe llegar
        // al handler determinístico, NO al agente.
        const callsBefore = h.fakeAgent.calls.length;
        const confirmResponse = await h.send('confirmar');
        // CRÍTICO: el agente NO debe haber sido llamado (el trivial bypass manejó "confirmar").
        expect(h.fakeAgent.calls.length).toBe(callsBefore);

        // El gasto debe estar en la base de datos.
        const expenses = await h.q(
          `SELECT e.amount, e.description FROM expenses e
           JOIN fields f ON f.id = e.field_id
           WHERE f.user_id = $1 AND e.deleted_at IS NULL`,
          [h.userId],
        );
        expect(expenses.length).toBe(1);
        expect(Number(expenses[0].amount)).toBe(50000);

        // La respuesta de confirmación debe ser afirmativa (no un error ni el agente).
        const allText = h.allText(confirmResponse);
        expect(allText).toMatch(/gasoil|gasto|Combustible|50|✅/i);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('reminderTick — regresión (con-hora / futuro / legacy-franja / dedup)', () => {
    /**
     * Tests de integración directa de reminderTick (no pasan por el pipeline
     * de mensajes). Se insertan filas a mano, se llama el tick con un send falso
     * que graba llamadas y devuelve true, y se verifica el estado final en DB.
     *
     * Por qué acá y no en reminder.service.test.ts: necesitan una DB real para
     * validar el UPDATE pending→sent y la lógica de dedup.
     */
    let testUserId: number;

    beforeAll(async () => {
      // Usuario mínimo para FK — sin pasar por el harness (no necesitamos pipeline).
      // Eliminamos primero por si quedó de una corrida anterior.
      const existing = await pool.query(
        `SELECT id FROM users WHERE email = 'remtick@pipeline-harness.test.local'`,
      );
      if (existing.rows.length > 0) {
        const eid = existing.rows[0].id as number;
        await pool.query(`DELETE FROM task_reminders WHERE user_id = $1`, [eid]);
        await pool.query(`DELETE FROM user_settings WHERE user_id = $1`, [eid]);
        await pool.query(`DELETE FROM users WHERE id = $1`, [eid]);
      }
      // telegram_id es necesario: reminderTick marca 'failed' sin reintentar a
      // los usuarios SIN canal de contacto (no pueden recibir nada, y era la
      // causa del loop que generó 29.138 filas en alert_history). Estos tests
      // ejercitan la lógica de fechas y dedup, así que el usuario tiene que ser
      // uno que realmente pueda recibir el aviso.
      const r = await pool.query(
        `INSERT INTO users (name, email, password_hash, plan_id, telegram_id)
         VALUES ('ReminderTick Test', 'remtick@pipeline-harness.test.local', 'x', 4, '999000111')
         RETURNING id`,
      );
      testUserId = r.rows[0].id as number;
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM task_reminders WHERE user_id = $1`, [testUserId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
    });

    beforeEach(async () => {
      // Limpiar recordatorios entre tests para evitar interferencia
      await pool.query(`DELETE FROM task_reminders WHERE user_id = $1`, [testUserId]);
    });

    it('con-hora llegada → dispara y pasa a sent', async () => {
      const { getNowArgentina } = await import('../../../utils/date.js');
      const { reminderTick } = await import('../../../services/reminder.service.js');

      const now = getNowArgentina();
      const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
      // Hora que YA pasó (1 minuto antes de ahora, redondeado al minuto)
      const pastH = String(now.getHours()).padStart(2, '0');
      const pastMin = String(Math.max(0, now.getMinutes() - 1)).padStart(2, '0');
      const dueTime = `${pastH}:${pastMin}`;

      await pool.query(
        `INSERT INTO task_reminders (user_id, description, due_date, due_time, status)
         VALUES ($1, 'test con-hora', $2, $3::time, 'pending')`,
        [testUserId, today, dueTime],
      );

      const calls: number[] = [];
      const sent = await reminderTick(async (userId) => { calls.push(userId); return true; });

      expect(sent).toBeGreaterThanOrEqual(1);
      expect(calls).toContain(testUserId);

      const { rows } = await pool.query(
        `SELECT status FROM task_reminders WHERE user_id = $1`,
        [testUserId],
      );
      expect(rows[0].status).toBe('sent');
    });

    it('con-hora futura hoy → NO dispara', async () => {
      const { getNowArgentina } = await import('../../../utils/date.js');
      const { reminderTick } = await import('../../../services/reminder.service.js');

      const now = getNowArgentina();
      // Hora futura: 2 horas después. Si cruza medianoche (22:00-23:59), el
      // string wrappea ("00:MM" <= "22:MM" lexicográfico) y el test flakearía
      // — en ese caso la fila va con due_date de MAÑANA (sigue siendo futuro).
      const wraps = now.getHours() + 2 >= 24;
      const dueDay = new Date(now);
      if (wraps) dueDay.setDate(dueDay.getDate() + 1);
      const futureDate = dueDay.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
      const futureH = String((now.getHours() + 2) % 24).padStart(2, '0');
      const futureTime = `${futureH}:${String(now.getMinutes()).padStart(2, '0')}`;

      await pool.query(
        `INSERT INTO task_reminders (user_id, description, due_date, due_time, status)
         VALUES ($1, 'test futuro hoy', $2, $3::time, 'pending')`,
        [testUserId, futureDate, futureTime],
      );

      const calls: number[] = [];
      await reminderTick(async (userId) => { calls.push(userId); return true; });

      expect(calls).not.toContain(testUserId);

      const { rows } = await pool.query(
        `SELECT status FROM task_reminders WHERE user_id = $1`,
        [testUserId],
      );
      expect(rows[0].status).toBe('pending');
    });

    it('legacy sin hora → dispara sólo en franja 07-21 AR', async () => {
      const { getNowArgentina } = await import('../../../utils/date.js');
      const { reminderTick } = await import('../../../services/reminder.service.js');

      const now = getNowArgentina();
      const hour = now.getHours();
      const inWindow = hour >= 7 && hour < 21;
      const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

      await pool.query(
        `INSERT INTO task_reminders (user_id, description, due_date, due_time, status)
         VALUES ($1, 'test legacy', $2, NULL, 'pending')`,
        [testUserId, today],
      );

      const calls: number[] = [];
      await reminderTick(async (userId) => { calls.push(userId); return true; });

      if (inWindow) {
        expect(calls).toContain(testUserId);
        const { rows } = await pool.query(
          `SELECT status FROM task_reminders WHERE user_id = $1`,
          [testUserId],
        );
        expect(rows[0].status).toBe('sent');
      } else {
        expect(calls).not.toContain(testUserId);
        const { rows } = await pool.query(
          `SELECT status FROM task_reminders WHERE user_id = $1`,
          [testUserId],
        );
        expect(rows[0].status).toBe('pending');
      }
    });

    it('dedup: segunda llamada a reminderTick no reenvía nada', async () => {
      const { getNowArgentina } = await import('../../../utils/date.js');
      const { reminderTick } = await import('../../../services/reminder.service.js');

      const now = getNowArgentina();
      const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
      const pastH = String(now.getHours()).padStart(2, '0');
      const pastMin = String(Math.max(0, now.getMinutes() - 1)).padStart(2, '0');
      const dueTime = `${pastH}:${pastMin}`;

      await pool.query(
        `INSERT INTO task_reminders (user_id, description, due_date, due_time, status)
         VALUES ($1, 'test dedup', $2, $3::time, 'pending')`,
        [testUserId, today, dueTime],
      );

      // Primera llamada: debe disparar
      const first = await reminderTick(async () => true);
      expect(first).toBeGreaterThanOrEqual(1);

      // Segunda llamada: la fila ya es 'sent' → no debe disparar nada
      const secondCalls: number[] = [];
      const second = await reminderTick(async (userId) => { secondCalls.push(userId); return true; });

      expect(second).toBe(0);
      expect(secondCalls).not.toContain(testUserId);
    });
  });

  describe('recordatorios con hora', () => {
    it('crea con fecha y hora explícitas', async () => {
      const h = await createPipelineHarness('rem-hora');
      try {
        h.fakeAgent.enqueueTool('create_reminder', {
          description: 'fumigar el lote 5', due_date: '2099-01-05', due_time: '14:30',
        });
        const items = await h.send('acordame el 5 de enero a las 14:30 de fumigar el lote 5');
        expect(h.allText(items)).toContain('14:30');
        const rows = await h.q(
          `SELECT to_char(due_time, 'HH24:MI') AS t FROM task_reminders WHERE user_id = $1`,
          [h.userId],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].t).toBe('14:30');
      } finally {
        await h.cleanup();
      }
    });

    it('sin hora → pregunta con pending; "a las 3 de la tarde" la completa', async () => {
      const h = await createPipelineHarness('rem-pending');
      try {
        h.fakeAgent.enqueueTool('create_reminder', {
          description: 'vacunar las vacas', due_date: '2099-01-05',
        });
        const ask = await h.send('acordame el 5 de enero de vacunar las vacas');
        expect(h.allText(ask)).toContain('hora');

        // La respuesta la consume el pending-processor — el agente NO se llama
        const callsBefore = h.fakeAgent.calls.length;
        const done = await h.send('a las 3 de la tarde');
        expect(h.fakeAgent.calls.length).toBe(callsBefore);
        expect(h.allText(done)).toContain('15:00');
        const rows = await h.q(
          `SELECT to_char(due_time, 'HH24:MI') AS t FROM task_reminders WHERE user_id = $1`,
          [h.userId],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].t).toBe('15:00');
      } finally {
        await h.cleanup();
      }
    });

    it('hora ambigua ("a las 8") → botones AM/PM → tap crea con 20:00', async () => {
      const h = await createPipelineHarness('rem-ampm');
      try {
        h.fakeAgent.enqueueTool('create_reminder', {
          description: 'regar la huerta', due_date: '2099-01-05', due_time: 'a las 8',
        });
        const items = await h.send('acordame el 5 de enero a las 8 de regar la huerta');
        const buttons = h.allButtons(items);
        expect(buttons.length).toBe(2);
        const pm = buttons.find(b => b.title.includes('20:00'));
        expect(pm).toBeTruthy();

        const after = await h.tap(pm!.id);
        expect(h.allText(after)).toContain('20:00');
        const rows = await h.q(
          `SELECT to_char(due_time, 'HH24:MI') AS t FROM task_reminders WHERE user_id = $1`,
          [h.userId],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].t).toBe('20:00');
      } finally {
        await h.cleanup();
      }
    });

    it('offset relativo ("en un minuto") pisa el due_time alucinado del agente', async () => {
      // Bug de prod (Jul 18): el agente no tiene reloj y para "en un minuto"
      // mandó due_time=23:59 inventado — el recordatorio llegaba 5 horas tarde.
      // El server calcula now+offset y PISA el valor del agente.
      const h = await createPipelineHarness('rem-relativo');
      try {
        const { getNowArgentina } = await import('../../../utils/date.js');
        h.fakeAgent.enqueueTool('create_reminder', {
          description: 'ir a vedia', due_date: '2026-07-18', due_time: '23:59',
        });
        const before = getNowArgentina();
        const items = await h.send('recordame que tengo que ir a vedia en un minuto');
        const after = getNowArgentina();

        const rows = await h.q(
          `SELECT to_char(due_time, 'HH24:MI') AS t, due_date::text AS d FROM task_reminders WHERE user_id = $1`,
          [h.userId],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].t).not.toBe('23:59');
        // now+1min, tolerando el cruce de minuto durante el request
        const pad = (n: number) => String(n).padStart(2, '0');
        const expected = [before, after].map(d => {
          const t = new Date(d.getTime() + 60_000);
          return `${pad(t.getHours())}:${pad(t.getMinutes())}`;
        });
        expect(expected).toContain(rows[0].t);
        expect(h.allText(items)).toContain(rows[0].t);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('cola de hectáreas en compound (N× add_plot)', () => {
    it('pregunta las hectáreas de TODOS los lotes creados, uno por uno', async () => {
      // Bug de prod (Jul 18): "campo X con lotes Norte y Sur" → el agente emite
      // 2 add_plot; cada uno seteaba setPendingPlotArea individual y el executor
      // guardaba solo lastSideEffects → el pending de Norte se pisaba con el de
      // Sur en silencio. Solo se preguntaba UNA hectárea.
      const h = await createPipelineHarness('ha-compound');
      try {
        const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
        void f;
        // Tool calls EXACTOS de prod (el texto declarativo NO es trivial → va
        // al agente, que emite add_plot sueltos — no add_plots_batch).
        h.fakeAgent.enqueue([
          { toolName: 'set_field_city', toolInput: { field: 'La Esperanza', city: 'Pergamino' } },
          { toolName: 'add_plot', toolInput: { field: 'La Esperanza', plotName: 'Norte' } },
          { toolName: 'add_plot', toolInput: { field: 'La Esperanza', plotName: 'Sur' } },
        ]);
        const items = await h.send('tengo el campo La Esperanza en Pergamino con los lotes Norte y Sur');
        expect(h.fakeAgent.calls.length).toBe(1); // el agente SÍ se usó (no el bypass regex)
        const text = h.allText(items);
        // Pregunta por el PRIMER lote creado (Norte), no por el último
        expect(text).toContain('¿Cuántas hectáreas tiene *Norte*');

        // Responder Norte → pregunta Sur
        const r1 = await h.send('30');
        expect(h.allText(r1)).toContain('¿Cuántas hectáreas tiene *Sur*');

        // Responder Sur → ambos guardados
        const r2 = await h.send('22');
        expect(h.allText(r2)).toContain('22');
        const rows = await h.q(
          `SELECT p.name, p.area_hectares FROM plots p JOIN fields fi ON fi.id = p.field_id WHERE fi.user_id = $1 ORDER BY p.name`,
          [h.userId],
        );
        expect(rows).toHaveLength(2);
        expect(Number(rows[0].area_hectares)).toBe(30); // Norte
        expect(Number(rows[1].area_hectares)).toBe(22); // Sur
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('campaign_stats view yield — respuesta corta de rinde (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('campaign-yield');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Estancia Rinde') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fid, h.userId]);
      const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 10) RETURNING id`, [fid]);
      const pid = (p[0] as { id: number }).id;
      await h.q(
        `INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date, harvested_at, yield_kg)
         VALUES ($1, 'Trigo', 2025, 'fina', '2025-06-15', '2025-12-20', 25000)`,
        [pid],
      );
    });
    afterAll(async () => h?.cleanup());

    it('view=yield devuelve SOLO el rinde (kg + tn + kg/ha), sin la ficha completa', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'campaign_stats', toolInput: { plot: 'Norte', view: 'yield' } },
      ]);
      const items = await h.send('cuánto rindió el lote norte');
      const text = h.allText(items);

      expect(text).toContain('25.000 kg');
      expect(text).toContain('25 tn');
      expect(text).toContain('2.500 kg/ha');
      // Nada de la ficha completa
      expect(text).not.toContain('Rentabilidad');
      expect(text).not.toContain('Gastos');
      expect(text).not.toContain('Actividades');
    });

    it('la ficha completa muestra el rinde también en toneladas', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'campaign_stats', toolInput: { plot: 'Norte' } },
      ]);
      const items = await h.send('cómo viene la campaña del lote norte');
      const text = h.allText(items);

      expect(text).toContain('Rendimiento');
      expect(text).toMatch(/25.000 kg.*25 tn/);
    });
  });

  describe('reset central de pendings — el lock y el deferred no sobreviven (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => { h = await createPipelineHarness('clear-all-stores'); });
    afterAll(async () => h?.cleanup());

    it('clearAllUserPendingState limpia conversation lock + deferred + filas DB', async () => {
      const { conversationLockStore } = await import('../../../middleware/conversation-lock-store.js');
      const { deferredFirstActionStore, clearAllUserPendingState } = await import('../../../services/message-pipeline.js');

      conversationLockStore.set(h.phone, { turns: 2 });
      deferredFirstActionStore.set(h.phone, { originalText: 'gasté 50 mil en gasoil' });

      // write-through del mirror: esperar a que las filas estén en DB
      for (let i = 0; i < 50; i++) {
        const rows = await h.q(`SELECT store FROM pending_states WHERE key = $1`, [h.phone]);
        if (rows.length >= 2) break;
        await new Promise(r => setTimeout(r, 100));
      }

      await clearAllUserPendingState(h.phone);

      expect(conversationLockStore.has(h.phone)).toBe(false);
      expect(deferredFirstActionStore.get(h.phone)).toBeUndefined();
      const rows = await h.q(`SELECT store FROM pending_states WHERE key = $1`, [h.phone]);
      expect(rows).toEqual([]);
    });
  });

  describe('observaciones amigables — prefijo verbal + query_observations (Jul 2026)', () => {
    let h: PipelineHarness;
    let plotId = 0;

    beforeAll(async () => {
      h = await createPipelineHarness('obs-friendly');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Refugio') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fid, h.userId]);
      const pl = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'La Loma') RETURNING id`, [fid]);
      plotId = (pl[0] as { id: number }).id;
    });
    afterAll(async () => h?.cleanup());

    it('"anotá que ..." registra la observación SIN pasar por el agente', async () => {
      const items = await h.send('anotá que apareció pulgón en la loma');
      const text = h.allText(items);
      expect(text).toMatch(/observaci[oó]n/i);
      expect(h.fakeAgent.calls.length).toBe(0);
      const rows = await h.q(`SELECT observation_text FROM agro_observations WHERE user_id = $1`, [h.userId]);
      expect(rows.length).toBe(1);
      expect(String(rows[0].observation_text)).toContain('pulgón');
    });

    it('"anotame ..." también funciona como prefijo de nota', async () => {
      const items = await h.send('anotame el alambrado del fondo está caído');
      expect(h.fakeAgent.calls.length).toBe(0);
      const rows = await h.q(`SELECT observation_text FROM agro_observations WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [h.userId]);
      expect(String(rows[0].observation_text)).toContain('alambrado');
      void items;
    });

    it('"anotá que gasté 50 mil" NO se secuestra como observación (va al pipeline normal)', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'log_expense', toolInput: { amount: 50000, category: 'Combustible', description: 'gasoil' } },
      ]);
      await h.send('anotá que gasté 50 mil en gasoil');
      expect(h.fakeAgent.calls.length).toBeGreaterThan(0);
      const obs = await h.q(`SELECT id FROM agro_observations WHERE user_id = $1 AND observation_text ILIKE '%gast%'`, [h.userId]);
      expect(obs).toEqual([]);
    });

    it('query_observations lista las notas del usuario', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'query_observations', toolInput: {} },
      ]);
      const items = await h.send('qué observaciones tengo');
      const text = h.allText(items);
      expect(text).toContain('pulgón');
      expect(text).toContain('alambrado');
    });

    it('query_observations filtra por lote', async () => {
      // Segundo lote creado por SQL (crearlo antes rompería el auto-resolve
      // de lote único que usan los tests del prefijo verbal)
      const p2 = await h.q(
        `INSERT INTO plots (field_id, name) SELECT field_id, 'El Bajo' FROM plots WHERE id = $1 RETURNING id`,
        [plotId],
      );
      await h.q(
        `INSERT INTO agro_observations (user_id, field_id, plot_id, observation_text, observation_date)
         VALUES ($1, (SELECT field_id FROM plots WHERE id = $2), $2, 'heladas leves en el bajo', CURRENT_DATE - 2)`,
        [h.userId, (p2[0] as { id: number }).id],
      );
      h.fakeAgent.enqueue([
        { toolName: 'query_observations', toolInput: { plot: 'El Bajo' } },
      ]);
      const items = await h.send('qué anoté en el bajo');
      const text = h.allText(items);
      expect(text).toContain('heladas leves');
      expect(text).not.toContain('alambrado');
    });
  });

  describe('query_scoutings sin lote NO hereda el contexto (filtro fantasma, Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('scouting-no-ctx');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Santa Rosa') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fid, h.userId]);
      const pn = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte') RETURNING id`, [fid]);
      const ps = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [fid]);
      const norteId = (pn[0] as { id: number }).id;
      const surId = (ps[0] as { id: number }).id;
      // Norte: monitoreo SIN malezas (solo plaga). Sur: monitoreo CON malezas.
      await h.q(
        `INSERT INTO crop_scoutings (user_id, plot_id, scouting_date, pest_species, pest_severity_1_5)
         VALUES ($1, $2, CURRENT_DATE - 3, 'roya anaranjada', 4)`,
        [h.userId, norteId],
      );
      await h.q(
        `INSERT INTO crop_scoutings (user_id, plot_id, scouting_date, weed_species)
         VALUES ($1, $2, CURRENT_DATE - 1, ARRAY['rama negra'])`,
        [h.userId, surId],
      );
      // Contexto conversacional reciente apuntando a Norte (como tras "cuánto rindió el norte")
      await h.q(
        `INSERT INTO conversation_state (user_id, last_field_id, last_plot_id, context_stack, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_field_id = $2, last_plot_id = $3, context_stack = $4::jsonb, updated_at = NOW()`,
        [h.userId, fid, norteId, JSON.stringify([{ field_id: fid, plot_id: norteId, ts: Date.now() }])],
      );
    });
    afterAll(async () => h?.cleanup());

    it('"qué malezas aparecieron" sin lote busca en TODOS los lotes (encuentra la de Sur)', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'query_scoutings', toolInput: { view: 'detail', has_weeds: true, inherit: false } },
      ]);
      const items = await h.send('qué malezas aparecieron');
      const text = h.allText(items);
      expect(text).toContain('rama negra');
      expect(text).not.toContain('No encontré monitoreos');
      expect(text).not.toMatch(/— lote Norte/);
    });
  });

  describe('"metí N al lote X" con grupo en otro lote → oferta mover-vs-alta (Ago 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('lv-meti-offer');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Cardal') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const pc = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Chico') RETURNING id`, [fid]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Grande')`, [fid]);
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, 'ternero', 20)`, [h.userId, fid, (pc[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('ofrece [Moverlos]/[Son nuevos] en vez de crear un grupo fantasma', async () => {
      h.fakeAgent.enqueue([{ toolName: 'add_livestock', toolInput: { category: 'ternero', count: 10, plot: 'Grande' } }]);
      const items = await h.send('metí 10 terneros en el lote Grande');
      const text = h.allText(items);
      const total = await h.q(`SELECT coalesce(sum(count),0) AS t FROM livestock_groups WHERE user_id=$1 AND deleted_at IS NULL`, [h.userId]);
      expect(Number((total[0] as { t: number }).t)).toBe(20); // NO creó nada todavía
      expect(text.toLowerCase()).toMatch(/mover|nuevos/);
    });
  });

  describe('compound nacimiento+muerte — la baja no puede fallar en silencio (Ago 2026)', () => {
    let h: PipelineHarness;
    let bdChicoId: number;
    let bdGrandeId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('lv-birth-death');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Invernada') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const pc = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Chico') RETURNING id`, [fid]);
      bdChicoId = (pc[0] as { id: number }).id;
      const pg = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Grande') RETURNING id`, [fid]);
      bdGrandeId = (pg[0] as { id: number }).id;
      // Vacas SOLO en Grande
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, 'vaca', 100)`, [h.userId, fid, bdGrandeId]);
    });
    afterAll(async () => h?.cleanup());

    it('la muerte con lote sin vacas se aplica al único grupo existente O avisa — jamás éxito fantasma', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'record_livestock_birth', toolInput: { category: 'ternero', count: 20, plot: 'Chico' } },
        { toolName: 'record_livestock_death', toolInput: { category: 'vaca', count: 2, plot: 'Chico' } },
      ]);
      const text = h.allText(await h.send('nacieron 20 terneros en el Chico y se murieron 2 vacas ahí mismo'));
      const vacas = await h.q(`SELECT count, plot_id FROM livestock_groups WHERE user_id=$1 AND category::text='vaca' AND deleted_at IS NULL`, [h.userId]);
      const totalVacas = vacas.reduce((a, r) => a + Number((r as { count: number }).count), 0);
      // O bajó a 98 (aplicada al único grupo) o sigue en 100 PERO el texto avisa el problema
      if (totalVacas === 100) {
        expect(text).toMatch(/no (?:hay|encontré|pude)/i); // aviso explícito, no silencio
        expect(text).not.toMatch(/➖ 2/); // sin card de éxito fantasma
      } else {
        expect(totalVacas).toBe(98);
      }
      const terneros = await h.q(`SELECT count FROM livestock_groups WHERE user_id=$1 AND category::text='ternero' AND plot_id=$2`, [h.userId, bdChicoId]);
      expect(Number((terneros[0] as { count: number }).count)).toBe(20); // el nacimiento siempre persiste
    });
  });

  describe('respuesta numérica a pending de hacienda NO escapa al agente (Ago 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('lv-count-answer');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Molino') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const pl = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Laguna') RETURNING id`, [fid]);
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, 'vaca', 120)`, [h.userId, fid, (pl[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('"las 95" contesta el "¿A cuántos animales?" por el pending (jamás por el agente)', async () => {
      h.fakeAgent.enqueue([{ toolName: 'log_health_event', toolInput: { health_type: 'vacunacion', disease_or_vaccine: 'aftosa', category: 'vaca' } }]);
      const ask = h.allText(await h.send('vacuné vacas contra aftosa'));
      expect(ask).toContain('cuántos animales');

      // Sin nada encolado en el FakeAgent: si esto llega al agente, la
      // respuesta trae el marcador FAKE_AGENT_SIN_RESPUESTA_PROGRAMADA.
      const done = h.allText(await h.send('las 95'));
      expect(done).not.toContain('FAKE_AGENT_SIN_RESPUESTA_PROGRAMADA');

      const ev = await h.q(
        `SELECT animals_affected FROM domain_events WHERE user_id=$1 AND event_type='health_event' ORDER BY id DESC LIMIT 1`,
        [h.userId],
      );
      expect(Number((ev[0] as { animals_affected: number }).animals_affected)).toBe(95);
    });
  });

  describe('distributivo de hacienda end-to-end (Ago 2026, "murieron 5 en cada lote" → 1 sola baja)', () => {
    let h: PipelineHarness;
    let dSurId: number;
    let dNorteId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('lv-distributive');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'San José') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const s = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [fid]);
      dSurId = (s[0] as { id: number }).id;
      const n = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte') RETURNING id`, [fid]);
      dNorteId = (n[0] as { id: number }).id;
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, 'vaca', 100)`, [h.userId, fid, dSurId]);
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, 'vaca', 20)`, [h.userId, fid, dNorteId]);
    });
    afterAll(async () => h?.cleanup());

    it('agente expande a 2 tools con lotes NO literales: el validator los acepta y ambas bajas persisten', async () => {
      // Reproduce el caso de prod: texto sin nombres de lote, agente distribuye.
      // Antes: validator stripeaba ambos plots → tools idénticas → dedup → 1 baja.
      h.fakeAgent.enqueue([
        { toolName: 'record_livestock_death', toolInput: { category: 'vaca', count: 5, plot: 'Sur' } },
        { toolName: 'record_livestock_death', toolInput: { category: 'vaca', count: 5, plot: 'Norte' } },
      ]);
      await h.send('se me murieron 5 vacas en cada lote');
      const counts = await h.q(
        `SELECT plot_id, count FROM livestock_groups WHERE user_id=$1 AND deleted_at IS NULL ORDER BY plot_id`,
        [h.userId],
      );
      const byPlot = Object.fromEntries(counts.map((c) => [(c as { plot_id: number }).plot_id, (c as { count: number }).count]));
      expect(byPlot[dSurId]).toBe(95);
      expect(byPlot[dNorteId]).toBe(15);
    });

    it('agente emite UNA sola tool sin lote: el handler expande a todos los grupos', async () => {
      h.fakeAgent.enqueue([{ toolName: 'record_livestock_death', toolInput: { category: 'vaca', count: 2 } }]);
      const text = h.allText(await h.send('se murieron 2 vacas en cada lote'));
      expect(text).toContain('Bajas registradas');
      const counts = await h.q(
        `SELECT plot_id, count FROM livestock_groups WHERE user_id=$1 AND deleted_at IS NULL ORDER BY plot_id`,
        [h.userId],
      );
      const byPlot = Object.fromEntries(counts.map((c) => [(c as { plot_id: number }).plot_id, (c as { count: number }).count]));
      expect(byPlot[dSurId]).toBe(93);
      expect(byPlot[dNorteId]).toBe(13);
    });
  });

  describe('queries de hacienda sin lote NO heredan contexto (filtro fantasma, Ago 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('lv-ghost-filter');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Celina') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const pl = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Laguna') RETURNING id`, [fid]);
      const lagunaId = (pl[0] as { id: number }).id;
      const pm = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Loma') RETURNING id`, [fid]);
      const lomaId = (pm[0] as { id: number }).id;
      // Vacunación registrada en Laguna; contexto conversacional apuntando a Loma
      await h.q(
        `INSERT INTO domain_events (user_id, plot_id, event_type, event_date, product, product_type, animal_category, animals_affected)
         VALUES ($1, $2, 'health_event', CURRENT_DATE - 5, 'aftosa', 'vacunacion', 'vaca', 120)`,
        [h.userId, lagunaId],
      );
      await h.q(
        `INSERT INTO conversation_state (user_id, last_field_id, last_plot_id, context_stack, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE SET last_field_id = $2, last_plot_id = $3, context_stack = $4::jsonb, updated_at = NOW()`,
        [h.userId, fid, lomaId, JSON.stringify([{ field_id: fid, plot_id: lomaId, ts: 1 }])],
      );
    });
    afterAll(async () => h?.cleanup());

    it('"cuándo vacuné contra aftosa" sin lote encuentra el evento de OTRO lote', async () => {
      h.fakeAgent.enqueue([{ toolName: 'query_health_events', toolInput: {} }]);
      const text = h.allText(await h.send('cuándo vacuné contra aftosa'));
      expect(text).toContain('aftosa');
      expect(text).not.toContain('No hay eventos sanitarios');
    });

    it('con lote nombrado, el filtro SÍ aplica', async () => {
      h.fakeAgent.enqueue([{ toolName: 'query_health_events', toolInput: { plot: 'Loma' } }]);
      const text = h.allText(await h.send('historial sanitario del lote Loma'));
      expect(text).toContain('No hay eventos sanitarios'); // Loma no tiene eventos
    });
  });

  describe('hacienda UX — pending de cantidad + advisory distributivo (Ago 2026)', () => {
    let h: PipelineHarness;
    let lvFieldId: number;
    let lvSurId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('lv-ux');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Bajo') RETURNING id`, [h.userId]);
      lvFieldId = (f[0] as { id: number }).id;
      const s = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [lvFieldId]);
      lvSurId = (s[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [lvFieldId]);
    });
    afterAll(async () => h?.cleanup());

    it('"compré vacas" sin cantidad → pending real (sin "¿Y ahora?"), y "20" lo completa', async () => {
      h.fakeAgent.enqueue([{ toolName: 'add_livestock', toolInput: { category: 'vaca' } }]);
      const ask = await h.send('compré vacas');
      const askText = h.allText(ask);
      expect(askText).toContain('Cuántas');
      expect(askText).not.toContain('¿Y ahora?'); // el guard de open-question aplica
      expect(askText).not.toContain('A1'); // no enseñamos lotes fantasma

      // La respuesta "20" la consume el pending SIN volver al agente
      const done = await h.send('20');
      const doneText = h.allText(done);
      expect(doneText).not.toContain('Cuántas'); // progresó (registró o pregunta ubicación)
      await h.send('cancelar'); // limpiar el pending de ubicación para el próximo test
    });

    it('"murieron 10 en cada lote" con UNA sola tool → registra + advisory de que fue solo un lote', async () => {
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count)
                 VALUES ($1, $2, $3, 'vaca', 30)`, [h.userId, lvFieldId, lvSurId]);
      h.fakeAgent.enqueue([{ toolName: 'record_livestock_death', toolInput: { category: 'vaca', count: 10, plot: 'Sur' } }]);
      const text = h.allText(await h.send('se me murieron 10 vacas en cada lote (Sur y Norte)'));
      expect(text).toContain('Baja registrada');
      expect(text).toContain('⚠️');
      expect(text.toLowerCase()).toContain('cada lote');
    });

    it('control: expansión correcta en compound (2 tools) → sin advisory', async () => {
      const n = await h.q(`SELECT id FROM plots WHERE field_id=$1 AND name='Norte'`, [lvFieldId]);
      await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count)
                 VALUES ($1, $2, $3, 'vaca', 30)`, [h.userId, lvFieldId, (n[0] as { id: number }).id]);
      h.fakeAgent.enqueue([
        { toolName: 'record_livestock_death', toolInput: { category: 'vaca', count: 5, plot: 'Sur' } },
        { toolName: 'record_livestock_death', toolInput: { category: 'vaca', count: 5, plot: 'Norte' } },
      ]);
      const text = h.allText(await h.send('se murieron 5 vacas en cada lote, Sur y Norte'));
      expect(text).toContain('Baja registrada');
      expect(text).not.toContain('⚠️ _Ojo');
    });
  });

  describe('edit_last_activity guards — corrección de lote no corrompe (Ago 2026, bug prod "las vacas van al norte")', () => {
    let h: PipelineHarness;
    let surId: number;
    let norteId: number;
    let fieldId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('edit-act-guards');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Loma') RETURNING id`, [h.userId]);
      fieldId = (f[0] as { id: number }).id;
      const s = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [fieldId]);
      surId = (s[0] as { id: number }).id;
      const n = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte') RETURNING id`, [fieldId]);
      norteId = (n[0] as { id: number }).id;
    });
    afterAll(async () => h?.cleanup());

    it('hacienda recién registrada + "van al norte" → NO mueve la actividad vieja, redirige a hacienda', async () => {
      // Siembra de AYER en Sur (con campaña activa) + hacienda registrada AHORA
      const pc = await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date)
                            VALUES ($1, 'maíz', 2025, 'gruesa', CURRENT_DATE - 1) RETURNING id`, [surId]);
      await h.q(`INSERT INTO domain_events (user_id, plot_id, plot_crop_id, event_type, crop, event_date, created_at)
                 VALUES ($1, $2, $3, 'planting', 'maíz', CURRENT_DATE - 1, now() - interval '1 day')`,
                 [h.userId, surId, (pc[0] as { id: number }).id]);
      const g = await h.q(`INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count)
                           VALUES ($1, $2, $3, 'vaca', 30) RETURNING id`, [h.userId, fieldId, surId]);
      await h.q(`INSERT INTO livestock_movements (user_id, movement_type, dest_group_id, count, movement_date)
                 VALUES ($1, 'entrada', $2, 30, CURRENT_DATE)`, [h.userId, (g[0] as { id: number }).id]);

      h.fakeAgent.enqueue([{ toolName: 'edit_last_activity', toolInput: { new_plot: 'Norte' } }]);
      const text = h.allText(await h.send('en realidad deberían ir al lote norte'));

      expect(text.toLowerCase()).toContain('hacienda'); // redirige, no edita
      const ev = await h.q(`SELECT plot_id FROM domain_events WHERE user_id=$1 AND event_type='planting'`, [h.userId]);
      expect((ev[0] as { plot_id: number }).plot_id).toBe(surId); // la siembra NO se movió
    });

    it('campaña CERRADA + corrección de lote → bloquea y explica (no corrompe historial)', async () => {
      // Limpio la hacienda del test anterior para aislar este guard
      await h.q(`DELETE FROM livestock_movements WHERE user_id=$1`, [h.userId]);
      await h.q(`DELETE FROM livestock_groups WHERE user_id=$1`, [h.userId]);
      await h.q(`UPDATE plot_crops SET end_date = CURRENT_DATE, harvested_at = CURRENT_DATE
                 WHERE plot_id = $1`, [surId]);

      h.fakeAgent.enqueue([{ toolName: 'edit_last_activity', toolInput: { new_plot: 'Norte' } }]);
      const text = h.allText(await h.send('la siembra era en el lote norte'));

      expect(text).toMatch(/cerrada/i);
      const ev = await h.q(`SELECT plot_id FROM domain_events WHERE user_id=$1 AND event_type='planting'`, [h.userId]);
      expect((ev[0] as { plot_id: number }).plot_id).toBe(surId);
      const pc = await h.q(`SELECT plot_id FROM plot_crops WHERE plot_id IN ($1,$2)`, [surId, norteId]);
      expect((pc[0] as { plot_id: number }).plot_id).toBe(surId); // campaña intacta
    });

    it('control: campaña ACTIVA sin hacienda reciente → la corrección de lote sigue funcionando', async () => {
      await h.q(`UPDATE plot_crops SET end_date = NULL, harvested_at = NULL WHERE plot_id = $1`, [surId]);

      h.fakeAgent.enqueue([{ toolName: 'edit_last_activity', toolInput: { new_plot: 'Norte' } }]);
      const text = h.allText(await h.send('la siembra era en el lote norte'));

      expect(text).toContain('corregida');
      const ev = await h.q(`SELECT plot_id FROM domain_events WHERE user_id=$1 AND event_type='planting'`, [h.userId]);
      expect((ev[0] as { plot_id: number }).plot_id).toBe(norteId); // se movió con su campaña
      const pc = await h.q(`SELECT plot_id FROM plot_crops WHERE id = (SELECT plot_crop_id FROM domain_events WHERE user_id=$1 AND event_type='planting')`, [h.userId]);
      expect((pc[0] as { plot_id: number }).plot_id).toBe(norteId);
    });
  });

  describe('cierre de campaña sin producción — advertir y confirmar (Ago 2026)', () => {
    let h: PipelineHarness;
    let plotId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('close-yield-guard');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Retiro') RETURNING id`, [h.userId]);
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [(f[0] as { id: number }).id]);
      plotId = (p[0] as { id: number }).id;
    });
    afterAll(async () => h?.cleanup());

    it('cosecha sin cantidad → la respuesta enseña cómo cargar el rinde', async () => {
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date)
                 VALUES ($1, 'maíz', 2025, 'gruesa', CURRENT_DATE - 90)`, [plotId]);
      h.fakeAgent.enqueue([{ toolName: 'harvest_crop', toolInput: { plot: 'Sur', field: 'El Retiro' } }]);
      const text = h.allText(await h.send('hoy cosechamos el Sur'));
      expect(text.toLowerCase()).toContain('rindió');
    });

    it('cierre explícito SIN rinde ni cargas → advierte y pide confirmación (no cierra directo)', async () => {
      h.fakeAgent.enqueue([{ toolName: 'close_campaign', toolInput: { plot: 'Sur', field: 'El Retiro' } }]);
      const text = h.allText(await h.send('cerrá la campaña del Sur'));
      expect(text).toMatch(/sin rinde|no tiene rinde/i);

      const open = await h.q(`SELECT id FROM plot_crops WHERE plot_id=$1 AND end_date IS NULL`, [plotId]);
      expect(open.length).toBe(1); // NO cerró todavía

      const done = h.allText(await h.tap('campaign_close_yes_ctx'));
      expect(done).toMatch(/campaña.*cerrada/i);
      const openAfter = await h.q(`SELECT id FROM plot_crops WHERE plot_id=$1 AND end_date IS NULL`, [plotId]);
      expect(openAfter.length).toBe(0);
    });

    it('cierre explícito CON rinde → cierra directo, sin fricción extra', async () => {
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date, yield_kg)
                 VALUES ($1, 'soja', 2025, 'gruesa', CURRENT_DATE - 60, 180000)`, [plotId]);
      h.fakeAgent.enqueue([{ toolName: 'close_campaign', toolInput: { plot: 'Sur', field: 'El Retiro' } }]);
      const text = h.allText(await h.send('cerrá la campaña del Sur'));
      expect(text).toMatch(/campaña.*cerrada/i);
      const open = await h.q(`SELECT id FROM plot_crops WHERE plot_id=$1 AND end_date IS NULL`, [plotId]);
      expect(open.length).toBe(0);
    });
  });

  describe('flow taps fuera de paso — duplicado no contamina otro slot (Ago 2026, bug prod "Producto: norte")', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('flow-dup-tap');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('un tap flow_plot_* duplicado (retry/doble tap/deploy overlap) se ignora en el paso producto', async () => {
      await h.tap('flow_new_activity');
      await h.tap('flow_activity_spraying');
      const afterPlot = h.allText(await h.tap('flow_plot_norte'));
      expect(afterPlot.toLowerCase()).toContain('producto'); // avanzó al paso producto

      // Entrega duplicada del MISMO tap — en prod cayó como Producto: "norte"
      const dupItems = await h.tap('flow_plot_norte');
      expect(h.allText(dupItems)).not.toContain('Cuánto'); // no avanzó al paso cantidad

      // Seguimos parados en producto: un Saltar nos lleva a cantidad, no a la confirmación
      const afterSkip = h.allText(await h.tap('flow_skip'));
      expect(afterSkip).toContain('Cuánto');

      const confirm = h.allText(await h.tap('flow_skip'));
      expect(confirm).toContain('Confirmar actividad');
      expect(confirm).not.toMatch(/Producto:.*norte/i); // el slot jamás se contaminó
      await h.tap('flow_cancel');
    });
  });

  describe('onboarding — bienvenida con el lote REAL del usuario (Jul 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('onboarding-vars');
    });
    afterAll(async () => h?.cleanup());

    it('el mensaje de bienvenida interpola {{lote}} con el primer lote recién creado', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'add_field', toolInput: { fieldName: 'La Prueba' } },
        { toolName: 'add_plots_batch', toolInput: { plotNames: ['El Quemado', 'La Isleta'], hectares: [40, 60], field: 'La Prueba' } },
      ]);
      const items = await h.send('tengo el campo La Prueba con los lotes El Quemado de 40 y La Isleta de 60');
      const text = h.allText(items);

      // El default trae ejemplos con {{lote}} → deben salir con el nombre real,
      // y no debe quedar ningún placeholder sin interpolar.
      expect(text).toContain('Sembré soja en El Quemado');
      expect(text).not.toContain('{{');
    });
  });

  describe('agronomy_question — conocimiento general read-only (Jul 2026)', () => {
    let h: PipelineHarness;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let knowledgeSvc: any;

    beforeAll(async () => {
      h = await createPipelineHarness('agro-qa');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Don Julio') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
      const mod = await import('../../../ai/agronomy-knowledge.service.js');
      knowledgeSvc = mod.agronomyKnowledgeService;
      // Stub del cliente Anthropic: la respuesta educativa no pega a la API
      knowledgeSvc.setClientForTests({
        messages: {
          create: async () => ({
            content: [{ type: 'text', text: 'El *V6* es el estadio de 6 hojas en maíz.' }],
            usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          }),
        },
      });
    });
    afterAll(async () => h?.cleanup());

    it('la tool responde educativo y NO escribe nada en la DB', async () => {
      const before = await h.q(
        `SELECT (SELECT count(*) FROM agro_observations WHERE user_id=$1) AS obs,
                (SELECT count(*) FROM domain_events WHERE user_id=$1) AS ev,
                (SELECT count(*) FROM task_reminders WHERE user_id=$1) AS rem`,
        [h.userId],
      );
      h.fakeAgent.enqueue([
        { toolName: 'agronomy_question', toolInput: { question: '¿Qué significa V6 en maíz?' } },
      ]);
      const items = await h.send('¿qué significa V6 en maíz?');
      expect(h.allText(items)).toContain('V6');

      const after = await h.q(
        `SELECT (SELECT count(*) FROM agro_observations WHERE user_id=$1) AS obs,
                (SELECT count(*) FROM domain_events WHERE user_id=$1) AS ev,
                (SELECT count(*) FROM task_reminders WHERE user_id=$1) AS rem`,
        [h.userId],
      );
      expect(after).toEqual(before); // read-only estructural
    });

    it('compound registro + pregunta educativa: el write persiste y la pregunta responde (reads after writes)', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'agronomy_question', toolInput: { question: '¿Qué es barbecho químico?' } },
        { toolName: 'log_expense', toolInput: { amount: 80000, description: 'gasoil' } },
      ]);
      const items = await h.send('¿qué es barbecho químico? y registrá 80 mil de gasoil');
      const text = h.allText(items);
      expect(text).toContain('V6'); // respuesta del stub educativo
      const exp = await h.q(`SELECT amount FROM expenses WHERE user_id=$1 AND deleted_at IS NULL`, [h.userId]);
      expect(exp.length).toBe(1);
      expect(Number((exp[0] as { amount: string }).amount)).toBe(80000);
    });

    it('kill switch apagado → fallback honesto, jamás silencio', async () => {
      const { clearSettingsCache } = await import('../../../services/settings.service.js');
      await h.q(`INSERT INTO system_settings (key, value) VALUES ('AGRONOMY_QA_ENABLED','false')
                 ON CONFLICT (key) DO UPDATE SET value='false'`, []);
      clearSettingsCache();
      try {
        h.fakeAgent.enqueue([
          { toolName: 'agronomy_question', toolInput: { question: '¿Cómo identificar roya?' } },
        ]);
        const items = await h.send('¿cómo identificar roya?');
        expect(h.allText(items)).toContain('ingeniero agrónomo');
      } finally {
        await h.q(`DELETE FROM system_settings WHERE key='AGRONOMY_QA_ENABLED'`, []);
        clearSettingsCache();
      }
    });
  });

  // Formularios estructurados (siembra/cosecha): offerForm acompaña al pending,
  // se suprime en compound (invariante 7), y el submit con pending ya resuelto
  // devuelve 409 sin duplicar. Ver docs/features/forms.md.
  describe('formularios estructurados (offerForm / submit)', () => {
    let h: PipelineHarness;
    let plotId: number;

    /** URLs web_app de todos los botones de la respuesta (allButtons pela webAppUrl). */
    const webAppUrls = (items: BotResponseItem[]): string[] =>
      items.flatMap(i => (i.interactive?.buttons ?? [])
        .map(b => (b as { webAppUrl?: string }).webAppUrl)
        .filter((u): u is string => !!u));

    beforeAll(async () => {
      const { setSetting } = await import('../../../services/settings.service.js');
      await setSetting('PUBLIC_URL', 'https://campo.test'); // offerForm lo exige
      h = await createPipelineHarness('forms');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte') RETURNING id`, [fid]);
      plotId = (p[0] as { id: number }).id;
    });
    afterAll(async () => {
      const { setSetting } = await import('../../../services/settings.service.js');
      await h?.cleanup();
      await setSetting('PUBLIC_URL', ''); // no filtrar a otros tests del proceso
    });
    beforeEach(async () => {
      const { pendingActStore } = await import('../../../services/message-pipeline.js');
      pendingActStore.clear(h.phone);
    });

    it('offerForm acompaña al pending por cultivo faltante (botón web_app /form/)', async () => {
      const { pendingActStore } = await import('../../../services/message-pipeline.js');
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { plot: 'Norte', field: 'La Esperanza' } }, // SIN crop
      ]);
      const items = await h.send('sembré en el lote norte');

      const urls = webAppUrls(items);
      expect(urls.length).toBeGreaterThan(0);
      expect(urls[0]).toContain('/form/');

      const pending = pendingActStore.get(h.phone) as { missing?: string[] } | undefined;
      expect(pending?.missing).toEqual(['crop']);
    });

    // Sep 2026 — formularios de gasto / labor / hacienda. Cross-layer: handler →
    // offerForm (prefill en nombres del dominio) → form-prefill → sesión; y el
    // camino de vuelta submit → form-commands → MISMO handler que el chat.
    it('gasto sin lote con 2 lotes → flujo guiado (¿en qué lote?) + formulario de gasto con lo ya dicho como prefill', async () => {
      const { clearAllUserPendingState } = await import('../../../services/message-pipeline.js');
      // Segundo lote: con uno solo el gasto se auto-resuelve y no hay flujo.
      const fields = await h.q(`SELECT id FROM fields WHERE user_id = $1 AND name = 'La Esperanza'`, [h.userId]);
      const fieldId = (fields[0] as { id: number }).id;
      const sur = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [fieldId]);
      const surId = (sur[0] as { id: number }).id;
      h.fakeAgent.enqueue([
        { toolName: 'log_expense', toolInput: { amount: 50000, category: 'Combustible', description: 'gasoil' } },
      ]);
      try {
        const items = await h.send('gasté 50 mil en gasoil');
        expect(h.allText(items)).toContain('¿En qué lote'); // el flujo guiado sigue ahí
        const urls = webAppUrls(items);
        expect(urls.length).toBeGreaterThan(0);        // …y el formulario se ofrece junto a él
        expect(urls[0]).toContain('/form/');

        const token = urls[0].split('/form/')[1];
        const rows = await h.q(`SELECT action, prefill FROM form_sessions WHERE token = $1`, [token]);
        expect(rows).toHaveLength(1);
        expect((rows[0] as { action: string }).action).toBe('log_expense');
        const prefill = (rows[0] as { prefill: Record<string, unknown> }).prefill;
        expect(prefill.amount).toBe(50000);
        expect(prefill.category).toBe('Combustible');
      } finally {
        await h.send('cancelar');                 // cierra el flujo guiado de gasto (vive en flow_context)
        await clearAllUserPendingState(h.phone);  // y cualquier pending suelto
        await h.q(`DELETE FROM plots WHERE id = $1`, [surId]);
      }
    });

    it('submit del formulario de labor entra por el handler de fumigación y guarda el domain_event', async () => {
      const { formSessionService } = await import('../../../services/form-session.service.js');
      const { submitForm } = await import('../../../forms/form-submit.service.js');
      const { getTodayISO } = await import('../../../utils/date.js');
      const token = await formSessionService.create({
        userId: h.userId, action: 'log_activity', prefill: {},
        channel: 'testbot', channelId: 'x', phone: h.phone, hadPending: false,
      });
      const r = await submitForm(token, {
        activity_type: 'spraying', plot_id: String(plotId), product: 'glifosato',
        quantity: '2', unit: 'lt/ha', event_date: getTodayISO(),
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const ev = await h.q(
        `SELECT event_type, product, quantity::float AS quantity, unit FROM domain_events WHERE user_id = $1 AND plot_id = $2 ORDER BY id DESC LIMIT 1`,
        [h.userId, plotId],
      );
      expect(ev[0]).toMatchObject({ event_type: 'spraying', product: 'glifosato', quantity: 2, unit: 'lt/ha' });
      await h.q(`DELETE FROM domain_events WHERE user_id = $1 AND event_type = 'spraying'`, [h.userId]);
    });

    it('submit del formulario de gasto "a nivel campo" (f:<id>) guarda el gasto sin lote y el token queda usado', async () => {
      const { formSessionService } = await import('../../../services/form-session.service.js');
      const { submitForm } = await import('../../../forms/form-submit.service.js');
      const { getTodayISO } = await import('../../../utils/date.js');
      const fields = await h.q(`SELECT id FROM fields WHERE user_id = $1 AND name = 'La Esperanza'`, [h.userId]);
      const fieldId = (fields[0] as { id: number }).id;
      const token = await formSessionService.create({
        userId: h.userId, action: 'log_expense', prefill: {},
        channel: 'testbot', channelId: 'x', phone: h.phone, hadPending: false,
      });
      const r = await submitForm(token, {
        amount: '150000', currency: 'ARS', category: 'Sueldos', location: `f:${fieldId}`, event_date: getTodayISO(),
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const exp = await h.q(
        `SELECT amount::float AS amount, category, plot_id, field_id FROM expenses WHERE user_id = $1 ORDER BY id DESC LIMIT 1`,
        [h.userId],
      );
      expect(exp[0]).toMatchObject({ amount: 150000, plot_id: null, field_id: fieldId });
      expect(String((exp[0] as { category: string }).category).toLowerCase()).toContain('sueldo');
      // Un solo uso: el mismo token no vuelve a registrar.
      const again = await submitForm(token, { amount: '1', currency: 'ARS', category: 'Sueldos', event_date: getTodayISO() });
      expect(again.ok).toBe(false);
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    });

    it('en bulkMode NO se ofrece formulario (invariante 7)', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { plot: 'Norte', field: 'La Esperanza' } }, // SIN crop
        { toolName: 'log_rainfall', toolInput: { quantity: 20, field: 'La Esperanza' } },
      ]);
      const items = await h.send('sembré en el lote norte y llovieron 20mm en La Esperanza');
      expect(webAppUrls(items)).toHaveLength(0);
    });

    it('crop dicho un turno antes NO se dropea → registra directo, sin re-preguntar ni ofrecer form', async () => {
      // Bug live (Ago 2026): "Quiero sembrar soja" → "¿En qué lote?" → "Norte".
      // El agente arma sow_crop(crop=soja, plot=Norte) en el 2º turno, pero el
      // output-validator dropeaba "soja" (no está en "Norte", no veía historial)
      // → re-preguntaba el cultivo y ofrecía el form. Con recentUserText el crop
      // sobrevive y la siembra se registra en un solo paso.
      h.fakeAgent.enqueue(
        [{ toolName: 'sow_crop', toolInput: { crop: 'soja', plot: 'Norte', field: 'La Esperanza' } }],
        null,
        'Quiero sembrar soja', // lo que el usuario dijo el turno anterior
      );
      const items = await h.send('Norte');
      const text = h.allText(items);

      expect(text).not.toContain('¿Qué cultivo'); // NO re-pregunta el cultivo
      expect(webAppUrls(items)).toHaveLength(0);   // NO ofrece formulario
      expect(text.toLowerCase()).toContain('soja'); // confirma la siembra

      const pc = await h.q(
        `SELECT pc.crop, p.name AS plot FROM plot_crops pc
         JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
         WHERE f.user_id = $1 AND pc.end_date IS NULL`,
        [h.userId],
      );
      expect(pc).toHaveLength(1);
      expect((pc[0] as { crop: string }).crop).toMatch(/soja/i);
      expect((pc[0] as { plot: string }).plot).toBe('Norte');
      // limpieza: sacar el plot_crop para no ensuciar otros tests del bloque
      await h.q(`DELETE FROM plot_crops WHERE plot_id = $1`, [plotId]);
    });

    it('formulario que llega tarde: se guarda si no hay un registro igual; si lo hay, dice cuál', async () => {
      const { formSessionService } = await import('../../../services/form-session.service.js');
      const { submitForm } = await import('../../../forms/form-submit.service.js');
      const { pendingActStore } = await import('../../../services/message-pipeline.js');
      const { getTodayISO } = await import('../../../utils/date.js');
      const open = () => formSessionService.create({
        userId: h.userId, action: 'log_expense', prefill: {},
        channel: 'testbot', channelId: 'x', phone: h.phone, hadPending: true,
      });
      const payload = { amount: '7.500', currency: 'ARS', category: 'Sueldos', location: 'none', event_date: getTodayISO() };
      const count = async () => (await h.q(`SELECT id FROM expenses WHERE user_id = $1`, [h.userId])).length;
      pendingActStore.clear(h.phone); // la pregunta venció sin guardar nada

      const late = await submitForm(await open(), payload, { deliver: 'return' });
      expect(late.ok, JSON.stringify(late)).toBe(true);
      expect(await count()).toBe(1);

      // Segundo formulario abierto ANTES de que el mismo gasto entre por chat.
      const token = await open();
      await h.q(`INSERT INTO expenses (user_id, amount, currency, category, expense_date) VALUES ($1, 7500, 'ARS', 'Sueldos', CURRENT_DATE)`, [h.userId]);
      const dup = await submitForm(token, payload, { deliver: 'return' });
      expect(dup.ok, JSON.stringify(dup)).toBe(true);
      expect(dup.ok && dup.message).toContain('$7.500');
      expect(dup.ok && dup.response?.needsConfirmation).toBe(true);
      expect(await count()).toBe(2);
      const row = await h.q(`SELECT used_at FROM form_sessions WHERE token = $1`, [token]);
      expect((row[0] as { used_at: string | null }).used_at).not.toBeNull();
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    });
  });

  // Lote ambiguo: mismo nombre en 2 campos. Bug live (Ago 2026): con 2 lotes
  // "Norte", "sembré maíz en el lote norte" heredaba el campo del contexto
  // reciente (donde acababa de sembrar soja) y ofrecía PISAR la soja — sin
  // preguntar cuál Norte. Ahora pregunta siempre (invariante 5).
  describe('lote ambiguo (mismo nombre en 2 campos)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('ambiguo');
      for (const fname of ['La barrida', 'La Esperanza']) {
        const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [h.userId, fname]);
        await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
      }
    });
    afterAll(async () => h?.cleanup());

    it('nombre ambiguo sin campo → pregunta cuál, no pisa el cultivo del otro', async () => {
      // Turno 1: siembro soja en Norte de La Esperanza → setea conversation_state.
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { crop: 'soja', plot: 'Norte', field: 'La Esperanza' } },
      ]);
      await h.send('sembré soja en el lote norte de La Esperanza');

      // Turno 2: "el lote norte" (ambiguo, sin campo) → el agente omite el campo.
      h.fakeAgent.enqueue([
        { toolName: 'sow_crop', toolInput: { crop: 'maíz', plot: 'Norte' } },
      ]);
      const items = await h.send('sembré maíz en el lote norte');
      const text = h.allText(items);

      // Pregunta por el lote y nombra AMBOS campos (desambiguación real).
      expect(text).toContain('¿En qué lote?');
      expect(text).toContain('La barrida');
      expect(text).toContain('La Esperanza');
      // NO ofreció reemplazar la soja ni la pisó.
      expect(text.toLowerCase()).not.toContain('reemplazo');

      const crops = await h.q(
        `SELECT pc.crop FROM plot_crops pc
         JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
         WHERE f.user_id = $1 AND pc.end_date IS NULL ORDER BY pc.crop`,
        [h.userId],
      );
      // Solo la soja del turno 1 — el maíz NO se registró (quedó a la espera).
      expect(crops.map(c => (c as { crop: string }).crop)).toEqual(['soja']);
    });
  });

  describe('lluvia con botón de campo — un tap, un registro (bug 200mm, Ago 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('rain-double');
      for (const name of ['La Esperanza', 'La barrida', 'El tartal']) {
        await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2)`, [h.userId, name]);
      }
    });
    afterAll(async () => h?.cleanup());

    it('un solo tap guarda 100mm, no 200', async () => {
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 100 });
      const ask = await h.send('Llovio 100mm hoy');
      const buttons = h.allButtons(ask);
      // AGR-5: el id es rainfld_<token>_<i> (lleva la fecha); se busca por título.
      const btn = buttons.find(b => b.title === 'La barrida' && b.id.startsWith('rainfld_'));
      expect(btn, `esperaba rainfld_* de La barrida, hay: ${buttons.map(b => b.id).join(',')}`).toBeTruthy();

      await h.tap(btn!.id);

      const rows = await h.q(`SELECT millimeters FROM rainfall WHERE user_id = $1`, [h.userId]);
      expect(rows.length).toBe(1);
      expect(Number(rows[0].millimeters)).toBe(100);
    });

    it('el mismo tap repetido NO acumula — saveRainfall suma por diseño, la guarda va antes', async () => {
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 40 });
      const ask = await h.send('llovieron 40mm');
      const btn = h.allButtons(ask).find(b => b.title === 'El tartal' && b.id.startsWith('rainfld_'));
      expect(btn).toBeTruthy();

      await h.tap(btn!.id);
      await h.tap(btn!.id);

      const rows = await h.q(
        `SELECT r.millimeters FROM rainfall r JOIN fields f ON f.id = r.field_id
          WHERE r.user_id = $1 AND f.name = 'El tartal'`,
        [h.userId],
      );
      expect(rows.length).toBe(1);
      expect(Number(rows[0].millimeters)).toBe(40);
    });
  });

  // ===========================================================================
  // Capa individual de hacienda (modelo híbrido grupo + animal, Ago 2026)
  //
  // Lo que se protege acá es, sobre todo, el camino VIEJO: el productor que no
  // caravaneó nada tiene que seguir viendo exactamente lo mismo que antes.
  // ===========================================================================
  describe('hacienda híbrida — grupo + animal individual', () => {
    let h: PipelineHarness;
    let fieldId: number;
    let norteId: number;
    let surId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('hibrido-hacienda');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Híbrida') RETURNING id`, [h.userId]);
      fieldId = f[0].id as number;
      const p1 = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte') RETURNING id`, [fieldId]);
      norteId = p1[0].id as number;
      const p2 = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [fieldId]);
      surId = p2[0].id as number;
    });
    afterAll(async () => h?.cleanup());

    /** Da de alta N animales con caravanas correlativas en un lote. */
    async function seedAnimals(n: number, plotId: number, start = 1): Promise<string[]> {
      const tags: string[] = [];
      for (let i = 0; i < n; i++) {
        const tag = `03201${String(start + i).padStart(10, '0')}`;
        await h.q(
          `INSERT INTO animals (user_id, field_id, plot_id, category, sex, status)
           VALUES ($1, $2, $3, 'vaca', 'H', 'activo') RETURNING id`,
          [h.userId, fieldId, plotId],
        ).then(async (rows) => {
          await h.q(
            `INSERT INTO animal_identifications (user_id, animal_id, id_type, value, value_normalized)
             VALUES ($1, $2, 'rfid', $3, $3)`,
            [h.userId, rows[0].id, tag],
          );
        });
        tags.push(tag);
      }
      return tags;
    }

    it('COMPATIBILIDAD: "mové 50 vacas del Norte al Sur" sigue siendo un movimiento de GRUPO', async () => {
      await h.q(
        `INSERT INTO livestock_groups (user_id, field_id, plot_id, category, breed, count)
         VALUES ($1, $2, $3, 'vaca', 'Angus', 50)`,
        [h.userId, fieldId, norteId],
      );

      h.fakeAgent.enqueueTool('transfer_livestock', {
        category: 'vaca', count: 50, source_plot: 'Norte', dest_plot: 'Sur', field: 'La Híbrida',
      });
      const items = await h.send('mové 50 vacas del Norte al Sur');

      expect(h.allText(items)).toMatch(/Transferencia/i);

      const groups = await h.q(
        `SELECT p.name, lg.count FROM livestock_groups lg
           JOIN plots p ON p.id = lg.plot_id
          WHERE lg.user_id = $1 AND lg.category = 'vaca' AND lg.deleted_at IS NULL
          ORDER BY p.name`,
        [h.userId],
      );
      const byPlot = Object.fromEntries(groups.map((g) => [g.name, Number(g.count)]));
      expect(byPlot['Norte']).toBe(0);
      expect(byPlot['Sur']).toBe(50);

      // Y NO tocó ningún animal individual: el camino agregado es independiente.
      const moved = await h.q(
        `SELECT COUNT(*)::int AS n FROM animal_events WHERE user_id = $1 AND event_type = 'movimiento'`,
        [h.userId],
      );
      expect(Number(moved[0].n)).toBe(0);
    });

    it('una lista pegada de caravanas NO llega al agente y responde con el desglose', async () => {
      const tags = await seedAnimals(6, norteId, 100);
      const callsBefore = h.fakeAgent.calls.length;

      const items = await h.send(tags.join('\n'));

      // Lo central: cero llamadas al modelo. 87 números en un prompt queman
      // tokens y Haiku mangla dígitos largos.
      expect(h.fakeAgent.calls.length).toBe(callsBefore);

      const text = h.allText(items);
      expect(text).toMatch(/encontré 6 animales/i);
      expect(text).toMatch(/Lote Norte/);
      expect(h.allButtons(items).some((b) => b.id.startsWith('animal_batch_move_'))).toBe(true);
    });

    it('reporta lo que no cuadra: leídos vs encontrados vs desconocidos', async () => {
      const tags = await seedAnimals(3, norteId, 200);
      const items = await h.send([...tags, '032010000999001', '032010000999002'].join('\n'));

      const text = h.allText(items);
      expect(text).toMatch(/Leí 5 identificadores/i);
      expect(text).toMatch(/encontré 3 animales/i);
      expect(text).toMatch(/2 sin registrar/i);
    });

    it('el tap de mover pregunta el destino y lo aplica; un segundo tap NO vuelve a mover', async () => {
      // 6 caravanas: `looksLikeIdList` pide al menos 5 líneas para no robarle
      // mensajes normales al agente.
      const tags = await seedAnimals(6, norteId, 300);
      const preview = await h.send(tags.join('\n'));
      const btn = h.allButtons(preview).find((b) => b.id.startsWith('animal_batch_move_'));
      expect(btn).toBeTruthy();

      const ask = await h.tap(btn!.id);
      expect(h.allText(ask)).toMatch(/¿A qué lote o corral/i);

      const done = await h.send('Sur');
      expect(h.allText(done)).toMatch(/6 animales movidos/i);

      const enSur = await h.q(
        `SELECT COUNT(*)::int AS n FROM animals WHERE user_id = $1 AND plot_id = $2`,
        [h.userId, surId],
      );
      expect(Number(enSur[0].n)).toBe(6);

      // Segundo tap del MISMO botón: ni mueve de nuevo ni queda en silencio.
      const again = await h.tap(btn!.id);
      // El aviso tiene que hablar de caravanas, no de lluvia: el mensaje del
      // guard estaba hardcodeado al caso de lluvia.
      expect(h.allText(again)).toMatch(/lectura de caravanas ya la apliqué/i);
      expect(h.allText(again)).not.toMatch(/lluvia/i);

      const enSurDespues = await h.q(
        `SELECT COUNT(*)::int AS n FROM animals WHERE user_id = $1 AND plot_id = $2`,
        [h.userId, surId],
      );
      expect(Number(enSurDespues[0].n)).toBe(6);
    });

    // Prod 12 oct 2026: tap de Moverlos → "que lotes los puedo mover" mató la
    // pregunta (escapó como acción por "mover") y "movelos al corral 2" fue al
    // agente, que rearmó las caravanas del historial y el validador las cambió
    // por «2»: "Leí 1 identificadores… no moví nada".
    it('"qué lotes los puedo mover" mantiene la pregunta y "movelos al Sur" la contesta, sin agente', async () => {
      const tags = await seedAnimals(6, norteId, 600);
      const preview = await h.send(tags.join('\n'));
      const btn = h.allButtons(preview).find((b) => b.id.startsWith('animal_batch_move_'));
      expect(h.allText(await h.tap(btn!.id))).toMatch(/¿A qué lote o corral/i);

      h.fakeAgent.enqueueTool('list_plots', {});
      const q = h.allText(await h.send('que lotes los puedo mover'));
      expect(q).toMatch(/¿A qué lote o corral muevo los 6/i);

      const callsBefore = h.fakeAgent.calls.length;
      const done = h.allText(await h.send('movelos al Sur'));
      expect(h.fakeAgent.calls.length).toBe(callsBefore);
      expect(done).toMatch(/6 animales movidos[\s\S]*Lote Sur/i);
    });

    it('sin la pregunta abierta, "pasalos todos al Sur" mueve la lectura abierta aunque el agente invente caravanas', async () => {
      const tags = await seedAnimals(6, norteId, 700);
      const preview = await h.send(tags.join('\n'));
      const btn = h.allButtons(preview).find((b) => b.id.startsWith('animal_batch_move_'));
      await h.tap(btn!.id);
      await h.send('cancelar'); // la pregunta se va; la lectura sigue abierta

      h.fakeAgent.enqueueTool('move_animals', { animal_refs: ['0000000013', '0000000011'], dest_plot: 'Sur' });
      const text = h.allText(await h.send('pasalos todos al Sur'));
      expect(text).toMatch(/6 animales movidos/i);
      expect(text).not.toMatch(/ilegible/i);
    });

    it('un mensaje normal con números NO se confunde con una lista de caravanas', async () => {
      const callsBefore = h.fakeAgent.calls.length;
      h.fakeAgent.enqueueTool('list_livestock', {});
      await h.send('cuántas vacas tengo');
      // Fue al agente, como corresponde: no lo robó el interceptor.
      expect(h.fakeAgent.calls.length).toBe(callsBefore + 1);
    });

    it('consulta por caravana: devuelve la ficha y el historial del ANIMAL, no el del grupo', async () => {
      const [tag] = await seedAnimals(1, norteId, 400);
      const animal = await h.q(
        `SELECT a.id FROM animals a
           JOIN animal_identifications ai ON ai.animal_id = a.id
          WHERE ai.value_normalized = $1`,
        [tag],
      );
      await h.q(
        `INSERT INTO animal_events (user_id, animal_id, event_type, event_date, numeric_value, unit)
         VALUES ($1, $2, 'pesaje', '2026-08-01', 385, 'kg')`,
        [h.userId, animal[0].id],
      );

      h.fakeAgent.enqueueTool('query_animal', { animal_ref: tag });
      const items = await h.send(`qué pasó con la caravana ${tag}`);

      const text = h.allText(items);
      expect(text).toMatch(/Vaca/);
      expect(text).toMatch(/Lote Norte/);
      expect(text).toMatch(/Historial/i);
      expect(text).toMatch(/Pesaje/i);
      expect(text).toMatch(/385 kg/);
    });

    it('lo cargado por el DASHBOARD es visible para el bot en el mismo turno', async () => {
      // El puente entre las dos interfaces: el usuario importa caravanas por la
      // web y pregunta por chat. El contexto del agente cachea 60s, por eso las
      // rutas del dashboard llaman a invalidateUserContext — acá se simula esa
      // invalidación y se verifica que el animal ya resuelve.
      const { UserContextService, invalidateUserContext } = await import('../../../ai/user-context.service.js');
      const { EntityValidator } = await import('../../../services/entity-validator.js');
      const ctxService = new UserContextService(new EntityValidator());

      const before = await ctxService.loadContext(h.userId);
      const [tag] = await seedAnimals(1, norteId, 500);
      invalidateUserContext(Number(h.userId));
      const after = await ctxService.loadContext(h.userId);

      expect(after.individualizedAnimals).toBe(before.individualizedAnimals + 1);

      // Y el bot lo encuentra por su caravana.
      h.fakeAgent.enqueueTool('query_animal', { animal_ref: tag });
      const items = await h.send(`dónde está la ${tag}`);
      expect(h.allText(items)).toMatch(/Lote Norte/);
    });

    it('una caravana que no existe se dice claramente, sin devolver el grupo como si fuera el animal', async () => {
      h.fakeAgent.enqueueTool('query_animal', { animal_ref: '032010000777777' });
      const items = await h.send('qué pasó con la caravana 032010000777777');
      const text = h.allText(items);
      expect(text).toMatch(/No tengo ningún animal/i);
      expect(text).not.toMatch(/Historial/i);
    });
  });

  // ===========================================================================
  // Regresión: un pending que pide una CANTIDAD no puede comerse mensajes de
  // otra intención (bug de prod, Ago 2026).
  //
  // Con "¿A cuántos animales?" abierto, "crear feedlot en el campo X" no tenía
  // verbo reconocido por ACTION_VERB y el parser regex devolvía null, así que
  // ningún guarda lo veía como pivot: el pending se lo tragaba. Tres mensajes
  // después encontró el "5" de "crear corral 1 con capacidad 5" y registró una
  // desparasitación de 5 terneros que el usuario nunca pidió — corrupción
  // silenciosa, el peor modo de falla.
  // ===========================================================================
  describe('pending de cantidad vs mensaje de otra intención', () => {
    let h: PipelineHarness;
    let fieldId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('pending-pivot');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Pivote') RETURNING id`, [h.userId]);
      fieldId = f[0].id as number;
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur') RETURNING id`, [fieldId]);
      await h.q(
        `INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count)
         VALUES ($1, $2, $3, 'ternero', 40)`,
        [h.userId, fieldId, p[0].id],
      );
    });
    afterAll(async () => h?.cleanup());

    it('"crear feedlot" NO se lo come el pending, y el pendiente queda avisado', async () => {
      h.fakeAgent.enqueueTool('log_health_event', {
        health_type: 'desparasitacion', disease_or_vaccine: 'ivermectina',
        category: 'ternero', plot: 'Sur', field: 'El Pivote',
      });
      const ask = await h.send('desparasité terneros del lote Sur con ivermectina');
      expect(h.allText(ask)).toMatch(/cuántos animales/i);

      h.fakeAgent.enqueueTool('create_feedlot', { name: 'FL Pivote', field: 'El Pivote' });
      const items = await h.send('crear feedlot en el campo El Pivote');
      const text = h.allText(items);

      // El feedlot se creó…
      expect(text).toMatch(/feedlot/i);
      const feedlots = await h.q(`SELECT id FROM feedlots WHERE user_id = $1`, [h.userId]);
      expect(feedlots).toHaveLength(1);
      // …y el pending no se perdió en silencio: se avisa que quedó diferido.
      expect(text).toMatch(/pendiente/i);
    });

    it('un número en un mensaje de otra intención NO registra el evento fantasma', async () => {
      h.fakeAgent.enqueueTool('log_health_event', {
        health_type: 'vacunacion', disease_or_vaccine: 'aftosa',
        category: 'ternero', plot: 'Sur', field: 'El Pivote',
      });
      await h.send('vacuné terneros del lote Sur contra aftosa');

      const before = await h.q(
        `SELECT COUNT(*)::int AS n FROM domain_events
          WHERE user_id = $1 AND event_type = 'health_event' AND deleted_at IS NULL`,
        [h.userId],
      );

      h.fakeAgent.enqueueTool('create_corral', { name: '1', capacity: 5, field: 'El Pivote' });
      const items = await h.send('crear corral 1 con capacidad 5');

      // Lo que se registró es el CORRAL, no una vacunación de 5 terneros.
      expect(h.allText(items)).toMatch(/corral/i);
      expect(h.allText(items)).not.toMatch(/Evento sanitario registrado/i);
      const after = await h.q(
        `SELECT COUNT(*)::int AS n FROM domain_events
          WHERE user_id = $1 AND event_type = 'health_event' AND deleted_at IS NULL`,
        [h.userId],
      );
      expect(Number(after[0].n)).toBe(Number(before[0].n));
    });

    // Regresión: el origen de una transferencia se preguntaba con TEXTO SUELTO
    // (invariante 5). Si el agente omite `source_plot` —pasa en conversaciones
    // largas aunque el usuario haya nombrado el lote— el usuario contestaba
    // "Sur" y ese mensaje se iba al agente sin contexto: la transferencia se
    // perdía y la respuesta podía terminar en cualquier lado.
    it('el origen ambiguo se pregunta con pending, y la respuesta completa la operación', async () => {
      const p2 = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte') RETURNING id`, [fieldId]);
      await h.q(
        `INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count)
         VALUES ($1, $2, $3, 'vaquillona', 12)`,
        [h.userId, fieldId, p2[0].id],
      );
      const sur = await h.q(`SELECT id FROM plots WHERE field_id = $1 AND name = 'Sur'`, [fieldId]);
      await h.q(
        `INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count)
         VALUES ($1, $2, $3, 'vaquillona', 20)`,
        [h.userId, fieldId, sur[0].id],
      );

      // El agente NO manda el origen y hay vaquillonas en dos lotes.
      h.fakeAgent.enqueueTool('transfer_livestock', {
        category: 'vaquillona', count: 5, dest_category: 'vaca',
      });
      const ask = await h.send('pasé 5 vaquillonas a vacas');
      const askText = h.allText(ask);

      expect(askText).toMatch(/lote o corral/i);
      // Nombra las ubicaciones reales: la respuesta es un dato, no una adivinanza.
      expect(askText).toMatch(/Norte/);
      expect(askText).toMatch(/Sur/);

      // "Sur" lo consume el slot-extractor y completa la recategorización,
      // sin volver al agente.
      const callsBefore = h.fakeAgent.calls.length;
      const done = await h.send('Sur');
      expect(h.fakeAgent.calls.length).toBe(callsBefore);
      expect(h.allText(done)).toMatch(/Recategorizaci/i);

      const rows = await h.q(
        `SELECT lg.category::text AS category, lg.count FROM livestock_groups lg
          WHERE lg.plot_id = $1 AND lg.deleted_at IS NULL ORDER BY lg.category`,
        [sur[0].id],
      );
      const byCat = Object.fromEntries(rows.map(r => [r.category, Number(r.count)]));
      expect(byCat['vaquillona']).toBe(15);   // 20 − 5
      expect(byCat['vaca']).toBe(5);
    });

    // `breed` forma parte del índice único del grupo, así que sin canonizar en
    // el alta "Angus", "angus" y "Aberdeen Angus" arman TRES grupos en el mismo
    // lote: el usuario carga 20 y después 10 y ve dos filas en vez de una de 30.
    it('las grafías de una raza caen en el MISMO grupo', async () => {
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Raza') RETURNING id`, [fieldId]);
      const plotId = p[0].id as number;

      for (const [breed, count] of [['Angus', 20], ['angus', 10], ['aberdeen angus', 5]] as const) {
        h.fakeAgent.enqueueTool('add_livestock', {
          category: 'vaquillona', count, breed, plot: 'Raza', field: 'El Pivote',
        });
        await h.send(`agregué ${count} vaquillonas ${breed} al lote Raza`);
      }

      const rows = await h.q(
        `SELECT breed, count FROM livestock_groups
          WHERE plot_id = $1 AND category = 'vaquillona' AND deleted_at IS NULL`,
        [plotId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].breed).toBe('Angus');          // grafía canónica
      expect(Number(rows[0].count)).toBe(35);       // 20 + 10 + 5, sin perder cabezas
    });

    it('una respuesta legítima SÍ llena el slot — el escape no se volvió demasiado ancho', async () => {
      h.fakeAgent.enqueueTool('log_health_event', {
        health_type: 'desparasitacion', disease_or_vaccine: 'ivermectina',
        category: 'ternero', plot: 'Sur', field: 'El Pivote',
      });
      const ask = await h.send('desparasité terneros del lote Sur con ivermectina');
      expect(h.allText(ask)).toMatch(/cuántos animales/i);

      const callsBefore = h.fakeAgent.calls.length;
      const done = await h.send('30');

      // El "30" lo consume el slot-extractor, sin volver al agente.
      expect(h.fakeAgent.calls.length).toBe(callsBefore);
      expect(h.allText(done)).toMatch(/ivermectina/i);
    });
  });

  // Sugerencias post-acción ("¿Y ahora?"), Sep 2026: medibles, gateadas por
  // plan, gobernadas desde settings, y un botón destructivo pide confirmación.
  describe('sugerencias "¿Y ahora?" (contextual-suggestions)', () => {
    let h: PipelineHarness;
    const suggestionItems = (items: BotResponseItem[]) =>
      items.filter(i => i.interactive?.type === 'buttons' && /¿Y ahora\?|¿Más\?|¿Próximo paso\?/.test(i.interactive.body ?? ''));

    beforeAll(async () => {
      const { setSetting } = await import('../../../services/settings.service.js');
      await setSetting('SUGGESTIONS_ENABLED', 'true');
      await setSetting('SUGGESTIONS_MAX_PER_DAY', '0');
      await setSetting('SUGGESTIONS_DISABLED_KEYS', '');
      await setSetting('SUGGESTIONS_OVERRIDES', '');
      await setSetting('PUBLIC_URL', '');
      h = await createPipelineHarness('suggest');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => {
      const { setSetting } = await import('../../../services/settings.service.js');
      await setSetting('SUGGESTIONS_ENABLED', 'true');
      await h?.cleanup();
    });

    // El usuario del harness confirma antes de guardar: la sugerencia sale con la
    // confirmación (camino confirm_pending), igual que en prod.
    const sendAndConfirm = async (text: string): Promise<BotResponseItem[]> => {
      const first = await h.send(text);
      return h.allButtons(first).some(b => b.id === 'confirm_pending') ? h.tap('confirm_pending') : first;
    };

    it('gasto guardado → «¿Y ahora?» con la terna del catálogo, y el envío queda en suggestion_events', async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 5000, category: 'Combustible', description: 'gasoil' });
      const items = await sendAndConfirm('gasté 5000 en gasoil');
      expect(h.allText(items)).toMatch(/registrado/i);
      const sugg = suggestionItems(items);
      expect(sugg).toHaveLength(1);
      expect(sugg[0].interactive!.buttons!.map(b => b.id)).toEqual(['cmd_resumen_mensual', 'doc_upload_factura', 'cmd_borrar_ultimo_gasto']);
      // Antes: 0 filas en 3 meses de prod — no se podía saber si alguien las tocaba.
      await new Promise(r => setTimeout(r, 50)); // el registro es fire-and-forget
      const shown = await h.q(`SELECT suggestion_key FROM suggestion_events WHERE user_id = $1 AND event = 'shown'`, [h.userId]);
      expect(shown.map(r => (r as { suggestion_key: string }).suggestion_key)).toContain('expense_saved');
    });

    it('tap en «Borrar último» pide confirmación con preview y NO borra; el tap queda registrado', async () => {
      const before = await h.q(`SELECT COUNT(*)::int AS n FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      const items = await h.tap('cmd_borrar_ultimo_gasto');
      expect(h.allText(items)).toMatch(/Seguro que querés eliminar el último gasto/i);
      expect(h.allButtons(items).map(b => b.id)).toContain('confirm_destructive_delete_last');
      const after = await h.q(`SELECT COUNT(*)::int AS n FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      expect((after[0] as { n: number }).n).toBe((before[0] as { n: number }).n);
      await new Promise(r => setTimeout(r, 50));
      const taps = await h.q(`SELECT button_id FROM suggestion_events WHERE user_id = $1 AND event = 'tap'`, [h.userId]);
      expect(taps.map(r => (r as { button_id: string }).button_id)).toContain('cmd_borrar_ultimo_gasto');
      await h.tap('cancel_destructive'); // dejar limpio el pending
    });

    it('SUGGESTIONS_ENABLED=false apaga las sugerencias sin deploy (la confirmación del gasto sigue igual)', async () => {
      const { setSetting } = await import('../../../services/settings.service.js');
      await setSetting('SUGGESTIONS_ENABLED', 'false');
      h.fakeAgent.enqueueTool('log_expense', { amount: 7000, category: 'Combustible', description: 'gasoil' });
      const items = await sendAndConfirm('gasté 7000 en gasoil');
      expect(h.allText(items)).toMatch(/registrado/i);
      expect(suggestionItems(items)).toHaveLength(0);
      await setSetting('SUGGESTIONS_ENABLED', 'true');
    });

    it('el picker de formulario en un canal que no puede ofrecerlo avisa, en vez de "abrí el formulario" sin botón', async () => {
      const items = await h.tap('form_open_expense'); // PUBLIC_URL vacío → no hay Mini App
      const text = h.allText(items);
      expect(text).toMatch(/todavía no está disponible/i);
      expect(text).not.toMatch(/Abrí el formulario con el botón/);
    });
  });

  // Prod, 6 sep 2026 (Tomás, recién registrado): tocó "Crear Campo", el bot
  // contestó con texto suelto ("escribí: Agregar campo [nombre]") y el nombre
  // pelado que mandó después ("Establecimiento Roma") fue al agente, que a
  // veces creaba el campo y a veces charlaba. Cinco intentos ("roma", "el
  // olivo", "la flor"…) hasta concluir que "solo toma nombres con LA o EL".
  // Después, por audio: "Está en la localidad de Junín, Buenos Aires" →
  // "¿En qué localidad?" otra vez. Nada de esto debe tocar al agente.
  describe('alta de campo por botón + frase de localidad, sin agente (invariante 5)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('field-name-flow');
    });
    afterAll(async () => h?.cleanup());

    it('"Crear Campo" → pregunta el nombre con flow; nombre sin artículo + localidad dictada → campo creado, 0 llamadas al agente', async () => {
      const calls = h.fakeAgent.calls.length;

      const ask = await h.tap('cmd_agregar_campo');
      expect(h.allText(ask)).toMatch(/Cómo se llama el campo/i);

      const method = await h.send('Establecimiento Roma');
      expect(h.allButtons(method).map(b => b.id)).toContain('flow_field_loc_city');

      const confirm = await h.send('esta en la localidad de junin buenos aires');
      expect(h.allText(confirm)).toContain('Junín, Buenos Aires');
      expect(h.allButtons(confirm).map(b => b.id)).toContain('flow_confirm');

      const done = await h.tap('flow_confirm');
      expect(h.allText(done)).toMatch(/Establecimiento Roma.*creado/i);

      const rows = await h.q(
        `SELECT name, city, province FROM fields WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`,
        [h.userId],
      );
      expect(rows).toEqual([{ name: 'Establecimiento Roma', city: 'Junín', province: 'Buenos Aires' }]);
      expect(h.fakeAgent.calls.length).toBe(calls);
    });

    it('"crear otro campo" es trivial: arranca el flow por el nombre, no va al agente', async () => {
      const calls = h.fakeAgent.calls.length;
      const ask = await h.send('Crear otro campo');
      expect(h.allText(ask)).toMatch(/Cómo se llama el campo/i);
      expect(h.fakeAgent.calls.length).toBe(calls);
      const cancel = await h.send('cancelar');
      expect(h.allText(cancel)).toMatch(/cancelad/i);
    });

    it('re-enunciado a mitad del flow: "hola quiero agregar otro campo que se llama X" renombra en vez de re-preguntar la ubicación', async () => {
      const calls = h.fakeAgent.calls.length;
      await h.send('Crear otro campo');
      const method = await h.send('La Flor');
      expect(h.allButtons(method).map(b => b.id)).toContain('flow_field_loc_city');
      // El usuario cambia de idea con la frase completa (y saludo adelante).
      const renamed = await h.send('hola quiero agregar otro campo que se llama Los Alamos');
      expect(h.allText(renamed)).toMatch(/Los Alamos/);
      // Un tap del teclado viejo en el paso equivocado no contamina el nombre.
      const confirm = await h.send('Está en la localidad de Junín, Buenos Aires.');
      expect(h.allText(confirm)).toMatch(/Nombre: \*Los Alamos\*/);
      expect(h.allText(confirm)).toContain('Junín, Buenos Aires');
      await h.tap('flow_confirm');
      const rows = await h.q(
        `SELECT name FROM fields WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`,
        [h.userId],
      );
      expect(rows.map(r => r.name)).toEqual(['Establecimiento Roma', 'Los Alamos']);
      expect(h.fakeAgent.calls.length).toBe(calls);
    });

    it('"Agregar campo X\\n\\nEsta en la localidad de Y" en UN mensaje crea directo (nombre y localidad bien partidos)', async () => {
      const calls = h.fakeAgent.calls.length;
      const done = await h.send('Agregar campo Don Pedro\n\nEsta en la localidad de lincoln, buenos aires');
      expect(h.allText(done)).toMatch(/Don Pedro.*creado en \*Lincoln, Buenos Aires\*/);
      expect(h.fakeAgent.calls.length).toBe(calls);
    });

    it('un tap viejo "flow_field_loc_city" en el paso del nombre NO se guarda como nombre', async () => {
      await h.send('Crear otro campo');
      const stale = await h.tap('flow_field_loc_city');
      expect(h.allText(stale)).not.toMatch(/Cómo querés ubicar/);
      const method = await h.send('El Ombú');
      expect(h.allButtons(method).map(b => b.id)).toContain('flow_field_loc_city');
      await h.send('cancelar');
      const rows = await h.q(`SELECT name FROM fields WHERE user_id = $1 AND name LIKE 'flow_%'`, [h.userId]);
      expect(rows).toEqual([]);
    });
  });

  // QA E2E contra prod (7 sep 2026, cuenta admin desde cero): los 6 hallazgos
  // reales del recorrido, cada uno con su regresión determinística.
  describe('hallazgos del QA E2E de prod (Sep 2026)', () => {
    let h: PipelineHarness;
    let romaId: number;
    let norteId: number;
    let surId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('qa-prod-findings');
      const f1 = await h.q(
        `INSERT INTO fields (user_id, name, city, province) VALUES ($1, 'Establecimiento Roma', 'Junín', 'Buenos Aires') RETURNING id`,
        [h.userId],
      );
      romaId = (f1[0] as { id: number }).id;
      const f2 = await h.q(
        `INSERT INTO fields (user_id, name, city, province) VALUES ($1, 'El Rehue', 'Lincoln', 'Buenos Aires') RETURNING id`,
        [h.userId],
      );
      const rehueId = (f2[0] as { id: number }).id;
      // getPlotById valida acceso por field_members (como los campos creados por el bot).
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2), ($3, $2, 'owner', $2)`, [romaId, h.userId, rehueId]);
      const p1 = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 120) RETURNING id`, [romaId]);
      norteId = (p1[0] as { id: number }).id;
      const p2 = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 80) RETURNING id`, [romaId]);
      surId = (p2[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 45)`, [rehueId]);
    });
    afterAll(async () => h?.cleanup());

    it('1. dos camiones parciales NO pisan el rinde declarado (384 tn se queda en 384 tn)', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Norte', field: 'Establecimiento Roma' });
      await h.send('sembré soja en el Norte');
      h.fakeAgent.enqueueTool('harvest_crop', { plot: 'Norte', field: 'Establecimiento Roma', yield_kg_per_ha: 3200 });
      const harvest = await h.send('cosechamos el Norte, rinde 3200 kg por hectárea');
      expect(h.allText(harvest)).toMatch(/[Cc]osecha/);
      const declared = await h.q(`SELECT yield_kg FROM plot_crops WHERE plot_id = $1 ORDER BY id DESC LIMIT 1`, [norteId]);
      expect({ yield: Number((declared[0] as { yield_kg: string } | undefined)?.yield_kg), text: h.allText(harvest) })
        .toEqual({ yield: 384000, text: expect.any(String) });
      h.fakeAgent.enqueueTool('harvest_crop', {
        plot: 'Norte', field: 'Establecimiento Roma',
        loads: [{ driver_name: 'Britos', weight_kg: 30000 }, { driver_name: 'Pérez', weight_kg: 28500, destinatario: 'Cargill' }],
      });
      const loads = await h.send('cosecha del Norte: Britos 30 tn, Pérez 28,5 tn a Cargill');
      expect(h.allText(loads)).toMatch(/Britos/);
      const rows = await h.q(`SELECT yield_kg FROM plot_crops WHERE plot_id = $1 ORDER BY id DESC LIMIT 1`, [norteId]);
      expect(Number((rows[0] as { yield_kg: string }).yield_kg)).toBe(384000);
    });

    it('2. transferir sin nombrar la raza hereda la del grupo origen (un solo grupo Angus en destino)', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 40, breed: 'Angus', plot: 'Sur', field: 'Establecimiento Roma' });
      const added = await h.send('compré 40 vacas Angus, van al lote Sur');
      expect(h.allText(added)).toMatch(/40/);
      h.fakeAgent.enqueueTool('transfer_livestock', { category: 'vaca', count: 20, source_plot: 'Sur', dest_plot: 'Norte', field: 'Establecimiento Roma' });
      const moved = await h.send('pasé 20 vacas del Sur al Norte');
      expect(h.allText(moved)).toMatch(/20/);
      const norte = await h.q(`SELECT breed, count FROM livestock_groups WHERE plot_id = $1 AND category = 'vaca'`, [norteId]);
      expect(norte).toHaveLength(1);
      expect((norte[0] as { breed: string; count: number }).breed).toBe('Angus');
      expect(Number((norte[0] as { count: number }).count)).toBe(20);
      // El listado no muestra grupos en 0 al volverlas.
      h.fakeAgent.enqueueTool('transfer_livestock', { category: 'vaca', count: 20, source_plot: 'Norte', dest_plot: 'Sur', field: 'Establecimiento Roma' });
      await h.send('mové 20 vacas del Norte al Sur');
      const list = await h.send('listado de hacienda');
      expect(h.allText(list)).not.toMatch(/: \*0\*/);
      const sur = await h.q(`SELECT breed, count FROM livestock_groups WHERE plot_id = $1 AND category = 'vaca' AND count > 0`, [surId]);
      expect(sur).toHaveLength(1);
      expect(Number((sur[0] as { count: number }).count)).toBe(40);
    });

    it('3. "mis recordatorios" en medio de "¿A qué hora?" se responde y la hora se vuelve a pedir', async () => {
      h.fakeAgent.enqueueTool('create_reminder', { description: 'fumigar el Sur', due_date: '2027-01-09' });
      const ask = await h.send('el sábado tengo que fumigar el Sur');
      expect(h.allText(ask)).toMatch(/A qué hora/);
      // Dice que es un recordatorio (no un registro) y la hora se puede tocar.
      expect(h.allText(ask)).toMatch(/Recordatorio[\s\S]*no registro ninguna actividad/);
      expect(h.allButtons(ask).map(b => b.title)).toEqual(['🌅 07:00', '☀️ 12:00', 'Cuando sea']);
      const calls = h.fakeAgent.calls.length;
      const list = await h.send('mis recordatorios');
      const text = h.allText(list);
      expect(text).not.toMatch(/No pude usar/);
      expect(text).toMatch(/A qué hora/); // el pending sigue vivo
      expect(h.fakeAgent.calls.length, `respuesta: ${text.slice(0, 200)}`).toBe(calls);
      const done = await h.send('cuando sea');
      expect(h.allText(done)).toMatch(/Recordatorio creado[\s\S]*a la mañana[\s\S]*todavía no está registrada como hecha/);

      // El botón de hora contesta la misma pregunta y no deja nada registrado como hecho.
      h.fakeAgent.enqueueTool('create_reminder', { description: 'vacunar', due_date: '2027-01-12' });
      const ask2 = await h.send('el martes tengo que vacunar');
      const seven = h.allButtons(ask2).find(b => b.title === '🌅 07:00')!;
      expect(h.allText(await h.tap(seven.id))).toMatch(/Recordatorio creado[\s\S]*07:00/);
      expect(h.allText(await h.tap(seven.id))).toMatch(/ya estaba contestada/);
    });

    it('4. "vacuné las vacas del Sur contra aftosa" = todo el grupo, sin preguntar cuántas', async () => {
      h.fakeAgent.enqueueTool('log_health_event', { health_type: 'vacunacion', disease_or_vaccine: 'aftosa', category: 'vaca', plot: 'Sur', field: 'Establecimiento Roma' });
      const r = await h.send('vacuné las vacas del Sur contra aftosa');
      const text = h.allText(r);
      expect(text).not.toMatch(/A cuántos animales/);
      expect(text).toMatch(/aftosa/);
      const ev = await h.q(
        `SELECT animals_affected FROM domain_events WHERE user_id = $1 AND event_type = 'health_event' ORDER BY id DESC LIMIT 1`,
        [h.userId],
      );
      expect(Number((ev[0] as { animals_affected: number }).animals_affected)).toBe(40);
    });

    it('5. arrendamiento con 2 campos pregunta el CAMPO (no el picker de lotes) y el tap lo guarda a nivel campo', async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 120000, category: 'Arrendamiento', description: 'arrendamiento' });
      const ask = await h.send('pagué 120 mil de arrendamiento');
      expect(h.allText(ask)).toMatch(/De qué campo/);
      expect(h.allButtons(ask).map(b => b.id)).toContain('flow_field_Establecimiento_Roma');
      let saved = await h.tap('flow_field_Establecimiento_Roma');
      let savedText = h.allText(saved);
      expect(savedText).toMatch(/120\.000/);
      expect(savedText).toMatch(/Establecimiento Roma/);
      // Con confirm_before_save activo el re-ruteo pide confirmar: confirmamos.
      if (h.allButtons(saved).some(b => b.id === 'confirm_pending')) {
        saved = await h.tap('confirm_pending');
        savedText = h.allText(saved);
      }
      const rows = await h.q(
        `SELECT field_id, plot_id FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
        [h.userId],
      );
      expect({ row: rows[0], savedText }).toEqual({ row: { field_id: romaId, plot_id: null }, savedText: expect.any(String) });
    });

    it('6. "cómo vamos?" es reporte financiero sin agente', async () => {
      const calls = h.fakeAgent.calls.length;
      const r = await h.send('cómo vamos?');
      expect(h.allText(r)).toMatch(/Resumen financiero|[Gg]astos|[Ii]ngresos/);
      expect(h.fakeAgent.calls.length).toBe(calls);
    });

    it('7. "va a llover en Junín?" con un campo en Junín, Buenos Aires no desambigua contra Mendoza', async () => {
      h.fakeAgent.enqueueTool('weather_full', { city: 'Junín' });
      const r = await h.send('va a llover en Junín?');
      expect(h.allText(r)).not.toMatch(/varias localidades/);
    });
  });
  /**
   * QA prod 8 sep 2026 (usuario real por WhatsApp): cargó 10 vacas con
   * caravanas 0000001..0000010 y después habló de animales CONCRETOS con
   * tools de GRUPO. "se murió la vaca 10" descontó el grupo (10→9) y el
   * animal 0000010 siguió "Activo"; "vacuné la 0000009" quedó a nivel grupo y
   * la ficha vacía; "la 10 es macho, cambialo" reemplazó la caravana por
   * LA10ESMACHOCAMBIALO; y las 10 altas quedaron "sin ubicación" al lado del
   * grupo en La tapera.
   */
  describe('hacienda híbrida — caravanas nombradas en operaciones de grupo (QA prod 8 sep 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;
    let taperaId: number;
    let groupId: string;
    const animalIds: Record<string, string> = {};

    async function groupCount(): Promise<{ count: number; individualized: number }> {
      const r = await h.q(`SELECT count, individualized_count FROM livestock_groups WHERE id = $1`, [groupId]);
      return { count: Number(r[0].count), individualized: Number(r[0].individualized_count) };
    }
    async function animalByTag(tag: string): Promise<Record<string, unknown>> {
      const r = await h.q(
        `SELECT a.* FROM animals a JOIN animal_identifications ai ON ai.animal_id = a.id AND ai.is_current
          WHERE a.user_id = $1 AND ai.value_normalized = $2`,
        [h.userId, tag],
      );
      return r[0];
    }

    beforeAll(async () => {
      h = await createPipelineHarness('hibrido-caravanas');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Remanso') RETURNING id`, [h.userId]);
      fieldId = f[0].id as number;
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'La tapera') RETURNING id`, [fieldId]);
      taperaId = p[0].id as number;
      const g = await h.q(
        `INSERT INTO livestock_groups (user_id, field_id, plot_id, category, count) VALUES ($1, $2, $3, 'vaca', 10) RETURNING id`,
        [h.userId, fieldId, taperaId],
      );
      groupId = String(g[0].id);
      // Caravanas de 7 dígitos, tal cual las cargó el usuario (el sistema registra, no bloquea).
      for (let i = 1; i <= 10; i++) {
        const tag = String(i).padStart(7, '0');
        const a = await h.q(
          `INSERT INTO animals (user_id, field_id, plot_id, group_id, category, sex, status)
           VALUES ($1, $2, $3, $4, 'vaca', 'H', 'activo') RETURNING id`,
          [h.userId, fieldId, taperaId, groupId],
        );
        animalIds[tag] = String(a[0].id);
        await h.q(
          `INSERT INTO animal_identifications (user_id, animal_id, id_type, value, value_normalized)
           VALUES ($1, $2, 'rfid', $3, $3)`,
          [h.userId, a[0].id, tag],
        );
      }
      await h.q(`UPDATE livestock_groups SET individualized_count = 10 WHERE id = $1`, [groupId]);
    });
    afterAll(async () => h?.cleanup());

    it('1. "se murió la vaca 10" descuenta el grupo Y marca muerto al animal 0000010 (ref corta única)', async () => {
      h.fakeAgent.enqueueTool('record_livestock_death', { category: 'vaca', count: 1, animal_ref: '10', reason: 'sobredosis' });
      const r = await h.send('se murió de sobredosis la vaca 10');
      const text = h.allText(r);
      expect(text).toMatch(/Baja registrada/);
      expect(text).toMatch(/0000010/);
      expect(text).toMatch(/Quedan: \*9\*/);

      const a = await animalByTag('0000010');
      expect(a.status).toBe('muerto');
      const ev = await h.q(
        `SELECT event_type, livestock_movement_id FROM animal_events WHERE animal_id = $1 AND event_type = 'egreso_muerte'`,
        [a.id],
      );
      expect(ev).toHaveLength(1);
      expect(ev[0].livestock_movement_id).not.toBeNull();
      expect(await groupCount()).toEqual({ count: 9, individualized: 9 });
    });

    it('2. una caravana que NO existe es un error visible, nunca una baja "de una vaca cualquiera"', async () => {
      const before = await groupCount();
      h.fakeAgent.enqueueTool('record_livestock_death', { category: 'vaca', count: 1, animal_ref: '999' });
      const r = await h.send('se murió la vaca 999');
      expect(h.allText(r)).toMatch(/No tengo ningún animal con la caravana/);
      expect(await groupCount()).toEqual(before);
    });

    it('3. "vacuné la 0000009 con ivermectina" queda en la ficha del animal, y deshacer el evento la limpia', async () => {
      h.fakeAgent.enqueueTool('log_health_event', {
        health_type: 'vacunacion', disease_or_vaccine: 'ivermectina', category: 'vaca', animal_refs: ['0000009'],
      });
      const r = await h.send('vacuné la 0000009 con ivermectina');
      const text = h.allText(r);
      expect(text).toMatch(/Evento sanitario registrado/);
      expect(text).toMatch(/0000009/);
      // No preguntó "¿A cuántos?": la caravana ya dice cuántos.
      expect(text).not.toMatch(/cuántos/i);

      const a = await animalByTag('0000009');
      const linked = await h.q(
        `SELECT ae.event_type, ae.text_value, ae.domain_event_id, de.animals_affected
           FROM animal_events ae JOIN domain_events de ON de.id = ae.domain_event_id
          WHERE ae.animal_id = $1 AND ae.event_type = 'vacunacion'`,
        [a.id],
      );
      expect(linked).toHaveLength(1);
      expect(linked[0].text_value).toBe('ivermectina');
      expect(Number(linked[0].animals_affected)).toBe(1);

      const undo = h.allButtons(r).find((b) => b.id.startsWith('lv_post_undo_event_'));
      expect(undo).toBeTruthy();
      await h.tap(undo!.id);
      const after = await h.q(`SELECT 1 FROM animal_events WHERE animal_id = $1 AND event_type = 'vacunacion'`, [a.id]);
      expect(after).toHaveLength(0);
    });

    it('4. "la 1, la 2 y la 3 son las que vacuné" completa el evento de grupo en vez de duplicarlo', async () => {
      h.fakeAgent.enqueueTool('log_health_event', {
        health_type: 'vacunacion', disease_or_vaccine: 'x29', category: 'vaca', animals_affected: 3,
      });
      await h.send('vacuné 3 vacas de la tapera con x29');

      h.fakeAgent.enqueueTool('log_health_event', {
        health_type: 'vacunacion', disease_or_vaccine: 'x29', category: 'vaca', animal_refs: ['1', '2', '3'],
      });
      const r = await h.send('bueno la 1 la 2 y la 3, son las que había vacunado');
      expect(h.allText(r)).toMatch(/enlazadas al evento ya registrado/);

      const events = await h.q(
        `SELECT id FROM domain_events WHERE user_id = $1 AND event_type = 'health_event' AND product = 'x29' AND deleted_at IS NULL`,
        [h.userId],
      );
      expect(events).toHaveLength(1);
      const linked = await h.q(
        `SELECT animal_id FROM animal_events WHERE domain_event_id = $1 AND event_type = 'vacunacion'`,
        [events[0].id],
      );
      expect(linked.map((l) => String(l.animal_id)).sort()).toEqual(
        [animalIds['0000001'], animalIds['0000002'], animalIds['0000003']].sort(),
      );
    });

    it('5. "la 4 es macho, cambialo" NO se convierte en caravana: el slot de identificación rechaza frases', async () => {
      h.fakeAgent.enqueueTool('identify_animal', { animal_ref: '0000004', reason: 'error_carga' });
      const ask = await h.send('la 4 es macho');
      expect(h.allText(ask)).toMatch(/caravana nueva/i);

      const r = await h.send('la 4 es macho, cambialo');
      expect(h.allText(r)).not.toMatch(/Caravana reemplazada/);

      const idents = await h.q(
        `SELECT value, is_current FROM animal_identifications WHERE animal_id = $1 ORDER BY assigned_date`,
        [animalIds['0000004']],
      );
      expect(idents).toHaveLength(1);
      expect(idents[0]).toMatchObject({ value: '0000004', is_current: true });
    });

    it('6. un alta sin ubicación hereda el lote del único grupo de la categoría y se cuelga de él', async () => {
      const before = await groupCount();
      h.fakeAgent.enqueueTool('register_animal', { category: 'vaca', rfid: '0000011' });
      const r = await h.send('registrá la vaca 0000011');
      const text = h.allText(r);
      expect(text).toMatch(/Animal registrado/);
      expect(text).toMatch(/La tapera/);
      expect(text).not.toMatch(/sin ubicación/);

      const a = await animalByTag('0000011');
      expect(a.plot_id).toBe(taperaId);
      expect(String(a.group_id)).toBe(groupId);
      expect((await groupCount()).individualized).toBe(before.individualized + 1);
    });

    it('7. "la 4 es macho" corrige el sexo con update_animal: caravana y grupos intactos, evento en la ficha', async () => {
      const before = await groupCount();
      h.fakeAgent.enqueueTool('update_animal', { animal_ref: '4', sex: 'M' });
      const r = await h.send('la 4 es macho');
      const text = h.allText(r);
      expect(text).toMatch(/Animal corregido/);
      expect(text).toMatch(/Hembra → \*Macho\*/);
      // Aviso: "vaca" es hembra — sugiere corregir la categoría.
      expect(text).toMatch(/categoría hembra/i);

      const a = await animalByTag('0000004');
      expect(a.sex).toBe('M');
      expect(a.category).toBe('vaca');
      expect(String(a.group_id)).toBe(groupId);
      expect(await groupCount()).toEqual(before);
      const ev = await h.q(
        `SELECT from_ref, to_ref FROM animal_events WHERE animal_id = $1 AND event_type = 'otro' AND text_value = 'corrección de sexo'`,
        [a.id],
      );
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ from_ref: 'H', to_ref: 'M' });
    });

    it('8. "la 4 es un toro" mueve 1 cabeza de Vaca a Toro en el mismo lote y cambia el grupo del animal', async () => {
      const before = await groupCount();
      h.fakeAgent.enqueueTool('update_animal', { animal_ref: '0000004', category: 'toro' });
      const r = await h.send('la 4 es un toro');
      const text = h.allText(r);
      expect(text).toMatch(/Categoría: Vaca → \*Toro\*/);

      const a = await animalByTag('0000004');
      expect(a.category).toBe('toro');
      expect(a.sex).toBe('M');
      expect(String(a.group_id)).not.toBe(groupId);

      const after = await groupCount();
      expect(after.count).toBe(before.count - 1);
      expect(after.individualized).toBe(before.individualized - 1);
      const toros = await h.q(
        `SELECT id, count, individualized_count FROM livestock_groups WHERE user_id = $1 AND category = 'toro' AND plot_id = $2 AND deleted_at IS NULL`,
        [h.userId, taperaId],
      );
      expect(toros).toHaveLength(1);
      expect(Number(toros[0].count)).toBe(1);
      expect(Number(toros[0].individualized_count)).toBe(1);
      expect(String(a.group_id)).toBe(String(toros[0].id));

      const ev = await h.q(
        `SELECT livestock_movement_id FROM animal_events WHERE animal_id = $1 AND event_type = 'cambio_categoria'`,
        [a.id],
      );
      expect(ev).toHaveLength(1);
      expect(ev[0].livestock_movement_id).not.toBeNull();
    });

    it('9. "En 5 hectáreas de ese lote tengo vacas": el 5 es superficie, NO se registran 5 vacas', async () => {
      // Prod 8 sep 2026: el agente mandó count=5 y se creó un grupo de 5 vacas.
      const groupsBefore = await h.q(`SELECT COUNT(*)::int AS n FROM livestock_groups WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      h.fakeAgent.enqueueTool('add_livestock', { plot: 'La tapera', category: 'vaquillona', count: 5 });
      const r = await h.send('En 5 hectareas de ese lote tengo vaquillonas');
      const text = h.allText(r);
      expect(text).toMatch(/¿Cuántas cabezas/);
      expect(text).not.toMatch(/Hacienda registrada/);
      const groupsAfter = await h.q(`SELECT COUNT(*)::int AS n FROM livestock_groups WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      expect(Number(groupsAfter[0].n)).toBe(Number(groupsBefore[0].n));

      // Y la respuesta a la pregunta sí registra la cantidad real.
      const done = await h.send('12');
      expect(h.allText(done)).toMatch(/12 animales/);
    });
  });

  describe('hallazgos del QA E2E de ganadería (prod, 9 sep 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;
    let norteId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('qa-ganaderia');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Los Álamos') RETURNING id`, [h.userId]);
      fieldId = f[0].id as number;
      const n = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte') RETURNING id`, [fieldId]);
      norteId = n[0].id as number;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Sur')`, [fieldId]);
    });
    afterAll(async () => h?.cleanup());

    it('1. un alta de hacienda con su propia cantidad NO es la respuesta al "¿en qué lote?" de otra alta', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 3, breed: 'Angus' });
      const ask = await h.send('agregué 3 vacas Angus');
      expect(h.allText(ask)).toMatch(/en qué lote/i);

      // Prod: este mensaje se consumió como lote «5» ("No encontré el lote *5*")
      // y las vaquillonas nunca se registraron.
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaquillona', plot: 'Sur' });
      const r = await h.send('en 5 hectáreas del Sur tengo vaquillonas');
      const text = h.allText(r);
      expect(text).not.toMatch(/No encontré el lote/);
      expect(text).toMatch(/Cuántas cabezas/);

      const done = await h.send('20');
      expect(h.allText(done)).toMatch(/Vaquillona[\s\S]*20 animales/);
      const g = await h.q(
        `SELECT g.count FROM livestock_groups g JOIN plots p ON p.id = g.plot_id
          WHERE g.user_id = $1 AND g.category = 'vaquillona' AND p.name = 'Sur'`,
        [h.userId],
      );
      expect(g).toHaveLength(1);
      expect(Number(g[0].count)).toBe(20);
      const bogus = await h.q(`SELECT id FROM plots WHERE field_id = $1 AND name = '5'`, [fieldId]);
      expect(bogus).toHaveLength(0);
    });

    it('2. precio tardío con el sentido equivocado del agente (kind=income sobre una COMPRA) igual se registra', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'toro', count: 3, breed: 'Angus', plot: 'Norte' });
      expect(h.allText(await h.send('agregué 3 toros Angus al Norte'))).toMatch(/Hacienda registrada/);

      // "salieron" = costaron; el agente lo leyó como venta.
      h.fakeAgent.enqueueTool('set_livestock_price', { category: 'toro', unit_price: 2000000, currency: 'ARS', kind: 'income' });
      const r = await h.send('los toros salieron 2 palos c/u');
      const text = h.allText(r);
      expect(text).not.toMatch(/No encontré una compra/);
      expect(text).toMatch(/Gasto registrado/);
      expect(text).toMatch(/6\.000\.000/);
      const e = await h.q(
        `SELECT amount FROM expenses WHERE user_id = $1 AND deleted_at IS NULL AND category = 'Hacienda' ORDER BY id DESC LIMIT 1`,
        [h.userId],
      );
      expect(Number(e[0]?.amount)).toBe(6000000);
    });

    describe('3. caravana retirada: el agente no la reescribe y el sistema la explica', () => {
      let toroId: string;
      beforeAll(async () => {
        const g = await h.q(
          `SELECT id FROM livestock_groups WHERE user_id = $1 AND category = 'toro' AND plot_id = $2`,
          [h.userId, norteId],
        );
        const a = await h.q(
          `INSERT INTO animals (user_id, field_id, plot_id, group_id, category, sex, status)
           VALUES ($1, $2, $3, $4, 'toro', 'M', 'activo') RETURNING id`,
          [h.userId, fieldId, norteId, g[0]?.id ?? null],
        );
        toroId = String(a[0].id);
        const old = await h.q(
          `INSERT INTO animal_identifications (user_id, animal_id, id_type, value, value_normalized, is_current, assigned_date, removed_date, removal_reason)
           VALUES ($1, $2, 'rfid', '0000000012', '0000000012', false, '2026-09-01', '2026-09-09', 'reemplazo') RETURNING id`,
          [h.userId, toroId],
        );
        await h.q(
          `INSERT INTO animal_identifications (user_id, animal_id, id_type, value, value_normalized, is_current, assigned_date, replaces_identification_id)
           VALUES ($1, $2, 'rfid', '0000000013', '0000000013', true, '2026-09-09', $3)`,
          [h.userId, toroId, old[0].id],
        );
      });

      it('"dónde está la 12?" con animal_ref=0000000013 del agente → ficha de la 13 con la nota del reemplazo', async () => {
        h.fakeAgent.enqueueTool('query_animal', { animal_ref: '0000000013', view: 'ficha' });
        const text = h.allText(await h.send('dónde está la 12?'));
        expect(text).toMatch(/0000000012 ya no está vigente/);
        expect(text).toMatch(/reemplazada por \*0000000013\*/);
        expect(text).toMatch(/Toro 0000000013/);
        expect(text).toMatch(/Lote Norte/);
      });

      it('"dónde está la 13?" sigue resolviendo directo, sin nota', async () => {
        h.fakeAgent.enqueueTool('query_animal', { animal_ref: '0000000013' });
        const text = h.allText(await h.send('dónde está la 13?'));
        expect(text).toMatch(/Toro 0000000013/);
        expect(text).not.toMatch(/ya no está vigente/);
      });

      it('una CII retirada (15 dígitos) se encuentra por su NII de 10 (eval oct 2026: el agente pasa el NII pelado)', async () => {
        const g = await h.q(`SELECT id FROM livestock_groups WHERE user_id = $1 LIMIT 1`, [h.userId]);
        const a = await h.q(
          `INSERT INTO animals (user_id, field_id, plot_id, group_id, category, sex, status)
           VALUES ($1, $2, $3, $4, 'vaca', 'H', 'activo') RETURNING id`,
          [h.userId, fieldId, norteId, g[0]?.id ?? null],
        );
        const vacaId = String(a[0].id);
        const old = await h.q(
          `INSERT INTO animal_identifications (user_id, animal_id, id_type, value, value_normalized, is_current, assigned_date, removed_date, removal_reason)
           VALUES ($1, $2, 'rfid', '032010000000077', '032010000000077', false, '2026-09-01', '2026-10-01', 'perdida') RETURNING id`,
          [h.userId, vacaId],
        );
        await h.q(
          `INSERT INTO animal_identifications (user_id, animal_id, id_type, value, value_normalized, is_current, assigned_date, replaces_identification_id)
           VALUES ($1, $2, 'rfid', '032010000000078', '032010000000078', true, '2026-10-01', $3)`,
          [h.userId, vacaId, old[0].id],
        );
        h.fakeAgent.enqueueTool('query_animal', { animal_ref: '0000000077' });
        const text = h.allText(await h.send('dónde está la caravana 0000000077'));
        expect(text).toMatch(/ya no está vigente/);
        expect(text).toMatch(/0000000078/);
        expect(text).not.toMatch(/No tengo ningún animal/);
      });

      it('una baja por caravana reescrita por el agente NO mata a otro animal', async () => {
        h.fakeAgent.enqueueTool('record_livestock_death', { category: 'toro', count: 1, animal_ref: '0000000013' });
        const text = h.allText(await h.send('se murió la 12'));
        expect(text).toMatch(/No tengo ningún animal con la caravana/);
        expect(text).not.toMatch(/Baja registrada/);
        const a = await h.q(`SELECT status FROM animals WHERE id = $1`, [toroId]);
        expect(a[0].status).toBe('activo');
      });
    });

    it('4. un recordatorio nuevo con el "¿a qué hora?" del anterior abierto no se traga como la hora', async () => {
      h.fakeAgent.enqueueTool('create_reminder', { description: 'vacunar los terneros', due_date: '2026-09-12' });
      expect(h.allText(await h.send('el sábado vacuno los terneros'))).toMatch(/A qué hora/);

      h.fakeAgent.enqueueTool('create_reminder', { description: 'pesar las vacas', due_date: '2026-09-20' });
      const text = h.allText(await h.send('acordame de pesar las vacas el 20'));
      expect(text).not.toMatch(/No pude usar/);
      expect(text).toMatch(/A qué hora/);
    });

    it('5. "corral 2" como respuesta al destino del lote de lectura resuelve un CORRAL, no un lote llamado «corral 2»', async () => {
      // Corrida 2 del QA: "❌ No encontré el lote "corral 2"" — el destino
      // llega por el slot genérico de lote y nadie miraba el prefijo.
      h.fakeAgent.enqueueTool('create_feedlot', { field: 'Los Álamos' });
      expect(h.allText(await h.send('crear feedlot en Los Álamos'))).toMatch(/Feedlot creado/);
      h.fakeAgent.enqueueTool('create_corral', { name: '2', field: 'Los Álamos' });
      expect(h.allText(await h.send('crear corral 2 en Los Álamos'))).toMatch(/Corral creado/);

      // 5 líneas, 1 conocida (la 13 del bloque anterior), 1 repetida, 3 ajenas → sin agente.
      const preview = await h.send('0000000013\n0000000013\n0000000777\n0000000778\n0000000779');
      expect(h.allText(preview)).toMatch(/encontré 1 animal/);
      const move = h.allButtons(preview).find(b => b.id.startsWith('animal_batch_move_'));
      expect(move).toBeDefined();
      expect(h.allText(await h.tap(move!.id))).toMatch(/A qué lote o corral/);

      const text = h.allText(await h.send('corral 2'));
      expect(text).not.toMatch(/No encontré el lote/);
      expect(text).toMatch(/1 animal movido[\s\S]*Corral 2/);
      const a = await h.q(
        `SELECT c.name AS corral FROM animals a JOIN corrals c ON c.id = a.corral_id
          JOIN animal_identifications ai ON ai.animal_id = a.id AND ai.is_current
         WHERE a.user_id = $1 AND ai.value_normalized = '0000000013'`,
        [h.userId],
      );
      expect(a[0]?.corral).toBe('2');
    });

    it('6. "pesé los toros, promedio 500 kg" = todo el grupo, sin "¿A cuántos animales?" (paridad con sanidad)', async () => {
      // Corrida 3: pasó 2 veces porque el agente adivinó animals_weighed y
      // falló la 3ª cuando lo omitió. El artículo definido decide, no el agente.
      h.fakeAgent.enqueueTool('log_weighing', { category: 'toro', avg_weight_kg: 500, plot: 'Norte' });
      const text = h.allText(await h.send('pesé los toros del Norte, promedio 500 kg'));
      expect(text).not.toMatch(/A cuántos animales/);
      expect(text).toMatch(/Pesaje registrado[\s\S]*500/);
    });

    it('7. "cuándo se vacunó?" con "¿A cuántos animales?" abierto se responde y el pending se re-pregunta', async () => {
      h.fakeAgent.enqueueTool('log_health_event', { health_type: 'vacunacion', disease_or_vaccine: 'aftosa', category: 'toro', plot: 'Norte' });
      expect(h.allText(await h.send('vacuné los toros del Norte contra aftosa'))).toMatch(/aftosa/);

      // Sin artículo definido ni número: pending de cantidad.
      h.fakeAgent.enqueueTool('log_weighing', { category: 'toro', avg_weight_kg: 510, plot: 'Norte' });
      expect(h.allText(await h.send('pesé toros en el Norte, 510 kg promedio'))).toMatch(/A cuántos animales/);

      // Corrida 3: esto se consumía como la cantidad y el bot solo re-preguntaba.
      h.fakeAgent.enqueueTool('query_health_events', { category: 'toro' });
      const text = h.allText(await h.send('cuándo se vacunó?'));
      expect(text).toMatch(/aftosa/);
      expect(text).toMatch(/A cuántos animales/);

      const done = h.allText(await h.send('3'));
      expect(done).toMatch(/Pesaje registrado[\s\S]*510/);
    });
  });

  describe('cosecha de varios días (P0, sep 2026)', () => {
    let h: PipelineHarness;
    let plotId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('harvest-multiday');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Loma') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      // getPlotById exige membresía: sin esta fila el área del lote es null y el rinde por ha no se convierte.
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fid, h.userId]);
      const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [fid]);
      plotId = (p[0] as { id: number }).id;
      await h.q(
        `INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'soja', 2025, 'gruesa', '2025-11-10')`,
        [plotId],
      );
    });
    afterAll(async () => h?.cleanup());

    it('el segundo día de cosecha NO pisa el rinde declarado el primero ni la fecha de inicio', async () => {
      // Día 1 (ayer): rinde declarado por hectárea.
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', plot: 'Norte', yield_kg_per_ha: 4200 });
      const day1 = h.allText(await h.send('ayer cosechamos soja en el Norte, rindió 42 qq/ha'));
      expect(day1).toMatch(/Cosecha registrada/);

      const after1 = await h.q(`SELECT yield_kg, harvested_at::text AS h, harvest_ended_at::text AS e FROM plot_crops WHERE plot_id = $1`, [plotId]);
      expect(Number(after1[0].yield_kg)).toBe(420000);
      const firstDay = String(after1[0].h);

      // Día 2 (hoy): siguen cosechando, un camión, sin rinde. Antes esto dejaba
      // yield_kg en NULL y el recálculo por cargas lo bajaba a 30.000.
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', plot: 'Norte', loads: [{ driver_name: 'Pérez', weight_kg: 30000 }] });
      const day2 = h.allText(await h.send('seguimos cosechando soja en el Norte: Pérez 30.000'));
      expect(day2).toMatch(/Pérez/);

      const after2 = await h.q(`SELECT yield_kg, harvested_at::text AS h, harvest_ended_at::text AS e FROM plot_crops WHERE plot_id = $1`, [plotId]);
      expect(Number(after2[0].yield_kg)).toBe(420000);
      expect(String(after2[0].h)).toBe(firstDay);
      expect(String(after2[0].e) >= firstDay).toBe(true);
      expect(String(after2[0].e)).not.toBe(firstDay);
    });
  });

  // ==========================================================================
  // QA E2E de prod, plan siembra → cosecha → comercialización (9 sep 2026).
  // Informe: qa-reports/qa-siembra-cosecha-informe.md. Cada test es un bug
  // reproducido 3/3 contra prod; el número está en el informe.
  // ==========================================================================
  describe('hallazgos del QA E2E de siembra/cosecha (Sep 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;
    let norteId: number;
    let surId: number;
    let lomaId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('qa-siembra-cosecha');
      // Sin confirmación previa: acá se prueba el guardado, no el botón "Confirmo".
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      fieldId = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fieldId, h.userId]);
      const mk = async (name: string, ha: number) => {
        const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, $2, $3) RETURNING id`, [fieldId, name, ha]);
        return (p[0] as { id: number }).id;
      };
      norteId = await mk('Norte', 100);
      surId = await mk('Sur', 60);
      lomaId = await mk('Loma', 40);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'soja', 2026, 'gruesa', CURRENT_DATE - 10)`, [norteId]);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date, sowed_hectares) VALUES ($1, 'maíz', 2026, 'gruesa', CURRENT_DATE - 10, 40)`, [surId]);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'soja', 2026, 'gruesa', CURRENT_DATE - 10)`, [lomaId]);
    });
    afterAll(async () => h?.cleanup());

    it('P0-1: "cosechamos 40 ha, rindió 42 qq/ha" = rate × ha COSECHADAS, y el segundo día se acumula', async () => {
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', plot: 'Norte', hectares: 40, yield_kg_per_ha: 4200 });
      const day1 = h.allText(await h.send('ayer cosechamos 40 ha del Norte, rindió 42 qq/ha'));
      expect(day1).toMatch(/168\.000 kg/);
      expect(day1).not.toMatch(/420\.000/);
      expect(day1).toMatch(/Avance:\* 40 de 100 ha/);
      expect(day1).toMatch(/Rinde parcial: 4\.200 kg\/ha/);

      const after1 = await h.q(`SELECT yield_kg, harvested_hectares FROM plot_crops WHERE plot_id = $1`, [norteId]);
      expect(Number(after1[0].yield_kg)).toBe(168000);
      expect(Number(after1[0].harvested_hectares)).toBe(40);

      // Día 2: las otras 60 ha a 40 qq/ha → +240.000, no pisa los 168.000.
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', plot: 'Norte', hectares: 60, yield_kg_per_ha: 4000 });
      const day2 = h.allText(await h.send('hoy terminamos las otras 60 ha del Norte, rindió 40 qq/ha'));
      expect(day2).toMatch(/lote terminado/);

      const after2 = await h.q(`SELECT yield_kg, harvested_hectares FROM plot_crops WHERE plot_id = $1`, [norteId]);
      expect(Number(after2[0].yield_kg)).toBe(408000);
      expect(Number(after2[0].harvested_hectares)).toBe(100);
    });

    it('P1-3: "compré 200 lt de glifosato a 5.000 para el Norte" deja el gasto EN EL LOTE', async () => {
      h.fakeAgent.enqueueTool('add_stock', { product: 'glifosato', quantity: 200, unit: 'lt', plot: 'Norte', unit_price_ars: 5000 });
      const out = h.allText(await h.send('compré 200 litros de glifosato a 5.000 el litro para el Norte'));
      expect(out).toMatch(/Stock registrado/);
      expect(out).toMatch(/Lote Norte/);
      const rows = await h.q(`SELECT amount, plot_id FROM expenses WHERE user_id = $1 AND deleted_at IS NULL AND description ILIKE '%glifosato%'`, [h.userId]);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].amount)).toBe(1000000);
      expect(Number(rows[0].plot_id)).toBe(norteId);
    });

    it('P1-4: la venta "a fijar" se guarda con monto 0, comprador y estado del precio (no pide "¿Cuánto fue?")', async () => {
      h.fakeAgent.enqueueTool('log_income', { category: 'Soja', quantity: 5, unit: 'tn', buyer: 'Cargill', plot: 'Norte', price_status: 'a_fijar' });
      const out = h.allText(await h.send('vendí 5 tn de soja del Norte a Cargill con precio a fijar'));
      expect(out).not.toMatch(/Cuánto fue/);
      expect(out).toMatch(/[Pp]recio a fijar/);
      const rows = await h.q(`SELECT amount, buyer, price_status, quantity FROM incomes WHERE user_id = $1 AND deleted_at IS NULL AND price_status = 'a_fijar'`, [h.userId]);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].amount)).toBe(0);
      expect(rows[0].buyer).toBe('Cargill');
      expect(Number(rows[0].quantity)).toBe(5);
    });

    it('P1-7: venta de grano con comprador y sin lote deduce el lote de la ÚNICA campaña del cultivo (sin flow)', async () => {
      // maíz solo en Sur → lote deducido.
      h.fakeAgent.enqueueTool('log_income', { category: 'Maíz', quantity: 20, unit: 'tn', unit_price: 180, currency: 'USD', buyer: 'ACA' });
      const out = h.allText(await h.send('vendí 20 tn de maíz a ACA a 180 USD la tonelada'));
      expect(out).not.toMatch(/En qué lote/);
      expect(out).toMatch(/ACA/);
      const rows = await h.q(`SELECT plot_id, buyer, amount FROM incomes WHERE user_id = $1 AND deleted_at IS NULL AND buyer = 'ACA'`, [h.userId]);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].plot_id)).toBe(surId);
      expect(Number(rows[0].amount)).toBe(3600);

      // El mensaje siguiente con verbo propio NO se traga como lote.
      h.fakeAgent.enqueueTool('log_grain_withdrawal', { crop: 'maíz', quantity: 5, unit: 'tn', destinatario: 'ACA', reason: 'semilla' });
      const w = await h.send('retiré 5 tn de maíz de ACA para semilla');
      expect(h.allText(w)).not.toMatch(/No encontré ese lote/);
      const wd = await h.q(`SELECT id FROM domain_events WHERE user_id = $1 AND event_type = 'grain_withdrawal' AND deleted_at IS NULL`, [h.userId]);
      expect(wd.length).toBeGreaterThanOrEqual(1);
    });

    it('P1-7b: con DOS campañas del cultivo la venta queda a nivel campo, con el comprador, y sin preguntar', async () => {
      // soja en Norte y Loma → no se adivina; nivel campo.
      h.fakeAgent.enqueueTool('log_income', { category: 'Soja', quantity: 50, unit: 'tn', unit_price: 300, currency: 'USD', buyer: 'Cargill' });
      const out = h.allText(await h.send('vendí 50 tn de soja a Cargill a 300 USD la tonelada'));
      expect(out).not.toMatch(/En qué lote/);
      expect(out).toMatch(/Sin lote asignado/);
      const rows = await h.q(`SELECT plot_id, buyer FROM incomes WHERE user_id = $1 AND deleted_at IS NULL AND buyer = 'Cargill' AND amount > 0`, [h.userId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].plot_id).toBeNull();
    });

    it('P1-5 + P2-12: "sacamos 130 tn" → el botón de stock convierte tn→kg sobre el ítem en kg y DESPUÉS ofrece el costo de cosechar', async () => {
      const { StockService } = await import('../../../domain/stock/stock.service.js');
      await new StockService().addGrainStock(h.userId, 'soja', 20000, 'kg', { fieldName: 'La Esperanza' });

      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', plot: 'Loma', quantity: 130, unit: 'tn', yield_kg: 130000 });
      const harvest = await h.send('cosechamos la Loma, sacamos 130 tn');
      const yes = h.allButtons(harvest).find(b => b.id.startsWith('stock_grain_yes_'));
      expect(yes).toBeTruthy();

      const tapped = await h.tap(yes!.id);
      const text = h.allText(tapped);
      expect(text).not.toMatch(/no se puede cargar/);
      expect(text).toMatch(/Stock actualizado/);
      const stock = await h.q(`SELECT current_quantity, unit FROM stock_items WHERE user_id = $1 AND LOWER(name) = 'soja' AND deleted_at IS NULL`, [h.userId]);
      expect(stock).toHaveLength(1);
      expect(stock[0].unit).toBe('kg');
      expect(Number(stock[0].current_quantity)).toBe(150000);
      // …y recién ahora el botón de costo, que antes se perdía detrás del de stock.
      expect(h.allButtons(tapped).some(b => b.id.startsWith('harvest_cost_yes_'))).toBe(true);
    });

    it('P2-16: una lluvia de AYER alerta con la fecha, no "Acumulado hoy"', async () => {
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 30, field: 'La Esperanza' });
      const out = h.allText(await h.send('ayer llovieron 30 mm en La Esperanza'));
      expect(out).toMatch(/Alerta/);
      expect(out).not.toMatch(/Acumulado hoy/);
      expect(out).toMatch(/Acumulado el \d{1,2} de/);
    });
  });

  // ==========================================================================
  // "Cosas a mejorar" del QA de siembra/cosecha (9 sep 2026): la tarjeta de
  // confirmación que no confirmaba, y "cuánto entregué a Cargill" scopeado a
  // un lote por el contexto de la conversación.
  // ==========================================================================
  describe('confirmación que se respeta y consultas por acopio sin lote del contexto (Sep 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;
    let norteId: number;
    let surId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('qa-confirm-acopio');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Rincón') RETURNING id`, [h.userId]);
      fieldId = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fieldId, h.userId]);
      const mk = async (name: string, ha: number) => {
        const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, $2, $3) RETURNING id`, [fieldId, name, ha]);
        return (p[0] as { id: number }).id;
      };
      norteId = await mk('Norte', 100);
      surId = await mk('Sur', 60);
      // Dos lotes con camiones a Cargill: la pregunta por acopio debe sumar los dos.
      for (const [plotId, driver, kg] of [[norteId, 'Pérez', 30000], [surId, 'Ruiz', 25000]] as Array<[number, string, number]>) {
        const pc = await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date, harvested_at) VALUES ($1, 'soja', 2026, 'gruesa', CURRENT_DATE - 30, CURRENT_DATE) RETURNING id`, [plotId]);
        const ev = await h.q(`INSERT INTO domain_events (user_id, plot_id, plot_crop_id, event_type, event_date, crop) VALUES ($1, $2, $3, 'harvest', CURRENT_DATE, 'soja') RETURNING id`, [h.userId, plotId, (pc[0] as { id: number }).id]);
        await h.q(`INSERT INTO harvest_loads (domain_event_id, plot_crop_id, driver_name, weight_kg, net_weight_kg, destinatario) VALUES ($1, $2, $3, $4, $4, 'Cargill')`, [(ev[0] as { id: number }).id, (pc[0] as { id: number }).id, driver, kg]);
      }
    });
    afterAll(async () => h?.cleanup());

    it('"cuánto entregué a Cargill" con un lote heredado del contexto suma TODOS los lotes', async () => {
      // El agente hereda plot=Norte de la conversación (el validador lo conserva en mensajes cortos).
      h.fakeAgent.enqueueTool('query_harvest_loads', { destinatario: 'Cargill', view: 'aggregate', plot: 'Norte' });
      const out = h.allText(await h.send('cuánto entregué a Cargill'));
      expect(out).toMatch(/Resumen cosechas/);
      expect(out).not.toMatch(/lote Norte/);
      expect(out).toMatch(/55 tn/);
    });

    it('…pero si el usuario NOMBRA el lote, se respeta', async () => {
      h.fakeAgent.enqueueTool('query_harvest_loads', { destinatario: 'Cargill', view: 'aggregate', plot: 'Norte' });
      const out = h.allText(await h.send('cuánto entregué a Cargill del Norte'));
      expect(out).toMatch(/lote Norte/);
      expect(out).toMatch(/30 tn/);
      expect(out).not.toMatch(/55 tn/);
    });

    it('una consulta con "¿Confirmo gasto?" abierto se responde sin volver a mostrar la tarjeta: el gasto NO se guarda solo y su botón sigue sirviendo', async () => {
      // confirm_before_save es true por default en el harness.
      h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Combustible', description: 'gasoil', plot: 'Norte' });
      const ask = await h.send('gasté 50 mil en gasoil en el Norte');
      expect(h.allText(ask)).toMatch(/Confirmo gasto/);
      expect(h.allButtons(ask).some(b => b.id === 'confirm_pending')).toBe(true);

      // Consulta trivial (sin agente): "mis campos".
      const q1 = await h.send('mis campos');
      const t1 = h.allText(q1);
      expect(t1).toMatch(/El Rincón/);
      expect(t1).not.toMatch(/Guardé el gasto/);
      // La tarjeta sigue esperando, pero no vuelve a interrumpir (nota de Juan, nov 2026).
      expect(t1).not.toMatch(/Confirmo gasto|Sigue pendiente/);
      const none = await h.q(`SELECT COUNT(*)::int AS n FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      expect(Number(none[0].n)).toBe(0);

      // Consulta por el agente: "cuánto gasté este mes".
      h.fakeAgent.enqueueTool('financial_report', { period: 'month' });
      const q2 = await h.send('cuánto gasté este mes');
      const t2 = h.allText(q2);
      expect(t2).not.toMatch(/Guardé el gasto/);
      expect(t2).not.toMatch(/Confirmo gasto|Sigue pendiente/);
      const still = await h.q(`SELECT COUNT(*)::int AS n FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      expect(Number(still[0].n)).toBe(0);

      // Recién el tap guarda.
      const done = await h.tap('confirm_pending');
      expect(h.allText(done)).toMatch(/50\.000/);
      const saved = await h.q(`SELECT amount, plot_id FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
      expect(saved).toHaveLength(1);
      expect(Number(saved[0].plot_id)).toBe(norteId);
    });

    it('un registro nuevo con la tarjeta abierta NO la confirma: queda esperando y se guarda recién con su botón', async () => {
      const amounts = async () => (await h.q(`SELECT amount FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId])).map(r => Number(r.amount));
      h.fakeAgent.enqueueTool('log_expense', { amount: 20000, category: 'Combustible', description: 'aceite', plot: 'Sur' });
      const ask = await h.send('gasté 20 mil en aceite en el Sur');
      expect(h.allText(ask)).toMatch(/Confirmo gasto/);
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 10, field: 'El Rincón' });
      const out = h.allText(await h.send('llovieron 10 mm en El Rincón'));
      expect(out).not.toMatch(/Guardé el gasto/);
      expect(out).toMatch(/10 ?mm/);
      expect(await amounts()).toEqual([50000]);
      // Un "sí" suelto después de otro tema no confirma a ciegas: re-muestra la tarjeta.
      const again = await h.send('si');
      expect(h.allText(again)).toMatch(/Confirmo gasto[\s\S]*20\.000/);
      expect(await amounts()).toEqual([50000]);
      await h.tap('confirm_pending');
      expect(await amounts()).toEqual([50000, 20000]);
    });

    it('dos gastos sin confirmar: cada tarjeta guarda la suya, en cualquier orden, y ninguna pisa a la otra', async () => {
      const amounts = async () => (await h.q(`SELECT amount FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY amount`, [h.userId])).map(r => Number(r.amount));
      const base = await amounts();
      h.fakeAgent.enqueueTool('log_expense', { amount: 1111, category: 'Combustible', description: 'a', plot: 'Sur' });
      const first = await h.send('gasté 1111 en gasoil en el Sur');
      const firstBtn = h.allButtons(first).find(b => b.title === 'Confirmar')!.id;
      h.fakeAgent.enqueueTool('log_expense', { amount: 2222, category: 'Combustible', description: 'b', plot: 'Sur' });
      const second = await h.send('gasté 2222 en gasoil en el Sur');
      expect(h.allText(second)).toMatch(/Quedó esperando tu confirmación: \*gasto Combustible \$1\.111\*/);
      const secondBtn = h.allButtons(second).find(b => b.title === 'Confirmar')!.id;
      expect(secondBtn).not.toBe(firstBtn);
      expect(await amounts()).toEqual(base);
      // El botón VIEJO confirma el gasto viejo, no el nuevo.
      const afterFirst = await h.tap(firstBtn);
      expect(await amounts()).toEqual([...base, 1111].sort((a, b) => a - b));
      // Y la que quedaba esperando vuelve a mostrarse.
      expect(h.allText(afterFirst)).toMatch(/Sigue pendiente[\s\S]*2\.222/);
      await h.tap(secondBtn);
      expect(await amounts()).toEqual([...base, 1111, 2222].sort((a, b) => a - b));
      // Un botón ya usado no hace nada.
      expect(h.allText(await h.tap(secondBtn))).toMatch(/No hay nada pendiente|ya no está pendiente/);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Campos compartidos (Sep 2026)
  //
  // Compartir existía solo por chat y devolvía un código de 6 caracteres que el
  // dueño tenía que pasar por afuera: una LLAVE AL PORTADOR, sin entrega, sin
  // revocación y sin nada en el dashboard.
  // ─────────────────────────────────────────────────────────────────────────
  describe('campos compartidos', () => {
    let h: PipelineHarness;
    let fieldId: number;

    beforeAll(async () => {
      h = await createPipelineHarness('share-pipeline');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Compartida') RETURNING id`, [h.userId]);
      fieldId = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fieldId, h.userId]);
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 50)`, [fieldId]);
    });

    afterAll(async () => {
      await h.q(`DELETE FROM field_invites WHERE field_id = $1`, [fieldId]).catch(() => {});
      await h.q(`DELETE FROM field_members WHERE field_id = $1`, [fieldId]).catch(() => {});
      await h.q(`DELETE FROM plots WHERE field_id = $1`, [fieldId]).catch(() => {});
      await h.q(`DELETE FROM fields WHERE id = $1`, [fieldId]).catch(() => {});
      await h?.cleanup();
    });

    it('"compartir campo X con <número>" deja la invitación ATADA a ese teléfono', async () => {
      h.fakeAgent.enqueueTool('share_field', { field: 'La Compartida', phone: '11 2345 6789' });
      const text = h.allText(await h.send('compartir campo La Compartida con 11 2345 6789'));

      expect(text).toMatch(/La Compartida/);
      expect(text).toMatch(/Solo ese número/i);

      const rows = await h.q(
        `SELECT invited_phone, revoked_at, used_by FROM field_invites WHERE field_id = $1 ORDER BY id DESC LIMIT 1`,
        [fieldId],
      );
      expect(rows).toHaveLength(1);
      // Guardado CANÓNICO, no como lo tipeó el usuario: si no, la validación al
      // redimir no matchearía nunca.
      expect(rows[0].invited_phone).toBe('5491123456789');
    });

    it('sin número deja pending machine-readable, y el número del turno siguiente lo completa', async () => {
      h.fakeAgent.enqueueTool('share_field', { field: 'La Compartida' });
      const ask = h.allText(await h.send('compartir campo La Compartida'));
      expect(ask).toMatch(/a qué número/i);

      // El número pelado lo consume el slot-extractor: sin volver al agente.
      const before = h.fakeAgent.callCount;
      const done = h.allText(await h.send('11 2345 6780'));
      expect(h.fakeAgent.callCount).toBe(before);
      expect(done).toMatch(/La Compartida/);

      const rows = await h.q(
        `SELECT invited_phone FROM field_invites WHERE field_id = $1 ORDER BY id DESC LIMIT 1`,
        [fieldId],
      );
      expect(rows[0].invited_phone).toBe('5491123456780');
    });

    it('"después te digo" NO se toma como teléfono', async () => {
      h.fakeAgent.enqueueTool('share_field', { field: 'La Compartida' });
      await h.send('compartir campo La Compartida');
      const antes = await h.q(`SELECT count(*)::int AS n FROM field_invites WHERE field_id = $1`, [fieldId]);
      const out = h.allText(await h.send('después te digo'));
      const despues = await h.q(`SELECT count(*)::int AS n FROM field_invites WHERE field_id = $1`, [fieldId]);
      expect(Number(despues[0].n)).toBe(Number(antes[0].n));
      expect(out).not.toMatch(/wa.me/);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Formulario conversacional por WhatsApp (Sep 2026): Meta no aprueba los
  // Flows todavía; el formulario se completa por chat con la MISMA
  // FormDefinition y el MISMO submit. Cero llamadas al agente.
  // ─────────────────────────────────────────────────────────────────────────
  describe('formulario conversacional por WhatsApp (sin Meta Flows)', () => {
    let h: PipelineHarness;
    let a1: number;

    beforeAll(async () => {
      h = await createPipelineHarness('form-conv', { channel: 'whatsapp' });
      const f1 = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      const f2 = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'San Martín') RETURNING id`, [h.userId]);
      const p = await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'A1') RETURNING id`, [(f1[0] as { id: number }).id]);
      a1 = (p[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'A2')`, [(f1[0] as { id: number }).id]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f2[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());
    beforeEach(async () => {
      formConversationStore.clear(h.phone);
      await h.q(`UPDATE form_sessions SET status = 'cancelled' WHERE user_id = $1 AND used_at IS NULL`, [h.userId]);
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      h.fakeAgent.reset();
    });

    const expenses = () => h.q(
      `SELECT amount::float AS amount, currency, category, plot_id, field_id, expense_date::text AS expense_date
         FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId]);
    const tapId = (items: Awaited<ReturnType<PipelineHarness['send']>>, re: RegExp) => {
      const b = h.allButtons(items).find(x => re.test(x.title));
      expect(b, `botón ${re} en: ${h.allButtons(items).map(x => x.title).join(' | ')}`).toBeTruthy();
      return b!.id;
    };
    const liveSession = async () => (await h.q(
      `SELECT token, status, draft FROM form_sessions WHERE user_id = $1 AND mode = 'conversation' ORDER BY created_at DESC LIMIT 1`,
      [h.userId]))[0] as { token: string; status: string; draft: { values: Record<string, unknown> } } | undefined;

    it('«formulario de gasto» → preguntas de a una → resumen → Confirmar → UN gasto, sin agente', async () => {
      const start = await h.send('formulario de gasto');
      expect(h.allText(start)).toMatch(/¿Cuánto gastaste\?/);
      expect(h.allText(start)).not.toMatch(/todavía no está disponible/);

      expect(h.allText(await h.send('250 mil'))).toMatch(/tipo de gasto/i);
      const loc = await h.send('combustible');
      expect(h.allText(loc)).toMatch(/lote o campo/i);
      expect(h.allButtons(loc).some(b => /Omitir/.test(b.title))).toBe(true); // opcional → se puede saltear

      const summary = await h.send('A1');
      const body = h.allText(summary);
      expect(body).toMatch(/Revisemos el gasto/);
      expect(body).toMatch(/\$250\.000/);
      expect(body).toMatch(/A1 \(La Esperanza\)/);
      expect(body).toMatch(/\(hoy\)/);

      const done = await h.tap(tapId(summary, /Confirmar/));
      expect(h.allText(done)).not.toMatch(/❌/);
      const rows = await expenses();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ amount: 250000, currency: 'ARS', plot_id: a1 });
      expect(String(rows[0].category)).toMatch(/combustible/i);
      expect(h.fakeAgent.calls).toHaveLength(0);
      expect((await liveSession())?.status).toBe('submitted');
    });

    it('varios datos en UN mensaje: no re-pregunta lo que ya se dijo', async () => {
      await h.send('formulario de gasto');
      const r = await h.send('Cargá $250.000 de combustible en el lote A1 de La Esperanza de hoy');
      const text = h.allText(r);
      expect(text).toMatch(/Revisemos el gasto/);
      expect(text).not.toMatch(/¿Cuánto gastaste/);
      await h.send('sí');
      expect(await expenses()).toHaveLength(1);
    });

    it('Confirmar dos veces (doble tap / webhook repetido) → un solo gasto y aviso', async () => {
      await h.send('formulario de gasto');
      const summary = await h.send('$180.000 de combustible en el A1 de La Esperanza, ayer');
      const ok = tapId(summary, /Confirmar/);
      await h.tap(ok);
      const again = await h.tap(ok);
      expect(h.allText(again)).toMatch(/ya quedó registrado/i);
      const rows = await expenses();
      expect(rows).toHaveLength(1);
      expect(rows[0].amount).toBe(180000);
    });

    it('obligatorio: "omitir" no lo saltea; inválido se explica y se re-pregunta', async () => {
      await h.send('formulario de gasto');
      const skip = await h.send('omitir');
      expect(h.allText(skip)).toMatch(/obligatorio/i);
      expect(h.allText(skip)).toMatch(/¿Cuánto gastaste/);
      const bad = await h.send('-50');
      expect(h.allText(bad)).toMatch(/¿Cuánto gastaste/);
      expect(await expenses()).toHaveLength(0);
    });

    // Oct 2026: sin lote es una ELECCIÓN. Con varios campos se pregunta de cuál
    // (antes el resumen salía sin ubicación y el guardado rebotaba con
    // "¿En qué lote lo registramos?").
    it('opcional: "Omitir" el lote no bloquea; con varios campos pregunta de cuál y «Ninguno» lo deja general', async () => {
      await h.send('formulario de gasto');
      await h.send('50 mil');
      const loc = await h.send('combustible');
      const which = await h.tap(tapId(loc, /Omitir/));
      expect(h.allText(which)).toMatch(/¿De qué campo es\?/);
      expect(h.allButtons(which).map(b => b.title)).toEqual(
        expect.arrayContaining(['La Esperanza', 'San Martín', 'Ninguno (general)']));
      const summary = await h.tap(tapId(which, /Ninguno/));
      expect(h.allText(summary)).toMatch(/Revisemos el gasto/);
      expect(h.allText(summary)).toMatch(/Ninguno \(general\)/);
      await h.tap(tapId(summary, /Confirmar/));
      const rows = await expenses();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ amount: 50000, plot_id: null, field_id: null });
    });

    it('consulta en el medio: se responde, el formulario sigue y re-pregunta lo mismo', async () => {
      await h.send('formulario de gasto');
      await h.send('250 mil');
      const q = await h.send('mis campos');
      const text = h.allText(q);
      expect(text).toMatch(/La Esperanza/);
      expect(text).toMatch(/tipo de gasto/i);
      expect(h.allText(await h.send('combustible'))).toMatch(/lote o campo/i);
    });

    it('cambio de tema: estaciona con aviso; «volvamos al gasto» retoma con lo cargado', async () => {
      await h.send('formulario de gasto');
      await h.send('250 mil');
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 20, field: 'La Esperanza' });
      const pivot = await h.send('llovieron 20 mm en La Esperanza');
      expect(h.allText(pivot)).toMatch(/Dejé el gasto a medio cargar/);
      expect((await liveSession())?.status).toBe('parked');

      const back = await h.send('volvamos al gasto');
      const text = h.allText(back);
      expect(text).toMatch(/Sigamos con el gasto/);
      expect(text).toMatch(/\$250\.000/);
      expect(text).toMatch(/tipo de gasto/i);
    });

    it('draft durable: sin puntero en memoria (restart), «retomar» sigue desde la DB', async () => {
      await h.send('formulario de gasto');
      await h.send('250 mil');
      formConversationStore.clear(h.phone); // se pierde todo lo volátil
      const back = await h.send('retomar');
      expect(h.allText(back)).toMatch(/\$250\.000/);
      expect(h.allText(back)).toMatch(/tipo de gasto/i);
    });

    it('lote de OTRO campo: se explica y se re-pregunta (nunca se guarda inconsistente)', async () => {
      await h.send('formulario de gasto');
      await h.send('250 mil');
      await h.send('combustible');
      const r = await h.send('Norte de La Esperanza');
      expect(h.allText(r)).toMatch(/No encontré el lote «Norte» en La Esperanza.*San Martín/s);
      const s = await liveSession();
      expect(s?.draft.values.location).toBeUndefined();
    });

    it('Editar el importe desde el resumen → re-valida → se guarda el nuevo', async () => {
      await h.send('formulario de gasto');
      const summary = await h.send('$250.000 de combustible en el A1 de La Esperanza');
      const menu = await h.tap(tapId(summary, /Editar/));
      const editAmount = await h.tap(tapId(menu, /Monto/));
      expect(h.allText(editAmount)).toMatch(/¿Cuánto gastaste/);
      const again = await h.send('300 mil');
      expect(h.allText(again)).toMatch(/\$300\.000/);
      await h.tap(tapId(again, /Confirmar/));
      const rows = await expenses();
      expect(rows).toHaveLength(1);
      expect(rows[0].amount).toBe(300000);
    });

    it('corrección en texto libre en el resumen: "el monto era 300 mil"', async () => {
      await h.send('formulario de gasto');
      await h.send('$250.000 de combustible en el A1 de La Esperanza');
      const fixed = await h.send('no, el monto era 300 mil');
      expect(h.allText(fixed)).toMatch(/Actualicé: Monto/);
      expect(h.allText(fixed)).toMatch(/\$300\.000/);
    });

    it('Cancelar no guarda nada', async () => {
      await h.send('formulario de gasto');
      const summary = await h.send('$250.000 de combustible en el A1 de La Esperanza');
      const r = await h.tap(tapId(summary, /Cancelar/));
      expect(h.allText(r)).toMatch(/No guardé nada/);
      expect(await expenses()).toHaveLength(0);
      expect((await liveSession())?.status).toBe('cancelled');
    });

    it('draft VENCIDO: no se retoma ni se confirma; aviso claro y nada reutilizado', async () => {
      await h.send('formulario de gasto');
      const summary = await h.send('$250.000 de combustible en el A1 de La Esperanza');
      await h.q(`UPDATE form_sessions SET expires_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1 AND used_at IS NULL`, [h.userId]);
      const tap = await h.tap(tapId(summary, /Confirmar/));
      expect(h.allText(tap)).toMatch(/venció y no guardé nada/);
      expect(await expenses()).toHaveLength(0);
      const resume = await h.send('retomar');
      expect(h.allText(resume)).toMatch(/venció/);
      expect(h.allText(resume)).not.toMatch(/250\.000/);
      // Un formulario nuevo arranca vacío.
      expect(h.allText(await h.send('formulario de gasto'))).toMatch(/¿Cuánto gastaste/);
    });

    it('fecha auto-completada de ayer se recalcula a hoy al retomar', async () => {
      await h.send('formulario de gasto');
      await h.send('250 mil');
      const s = await liveSession();
      await h.q(
        `UPDATE form_sessions SET draft = jsonb_set(draft, '{values,event_date}', to_jsonb((CURRENT_DATE - 1)::text))
          WHERE token = $1`, [s!.token]);
      formConversationStore.clear(h.phone);
      await h.send('retomar');
      const after = await liveSession();
      const today = (await h.q(`SELECT (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date::text AS d`))[0].d;
      expect(after?.draft.values.event_date).toBe(today);
    });

    it('tap con token de otro usuario / manipulado → ignorado, sin escribir', async () => {
      const r = await h.tap('cform_deadbeef_ok');
      expect(h.allText(r)).toMatch(/ya no está vigente/);
      expect(await expenses()).toHaveLength(0);
    });

    it('siembra por formulario: lote + cultivo en un mensaje → resumen → guarda la campaña', async () => {
      await h.send('formulario de siembra');
      const r = await h.send('soja en el A2 de La Esperanza, ayer');
      expect(h.allText(r)).toMatch(/Revisemos la siembra/);
      await h.send('confirmo');
      const crops = await h.q(
        `SELECT pc.crop, p.name FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id
          WHERE f.user_id = $1`, [h.userId]);
      expect(crops).toEqual([{ crop: expect.stringMatching(/soja/i), name: 'A2' }]);
    });

    it('iniciar un formulario con otro a medio cargar: ofrece retomar o empezar de cero', async () => {
      await h.send('formulario de gasto');
      await h.send('250 mil');
      formConversationStore.clear(h.phone);
      const r = await h.send('formulario de gasto');
      expect(h.allText(r)).toMatch(/a medio cargar/);
      const fresh = await h.tap(tapId(r, /Empezar de nuevo/));
      expect(h.allText(fresh)).toMatch(/¿Cuánto gastaste/);
    });

    it('tap del picker con un pending del chat abierto: se resuelve el pending y el formulario queda solo', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { plot: 'A1', field: 'La Esperanza' }); // sin cultivo → pending
      const ask = await h.send('sembré en el A1');
      expect(h.allText(ask)).toMatch(/qué cultivo/i);
      const r = await h.tap('form_open_expense');
      expect(h.allText(r)).toMatch(/¿Cuánto gastaste/);
      // La respuesta siguiente es del formulario, no del pending de siembra.
      expect(h.allText(await h.send('250 mil'))).toMatch(/tipo de gasto/i);
      const crops = await h.q(
        `SELECT 1 FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 AND pc.crop ILIKE '%250%'`,
        [h.userId]);
      expect(crops).toHaveLength(0);
    });

    it('paridad con el chat: el mismo gasto por formulario y por el agente deja la misma fila', async () => {
      await h.send('formulario de gasto');
      await h.send('$250.000 de combustible en el A1 de La Esperanza, ayer');
      await h.send('sí');
      h.fakeAgent.enqueueTool('log_expense', {
        amount: 250000, category: 'Combustible', plot: 'A1', field: 'La Esperanza', expense_date: 'ayer',
      });
      const chat = await h.send('gasté 250 mil de combustible en el A1 de La Esperanza ayer');
      const confirmBtn = h.allButtons(chat).find(b => b.id === 'confirm_pending');
      if (confirmBtn) await h.tap(confirmBtn.id);
      const rows = await expenses();
      expect(rows).toHaveLength(2);
      const pick = (r: Record<string, unknown>) => ({ amount: r.amount, currency: r.currency, category: String(r.category).toLowerCase(), plot_id: r.plot_id, field_id: r.field_id, expense_date: r.expense_date });
      expect(pick(rows[0])).toEqual(pick(rows[1]));
    });
  });

  // Análisis de los 6 formularios (2 oct 2026). Cada `it` es un hallazgo que
  // se vio fallar contra la base antes del arreglo.
  describe('hallazgos del análisis de formularios (oct 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;
    let norte: number;
    let sur: number;
    let bajo: number;

    beforeAll(async () => {
      h = await createPipelineHarness('form-audit', { channel: 'whatsapp' });
      // Campo SIN fila `owner` en field_members (como los creados antes de que
      // existiera): es justo el caso del punto 4.
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La barrida') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      fieldId = fid;
      norte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 33) RETURNING id`, [fid]))[0] as { id: number }).id;
      sur = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 44) RETURNING id`, [fid]))[0] as { id: number }).id;
      bajo = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 50) RETURNING id`, [fid]))[0] as { id: number }).id;
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, start_date) VALUES ($1, 'soja', 2025, '2025-11-10')`, [bajo]);
    });
    afterAll(async () => h?.cleanup());
    beforeEach(async () => {
      formConversationStore.clear(h.phone);
      await h.q(`UPDATE form_sessions SET status = 'cancelled' WHERE user_id = $1 AND used_at IS NULL`, [h.userId]);
      h.fakeAgent.reset();
    });

    type Items = Awaited<ReturnType<PipelineHarness['send']>>;
    const tapBtn = async (items: Items, re: RegExp) => {
      const b = h.allButtons(items).find(x => re.test(x.title));
      expect(b, `botón ${re} en: ${h.allButtons(items).map(x => x.title).join(' | ')}`).toBeTruthy();
      return h.tap(b!.id);
    };
    const isoDaysAgo = async (n: number) =>
      String((await h.q(`SELECT ((NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date - $1::int)::text AS d`, [n]))[0].d);

    it('1. siembra con «ayer»: la campaña arranca en la fecha elegida, no hoy', async () => {
      const yesterday = await isoDaysAgo(1);
      await h.send('formulario de siembra');
      const summary = await h.send('trigo en el Sur, ayer');
      expect(h.allText(summary)).toMatch(/\(ayer\)/);
      await tapBtn(summary, /Confirmar/);
      const pc = await h.q(`SELECT start_date::text AS start_date FROM plot_crops WHERE plot_id = $1`, [sur]);
      expect(pc).toHaveLength(1);
      expect(pc[0].start_date).toBe(yesterday);
      const ev = await h.q(`SELECT event_date::text AS event_date FROM domain_events WHERE user_id = $1 AND event_type = 'planting'`, [h.userId]);
      expect(ev[0].event_date).toBe(yesterday);
    });

    it('2. el producto «2-4-D» no cambia la fecha de la labor', async () => {
      await h.send('formulario de labor');
      await h.send('fumigué el Norte');
      await h.send('2-4-D');
      const summary = h.allText(await h.send('omitir'));
      expect(summary).toMatch(/2-4-D/);
      expect(summary).toMatch(/\(hoy\)/);
      expect(summary).not.toMatch(/02\/04/);
    });

    it('3. resumen: un texto que no nombra un dato no cambia nada; el que lo nombra, sí', async () => {
      await h.send('formulario de gasto');
      const summary = await h.send('$250.000 de combustible en el Sur');
      expect(h.allText(summary)).toMatch(/Sur \(La barrida\)/);

      const noise = h.allText(await h.send('viento del norte'));
      expect(noise).not.toMatch(/Actualicé/);
      expect(noise).toMatch(/Sur \(La barrida\)/);
      expect(noise).toMatch(/Editar/);

      const named = h.allText(await h.send('el lote era el Norte'));
      expect(named).toMatch(/Actualicé: Lote o campo/);
      expect(named).toMatch(/Norte \(La barrida\)/);

      const short = h.allText(await h.send('no, en el Sur'));
      expect(short).toMatch(/Actualicé: Lote o campo/);
      expect(short).toMatch(/Sur \(La barrida\)/);

      const typed = h.allText(await h.send('no, eran 300 mil'));
      expect(typed).toMatch(/Actualicé: Monto/);
      expect(typed).toMatch(/\$300\.000/);
      expect(typed).toMatch(/Sur \(La barrida\)/);
    });

    it('3b. editando UN campo, la respuesta no toca los demás', async () => {
      await h.send('formulario de labor');
      const summary = await h.send('fumigué el Sur con glifosato 2 lt/ha');
      await tapBtn(summary, /Editar/);
      const ask = h.allText(await h.send('observaciones'));
      expect(ask).toMatch(/observaci/i);
      const after = h.allText(await h.send('viento del norte, 15 km/h'));
      expect(after).toMatch(/Sur \(La barrida\)/);
      expect(after).not.toMatch(/Norte \(La barrida\)/);
      expect(after).toMatch(/viento del norte, 15 km\/h/);
      expect(after).toMatch(/2 lt\/ha/);
    });

    it('5. «1.5 palos» es un millón y medio y «u$s» es dólares', async () => {
      await h.send('formulario de gasto');
      const summary = h.allText(await h.send('1.5 palos de combustible en el Sur'));
      expect(summary).toMatch(/\$1\.500\.000/);
      await h.send('cancelar');
      await h.send('formulario de gasto');
      await h.send('u$s 300');
      const usd = h.allText(await h.send('combustible en el Sur'));
      expect(usd).toMatch(/Dólares \(USD\)/);
    });

    it('6. categoría que no existe: pregunta y, si se crea, se guarda con ese nombre', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.send('formulario de gasto');
      await h.send('80 mil');
      const ask = await h.send('veterinaria');
      expect(h.allText(ask)).toMatch(/«Veterinaria» no está en tus categorías/);
      expect(h.allButtons(ask).map(b => b.title)).toEqual(['Usar «Otros»', '➕ Crear nueva', '📋 Elegir otra']);
      await tapBtn(ask, /Crear nueva/);
      const summary = await h.send('Norte');
      expect(h.allText(summary)).toMatch(/Categoría:\* Veterinaria/);
      const done = h.allText(await tapBtn(summary, /Confirmar/));
      expect(done).toMatch(/Gasto registrado/);
      const rows = await h.q(`SELECT category, amount::float AS amount FROM expenses WHERE user_id = $1`, [h.userId]);
      expect(rows).toEqual([{ category: 'Veterinaria', amount: 80000 }]);
      const cats = await h.q(`SELECT 1 FROM user_categories WHERE user_id = $1 AND name = 'Veterinaria'`, [h.userId]);
      expect(cats).toHaveLength(1);
    });

    it('6b. «Usar Otros» guarda en Otros y deja la palabra en el detalle', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.send('formulario de gasto');
      await h.send('50 mil');
      const ask = await h.send('flete');
      const afterUse = await tapBtn(ask, /Usar «Otros»/);
      expect(h.allText(afterUse)).toMatch(/lote o campo/i);
      const summary = await h.send('Sur');
      expect(h.allText(summary)).toMatch(/Categoría:\* Otros/);
      expect(h.allText(summary)).toMatch(/Detalle:\* Flete/);
      await tapBtn(summary, /Confirmar/);
      const rows = await h.q(`SELECT category, description FROM expenses WHERE user_id = $1`, [h.userId]);
      expect(rows).toEqual([{ category: 'Otros', description: 'Flete' }]);
    });

    it('7. las observaciones de una labor y de un alta de hacienda llegan a la base', async () => {
      await h.send('formulario de labor');
      const s1 = await h.send('fumigué el Sur con glifosato 2 lt/ha');
      const menu = await tapBtn(s1, /Editar/);
      await tapBtn(menu, /Observaciones/);
      const s2 = await h.send('viento del norte, 15 km/h');
      const done = h.allText(await tapBtn(s2, /Confirmar/));
      expect(done).toMatch(/viento del norte, 15 km\/h/);
      const ev = await h.q(
        `SELECT notes, plot_id FROM domain_events WHERE user_id = $1 AND event_type = 'spraying' ORDER BY id DESC LIMIT 1`, [h.userId]);
      expect(ev[0]).toEqual({ notes: 'viento del norte, 15 km/h', plot_id: sur });

      await h.send('formulario de hacienda');
      const price = await h.send('40 terneros en el Sur');
      const s3 = await tapBtn(price, /Omitir/);
      const menu2 = await tapBtn(s3, /Editar/);
      await tapBtn(menu2, /Observaciones/);
      const s4 = await h.send('vienen del remate de Bolívar');
      await tapBtn(s4, /Confirmar/);
      const mv = await h.q(`SELECT notes FROM livestock_movements WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [h.userId]);
      expect(mv[0].notes).toBe('vienen del remate de Bolívar');
    });

    it('7b/8. cosecha parcial: rinde × ha cosechadas, y la humedad general va a los camiones', async () => {
      // Sur tiene el trigo sembrado en el test 1 (44 ha de lote).
      await h.send('formulario de cosecha');
      const askHa = await h.send('Sur, 30 qq/ha');
      expect(h.allText(askHa)).toMatch(/¿Cosechaste todo el lote\?/);
      const s1 = await h.send('20 ha');
      expect(h.allText(s1)).toMatch(/Hectáreas cosechadas:\* 20/);
      const m1 = await tapBtn(s1, /Editar/);
      await tapBtn(m1, /Humedad/);
      const s2 = await h.send('14');
      const m2 = await tapBtn(s2, /Editar/);
      await tapBtn(m2, /Cargas/);
      const s3 = await h.send('Juan 28500 Cargill');
      await tapBtn(s3, /Confirmar/);

      const pc = await h.q(
        `SELECT yield_kg::float AS yield_kg, harvested_hectares::float AS ha FROM plot_crops WHERE plot_id = $1 AND crop ILIKE 'trigo'`, [sur]);
      expect(pc[0]).toEqual({ yield_kg: 3000 * 20, ha: 20 });
      const loads = await h.q(
        `SELECT hl.humidity_pct::float AS humidity, hl.weight_kg::float AS weight, hl.net_weight_kg::float AS net
           FROM harvest_loads hl JOIN domain_events de ON de.id = hl.domain_event_id WHERE de.user_id = $1`, [h.userId]);
      expect(loads).toHaveLength(1);
      expect(loads[0].humidity).toBe(14);
      expect(loads[0].weight).toBe(28500);
      const ev = await h.q(
        `SELECT notes FROM domain_events WHERE user_id = $1 AND event_type = 'harvest' AND plot_id = $2`, [h.userId, sur]);
      expect(ev[0].notes).toBe('humedad: 14%');
    });

    it('9. riego: los mm no se pueden omitir; a la segunda ofrece salida, nunca un bucle', async () => {
      await h.send('formulario de labor');
      const ask = await h.send('riego en el Sur');
      expect(h.allText(ask)).toMatch(/mm de riego/);
      expect(h.allButtons(ask).some(b => /Omitir/.test(b.title))).toBe(false);

      const first = await h.send('omitir');
      expect(h.allText(first)).toMatch(/🙏/);
      expect(h.allText(first)).toMatch(/¿Qué dosis o cantidad\?/);

      const second = await h.send('omitir');
      expect(h.allText(second)).not.toMatch(/¿Qué dosis o cantidad\?/);
      expect(h.allButtons(second).map(b => b.title)).toEqual(['✏️ Editar otro dato', '❌ Cancelar']);

      // La salida funciona: cambia la labor y el formulario sigue.
      const menu = await tapBtn(second, /Editar otro dato/);
      await tapBtn(menu, /Labor/);
      const next = h.allText(await h.send('fumigación'));
      expect(next).toMatch(/producto/i);
    });

    it('10. gasto sin lote: «Omitir» lo deja a nivel campo y «Ninguno» lo deja general', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.send('formulario de gasto');
      await h.send('100 mil');
      const ask = await h.send('combustible');
      const summary = await tapBtn(ask, /Omitir/);
      expect(h.allText(summary)).toMatch(/lo dejo a nivel campo/);
      expect(h.allText(summary)).toMatch(/Todo el campo La barrida/);
      expect(h.allText(await tapBtn(summary, /Confirmar/))).toMatch(/Gasto registrado/);

      await h.send('formulario de gasto');
      await h.send('120 mil');
      const ask2 = await h.send('combustible');
      const summary2 = await tapBtn(ask2, /Ninguno/);
      expect(h.allText(summary2)).toMatch(/Ninguno \(general\)/);
      expect(h.allText(await tapBtn(summary2, /Confirmar/))).toMatch(/Gasto registrado/);

      const rows = await h.q(
        `SELECT amount::float AS amount, field_id, plot_id FROM expenses WHERE user_id = $1 ORDER BY id`, [h.userId]);
      expect(rows).toEqual([
        { amount: 100000, field_id: fieldId, plot_id: null },
        { amount: 120000, field_id: null, plot_id: null },
      ]);
    });

    it('10b. ingreso «Todo el campo» con 2 lotes: se guarda en el campo', async () => {
      await h.send('formulario de ingreso');
      const askBuyer = await h.send('9 palos de soja');
      // Venta de grano: primero comprador y toneladas (los dos se pueden omitir).
      expect(h.allText(askBuyer)).toMatch(/¿A quién se lo vendiste\?/);
      const askTn = await tapBtn(askBuyer, /Omitir/);
      expect(h.allText(askTn)).toMatch(/¿Cuántas toneladas vendiste\?/);
      const ask = await tapBtn(askTn, /Omitir/);
      const summary = await tapBtn(ask, /Todo el campo/);
      expect(h.allText(await tapBtn(summary, /Confirmar/))).toMatch(/Ingreso registrado/i);
      const rows = await h.q(`SELECT amount::float AS amount, field_id, plot_id FROM incomes WHERE user_id = $1`, [h.userId]);
      expect(rows).toEqual([{ amount: 9000000, field_id: fieldId, plot_id: null }]);
    });

    it('12. repetir lo que ya está: se actualiza si trae algo nuevo, y si no se avisa (nunca «no lo pude guardar»)', async () => {
      // Sur: trigo sembrado en el test 1 y cosechado hoy en el 7b/8.
      await h.send('formulario de siembra');
      const s1 = await h.send('trigo en el Sur');
      const same = h.allText(await tapBtn(s1, /Confirmar/));
      expect(same).toMatch(/ya estaba registrada/);
      expect(same).not.toMatch(/No lo pude guardar/);
      const sess = await h.q(`SELECT status FROM form_sessions WHERE user_id = $1 AND mode = 'conversation' ORDER BY created_at DESC LIMIT 1`, [h.userId]);
      expect(sess[0].status).toBe('submitted');

      await h.send('formulario de siembra');
      const s2 = await h.send('trigo en el Sur, 25 ha');
      const upd = h.allText(await tapBtn(s2, /Confirmar/));
      expect(upd).toMatch(/Siembra actualizada/);
      const pc = await h.q(`SELECT sowed_hectares::float AS ha FROM plot_crops WHERE plot_id = $1 AND crop ILIKE 'trigo'`, [sur]);
      expect(pc).toEqual([{ ha: 25 }]);
      const plantings = await h.q(`SELECT 1 FROM domain_events WHERE user_id = $1 AND event_type = 'planting' AND plot_id = $2`, [h.userId, sur]);
      expect(plantings).toHaveLength(1); // no se duplicó el evento de siembra

      await h.send('formulario de cosecha');
      const y = await h.send('Sur');
      const ha = await tapBtn(y, /Omitir/);
      const s3 = await tapBtn(ha, /Omitir/);
      const rep2 = h.allText(await tapBtn(s3, /Confirmar/));
      expect(rep2).toMatch(/ya estaba registrada hoy/);
      expect(rep2).not.toMatch(/No lo pude guardar/);
    });

    it('17. venta de grano: comprador y toneladas llegan al ingreso, y con comprador no se pregunta el lote', async () => {
      await h.q(`DELETE FROM incomes WHERE user_id = $1`, [h.userId]);
      await h.send('formulario de ingreso');
      const summary = await h.send('vendí 30 tn de soja a Cargill 9 palos');
      const text = h.allText(summary);
      expect(text).toMatch(/Revisemos el ingreso/);
      expect(text).toMatch(/Comprador:\* Cargill/);
      expect(text).toMatch(/Toneladas vendidas:\* 30/);
      expect(h.allText(await tapBtn(summary, /Confirmar/))).toMatch(/Ingreso registrado/i);
      const rows = await h.q(
        `SELECT amount::float AS amount, category, buyer, quantity_kg::float AS kg FROM incomes WHERE user_id = $1`, [h.userId]);
      expect(rows).toEqual([{ amount: 9000000, category: 'Soja', buyer: 'Cargill', kg: 30000 }]);

      // Un ingreso que no es grano no pregunta comprador.
      await h.send('formulario de ingreso');
      const next = h.allText(await h.send('500 mil de arrendamiento'));
      expect(next).not.toMatch(/¿A quién se lo vendiste\?/);
      expect(next).toMatch(/lote o campo/i);
      await h.send('cancelar');
    });

    it('18/19. la confirmación de la labor muestra la fecha real, y «editar» escrito abre la edición', async () => {
      const today = String((await h.q(
        `SELECT to_char((NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date, 'DD/MM/YYYY') AS d`))[0].d);
      await h.send('formulario de labor');
      const summary = await h.send('fertilicé el Sur con urea 100 kg/ha');
      expect(h.allText(summary)).toMatch(/Revisemos la labor/);

      const menu = h.allText(await h.send('editar'));
      expect(menu).toMatch(/¿Qué querés cambiar\?/);
      await h.send('fecha');
      const back = await h.send('hoy');

      const direct = h.allText(await h.send('editar el producto'));
      expect(direct).toMatch(/¿Qué producto o implemento usaste\?/);
      const s2 = await h.send('urea granulada');
      expect(h.allText(s2)).toMatch(/urea granulada/);
      expect(h.allText(back)).toMatch(/Revisemos la labor/);

      const done = h.allText(await tapBtn(s2, /Confirmar/));
      expect(done).toContain(`📅 ${today}`);
    });

    it('22. hacienda: un precio sin moneda queda en pesos y el resumen lo muestra', async () => {
      await h.send('formulario de hacienda');
      await h.send('10 novillos en el Sur');
      const summary = h.allText(await h.send('500 mil'));
      expect(summary).toMatch(/Precio por cabeza:\* \$500\.000/);
      expect(summary).toMatch(/Moneda del precio:\* Pesos \(ARS\)/);
      await h.send('cancelar');

      await h.send('formulario de hacienda');
      await h.send('10 novillos en el Sur');
      const usd = h.allText(await h.send('500 dólares'));
      expect(usd).toMatch(/Moneda del precio:\* Dólares \(USD\)/);
      await h.send('cancelar');
    });

    it('14. con «¿qué producto usaste?» abierto, una consulta se responde y el producto no trae la dosis', async () => {
      await h.send('formulario de labor');
      const ask = h.allText(await h.send('fumigué el Norte'));
      expect(ask).toMatch(/¿Qué producto o implemento usaste\?/);
      const q = h.allText(await h.send('qué tengo sembrado?'));
      expect(q).toMatch(/Cultivos activos|campañas activas/i);
      expect(q).toMatch(/¿Qué producto o implemento usaste\?/);
      const summary = h.allText(await h.send('glifosato 2 lt/ha'));
      expect(summary).toMatch(/Producto o implemento:\* glifosato\n/);
      expect(summary).toMatch(/Dosis o cantidad:\* 2 lt\/ha/);
    });

    it('11. siembra sobre un lote con otro cultivo: avisa, y Confirmar reemplaza la campaña', async () => {
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, start_date) VALUES ($1, 'soja', 2025, '2025-11-10')`, [norte]);
      await h.send('formulario de siembra');
      const picked = h.allText(await h.send('Norte'));
      expect(picked).toMatch(/Norte\* ya tiene \*Soja\* activo/);
      const summary = await h.send('maíz');
      expect(h.allText(summary)).toMatch(/se cierra esa campaña/);
      const done = h.allText(await tapBtn(summary, /Confirmar/));
      expect(done).toMatch(/Siembra registrada/);
      const pcs = await h.q(`SELECT crop, end_date IS NOT NULL AS closed FROM plot_crops WHERE plot_id = $1 ORDER BY id`, [norte]);
      expect(pcs).toEqual([{ crop: 'soja', closed: true }, { crop: 'maíz', closed: false }]);
    });

    it('4. cosecha por hectárea en un campo sin fila de dueño: el total se calcula', async () => {
      await h.send('formulario de cosecha');
      const askHa = await h.send('Bajo, 40 qq/ha');
      const summary = await tapBtn(askHa, /Omitir/); // lote entero
      const done = h.allText(await tapBtn(summary, /Confirmar/));
      expect(done).toMatch(/Cosecha registrada/);
      const pc = await h.q(`SELECT yield_kg::float AS yield_kg FROM plot_crops WHERE plot_id = $1 AND crop = 'soja'`, [bajo]);
      expect(pc[0].yield_kg).toBe(4000 * 50);
    });
  });

  describe('formulario que no se puede completar: no se abre y dice qué falta (oct 2026)', () => {
    let h: PipelineHarness;
    beforeAll(async () => {
      h = await createPipelineHarness('form-empty', { channel: 'whatsapp' });
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Rehue') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Bajo', 50)`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('13. cosecha sin cultivos activos: avisa y ofrece cargar la siembra', async () => {
      const r = await h.send('formulario de cosecha');
      expect(h.allText(r)).toMatch(/No tenés ningún lote con cultivo activo/);
      expect(h.allText(r)).not.toMatch(/¿Qué lote cosechaste\?/);
      expect(h.allButtons(r).map(b => b.id)).toEqual(['form_open_sow']);
      const sessions = await h.q(`SELECT 1 FROM form_sessions WHERE user_id = $1`, [h.userId]);
      expect(sessions).toHaveLength(0);
      // El botón abre el formulario de siembra.
      expect(h.allText(await h.tap('form_open_sow'))).toMatch(/Vamos con la siembra/);
      await h.send('cancelar');
    });

    it('13b. hacienda sin lotes ni corrales: explica que falta un lote', async () => {
      await h.q(`DELETE FROM plots WHERE field_id IN (SELECT id FROM fields WHERE user_id = $1)`, [h.userId]);
      const r = h.allText(await h.send('formulario de hacienda'));
      expect(r).toMatch(/primero necesito un lote/);
      expect(r).toMatch(/agregar lote Norte en campo El Rehue/);
    });
  });

  // Prod 29 sep 2026: "Que lotes tengo sin sembrar" lo agarraba el regex genérico
  // de list_plots ("q(ue)? lotes? tengo") y listaba TODOS los lotes.
  describe('lotes sin sembrar / sembrados (prod, 29 sep 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('unsown-plots');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La barrida') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(
        `INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'navial', 88), ($1, 'Norte', 33), ($1, 'Sur', 44), ($1, 'Chico', 10), ($1, 'Bajo', NULL)`,
        [fid],
      );
      const plot = async (name: string) =>
        ((await h.q(`SELECT id FROM plots WHERE field_id = $1 AND name = $2`, [fid, name]))[0] as { id: number }).id;
      // navial: 40 de 88 ha con soja · Norte: maíz entero · Chico: trigo ya cosechado · Sur: nada
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, sowed_hectares) VALUES ($1, 'soja', 2026, 40)`, [await plot('navial')]);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year) VALUES ($1, 'maíz', 2026)`, [await plot('Norte')]);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, harvested_at) VALUES ($1, 'trigo', 2026, NOW())`, [await plot('Chico')]);
    });
    afterAll(async () => h?.cleanup());

    it('"Que lotes tengo sin sembrar" lista solo lo libre, sin llamar al agente', async () => {
      const before = h.fakeAgent.calls.length;
      const text = h.allText(await h.send('Que lotes tengo sin sembrar'));
      expect(h.fakeAgent.calls.length).toBe(before);
      expect(text).toMatch(/Sur — 44 ha libres/);
      expect(text).toMatch(/navial — sembrado parcialmente \(40 ha de soja\); quedan 48 de 88 ha libres/);
      expect(text).toMatch(/Chico — 10 ha libres · cosechado \(trigo\), campaña abierta/);
      expect(text).toMatch(/Bajo — libre, sin superficie cargada/);
      expect(text).toMatch(/lote Bajo tiene 50 ha/);
      expect(text).not.toMatch(/Norte/);
      expect(text).toMatch(/Libres: 102 ha/);
    });

    it('"qué lotes tengo sembrados" va a cultivos activos, no a la lista de lotes', async () => {
      const text = h.allText(await h.send('qué lotes tengo sembrados'));
      expect(text).toMatch(/Cultivos activos/i);
      expect(text).not.toMatch(/Tus lotes/);
    });

    it('el agente también puede pedir la vista (list_plots unsown:true)', async () => {
      h.fakeAgent.enqueueTool('list_plots', { unsown: true });
      const text = h.allText(await h.send('y cuáles me quedan para meter trigo'));
      expect(text).toMatch(/Lotes sin sembrar/);
      expect(text).not.toMatch(/Norte/);
    });
  });

  describe('plan futuro ≠ registro: red del servidor (AGR-16)', () => {
    let h: PipelineHarness;
    beforeAll(async () => {
      h = await createPipelineHarness('plan-futuro');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'San José') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
    });
    afterAll(async () => h?.cleanup());

    it('"el sábado fumigo el Norte" con log_spraying del agente → recordatorio, ninguna fumigación', async () => {
      h.fakeAgent.enqueueTool('log_spraying', { plot: 'Norte', product: 'glifosato' });
      const reply = h.allText(await h.send('el sábado fumigo el Norte con glifosato'));
      expect(reply).toMatch(/qué hora/i);
      await h.send('cuando sea');
      const sprays = await h.q(`SELECT COUNT(*)::int AS n FROM domain_events WHERE user_id = $1 AND event_type = 'spraying'`, [h.userId]);
      expect((sprays[0] as { n: number }).n).toBe(0);
      const rem = await h.q(`SELECT description FROM task_reminders WHERE user_id = $1`, [h.userId]);
      expect(rem).toHaveLength(1);
    });

    it('la confirmación de borrar una cosecha dice qué arrastra, y apunta a la cosecha aunque haya algo más nuevo', async () => {
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date)
                 SELECT id, 'soja', 2025, 'gruesa', '2025-11-10' FROM plots WHERE name = 'Norte' AND field_id IN (SELECT id FROM fields WHERE user_id = $1)`, [h.userId]);
      h.fakeAgent.enqueueTool('harvest_crop', { crop: 'soja', plot: 'Norte', loads: [{ driver_name: 'Pérez', weight_kg: 30000 }] });
      await h.send('cosechamos soja en el Norte: Pérez 30000');
      h.fakeAgent.enqueueTool('log_tillage', { plot: 'Norte', implement: 'rastra' });
      await h.send('pasé la rastra en el Norte');

      h.fakeAgent.enqueueTool('delete_last_activity', { activity_filter: 'harvest' });
      const text = h.allText(await h.send('borrá la última cosecha'));
      expect(text).toMatch(/Cosecha de soja en Norte/);
      expect(text).toMatch(/1 camión \(30 tn\)/);
      expect(text).toMatch(/único día de cosecha/);
    });
  });

  // Auditoría oct 2026, segunda ronda — tanda "rinde y correcciones". Las de rinde
  // de varios días viven en harvest-yield-days.integration.test.ts.
  describe('rinde y correcciones (AGR-1, AGR-7, AGR-8)', () => {
    let h: PipelineHarness;
    let fid: number;
    const plotId = async (name: string) =>
      ((await h.q(`SELECT id FROM plots WHERE field_id = $1 AND name = $2`, [fid, name]))[0] as { id: number }).id;

    beforeAll(async () => {
      h = await createPipelineHarness('rinde-correcciones');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Media Luna') RETURNING id`, [h.userId]);
      fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [fid, h.userId]);
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100), ($1, 'Sur', 100), ($1, 'Oeste', 100)`, [fid]);
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
    });
    afterAll(async () => h?.cleanup());

    it('AGR-1: "fumigué … fueron 2 lt/ha" registra una fumigación NUEVA y no pisa la anterior', async () => {
      h.fakeAgent.enqueueTool('log_spraying', { plot: 'Norte', product: 'glifosato', quantity: 3, unit: 'lt' });
      await h.send('fumigué el Norte con glifosato, 3 litros');
      h.fakeAgent.enqueueTool('log_spraying', { plot: 'Norte', product: 'atrazina', quantity: 2, unit: 'lt/ha' });
      await h.send('fumigué el Norte con atrazina, fueron 2 lt/ha');

      const rows = await h.q(
        `SELECT product, quantity FROM domain_events WHERE user_id = $1 AND event_type = 'spraying' AND deleted_at IS NULL ORDER BY id`,
        [h.userId],
      ) as Array<{ product: string; quantity: string }>;
      expect(rows).toHaveLength(2);
      expect(rows[0].product).toMatch(/glifosato/i);
      expect(Number(rows[0].quantity)).toBe(3);
    });

    it('AGR-8: siembra parcial en dos días suma las hectáreas de la campaña', async () => {
      const ayer = new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Sur', hectares: 40, event_date: ayer });
      await h.send('ayer sembré 40 ha de soja en el Sur');
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Sur', hectares: 60 });
      const text = h.allText(await h.send('hoy sembré 60 ha de soja en el Sur'));
      expect(text).toMatch(/ya van \*100\* de 100 ha/);
      const pc = await h.q(`SELECT sowed_hectares FROM plot_crops WHERE plot_id = $1 AND end_date IS NULL`, [await plotId('Sur')]);
      expect(Number((pc[0] as { sowed_hectares: string }).sowed_hectares)).toBe(100);
    });

    it('AGR-7: "Sí, registrar" (cosecha sin siembra) guarda siembra + cosecha CON sus camiones', async () => {
      h.fakeAgent.enqueueTool('harvest_crop', {
        crop: 'maíz', plot: 'Oeste',
        loads: [{ driver_name: 'Pérez', weight_kg: 30000 }, { driver_name: 'Gómez', weight_kg: 28000 }],
      });
      const offer = await h.send('cosechamos maíz en el Oeste: Pérez 30000, Gómez 28000');
      const btn = h.allButtons(offer).find(b => b.id.startsWith('sowharv_'));
      expect(btn, 'esperaba el botón sowharv_*').toBeTruthy();
      expect(btn!.id.length).toBeLessThanOrEqual(64);

      await h.tap(btn!.id);
      const loads = await h.q(
        `SELECT hl.driver_name FROM harvest_loads hl JOIN domain_events de ON de.id = hl.domain_event_id
          WHERE de.user_id = $1 AND de.plot_id = $2 ORDER BY hl.id`,
        [h.userId, await plotId('Oeste')],
      ) as Array<{ driver_name: string }>;
      expect(loads.map(l => l.driver_name)).toEqual(['Pérez', 'Gómez']);

      // Doble tap: no vuelve a anexar los camiones.
      await h.tap(btn!.id);
      const again = await h.q(
        `SELECT COUNT(*)::int AS n FROM harvest_loads hl JOIN domain_events de ON de.id = hl.domain_event_id
          WHERE de.user_id = $1 AND de.plot_id = $2`,
        [h.userId, await plotId('Oeste')],
      );
      expect((again[0] as { n: number }).n).toBe(2);
    });
  });

  describe('derivación cuando el bot no entiende (oct 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('unknown-derivacion');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Loma') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Norte')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => h?.cleanup());

    it('agente vacío (0 tools, 0 texto) → "no entendí" CON botones: menú, soporte y carga guiada', async () => {
      h.fakeAgent.enqueue([], null);
      const items = await h.send('asdfgh qwerty zxcv');
      expect(h.allText(items)).toMatch(/No entendí del todo/);
      const ids = h.allButtons(items).map(b => b.id);
      expect(ids).toEqual(['cmd_formulario', 'back_menu', 'cmd_soporte']);
    });

    it('si el texto huele a gasto, el botón de carga guiada es el flow de gasto', async () => {
      h.fakeAgent.enqueue([], null);
      const items = await h.send('la camioneta gastó un montón hoy no sé');
      const ids = h.allButtons(items).map(b => b.id);
      expect(ids).toContain('flow_new_expense');
      expect(ids).toContain('cmd_soporte');
    });

    it('"quiero hablar con una persona" → soporte sin IA, anotado en parser_errors, con botones', async () => {
      const calls = h.fakeAgent.calls.length;
      const items = await h.send('quiero hablar con una persona');
      expect(h.fakeAgent.calls.length).toBe(calls); // sin agente
      const text = h.allText(items);
      expect(text).toMatch(/Soporte: soporte@test\.local/);
      expect(text).not.toMatch(/no te estoy entendiendo/i);
      expect(h.allButtons(items).map(b => b.id)).toEqual(['cmd_formulario', 'menu_ayuda', 'back_menu']);
      const rows = await h.q(`SELECT error_reason, message FROM parser_errors WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [h.userId]);
      expect(rows[0]?.error_reason).toBe('support_request');
      expect(rows[0]?.message).toBe('quiero hablar con una persona');
    });

    it('"no me entendés nada" → se reconoce la frustración y queda marcada user_frustrated', async () => {
      const calls = h.fakeAgent.calls.length;
      const items = await h.send('no me entendés nada!!');
      expect(h.fakeAgent.calls.length).toBe(calls);
      expect(h.allText(items)).toMatch(/no te estoy entendiendo bien/i);
      expect(h.allText(items)).toMatch(/Soporte: soporte@test\.local/);
      const rows = await h.q(`SELECT error_reason FROM parser_errors WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [h.userId]);
      expect(rows[0]?.error_reason).toBe('user_frustrated');
    });

    it('el tap [Soporte] de la botonera llega al mismo comando', async () => {
      const items = await h.tap('cmd_soporte');
      expect(h.allText(items)).toMatch(/Soporte: soporte@test\.local/);
    });

    it('pedir soporte en medio de un pending responde Y re-pregunta (el pending no se pierde)', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { plot: 'Norte', field: 'La Loma' }); // sin crop
      expect(h.allText(await h.send('sembré en el lote Norte'))).toMatch(/qué cultivo/i);
      const calls = h.fakeAgent.calls.length;
      const items = await h.send('soporte');
      expect(h.fakeAgent.calls.length).toBe(calls);
      const text = h.allText(items);
      expect(text).toMatch(/Soporte: soporte@test\.local/);
      expect(text).toMatch(/cultivo/i); // re-pregunta
      // y la respuesta siguiente sigue completando la siembra
      expect(h.allText(await h.send('soja'))).toMatch(/soja/i);
      const crops = await h.q(`SELECT pc.crop FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1`, [h.userId]);
      expect(crops.length).toBe(1);
    });

    it('IA caída → el copy honesto viene con botones (los flows andan sin IA)', async () => {
      h.fakeAgent.enqueueError('fake anthropic 529 overloaded');
      const items = await h.send('gasté 50 mil en gasoil');
      expect(h.allText(items)).toMatch(/problema técnico/i);
      const ids = h.allButtons(items).map(b => b.id);
      expect(ids).toEqual(['flow_new_expense', 'back_menu', 'cmd_soporte']);
    });

    it('lock conversacional agotado → además del texto, botones de derivación', async () => {
      for (let i = 0; i < 5; i++) h.fakeAgent.enqueue([], '¿Qué querés registrar?');
      let items: Awaited<ReturnType<typeof h.send>> = [];
      for (let i = 0; i < 5; i++) items = await h.send('mmm');
      expect(h.allText(items)).toContain('menú');
      expect(h.allButtons(items).map(b => b.id)).toContain('cmd_soporte');
      expect(conversationLockStore.has(h.phone)).toBe(false);
    });
  });

  describe('siembra y cosecha: la pregunta ofrece el Flow precargado (nov 2026)', () => {
    let h: PipelineHarness;
    let norte: number;
    const KEYS = ['WHATSAPP_FORM_PROVIDER', 'WHATSAPP_FLOW_ID_SOW', 'WHATSAPP_FLOW_ID_HARVEST'];
    type Flow = { body: string; fallbackText?: string; flow: { data: Record<string, unknown> } };
    const flows = (items: unknown[]) => (items as Array<{ interactive?: Flow & { type: string } }>)
      .filter(i => i.interactive?.type === 'flow').map(i => i.interactive!);

    beforeAll(async () => {
      h = await createPipelineHarness('flow-offer', { channel: 'whatsapp' });
      await setSetting('WHATSAPP_FORM_PROVIDER', 'meta_flow');
      await setSetting('WHATSAPP_FLOW_ID_SOW', 'flow_sow_test');
      await setSetting('WHATSAPP_FLOW_ID_HARVEST', 'flow_harvest_test');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'los talas') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [fid]);
      norte = (p[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 80)`, [fid]);
    });
    afterAll(async () => {
      for (const k of KEYS) await setSetting(k, k === 'WHATSAPP_FORM_PROVIDER' ? 'conversation' : '');
      await h?.cleanup();
    });
    beforeEach(async () => { await h.send('cancelar'); });

    it('falta el lote: un solo mensaje, con el cultivo precargado y el lote vacío', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja' });
      const items = await h.send('sembré soja');
      const [flow] = flows(items);
      expect(flow, h.allText(items)).toBeTruthy();
      expect(flow.body).toMatch(/Completá el formulario/);
      expect(flow.body).not.toMatch(/¿En qué lote/);
      expect(items).toHaveLength(1);
      expect(flow.fallbackText).toMatch(/¿En qué lote?/);
      expect(flow.flow.data.crop_init).toBe('soja');
      expect(flow.flow.data.plot_id_init).toBe('');
      expect((items as Array<{ type: string; text?: string }>).some(i => i.type === 'text' && /¿En qué lote/.test(i.text ?? ''))).toBe(false);
    });

    it('cosecha sin lote: rinde precargado; con camiones no se ofrece (se perderían)', async () => {
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'soja', 2026, 'gruesa', CURRENT_DATE - 100)`, [norte]);
      h.fakeAgent.enqueueTool('harvest_crop', { yield_kg_per_ha: 4200 });
      const [flow] = flows(await h.send('coseché, rindió 42 qq/ha'));
      expect(flow?.flow.data.yield_kg_per_ha_init).toBe('4200');

      await h.send('cancelar');
      h.fakeAgent.enqueueTool('harvest_crop', { loads: [{ driver_name: 'Pedro', weight_kg: 30000 }] });
      expect(flows(await h.send('coseché, cargas: Pedro 30000'))).toHaveLength(0);
    });

    it('lote nombrado con otro cultivo activo: solo los botones de reemplazo', async () => {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'maíz', plot: 'Norte' });
      const items = await h.send('sembré maíz en Norte');
      expect(h.allButtons(items).some(b => b.id.startsWith('sow_replace_'))).toBe(true);
      expect(flows(items)).toHaveLength(0);
    });
  });

  describe('cambio de tema con la tarjeta "¿Confirmo?" abierta y el guardado falla (nov 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('pivot-falla');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Ceibo') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Uno')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => { await h?.cleanup(); });

    it('ya no se intenta guardar al cambiar de tema: no dice "Guardé" y la tarjeta sigue pendiente', async () => {
      const { FinancialHandler } = await import('../../../domain/financial/financial.handler.js');
      h.fakeAgent.enqueueTool('log_expense', { amount: 5000, category: 'Otros', description: 'varios' });
      await h.send('gasté 5000 en varios');
      const { pendingStore } = await import('../../../services/message-pipeline.js');
      expect(pendingStore.get(h.phone)).toBeTruthy();
      const spy = vi.spyOn(FinancialHandler.prototype, 'handleConfirm');
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 20, field: 'El Ceibo' });
      const text = h.allText(await h.send('llovieron 20 mm en El Ceibo'));
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
      expect(text).not.toContain('Guardé el gasto');
      expect(text).toMatch(/20 ?mm/);
      expect(pendingStore.get(h.phone)).toBeTruthy();
      expect(await h.q(`SELECT 1 FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId])).toHaveLength(0);
    });
  });

  describe('compuesto con gastos sin categoría clara (nov 2026)', () => {
    let h: PipelineHarness;

    beforeAll(async () => {
      h = await createPipelineHarness('compound-categoria');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Álamo') RETURNING id`, [h.userId]);
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Uno')`, [(f[0] as { id: number }).id]);
    });
    afterAll(async () => { await h?.cleanup(); });

    it('los dos se guardan (en Otros, avisando) en vez de perderse detrás de un solo selector', async () => {
      h.fakeAgent.enqueue([
        { toolName: 'log_expense', toolInput: { amount: 1000, description: 'cosa uno' } },
        { toolName: 'log_expense', toolInput: { amount: 2000, description: 'cosa dos' } },
      ]);
      // Dic 2026: varios gastos en un mensaje se muestran juntos antes de guardar
      // (money-batch.ts); la categoría que falta se ve en la tarjeta.
      const card = await h.send('gasté 1000 en cosa uno y 2000 en cosa dos');
      expect(h.allText(card)).toMatch(/¿Confirmo estos 2 registros\?[\s\S]*sin categoría[\s\S]*Todavía no guardé nada/);
      expect(await h.q(`SELECT 1 FROM expenses WHERE user_id = $1`, [h.userId])).toHaveLength(0);
      const text = h.allText(await h.tap(h.allButtons(card).find(b => b.title === 'Confirmar todo')!.id));
      const rows = await h.q(`SELECT amount::float AS amount, category FROM expenses WHERE user_id = $1 ORDER BY amount`, [h.userId]);
      expect(rows, text).toEqual([{ amount: 1000, category: 'Otros' }, { amount: 2000, category: 'Otros' }]);
      expect(text).toContain('lo guardé en *Otros*');
    });
  });

  describe('hallazgos de marketing antes de pautar (26 nov 2026)', () => {
    let h: PipelineHarness;
    beforeAll(async () => {
      h = await createPipelineHarness('marketing-nov');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      const p = await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, '1', 50) RETURNING id`, [fid]);
      await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'trigo', 2026, 'fina', '2026-06-10')`, [(p[0] as { id: number }).id]);
    });
    afterAll(async () => { await h?.cleanup(); });

    it('alta de lote con la superficie en la misma frase', async () => {
      const text = h.allText(await h.send('Agregar lote 2 de 100 hectáreas al campo La Esperanza'));
      const rows = await h.q(
        `SELECT p.name, p.area_hectares::float AS ha FROM plots p JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 AND p.name = '2'`, [h.userId]);
      expect(rows, text).toEqual([{ name: '2', ha: 100 }]);
    });

    it('si el agente falla, un registro que nombra un lote NO se contesta con la ficha del lote', async () => {
      h.fakeAgent.enqueueError();
      const text = h.allText(await h.send('Coseché el trigo del lote 1, rindió 40 qq/ha'));
      expect(text).not.toMatch(/Cultivo activo|Actividades|Superficie/i);
      expect(text).toMatch(/no quedó registrado/i);
      const ev = await h.q(`SELECT id FROM domain_events WHERE user_id = $1 AND event_type = 'harvest'`, [h.userId]);
      expect(ev).toEqual([]);
    });

    it('con el agente caído, "lote 1" pelado sigue mostrando la ficha', async () => {
      h.fakeAgent.enqueueError();
      const text = h.allText(await h.send('lote 1'));
      expect(text).toMatch(/trigo/i);
    });
  });

  describe('gasto: solo el Flow, y sin duplicados (nov 2026)', () => {
    let h: PipelineHarness;
    let norte: number;
    type Flow = { type: string; body: string; flow: { flowToken: string } };
    const flows = (items: unknown[]) => (items as Array<{ interactive?: Flow }>).filter(i => i.interactive?.type === 'flow').map(i => i.interactive!);
    const payload = () => ({ amount: '100000', currency: 'ARS', category: '__other__', category_other: 'Agroquímicos', location: `p:${norte}`, event_date: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }) });
    const expenses = () => h.q(`SELECT id FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
    const flowState = async () => (await h.q(`SELECT flow_state FROM conversation_state WHERE user_id = $1`, [h.userId]))[0]?.flow_state ?? 'idle';
    const ask = async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 100000, category: 'Agroquímicos' });
      return h.send('gasté 100 mil en agroquímicos');
    };

    beforeAll(async () => {
      h = await createPipelineHarness('flow-gasto', { channel: 'whatsapp' });
      await setSetting('WHATSAPP_FORM_PROVIDER', 'meta_flow');
      await setSetting('WHATSAPP_FLOW_ID_EXPENSE', 'flow_expense_test');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'los tilos') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      norte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [fid]))[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 80)`, [fid]);
    });
    afterAll(async () => {
      await setSetting('WHATSAPP_FORM_PROVIDER', 'conversation');
      await setSetting('WHATSAPP_FLOW_ID_EXPENSE', '');
      await setSetting('WHATSAPP_FLOW_ON_MISSING', 'true');
      await h?.cleanup();
    });
    beforeEach(async () => {
      await h.send('cancelar');
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    });

    it('un solo mensaje; enviar el formulario cierra la pregunta y guarda UNA vez', async () => {
      const items = await ask();
      expect(items).toHaveLength(1);
      const [flow] = flows(items);
      expect(flow.body).toMatch(/Agroquímicos/);
      expect(await flowState()).not.toBe('idle');
      const res = await submitForm(flow.flow.flowToken, payload(), { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(await flowState()).toBe('idle');
      expect(await expenses()).toHaveLength(1);
    });

    it('si ya se resolvió por chat, el formulario viejo pregunta y no guarda solo (ni corrigiendo el monto)', async () => {
      const [flow] = flows(await ask());
      await h.send('Norte');
      await h.send('sí'); // confirma la tarjeta
      expect(await expenses()).toHaveLength(1);
      const res = await submitForm(flow.flow.flowToken, { ...payload(), amount: '120000' }, { flowResponse: true, deliver: 'return' });
      expect(res.ok && res.response?.needsConfirmation, JSON.stringify(res)).toBe(true);
      expect(await expenses()).toHaveLength(1);
    });

    it('flujo vencido por el cron con el gasto completo: NO se guarda solo, queda como borrador; «Guardar sin lote» lo guarda una vez', async () => {
      const { closeExpiredFlow } = await import('../../../services/scheduler.js');
      const { flowDraftStore } = await import('../../../services/message-pipeline.js');
      await ask();
      expect(await expenses()).toHaveLength(0);
      await h.q(`UPDATE conversation_state SET flow_expires_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1`, [h.userId]);
      // Dos pasadas del cron (el arnés usa un teléfono propio: se llama al cierre directo).
      const flow = { userId: h.userId, phone: h.phone, telegramId: null };
      expect((await closeExpiredFlow(flow, Date.now())).expired).toBe(true);
      expect((await closeExpiredFlow(flow, Date.now())).expired).toBe(false);
      expect(await expenses()).toHaveLength(0);
      expect(await flowState()).toBe('idle');
      const draft = flowDraftStore.get(h.phone)!;
      expect(draft).toBeTruthy();
      const saved = await h.tap(`flowdraft_save_${draft.id}`);
      expect(h.allText(saved)).toMatch(/registrado/i);
      expect(await expenses()).toHaveLength(1);
      expect(h.allText(await h.tap(`flowdraft_save_${draft.id}`))).toMatch(/Ese borrador ya no está/);
      expect(await expenses()).toHaveLength(1);
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    });

    it('si la pregunta se canceló sin guardar nada, el formulario que llega tarde sí guarda', async () => {
      const [flow] = flows(await ask());
      await h.send('cancelar');
      const res = await submitForm(flow.flow.flowToken, payload(), { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(await expenses()).toHaveLength(1);
    });

    it('venta sin monto: sale el formulario solo, con las toneladas cargadas', async () => {
      await setSetting('WHATSAPP_FLOW_ID_INCOME', 'flow_income_test');
      h.fakeAgent.enqueueTool('log_income', { category: 'Soja', quantity: 20, unit: 'tn', description: 'venta soja' });
      const items = await h.send('vendí 20 tn de soja');
      expect(items, h.allText(items)).toHaveLength(1);
      const [flow] = flows(items) as unknown as Array<{ body: string; flow: { flowToken: string; data: Record<string, unknown> } }>;
      expect(flow.body).toMatch(/Soja — 20 tn/);
      expect(flow.flow.data.quantity_tn_init).toBe('20');
      const res = await submitForm(flow.flow.flowToken, { ...payload(), amount: '40000000', category: 'Soja', category_other: '', quantity_tn: '20' }, { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(await h.q(`SELECT id FROM incomes WHERE user_id = $1`, [h.userId])).toHaveLength(1);
      await setSetting('WHATSAPP_FLOW_ID_INCOME', '');
    });

    it('lo que el formulario no muestra (cantidad y producto) se ve en el resumen y se guarda', async () => {
      h.fakeAgent.enqueueTool('log_expense', { category: 'Combustible', quantity: 200, unit: 'lt', product: 'gasoil' });
      const items = await h.send('compré 200 lt de gasoil');
      const [flow] = flows(items);
      expect(flow, h.allText(items)).toBeTruthy();
      expect(flow.body).toMatch(/200 (lt|l)\b.*gasoil/i);
      const res = await submitForm(flow.flow.flowToken, { ...payload(), category: 'Combustible', category_other: '' }, { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      const rows = await h.q(`SELECT quantity, product FROM expenses WHERE user_id = $1`, [h.userId]);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].quantity)).toBe(200);
      expect(String(rows[0].product)).toMatch(/gasoil/i);
    });

    it('WHATSAPP_FLOW_ON_MISSING=false: solo la pregunta de chat', async () => {
      await setSetting('WHATSAPP_FLOW_ON_MISSING', 'false');
      const items = await ask();
      expect(flows(items)).toHaveLength(0);
      expect(h.allText(items)).toMatch(/lote/i);
    });
  });

  describe('respuesta a ¿en qué lote? en una cola de altas (nov 2026)', () => {
    let h: PipelineHarness;
    const groups = async () => (await h.q(`SELECT category::text AS c, count::int AS n FROM livestock_groups WHERE user_id = $1 AND count > 0 ORDER BY category::text`, [h.userId])).map(r => `${r.c}:${r.n}`);
    const buy = async () => {
      h.fakeAgent.enqueue([
        { toolName: 'add_livestock', toolInput: { category: 'vaca', count: 7 } },
        { toolName: 'add_livestock', toolInput: { category: 'ternero', count: 7 } },
      ]);
      await h.send('compre 7 vacas y 7 terneros');
    };
    beforeAll(async () => {
      h = await createPipelineHarness('plot-answer');
      const mk = async (field: string, plots: string[]) => {
        const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [h.userId, field]);
        for (const p of plots) await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, $2, 50)`, [(f[0] as { id: number }).id, p]);
      };
      await mk('la barrida', ['Norte', 'Sur']);
      await mk('tres bonetes', ['5g']);
    });
    afterAll(async () => h?.cleanup());
    beforeEach(async () => {
      await h.send('cancelar');
      await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
    });

    it('un campo de un solo lote vale como respuesta: no se pierde ninguna alta', async () => {
      await buy();
      await h.send('tres bonetes');
      expect(await groups()).toEqual(['vaca:7']);
      await h.send('350 mil'); // precio de las vacas
      await h.send('5g');
      expect(await groups()).toEqual(['ternero:7', 'vaca:7']);
    });

    it('un campo de varios lotes pregunta cuál, sin soltar el alta', async () => {
      await buy();
      expect(h.allText(await h.send('la barrida'))).toMatch(/Qué lote de \*la barrida\*/i);
      await h.send('Sur');
      expect(await groups()).toEqual(['vaca:7']);
    });

    it('un campo no se acepta como cultivo', async () => {
      h.fakeAgent.enqueueTool('sow_crop', {});
      await h.send('sembré');
      expect(h.allText(await h.send('tres bonetes'))).toMatch(/es uno de tus campos o lotes/);
      const rows = await h.q(`SELECT pc.id FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1`, [h.userId]);
      expect(rows).toHaveLength(0);
    });

    it('un lote que no existe re-pregunta por el MISMO alta, sin pasar al siguiente', async () => {
      await buy();
      const text = h.allText(await h.send('en el fondo'));
      expect(text).toMatch(/No encontré el lote/);
      expect(text).not.toMatch(/7 ternero/);
      await h.send('5g');
      expect(await groups()).toEqual(['vaca:7']);
    });
  });

  describe('varias altas sin lote → un solo formulario (nov 2026)', () => {
    let h: PipelineHarness;
    let norte: number;
    const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    type Flow = { type: string; body: string; flow: { flowToken: string; data: Record<string, unknown> } };
    const flowOf = (items: unknown[]) => (items as Array<{ interactive?: Flow }>).find(i => i.interactive?.type === 'flow')?.interactive;
    const groups = async () => (await h.q(`SELECT category::text AS c, count::int AS n FROM livestock_groups WHERE user_id = $1 AND count > 0 ORDER BY category::text`, [h.userId])).map(r => `${r.c}:${r.n}`);
    const expenses = () => h.q(`SELECT id FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
    const buy = async () => {
      h.fakeAgent.enqueue([
        { toolName: 'add_livestock', toolInput: { category: 'vaca', count: 3 } },
        { toolName: 'add_livestock', toolInput: { category: 'ternero', count: 5 } },
      ]);
      return h.send('compre 3 vacas y 5 terneros');
    };
    const answer = (extra: Record<string, unknown> = {}) => ({ origin: 'compra', location: `p:${norte}`, event_date: today(), currency: 'ARS',
      category: 'vaca', count: '3', price_mode: 'head', animals_add_1: ['si'], animals_1_category: 'ternero', animals_1_count: '5', animals_1_price_mode: 'head', ...extra });
    beforeAll(async () => {
      h = await createPipelineHarness('flow-hacienda', { channel: 'whatsapp' });
      await setSetting('WHATSAPP_FORM_PROVIDER', 'meta_flow');
      await setSetting('WHATSAPP_FLOW_ID_LIVESTOCK', 'flow_liv_test');
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'los sauces') RETURNING id`, [h.userId]);
      const fid = (f[0] as { id: number }).id;
      norte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [fid]))[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Sur', 80)`, [fid]);
    });
    afterAll(async () => {
      await setSetting('WHATSAPP_FORM_PROVIDER', 'conversation');
      await setSetting('WHATSAPP_FLOW_ID_LIVESTOCK', '');
      await h?.cleanup();
    });
    beforeEach(async () => {
      await h.send('cancelar');
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
    });

    it('un mensaje con el formulario precargado y nada guardado todavía', async () => {
      const items = await buy();
      expect(items, h.allText(items)).toHaveLength(1);
      const flow = flowOf(items)!;
      expect(flow.body).toMatch(/3 vacas \+ 5 terneros/);
      expect(flow.flow.data.animals_1_category_init).toBe('ternero');
      expect(flow.flow.data.show_animals_1).toBe(true);
      expect(await groups()).toEqual([]);
    });

    it('enviar guarda las dos categorías UNA vez, con gasto solo donde hay precio', async () => {
      const flow = flowOf(await buy())!;
      const payload = answer({ unit_price: '900000' });
      const res = await submitForm(flow.flow.flowToken, payload, { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(await groups()).toEqual(['ternero:5', 'vaca:3']);
      expect(await expenses()).toHaveLength(1);
      const again = await submitForm(flow.flow.flowToken, payload, { flowResponse: true, deliver: 'return' });
      expect(again).toMatchObject({ ok: false, status: 409 });
      expect(await groups()).toEqual(['ternero:5', 'vaca:3']);
      // La compra sin precio queda preguntando; contestar anota el gasto.
      await h.send('500 mil');
      expect(await expenses()).toHaveLength(2);
    });

    it('una sola categoría: el formulario dice «20 vacas» y al enviarlo sale el alta con los botones del chat', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 20, is_purchase: true });
      const flow = flowOf(await h.send('compré 20 vacas'))!;
      expect(flow.body).toMatch(/20 vacas/);
      const res = await submitForm(flow.flow.flowToken,
        { origin: 'compra', location: `p:${norte}`, event_date: today(), currency: 'ARS', category: 'vaca', count: '20', price_mode: 'head' },
        { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      const out = res.ok ? res.response?.interactive : undefined;
      expect(out?.body).toMatch(/Hacienda registrada[\s\S]*¿A cuánto fue la compra de 20 vacas\?/);
      expect(out && 'buttons' in out ? out.buttons.map(b => b.title) : []).toEqual(['Sin precio', '📊 Ver stock', '↩️ Deshacer']);
      expect(await expenses()).toHaveLength(0);
    });

    it('compra de dos categorías: UN resumen, y el precio que falta se pregunta en la unidad elegida (kilo vivo)', async () => {
      const flow = flowOf(await buy())!;
      const res = await submitForm(flow.flow.flowToken,
        answer({ unit_price: '900000', animals_1_price_mode: 'kg' }), { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      const body = (res.ok && res.response?.interactive?.body) || '';
      // Un solo resumen de la compra, con plurales y el importe de cada categoría.
      expect(body).toMatch(/Compra de hacienda registrada[\s\S]*• 3 vacas — \$2\.700\.000 \(\$900\.000 por cabeza\)[\s\S]*• 5 terneros — precio pendiente[\s\S]*\*Total:\* 8 animales/);
      expect(body).toMatch(/falta el precio de 5 terneros/);
      expect(body.match(/Hacienda registrada/g) ?? []).toHaveLength(0);
      // La pregunta respeta la unidad del formulario; los botones son los del alta.
      expect(body).toMatch(/kilo vivo\* en la compra de 5 terneros/);
      expect(res.ok && res.response?.interactive && 'buttons' in res.response.interactive
        ? res.response.interactive.buttons.map(b => b.title) : []).toEqual(['Sin precio', '📊 Ver stock']);
      // "4000" a secas es por kilo: pide los kilos, no lo guarda como precio por cabeza.
      expect(h.allText(await h.send('4000'))).toMatch(/Cuántos kilos pesaron en total/);
      expect(await expenses()).toHaveLength(1);
      await h.send('900 kg');
      const all = (await h.q(`SELECT amount::float AS a FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY amount`, [h.userId])).map(r => r.a);
      expect(all).toEqual([2700000, 3600000]); // 4000 × 900 kg
    });

    it('si una fila ya se contestó por chat, el formulario no la repite y guarda el resto', async () => {
      const flow = flowOf(await buy())!;
      await h.send('Norte');
      expect(await groups()).toEqual(['vaca:3']);
      const res = await submitForm(flow.flow.flowToken, answer(), { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(res.ok && res.response?.interactive?.body).toMatch(/ya cargaste un ingreso de 3 vaca/);
      expect(await groups()).toEqual(['ternero:5', 'vaca:3']);
    });

    it('una sola categoría: enviar el formulario cierra la pregunta del chat (prod 26 nov)', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 20 });
      const flow = flowOf(await h.send('compra 20 vacas'))!;
      const res = await submitForm(flow.flow.flowToken,
        { origin: 'compra', location: `p:${norte}`, event_date: today(), currency: 'ARS', category: 'vaca', count: '20', price_mode: 'head', unit_price: '900000' },
        { flowResponse: true, deliver: 'return' });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      h.fakeAgent.enqueueTool('list_livestock', { category: 'vaca' });
      expect(h.allText(await h.send('cuantas vacas tengo'))).not.toMatch(/En qué lote/);
      await h.send('Norte');
      expect(await groups()).toEqual(['vaca:20']);
    });

    it('una fila inválida no guarda ninguna', async () => {
      const flow = flowOf(await buy())!;
      const res = await submitForm(flow.flow.flowToken, answer({ animals_1_count: '' }), { flowResponse: true, deliver: 'return' });
      expect(res).toMatchObject({ ok: false, status: 422 });
      expect(await groups()).toEqual([]);
    });
  });


  describe('notas de Juan sobre las conversaciones (nov 2026)', () => {
    let h: PipelineHarness;
    let fieldId: number;
    const interactiveOf = (items: unknown[]) => (items as Array<{ type: string; interactive?: { body: string } }>).filter(i => i.type === 'interactive');
    beforeAll(async () => {
      h = await createPipelineHarness('notas-juan');
      fieldId = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'La Esperanza') RETURNING id`, [h.userId]))[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100), ($1, 'Sur', 80)`, [fieldId]);
    });
    afterAll(async () => { await h?.cleanup(); });
    beforeEach(async () => { await h.send('cancelar'); });

    it('una pregunta = un mensaje: el texto se funde con la botonera que lo sigue', async () => {
      const { foldIntoInteractiveBody, mergePromptItems } = await import('../../../services/message-pipeline.js');
      // La muletilla que repite la pregunta se descarta.
      expect(foldIntoInteractiveBody('💸 *Repuestos* — $30.000\n\n¿En qué lote lo registramos?', '¿En qué lote?')).toBe('💸 *Repuestos* — $30.000\n\n¿En qué lote lo registramos?');
      expect(foldIntoInteractiveBody('Nombre: *X*\n\n¿Confirmamos?', '¿Creamos el campo?')).toBe('Nombre: *X*\n\n¿Confirmamos?');
      // Un cuerpo con contenido propio se conserva debajo.
      expect(foldIntoInteractiveBody('✅ Gasto registrado', '¿Y ahora?')).toBe('✅ Gasto registrado\n\n¿Y ahora?');
      // No entra en el tope del canal → quedan dos mensajes.
      expect(foldIntoInteractiveBody('x'.repeat(1200), '¿Y ahora?')).toBeNull();
      // Tres burbujas (stock): la botonera ya trae los dos textos.
      const merged = mergePromptItems([
        { type: 'text', text: 'A registrada' },
        { type: 'text', text: '¿Descontar 200 lt?' },
        { type: 'interactive', interactive: { type: 'buttons', body: 'A registrada\n\n¿Descontar 200 lt?', buttons: [{ id: 'x', title: 'Sí' }] } },
      ] as never);
      expect(merged).toHaveLength(1);
    });

    it('gasto en un campo con varios lotes: la pregunta del lote es UNA burbuja', async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 30000, category: 'Repuestos', description: 'repuestos', field: 'La Esperanza' });
      const items = await h.send('gasté 30 mil en repuestos en La Esperanza');
      expect(items, h.allText(items)).toHaveLength(1);
      expect(interactiveOf(items)).toHaveLength(1);
      expect(h.allText(items)).toMatch(/30\.000/);
      expect(h.allText(items).match(/¿En qué lote/g) ?? []).toHaveLength(1);
    });

    it('«Crear lote» pregunta el nombre y la respuesta crea el lote con su superficie', async () => {
      const ask = await h.tap('cmd_agregar_lote');
      expect(h.allText(ask)).toMatch(/¿Cómo se llama el lote\?/);
      const done = await h.send('Loma 60 ha');
      expect(h.allText(done)).toMatch(/Loma/);
      const rows = await h.q(`SELECT name, area_hectares::float AS ha FROM plots WHERE field_id = $1 AND name ILIKE 'loma' AND deleted_at IS NULL`, [fieldId]);
      expect(rows).toEqual([{ name: 'Loma', ha: 60 }]);
    });

    it('cancelar dice qué quedó registrado: la compra sin precio sigue guardada', async () => {
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 9, plot: 'Norte', is_purchase: true });
      const bought = await h.send('compré 9 vacas en el Norte');
      expect(h.allText(bought)).toMatch(/A cuánto fue la compra/i);
      const cancelled = h.allText(await h.send('cancelar'));
      expect(cancelled).toMatch(/compra de 9 vaca.*ya está registrada.*sin precio/i);
      expect(await h.q(`SELECT 1 FROM livestock_groups WHERE user_id = $1 AND count = 9`, [h.userId])).toHaveLength(1);
      // Cancelado de verdad: un número suelto ya no se toma como precio (ni llega
      // al modelo: sin pregunta abierta, un número pelado no registra nada).
      await h.send('500000');
      expect(await h.q(`SELECT 1 FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId])).toHaveLength(0);
    });

    it('corrección de monto ambigua: una burbuja «Corregir importe», sin «¿Confirmás?»', async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Combustible', description: 'gasoil', plot: 'Norte' });
      await h.send('gasté 50 lucas de gasoil en el Norte');
      const ask = await h.send('no, eran 80');
      expect(ask, h.allText(ask)).toHaveLength(1);
      expect(h.allText(ask)).toMatch(/Corregir importe/);
      expect(h.allText(ask)).not.toMatch(/¿Confirmás\?/);
      const card = await h.tap('pcorr_amt_80000');
      expect(card, h.allText(card)).toHaveLength(1);
      expect(h.allText(card)).toMatch(/¿Confirmo gasto\?[\s\S]*80\.000/);
      expect(h.allButtons(card).map(b => b.id)).toEqual(['confirm_pending', 'cancel_pending']);
      await h.tap('cancel_pending');
    });

    it('los avisos guardados van antes de la botonera final, no debajo', async () => {
      const { deferMessage } = await import('../../../services/proactive-delivery.js');
      await deferMessage(h.userId as never, 'weekly_summary', 'RESUMEN-SEMANAL-DE-PRUEBA');
      const items = await h.send('hola') as Array<{ type: string; text?: string }>;
      const notice = items.findIndex(i => i.text === 'RESUMEN-SEMANAL-DE-PRUEBA');
      expect(notice, h.allText(items as never)).toBeGreaterThan(0);
      const lastInteractive = items.map(i => i.type).lastIndexOf('interactive');
      if (lastInteractive >= 0) expect(notice).toBeLessThan(lastInteractive);
    });

    it('prueba vencida y «no entendí» dicen lo que pasó, sin mandar a escribir «menú»', async () => {
      const { trialExpiredCopy } = await import('../../../services/access-gate.service.js');
      expect(await trialExpiredCopy()).toMatch(/^⏳ \*Tu prueba terminó\* y por eso \*no guardé\*/);
      const { buildFallbackMessage } = await import('../../../utils/fuzzy-suggest.js');
      expect(buildFallbackMessage('asdf qwer')).not.toMatch(/menú/);
      expect(buildFallbackMessage('asdf qwer')).toMatch(/otras alternativas/);
      const { repeatedTapMessage } = await import('../../../middleware/one-shot-callbacks.js');
      expect(repeatedTapMessage('cmdtok_abc')).toMatch(/ya fue procesada/);
      expect(repeatedTapMessage('undo_del_abc')).not.toMatch(/lluvia/);
      expect(repeatedTapMessage('rainfld_abc_0')).toMatch(/lluvia/);
    });
    it('paso 1: un botón con datos sobrevive a un reinicio y sigue siendo de un solo uso', async () => {
      const { callbackPayloadStore, runWithCallbackOwner } = await import('../../../middleware/callback-payload-store.js');
      const { flushCallbackState } = await import('../../../middleware/callback-persistence.js');
      const { consumeOnce, restoreConsumed } = await import('../../../middleware/one-shot-callbacks.js');
      const token = runWithCallbackOwner(h.userId, () => callbackPayloadStore.set('{"dato":"del formulario"}'));
      expect(consumeOnce(h.userId, `cmdtok_${token}`)).toBe(true);
      await flushCallbackState();
      // "Reinicio": la memoria del proceso se pierde.
      (callbackPayloadStore as unknown as { map: Map<string, unknown> }).map.clear();
      expect(runWithCallbackOwner(h.userId, () => callbackPayloadStore.get(token))).toBeNull();
      const uses = await callbackPayloadStore.hydrate(h.userId);
      expect(runWithCallbackOwner(h.userId, () => callbackPayloadStore.get(token))).toBe('{"dato":"del formulario"}');
      // El toque consumido también vuelve: no se repite la operación.
      expect(uses.map(u => u.key)).toContain(`cmdtok_${token}`);
      restoreConsumed(h.userId, uses);
      expect(consumeOnce(h.userId, `cmdtok_${token}`)).toBe(false);
      // Y sigue atado a su dueño.
      expect(runWithCallbackOwner(999999999, () => callbackPayloadStore.get(token))).toBeNull();
    });

    it('paso 1: «Ahora no» contesta lo suyo y no toca la tarjeta abierta', async () => {
      const { runWithCallbackOwner } = await import('../../../middleware/callback-payload-store.js');
      const { dismissButton } = await import('../../../middleware/dismiss-button.js');
      h.fakeAgent.enqueueTool('log_expense', { amount: 50000, category: 'Combustible', description: 'gasoil', plot: 'Norte' });
      await h.send('gasté 50 lucas de gasoil en el Norte'); // deja la tarjeta ¿Confirmo?
      const btn = runWithCallbackOwner(h.userId, () => dismissButton('Ahora no', '👌 Listo, sigo sin cargar el costo.'));
      const reply = h.allText(await h.tap(btn.id));
      expect(reply).toMatch(/sigo sin cargar el costo/);
      expect(reply).not.toMatch(/cancelad/i);
      expect(h.allText(await h.tap(btn.id))).toMatch(/ya fue procesada/);
      // La tarjeta del gasto sigue ahí: confirmarla lo guarda.
      await h.tap('confirm_pending');
      expect(await h.q(`SELECT 1 FROM expenses WHERE user_id = $1 AND amount = 50000 AND deleted_at IS NULL`, [h.userId])).toHaveLength(1);
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    });

    it('paso 1: «Cancelar» de una tarjeta dice qué canceló', async () => {
      h.fakeAgent.enqueueTool('log_expense', { amount: 7000, category: 'Combustible', description: 'gasoil', plot: 'Norte' });
      await h.send('gasté 7 mil de gasoil en el Norte');
      expect(h.allText(await h.tap('cancel_pending'))).toMatch(/Gasto cancelado: no se guardó/);
      expect(h.allText(await h.tap('cancel_action'))).toMatch(/No había nada pendiente/);
    });
    it('paso 2: la categoría ESCRITA contesta el selector (no va al agente) y respeta la confirmación', async () => {
      const { callbackPayloadStore, runWithCallbackOwner } = await import('../../../middleware/callback-payload-store.js');
      const { encodePendingExpensePayload } = await import('../../../domain/financial/financial.handler.js');
      const { pendingCategoryStore } = await import('../../../services/message-pipeline.js');
      const token = runWithCallbackOwner(h.userId, () => callbackPayloadStore.set(encodePendingExpensePayload({
        data: { type: 'expense', amount: 120000, currency: 'ARS', description: 'contador', category: '' } as never,
        fieldId, plotId: null,
      })));
      pendingCategoryStore.set(h.phone, { kind: 'exp', token });
      const calls = h.fakeAgent.calls.length;
      const card = await h.send('Honorarios');
      expect(h.fakeAgent.calls.length).toBe(calls); // sin agente
      expect(h.allText(card)).toMatch(/¿Confirmo gasto\?[\s\S]*Honorarios[\s\S]*120\.000/);
      expect(await h.q(`SELECT 1 FROM expenses WHERE user_id = $1 AND amount = 120000`, [h.userId])).toHaveLength(0);
      await h.tap(h.allButtons(card).find(b => b.title === 'Confirmar')!.id);
      const saved = await h.q(`SELECT category FROM expenses WHERE user_id = $1 AND amount = 120000 AND deleted_at IS NULL`, [h.userId]);
      expect(saved.map(r => r.category)).toEqual(['Honorarios']);
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    });

    it('paso 2: con el selector de categoría abierto, otro tema no se toma como categoría', async () => {
      const { callbackPayloadStore, runWithCallbackOwner } = await import('../../../middleware/callback-payload-store.js');
      const { encodePendingExpensePayload } = await import('../../../domain/financial/financial.handler.js');
      const { pendingCategoryStore } = await import('../../../services/message-pipeline.js');
      const token = runWithCallbackOwner(h.userId, () => callbackPayloadStore.set(encodePendingExpensePayload({
        data: { type: 'expense', amount: 9900, currency: 'ARS', description: 'x', category: '' } as never, fieldId, plotId: null,
      })));
      pendingCategoryStore.set(h.phone, { kind: 'exp', token });
      const out = h.allText(await h.send('mis campos'));
      expect(out).toMatch(/La Esperanza/);
      expect(await h.q(`SELECT 1 FROM user_categories WHERE user_id = $1 AND name ILIKE 'mis campos'`, [h.userId])).toHaveLength(0);
      expect(pendingCategoryStore.get(h.phone)).toBeFalsy();
    });
    it('paso 3: con la pregunta de precio abierta, «perdón, eran 20» corrige la cantidad y no guarda un precio de $20', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
      const heads = async () => (await h.q(`SELECT count::int AS n FROM livestock_groups WHERE user_id = $1 AND count > 0`, [h.userId])).map(r => r.n);
      const spent = async () => (await h.q(`SELECT amount::float AS a FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId])).map(r => r.a);
      h.fakeAgent.enqueueTool('add_livestock', { category: 'vaca', count: 9, plot: 'Norte', is_purchase: true });
      await h.send('compré 9 vacas en el Norte');
      const fixed = h.allText(await h.send('perdón, eran 20'));
      expect(fixed).toMatch(/9 → 20/);
      // La pregunta de precio se rearma con la cantidad corregida.
      expect(fixed).toMatch(/compra de 20 vacas/);
      expect(fixed).not.toMatch(/compra de 9 vacas/);
      expect(await heads()).toEqual([20]);
      expect(await spent()).toEqual([]);
      // El precio de OTRA categoría no se le pone a las vacas, y la pregunta sigue abierta.
      h.fakeAgent.enqueueTool('set_livestock_price', { category: 'toro', unit_price_ars: 2000000 });
      await h.send('los toros salieron 2 palos c/u');
      expect(await spent()).toEqual([]);
      // "no, eran 900" sin nombrar el animal, sobre 20 vacas, es plata: no pasa a 900 cabezas.
      const doubt = await h.send('no, eran 900');
      expect(await heads()).toEqual([20]);
      // $900 por vaca es poco creíble: se pregunta antes de registrar la plata.
      expect(h.allText(doubt)).toMatch(/es muy poco/);
      expect(await spent()).toEqual([]);
      await h.tap(h.allButtons(doubt).find(b => b.title === 'Sí, es correcto')!.id);
      expect(await spent()).toEqual([18000]);
    });
    it('borrar una tanda de siembra: la pregunta la nombra y dice con cuánto queda la campaña', async () => {
      await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM plot_crops WHERE plot_id IN (SELECT id FROM plots WHERE field_id = $1)`, [fieldId]);
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Sur', hectares: 30 });
      await h.send('sembré 30 ha de soja en el Sur');
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'soja', plot: 'Sur', hectares: 40 });
      await h.send('sembré otras 40 ha de soja en el Sur');
      h.fakeAgent.enqueueTool('delete_last_activity', {});
      const text = h.allText(await h.send('borrá la última siembra'));
      expect(text).toMatch(/¿Confirmás eliminar esta siembra\?/);
      expect(text).toMatch(/solo esa tanda \(40 ha\)\. La campaña queda con \*30 ha\* sembradas/);
      await h.send('cancelar');
      await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM plot_crops WHERE plot_id IN (SELECT id FROM plots WHERE field_id = $1)`, [fieldId]);
    });

    it('falta el lote de una fumigación: se ofrecen los lotes para tocar, sin perder el producto', async () => {
      await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
      h.fakeAgent.enqueueTool('log_spraying', { product: 'glifosato' });
      const ask = await h.send('fumigué con glifosato');
      expect(interactiveOf(ask)).toHaveLength(1);
      expect(h.allText(ask)).toMatch(/¿En qué lote\?[\s\S]*glifosato/);
      const norte = h.allButtons(ask).find(b => b.title === 'Norte')!;
      expect(norte.id).toMatch(/^flow_plot_/);
      await h.tap(norte.id);
      const ev = await h.q(
        `SELECT d.product, p.name AS plot FROM domain_events d JOIN plots p ON p.id = d.plot_id
          WHERE d.user_id = $1 AND d.event_type = 'spraying'`, [h.userId]);
      expect(ev).toHaveLength(1);
      expect(String(ev[0].plot)).toBe('Norte');
      expect(String(ev[0].product)).toMatch(/glifosato/i);
      await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
    });

    it('«sembré» → «soja» por chat: confirma el cultivo, ofrece los lotes y queda UNA siembra', async () => {
      await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM plot_crops WHERE plot_id IN (SELECT id FROM plots WHERE field_id = $1)`, [fieldId]);
      // Sin lote reciente en el contexto: el usuario no nombró ninguno.
      await h.q(`UPDATE conversation_state SET last_field_id = NULL, last_plot_id = NULL, context_stack = '[]'::jsonb WHERE user_id = $1`, [h.userId]);
      h.fakeAgent.enqueueTool('sow_crop', {});
      expect(h.allText(await h.send('sembré'))).toMatch(/qué cultivo/i);
      const ask = await h.send('soja');
      expect(h.allText(ask)).toMatch(/Anotado: siembra de soja\.[\s\S]*¿En qué lote\?/);
      const sur = h.allButtons(ask).find(b => b.title === 'Sur')!;
      await h.tap(sur.id);
      const rows = await h.q(
        `SELECT pc.crop, p.name AS plot FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id WHERE p.field_id = $1`, [fieldId]);
      expect(rows).toHaveLength(1);
      expect(String(rows[0].plot)).toBe('Sur');
      expect(String(rows[0].crop)).toMatch(/soja/i);
      await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM plot_crops WHERE plot_id IN (SELECT id FROM plots WHERE field_id = $1)`, [fieldId]);
    });

    it('«compré 10 bolsas de urea» + «80 lucas»: pregunta si es el total o por bolsa', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      const amounts = async () => (await h.q(`SELECT amount::float AS a FROM expenses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId])).map(r => r.a);
      try {
        h.fakeAgent.enqueueTool('log_expense', { quantity: 10, unit: 'bolsas', category: 'Fertilizantes', description: 'urea', plot: 'Norte' });
        await h.send('compré 10 bolsas de urea para el Norte');
        const ask = await h.send('80 lucas');
        expect(h.allText(ask)).toMatch(/son el total o por bolsa\?[\s\S]*\$800\.000/);
        expect(await amounts()).toEqual([]);
        const perUnit = h.allButtons(ask).find(b => b.title === 'Es por bolsa')!;
        const total = h.allButtons(ask).find(b => b.title === 'Es el total')!;
        await h.tap(perUnit.id);
        expect(await amounts()).toEqual([800000]);
        // El otro botón ya no contesta nada: la pregunta se cerró.
        expect(h.allText(await h.tap(total.id))).toMatch(/ya estaba contestada/);
        expect(await amounts()).toEqual([800000]);

        // Dicho de entrada, no se pregunta.
        h.fakeAgent.enqueueTool('log_expense', { quantity: 10, unit: 'bolsas', category: 'Fertilizantes', description: 'urea', plot: 'Norte' });
        await h.send('compré 10 bolsas de urea para el Norte');
        await h.send('80 lucas en total');
        expect(await amounts()).toEqual([800000, 80000]);
      } finally {
        await h.q(`UPDATE user_settings SET confirm_before_save = true WHERE user_id = $1`, [h.userId]);
        await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      }
    });

    it('«compré 10 bolsas de urea» leído como stock: carga el stock y pregunta cuánto pagó', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      try {
        h.fakeAgent.enqueueTool('add_stock', { product: 'urea', quantity: 10, unit: 'bolsas', category: 'Fertilizantes' });
        const first = await h.send('compré 10 bolsas de urea');
        expect(h.allText(first)).toMatch(/Stock registrado[\s\S]*Total: \*10 bolsas\*[\s\S]*¿Cuánto pagaste por 10 bolsas de urea\?/i);
        expect(h.allButtons(first).map(b => b.title)).toEqual(['Sin precio']);
        const ask = await h.send('80 lucas');
        expect(h.allText(ask)).toMatch(/son el total o por bolsa\?/);
        const done = await h.tap(h.allButtons(ask).find(b => b.title === 'Es el total')!.id);
        // El gasto queda por $80.000 y NO se vuelve a ofrecer cargar el stock.
        expect(h.allText(done)).toMatch(/80\.000/);
        expect(h.allText(done)).not.toMatch(/al stock/i);
        const stock = await h.q(`SELECT current_quantity::float AS q FROM stock_items WHERE user_id = $1 AND LOWER(name) = 'urea'`, [h.userId]);
        expect(stock.map(r => r.q)).toEqual([10]);
      } finally {
        await h.q(`UPDATE user_settings SET confirm_before_save = true WHERE user_id = $1`, [h.userId]);
        await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      }
    });

    it('compra de insumo con precio: si el gasto falla, tampoco queda el stock (todo o nada)', async () => {
      const stock = async () => (await h.q(`SELECT current_quantity::float AS q FROM stock_items WHERE user_id = $1 AND LOWER(name) = 'atrazina'`, [h.userId])).map(r => r.q);
      // Un precio absurdo hace fallar el gasto en la base (rango de monto).
      h.fakeAgent.enqueueTool('add_stock', { product: 'atrazina', quantity: 10, unit: 'lt', unit_price_ars: 1e15 });
      const failed = h.allText(await h.send('compré 10 lt de atrazina a 1000000000000000 el litro'));
      expect(failed).toMatch(/tampoco cargué el stock/);
      expect(await stock()).toEqual([]);
      // Con un precio normal entran las dos cosas.
      h.fakeAgent.enqueueTool('add_stock', { product: 'atrazina', quantity: 10, unit: 'lt', unit_price_ars: 9000 });
      const ok = h.allText(await h.send('compré 10 lt de atrazina a 9000 el litro'));
      expect(ok).toMatch(/Stock registrado[\s\S]*Gasto registrado: \$90\.000/);
      expect(await stock()).toEqual([10]);
      await h.q(`UPDATE stock_movements SET expense_id = NULL WHERE expense_id IN (SELECT id FROM expenses WHERE user_id = $1)`, [h.userId]);
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
    });

    it('dos ventas en un mensaje: se ven las dos bajas, y el precio se pregunta nombrando qué se vendió, con «Sin precio»', async () => {
      await h.q(`DELETE FROM incomes WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
      for (const [cat, n] of [['ternero', 30], ['vaca', 20]] as const) {
        h.fakeAgent.enqueueTool('add_livestock', { category: cat, count: n, plot: 'Norte' });
        await h.send(`tengo ${n} ${cat}s en el Norte`);
      }
      h.fakeAgent.enqueue([
        { toolName: 'remove_livestock', toolInput: { category: 'ternero', count: 10, plot: 'Norte', is_sale: true } },
        { toolName: 'remove_livestock', toolInput: { category: 'vaca', count: 5, plot: 'Norte', is_sale: true } },
      ]);
      const items = await h.send('vendí 10 terneros y 5 vacas del Norte');
      const text = h.allText(items);
      // Las dos bajas quedaron hechas y se muestran (antes solo salía la pregunta).
      expect(text).toMatch(/Hacienda actualizada[\s\S]*10 terneros[\s\S]*5 vacas/);
      const left = (await h.q(`SELECT category::text AS c, count::int AS n FROM livestock_groups WHERE user_id = $1 ORDER BY 1`, [h.userId])).map(r => `${r.c}:${r.n}`);
      expect(left).toEqual(['ternero:20', 'vaca:15']);
      expect(text).toMatch(/¿A cuánto fue la venta de 10 terneros\?/);
      expect(text).not.toMatch(/Baja de hacienda:/);
      expect(h.allButtons(items).map(b => b.title)).toContain('Sin precio');
      await h.send('cancelar');
      await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
      await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
    });

    it('gasto a medias con el campo nombrado y DOS campos: «Dejar a nivel campo» lo guarda en ese campo', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      const other = ((await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Otro') RETURNING id`, [h.userId]))[0] as { id: number }).id;
      await h.q(`INSERT INTO plots (field_id, name) VALUES ($1, 'Unico')`, [other]);
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      try {
        h.fakeAgent.enqueueTool('log_expense', { amount: 30000, category: 'Otros', description: 'repuestos', field: 'La Esperanza' });
        const ask = await h.send('gasté 30 mil en repuestos en La Esperanza');
        const fieldLevel = h.allButtons(ask).find(b => /nivel campo/i.test(b.title))!;
        await h.tap(fieldLevel.id);
        const rows = await h.q(`SELECT field_id, plot_id FROM expenses WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
        expect(rows).toHaveLength(1);
        expect(Number(rows[0].field_id)).toBe(fieldId);
        expect(rows[0].plot_id).toBeNull();
      } finally {
        await h.q(`UPDATE user_settings SET confirm_before_save = true WHERE user_id = $1`, [h.userId]);
        await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
        await h.q(`DELETE FROM plots WHERE field_id = $1`, [other]);
        await h.q(`DELETE FROM fields WHERE id = $1`, [other]);
      }
    });

    it('la misma lluvia mandada dos veces no se suma sola: se pregunta', async () => {
      await h.q(`DELETE FROM rainfall WHERE user_id = $1`, [h.userId]);
      const total = async () => (await h.q(`SELECT COALESCE(SUM(millimeters), 0)::float AS mm FROM rainfall WHERE user_id = $1`, [h.userId]))[0].mm;
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 30 });
      await h.send('llovieron 30 mm');
      expect(await total()).toBe(30);

      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 30 });
      const again = await h.send('llovieron 30 mm');
      expect(h.allText(again)).toMatch(/misma lluvia o es otra/);
      expect(await total()).toBe(30);
      const same = h.allButtons(again).find(b => b.title === 'Es la misma')!;
      expect(h.allText(await h.tap(same.id))).toMatch(/no la sumé/);
      expect(await total()).toBe(30);

      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 30 });
      const third = await h.send('llovieron 30 mm');
      await h.tap(h.allButtons(third).find(b => b.title === 'Es otra lluvia')!.id);
      expect(await total()).toBe(60);

      // Si el mensaje dice que es otra, no se pregunta.
      h.fakeAgent.enqueueTool('log_rainfall', { quantity: 30 });
      await h.send('a la tarde llovieron 30 mm más');
      expect(await total()).toBe(90);
      await h.q(`DELETE FROM rainfall WHERE user_id = $1`, [h.userId]);
    });

    it('paso 3: varias acciones sin lote → se pregunta el lote de CADA registro, uno por uno', async () => {
      await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      await h.q(`UPDATE user_settings SET confirm_before_save = false WHERE user_id = $1`, [h.userId]);
      type Row = { id: string; title: string };
      const options = (items: unknown[]): Row[] => (items as Array<{ interactive?: { buttons?: Row[]; sections?: Array<{ rows: Row[] }> } }>)
        .flatMap(i => [...(i.interactive?.buttons ?? []), ...(i.interactive?.sections ?? []).flatMap(s => s.rows)]);
      try {
        h.fakeAgent.enqueue([
          { toolName: 'log_expense', toolInput: { amount: 80000, category: 'Combustible', description: 'gasoil', field: 'La Esperanza' } },
          { toolName: 'log_expense', toolInput: { amount: 300000, category: 'Arrendamiento', description: 'arrendamiento', field: 'La Esperanza' } },
        ]);
        const first = await h.send('pagué 80 mil de gasoil y 300 mil de arrendamiento');
        expect(h.allText(first)).toMatch(/\(1 de 2\)[\s\S]*¿A qué lote lo imputo\?/);
        const norte = options(first).find(o => o.title === 'Norte')!;
        const second = await h.tap(norte.id);
        expect(h.allText(second)).toMatch(/\(2 de 2\)/);
        // Un segundo toque en el teclado ya usado no reasigna ni vuelve a preguntar.
        expect(h.allText(await h.tap(norte.id))).toMatch(/ya fue procesada/);
        await h.tap(options(second).find(o => o.title === 'Todo el campo')!.id);
        const rows = await h.q(
          `SELECT e.amount::float AS amount, p.name AS plot FROM expenses e LEFT JOIN plots p ON p.id = e.plot_id
            WHERE e.user_id = $1 AND e.deleted_at IS NULL ORDER BY e.amount`, [h.userId]);
        expect(rows).toHaveLength(2);
        expect(rows.filter(r => r.plot === 'Norte')).toHaveLength(1);
        expect(rows.filter(r => r.plot === null)).toHaveLength(1);
      } finally {
        await h.q(`UPDATE user_settings SET confirm_before_save = true WHERE user_id = $1`, [h.userId]);
        await h.q(`DELETE FROM expenses WHERE user_id = $1`, [h.userId]);
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Personas del campo (dic 2026): dueño / apoderado / productor — lectura por chat.
// "cuántos campos tiene Pérez" listaba TODOS los campos (el regex genérico de
// list_fields no estaba anclado) e ignoraba el nombre.
// ─────────────────────────────────────────────────────────────────────────────
describe.skipIf(!dbAvailable)('personas del campo — lectura por chat', () => {
  let h: PipelineHarness;
  let esperanza = 0;
  let ombu = 0;
  let svc: import('../../../domain/people/people.service.js').PeopleService;

  beforeAll(async () => {
    h = await createPipelineHarness('personas-lectura');
    const { PeopleService } = await import('../../../domain/people/people.service.js');
    svc = new PeopleService();
    const mk = async (name: string, city: string | null) => {
      const r = await h.q(`INSERT INTO fields (user_id, name, city, province) VALUES ($1, $2, $3, $4) RETURNING id`, [h.userId, name, city, city ? 'Buenos Aires' : null]);
      const id = (r[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [id, h.userId]);
      return id;
    };
    esperanza = await mk('La Esperanza', 'Pergamino');
    ombu = await mk('El Ombú', 'Junín');
  });
  afterAll(async () => h?.cleanup());

  it('sin personas cargadas: lo dice y enseña cómo cargarlas (no lista todos los campos)', async () => {
    const before = h.fakeAgent.calls.length;
    const text = h.allText(await h.send('los campos de Pérez'));
    expect(h.fakeAgent.calls.length).toBe(before); // sin IA
    expect(text).toContain('Todavía no cargaste productores agropecuarios');
    expect(text).not.toContain('Pergamino'); // no es el listado de campos
  });

  it('"los campos de Pérez" / "cuántos campos tiene Pérez": solo los de esa persona, con su productor debajo, sin IA y sin datos de contacto', async () => {
    const uid = Number(h.userId);
    await svc.assignToField(uid, esperanza, { person: { firstName: 'Juan', lastName: 'Pérez', taxId: '12345678', phone: '2364 55-5555', email: 'juan@mail.com', notes: 'llamar de tarde' } });
    await svc.assignToField(uid, ombu, { person: { firstName: 'Ana', lastName: 'Gómez' } });
    await svc.assignToField(uid, ombu, { person: { firstName: 'Juan', lastName: 'Pérez' } });

    const before = h.fakeAgent.calls.length;
    for (const msg of ['los campos de Pérez', 'cuántos campos tiene Pérez', 'qué campos tengo de perez']) {
      const text = h.allText(await h.send(msg));
      expect(text, msg).toContain('Juan Pérez');
      expect(text, msg).toContain('La Esperanza');
      expect(text, msg).toContain('El Ombú');
      expect(text, msg).toContain('👤 Productor: Juan Pérez'); // la línea del productor bajo La Esperanza
      expect(text, msg).toContain('Ana Gómez, Juan Pérez'); // El Ombú tiene dos productores
      // el contacto NUNCA sale por el bot (las respuestas vuelven al modelo por el historial)
      for (const secret of ['12345678', '617506', 'juan@mail.com', 'llamar de tarde']) expect(text, msg).not.toContain(secret);
    }
    expect(h.fakeAgent.calls.length).toBe(before);

    const ana = h.allText(await h.send('los campos de Gómez'));
    expect(ana).toContain('Ana Gómez');
    expect(ana).toContain('El Ombú');
    expect(ana).not.toContain('La Esperanza');
  });

  it('un solo rol: "campos donde Pérez es apoderado / del productor Pérez" listan lo mismo; "dueño" también es productor', async () => {
    for (const msg of ['campos donde Pérez es apoderado', 'los campos del productor Pérez']) {
      const t = h.allText(await h.send(msg));
      expect(t, msg).toContain('La Esperanza');
      expect(t, msg).toContain('El Ombú');
    }
    const gomez = h.allText(await h.send('campos donde Gómez es dueño'));
    expect(gomez).toContain('El Ombú');
    expect(gomez).not.toContain('La Esperanza');
  });

  it('"mis campos": el productor aparece debajo de cada campo que lo tiene; sin productor, ninguna línea de relleno', async () => {
    const sin = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Resero') RETURNING id`, [h.userId]);
    const sinId = (sin[0] as { id: number }).id;
    await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [sinId, h.userId]);
    try {
      const before = h.fakeAgent.calls.length;
      const text = h.allText(await h.send('mis campos'));
      expect(h.fakeAgent.calls.length).toBe(before);
      expect(text).toMatch(/\*La Esperanza\*[^\n]*\n {2}👤 Productor: Juan Pérez/);
      expect(text).toMatch(/\*El Ombú\*[^\n]*\n {2}👤 Productor: Ana Gómez, Juan Pérez/);
      // El Resero no tiene productor: ni línea vacía ni "sin productor"
      expect(text).toMatch(/\*El Resero\*[^\n]*(\n\s*)?$/m);
      expect(text).not.toMatch(/El Resero\*[^\n]*\n\s*👤/);
      expect(text).not.toMatch(/sin productor/i);
      expect((text.match(/👤 Productor/g) ?? []).length).toBe(2);
      // y el contacto jamás
      for (const secret of ['12345678', '617506', 'juan@mail.com']) expect(text).not.toContain(secret);
    } finally {
      await h.q(`DELETE FROM field_members WHERE field_id = $1`, [sinId]);
      await h.q(`DELETE FROM fields WHERE id = $1`, [sinId]);
    }
  });

  it('"mis campos" / "cuántos campos tengo" siguen listando todo', async () => {
    for (const msg of ['mis campos', 'cuántos campos tengo']) {
      const text = h.allText(await h.send(msg));
      expect(text, msg).toContain('La Esperanza');
      expect(text, msg).toContain('El Ombú');
    }
  });

  it('un nombre que no es de nadie: se dice, no se lista todo; una localidad o un cultivo se reconocen', async () => {
    const nadie = h.allText(await h.send('los campos de Rodríguez'));
    expect(nadie).toContain('No encontré a nadie con «rodriguez»');
    expect(nadie).not.toContain('La Esperanza');

    const loc = h.allText(await h.send('los campos de Pergamino'));
    expect(loc).toContain('La Esperanza');
    expect(loc).not.toContain('El Ombú');

    const cultivo = h.allText(await h.send('los campos de soja'));
    expect(cultivo).toContain('es un cultivo, no el nombre de nadie');
  });

  it('un error de tipeo ofrece el parecido con un botón que lista sus campos', async () => {
    const items = await h.send('los campos de Peres');
    const text = h.allText(items);
    expect(text).toContain('¿Querías decir');
    const btn = h.allButtons(items).find((b) => b.title === 'Juan Pérez');
    expect(btn).toBeTruthy();
    const after = h.allText(await h.tap(btn!.id));
    expect(after).toContain('La Esperanza');
    expect(after).toContain('El Ombú');
  });

  it('la ficha del campo dice quién es el productor (solo nombre, nunca el contacto)', async () => {
    const text = h.allText(await h.send('info campo El Ombú'));
    expect(text).toContain('Productor: Ana Gómez, Juan Pérez');
    expect(text).not.toContain('12345678');
    const esp = h.allText(await h.send('info campo La Esperanza'));
    expect(esp).toContain('Productor: Juan Pérez');
  });

  it('el agente también puede pedir list_fields(person) cuando el regex no lo toma', async () => {
    h.fakeAgent.enqueueTool('list_fields', { person: 'Gómez' });
    const text = h.allText(await h.send('pasame la lista de lo que maneja Gómez'));
    expect(text).toContain('Ana Gómez');
    expect(text).toContain('El Ombú');
  });

  it('"sacá a Pérez del campo X": el titular no es un miembro → no se echa a nadie y se explica', async () => {
    h.fakeAgent.enqueueTool('remove_field_member', { field: 'La Esperanza', member: 'Pérez' });
    const text = h.allText(await h.send('sacá a Pérez del campo La Esperanza'));
    expect(text).toContain('es un dato del campo, no una cuenta con acceso');
    expect(text).toContain('no hay nadie para quitar');
  });

  it('un miembro real con ese nombre sí se quita como siempre (la guarda no lo bloquea)', async () => {
    const u = await h.q(`INSERT INTO users (name, email, password_hash, phone_number) VALUES ('Luis Pérez', $1, 'x', '5492364000111') RETURNING id`, [`luis-perez-${Date.now()}@personas.test.local`]);
    const memberId = (u[0] as { id: number }).id;
    try {
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'member', $3)`, [ombu, memberId, h.userId]);
      h.fakeAgent.enqueueTool('remove_field_member', { field: 'El Ombú', member: 'Luis Pérez' });
      const text = h.allText(await h.send('quitá a Luis Pérez del campo El Ombú'));
      expect(text).not.toContain('es un dato del campo');
      const left = await h.q(`SELECT 1 FROM field_members WHERE field_id = $1 AND user_id = $2`, [ombu, memberId]);
      expect(left).toHaveLength(0);
    } finally {
      await h.q(`DELETE FROM field_members WHERE user_id = $1`, [memberId]);
      await h.q(`DELETE FROM users WHERE id = $1`, [memberId]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Personas del campo (dic 2026): asignar, quitar con confirmación y el formulario.
// ─────────────────────────────────────────────────────────────────────────────
describe.skipIf(!dbAvailable)('personas del campo — escritura por chat, quitar y formulario', () => {
  let h: PipelineHarness;
  let esperanza = 0;
  let ombu = 0;
  const people = async () => h.q(
    `SELECT p.kind, p.first_name, p.last_name, p.business_name, p.tax_id, p.phone, fp.role, f.name AS field
       FROM field_people fp JOIN people p ON p.id = fp.person_id JOIN fields f ON f.id = fp.field_id
      WHERE fp.deleted_at IS NULL AND fp.user_id = $1 ORDER BY fp.id`, [h.userId]);
  const mk = async (name: string) => {
    const r = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [h.userId, name]);
    const id = (r[0] as { id: number }).id;
    await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [id, h.userId]);
    return id;
  };
  const reset = async () => {
    await h.q(`DELETE FROM field_people WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM people WHERE user_id = $1`, [h.userId]);
    h.fakeAgent.reset();
    // Una pregunta abierta de un test no puede tragarse el mensaje del siguiente.
    const { clearAllUserPendingState } = await import('../../../services/message-pipeline.js');
    await clearAllUserPendingState(h.phone);
  };

  beforeAll(async () => {
    h = await createPipelineHarness('personas-escritura');
    esperanza = await mk('La Esperanza');
    ombu = await mk('El Ombú');
  });
  afterAll(async () => h?.cleanup());
  beforeEach(reset);

  it('"el campo X es de Juan Pérez": queda como productor agropecuario, sin preguntar rol; ofrece cargar los datos con un formulario', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Juan Pérez' });
    const items = await h.send('el campo La Esperanza es de Juan Pérez');
    const text = h.allText(items);
    expect(text).toContain('Juan Pérez');
    expect(text).toContain('queda como *productor agropecuario* de *La Esperanza*');
    expect(text).not.toMatch(/dueño|apoderado/i);
    expect(await people()).toEqual([expect.objectContaining({ kind: 'persona', first_name: 'Juan', last_name: 'Pérez', role: 'productor', field: 'La Esperanza' })]);
    expect(h.allButtons(items).some((b) => b.title === 'Agregar datos')).toBe(true);
  });

  it('cualquier forma de decirlo (cargá a, cliente, apoderada, dueño) asigna como productor: nunca se pregunta el rol', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { field: 'El Ombú', person: 'Ana Gómez' });
    const items = await h.send('cargá a Ana Gómez en El Ombú');
    expect(h.allText(items)).toContain('queda como *productor agropecuario* de *El Ombú*');
    expect(h.allText(items)).not.toMatch(/dueño, el apoderado/);
    expect(h.allButtons(items).some((b) => ['Dueño', 'Apoderado', 'Productor'].includes(b.title))).toBe(false);
    expect(await people()).toEqual([expect.objectContaining({ last_name: 'Gómez', role: 'productor', field: 'El Ombú' })]);
  });

  it('"apoderada" / "dueño" que diga el modelo o el usuario no cambia nada: se guarda productor', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { field: 'El Ombú', person: 'Ana Gómez', role: 'apoderado' });
    await h.send('Ana Gómez es la apoderada de El Ombú');
    expect((await people())[0]).toMatchObject({ role: 'productor' });
  });

  it('sin apellido: queda un pending, el apellido lo completa, y una frase con verbo no se traga como apellido', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Juan' });
    const first = h.allText(await h.send('el campo La Esperanza es de Juan'));
    expect(first).toMatch(/apellido de Juan/);
    expect(await people()).toHaveLength(0);
    await h.send('Pérez');
    expect(await people()).toEqual([expect.objectContaining({ first_name: 'Juan', last_name: 'Pérez', role: 'productor' })]);
  });

  it('el modelo no puede traer un nombre que nadie escribió (AI_VALIDATOR DROP person): se pregunta', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Carlos Rodríguez' });
    const text = h.allText(await h.send('el dueño de La Esperanza'));
    expect(await people()).toHaveLength(0);
    expect(text).toMatch(/¿Quién es\?/);
  });

  it('una sociedad se carga por su razón social', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Agro Sur S.A.' });
    await h.send('el productor de La Esperanza es Agro Sur S.A.');
    expect(await people()).toEqual([expect.objectContaining({ kind: 'sociedad', business_name: 'Agro Sur S.A.', first_name: null, role: 'productor' })]);
  });

  it('un nombre de varias palabras ambiguo se pregunta con botones (nunca se adivina el apellido)', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'María Elena Pérez' });
    const items = await h.send('el campo La Esperanza es de María Elena Pérez');
    expect(await people()).toHaveLength(0);
    const btn = h.allButtons(items).find((b) => b.title === 'María Elena Pérez');
    expect(btn).toBeTruthy();
    await h.tap(btn!.id);
    expect(await people()).toEqual([expect.objectContaining({ first_name: 'María Elena', last_name: 'Pérez' })]);
  });

  it('homónimos con distinto DNI: se pregunta cuál (sin mostrar el DNI)', async () => {
    const { PeopleService } = await import('../../../domain/people/people.service.js');
    const svc = new PeopleService();
    await svc.createPerson(Number(h.userId), { firstName: 'Juan', lastName: 'Pérez', taxId: '12345678' });
    await svc.createPerson(Number(h.userId), { firstName: 'Juan', lastName: 'Pérez', taxId: '23456789' });
    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Juan Pérez' });
    const items = await h.send('Juan Pérez es el productor de La Esperanza');
    const text = h.allText(items);
    expect(text).toMatch(/más de una persona con ese nombre/);
    expect(text).not.toMatch(/12345678|23456789/);
    expect(await people()).toHaveLength(0);
    await h.tap(h.allButtons(items)[0].id);
    expect(await people()).toHaveLength(1);
  });

  it('un miembro (no dueño) no puede cargar personas en un campo ajeno', async () => {
    const other = await h.q(`INSERT INTO users (name, email, password_hash) VALUES ('Dueña Ajena', $1, 'x') RETURNING id`, [`ajena-${Date.now()}@personas.test.local`]);
    const otherId = (other[0] as { id: number }).id;
    try {
      const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'Campo Ajeno') RETURNING id`, [otherId]);
      const fid = (f[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2), ($1, $3, 'member', $2)`, [fid, otherId, h.userId]);
      h.fakeAgent.enqueueTool('set_field_person', { field: 'Campo Ajeno', person: 'Luis Díaz' });
      const text = h.allText(await h.send('el productor de Campo Ajeno es Luis Díaz'));
      expect(text).toContain('Solo quien compartió el campo puede cargar a su productor agropecuario');
      expect(await people()).toHaveLength(0);
    } finally {
      await h.q(`DELETE FROM field_members WHERE field_id IN (SELECT id FROM fields WHERE user_id = $1)`, [otherId]);
      await h.q(`DELETE FROM fields WHERE user_id = $1`, [otherId]);
      await h.q(`DELETE FROM users WHERE id = $1`, [otherId]);
    }
  });

  it('quitar pide confirmación mostrando QUIÉN y DE DÓNDE; Cancelar no toca nada; Confirmar lo quita', async () => {
    const { PeopleService } = await import('../../../domain/people/people.service.js');
    await new PeopleService().assignToField(Number(h.userId), esperanza, { person: { firstName: 'Juan', lastName: 'Pérez' } });

    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Pérez', remove: true });
    const ask = await h.send('Pérez ya no trabaja La Esperanza');
    const text = h.allText(ask);
    expect(text).toContain('¿Confirmás quitar a Juan Pérez como productor de La Esperanza?');
    expect(await people()).toHaveLength(1); // todavía nada

    await h.tap('cancel_destructive');
    expect(await people()).toHaveLength(1);

    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Pérez', remove: true });
    await h.send('Pérez ya no trabaja La Esperanza');
    const done = h.allText(await h.tap('confirm_destructive_unlink_field_person'));
    expect(done).toMatch(/ya no figura como productor/);
    expect(await people()).toHaveLength(0);
    // la persona sigue en la agenda
    const agenda = await h.q(`SELECT 1 FROM people WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);
    expect(agenda).toHaveLength(1);
  });

  it('quitar con dos coincidencias no adivina: lista y pide precisar (nada se quita, sin confirmación)', async () => {
    const { PeopleService } = await import('../../../domain/people/people.service.js');
    const svc = new PeopleService();
    await svc.assignToField(Number(h.userId), esperanza, { person: { firstName: 'Juan', lastName: 'Pérez' } });
    await svc.assignToField(Number(h.userId), ombu, { person: { firstName: 'Juan', lastName: 'Pérez' } });
    h.fakeAgent.enqueueTool('set_field_person', { person: 'Pérez', remove: true });
    const text = h.allText(await h.send('sacá a Pérez'));
    expect(text).toContain('figura en varios lugares');
    expect(text).toContain('La Esperanza');
    expect(text).toContain('El Ombú');
    expect(await people()).toHaveLength(2);
  });

  it('formulario: el submit carga persona + datos de contacto por el MISMO handler y los miembros no pueden', async () => {
    const { formSessionService } = await import('../../../services/form-session.service.js');
    const { submitForm } = await import('../../../forms/form-submit.service.js');
    const token = await formSessionService.create({
      userId: h.userId, action: 'field_person', prefill: {}, channel: 'testbot', channelId: 'x', phone: h.phone, hadPending: false,
    });
    const r = await submitForm(token, {
      field_id: String(esperanza), kind: 'persona', first_name: 'rosa', last_name: 'QUIROGA',
      tax_id: '20-12345678-6', phone: '2364 55-5555', email: 'Rosa@Mail.com', notes: 'Prefiere WhatsApp',
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const row = (await people())[0];
    expect(row).toMatchObject({ first_name: 'Rosa', last_name: 'Quiroga', role: 'productor', tax_id: '20123456786', phone: '5492364555555' });
    // un solo uso
    expect((await submitForm(token, { field_id: String(esperanza), kind: 'persona', first_name: 'A', last_name: 'B' })).ok).toBe(false);
  });

  it('formulario: validaciones (sociedad sin razón social, CUIT inválido, campo ajeno)', async () => {
    const { formSessionService } = await import('../../../services/form-session.service.js');
    const { submitForm } = await import('../../../forms/form-submit.service.js');
    const open = () => formSessionService.create({
      userId: h.userId, action: 'field_person', prefill: {}, channel: 'testbot', channelId: 'x', phone: h.phone, hadPending: false,
    });
    const noBusiness = await submitForm(await open(), { field_id: String(esperanza), kind: 'sociedad' });
    expect(noBusiness.ok).toBe(false);
    const badCuit = await submitForm(await open(), { field_id: String(esperanza), kind: 'sociedad', business_name: 'Agro Sur SA', tax_id: '30701234560' });
    expect(badCuit.ok).toBe(false);
    const foreign = await submitForm(await open(), { field_id: '999999999', kind: 'persona', first_name: 'A', last_name: 'B' });
    expect(foreign.ok).toBe(false);
    expect(await people()).toHaveLength(0);
    const ok = await submitForm(await open(), { field_id: String(ombu), kind: 'sociedad', business_name: 'Agro Sur S.A.', tax_id: '30-70123456-8' });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    expect((await people())[0]).toMatchObject({ kind: 'sociedad', business_name: 'Agro Sur S.A.', tax_id: '30701234568' });
  });

  it('"formulario de productor" abre el formulario del productor agropecuario (picker y comando)', async () => {
    const items = await h.send('formulario de productor');
    expect(h.allText(items)).toMatch(/productor/i);
    expect(h.allText(items)).not.toMatch(/Dueño|apoderado/);
  });
});

// Personas del campo — dos fallos de la prueba local: el modelo expandía "Pérez" a "Juan Pérez" y el
// validador lo descartaba (no pedía confirmación), y "cargale el teléfono y el CUIT" se contestaba con
// texto libre ("en el panel web") en vez de ofrecer el formulario.
describe.skipIf(!dbAvailable)('personas del campo — nombre parcial y datos de contacto', () => {
  let h: PipelineHarness;
  let esperanza = 0;
  let ombu = 0;
  const left = async () => h.q(`SELECT 1 FROM field_people WHERE user_id = $1 AND deleted_at IS NULL`, [h.userId]);

  beforeAll(async () => {
    h = await createPipelineHarness('personas-parcial');
    const mk = async (name: string) => {
      const r = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [h.userId, name]);
      const id = (r[0] as { id: number }).id;
      await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [id, h.userId]);
      return id;
    };
    esperanza = await mk('La Esperanza');
    ombu = await mk('El Ombú');
  });
  afterAll(async () => h?.cleanup());
  beforeEach(async () => {
    await h.q(`DELETE FROM field_people WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM people WHERE user_id = $1`, [h.userId]);
    h.fakeAgent.reset();
    const { clearAllUserPendingState } = await import('../../../services/message-pipeline.js');
    await clearAllUserPendingState(h.phone);
  });
  const svc = async () => new (await import('../../../domain/people/people.service.js')).PeopleService();

  it('"Pérez ya no trabaja X": el modelo expande a "Juan Pérez" y igual pide la confirmación de siempre (solo con el apellido)', async () => {
    await (await svc()).assignToField(Number(h.userId), esperanza, { person: { firstName: 'Juan', lastName: 'Pérez' } });
    h.fakeAgent.enqueueTool('set_field_person', { field: 'La Esperanza', person: 'Juan Pérez', remove: true });
    const text = h.allText(await h.send('Pérez ya no trabaja La Esperanza'));
    expect(text).not.toContain('Decime a quién');
    expect(text).toContain('¿Confirmás quitar a Juan Pérez como productor de La Esperanza?');
    expect(await left()).toHaveLength(1);
    await h.tap('confirm_destructive_unlink_field_person');
    expect(await left()).toHaveLength(0);
  });

  it('con varias personas que coinciden, botones; el tap pide la confirmación', async () => {
    const s = await svc();
    await s.assignToField(Number(h.userId), esperanza, { person: { firstName: 'Juan', lastName: 'Pérez' } });
    await s.assignToField(Number(h.userId), ombu, { person: { firstName: 'Ana', lastName: 'Pérez' } });
    h.fakeAgent.enqueueTool('set_field_person', { person: 'Pérez', remove: true });
    const items = await h.send('sacá a Pérez');
    expect(h.allText(items)).toContain('figura en varios lugares');
    expect(await left()).toHaveLength(2);
    const btn = h.allButtons(items).find((b) => b.title.startsWith('Ana'));
    expect(btn).toBeTruthy();
    const ask = h.allText(await h.tap(btn!.id));
    expect(ask).toContain('¿Confirmás quitar a Ana Pérez como productor de El Ombú?');
    expect(await left()).toHaveLength(2);
  });

  it('también al consultar: un nombre expandido por el modelo igual encuentra a la persona', async () => {
    await (await svc()).assignToField(Number(h.userId), esperanza, { person: { firstName: 'Juan', lastName: 'Pérez' } });
    h.fakeAgent.enqueueTool('list_fields', { person: 'Juan Pérez' });
    const text = h.allText(await h.send('pasame lo que maneja Pérez'));
    expect(text).toContain('Juan Pérez');
    expect(text).toContain('La Esperanza');
  });

  it('"cargale el teléfono y el CUIT a Juan Pérez": ofrece el formulario precargado, sin texto suelto ni datos por chat', async () => {
    await (await svc()).assignToField(Number(h.userId), esperanza, { person: { firstName: 'Juan', lastName: 'Pérez' } });
    h.fakeAgent.enqueueTool('set_field_person', { person: 'Juan Pérez' });
    await setSetting('PUBLIC_URL', 'https://campo.test'); // offerForm lo exige (Mini App)
    let items;
    try { items = await h.send('cargale el teléfono y el CUIT a Juan Pérez'); } finally { await setSetting('PUBLIC_URL', ''); }
    const text = h.allText(items);
    expect(text).not.toMatch(/panel|Contactos/i);
    const sessions = await h.q(
      `SELECT action, prefill FROM form_sessions WHERE user_id = $1 AND action = 'field_person' ORDER BY created_at DESC LIMIT 1`, [h.userId]);
    expect(sessions).toHaveLength(1);
    expect((sessions[0] as { prefill: Record<string, unknown> }).prefill).toMatchObject({
      fieldName: 'La Esperanza', firstName: 'Juan', lastName: 'Pérez',
    });
    expect((sessions[0] as { prefill: Record<string, unknown> }).prefill).not.toHaveProperty('role');
    // el bot no guardó ningún contacto por chat
    expect(await h.q(`SELECT 1 FROM people WHERE user_id = $1 AND (tax_id IS NOT NULL OR phone IS NOT NULL)`, [h.userId])).toHaveLength(0);
  });

  it('si la persona no está cargada, lo dice y enseña cómo cargarla (nunca inventa un lugar)', async () => {
    h.fakeAgent.enqueueTool('set_field_person', { person: 'Rosa Quiroga' });
    const text = h.allText(await h.send('agregale el mail a Rosa Quiroga'));
    expect(text).toContain('No encontré a «Rosa Quiroga»');
    expect(text).not.toMatch(/panel/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Productor del campo: sin duplicados, una asignación nueva pivotea la pregunta
// abierta, y la función se descubre (botón tras crear el campo, tip, ayuda).
// ─────────────────────────────────────────────────────────────────────────────
describe.skipIf(!dbAvailable)('productor del campo — duplicados, pivot y descubrimiento', () => {
  let h: PipelineHarness;
  const links = async () => h.q(
    `SELECT COALESCE(p.business_name, p.first_name || ' ' || p.last_name) AS who, f.name AS field
       FROM field_people fp JOIN people p ON p.id = fp.person_id JOIN fields f ON f.id = fp.field_id
      WHERE fp.deleted_at IS NULL AND fp.user_id = $1 ORDER BY fp.id`, [h.userId]);
  const agenda = async () => (await h.q(
    `SELECT COALESCE(business_name, first_name || ' ' || last_name) AS who FROM people WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id`, [h.userId]))
    .map((r) => r.who);
  const mk = async (name: string) => {
    const r = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, $2) RETURNING id`, [h.userId, name]);
    const id = (r[0] as { id: number }).id;
    await h.q(`INSERT INTO field_members (field_id, user_id, role, invited_by) VALUES ($1, $2, 'owner', $2)`, [id, h.userId]);
    return id;
  };
  const svc = async () => new (await import('../../../domain/people/people.service.js')).PeopleService();
  const assign = async (field: string, person: string) => {
    h.fakeAgent.enqueueTool('set_field_person', { field, person });
    return h.send(`el campo ${field} lo trabaja ${person}`);
  };
  /** "Juan Pérez" y "Agro Sur SA" ya en la agenda. */
  const seed = async () => {
    const s = await svc();
    await s.createPerson(Number(h.userId), { firstName: 'Juan', lastName: 'Pérez' });
    await s.createPerson(Number(h.userId), { kind: 'sociedad', businessName: 'Agro Sur SA' });
  };

  beforeAll(async () => {
    h = await createPipelineHarness('productor-duplicados');
    await mk('La Esperanza');
    await mk('El Ombú');
  });
  afterAll(async () => h?.cleanup());
  beforeEach(async () => {
    await h.q(`DELETE FROM field_people WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM people WHERE user_id = $1`, [h.userId]);
    h.fakeAgent.reset();
    const { clearAllUserPendingState } = await import('../../../services/message-pipeline.js');
    await clearAllUserPendingState(h.phone);
  });

  it('"Agro Sur" sin SA es la sociedad que ya está: no crea una persona «Agro» «Sur»', async () => {
    await seed();
    const text = h.allText(await assign('El Ombú', 'Agro Sur'));
    expect(text).toContain('*Agro Sur SA* queda como *productor agropecuario* de *El Ombú*');
    expect(await agenda()).toEqual(['Juan Pérez', 'Agro Sur SA']);
    expect(await links()).toEqual([{ who: 'Agro Sur SA', field: 'El Ombú' }]);
  });

  it('"Juan Peres" pregunta antes de crear; "Sí, es ese" usa al que ya está', async () => {
    await seed();
    const items = await assign('La Esperanza', 'Juan Peres');
    expect(h.allText(items)).toContain('Ya tenés a *Juan Pérez*. ¿Es el mismo?');
    expect(await links()).toHaveLength(0);
    expect(h.allButtons(items).map((b) => b.title)).toEqual(['Sí, es ese', 'No, es otro']);
    await h.tap(h.allButtons(items)[0].id);
    expect(await links()).toEqual([{ who: 'Juan Pérez', field: 'La Esperanza' }]);
    expect(await agenda()).toHaveLength(2);
  });

  it('"No, es otro" lo crea; contestar por escrito también vale', async () => {
    await seed();
    const items = await assign('La Esperanza', 'Juan Peres');
    await h.tap(h.allButtons(items)[1].id);
    expect(await agenda()).toContain('Juan Peres');

    await h.q(`DELETE FROM field_people WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM people WHERE user_id = $1 AND last_name = 'Peres'`, [h.userId]);
    await assign('El Ombú', 'Juan Peres');
    await h.send('sí, es el mismo');
    expect(await links()).toEqual([{ who: 'Juan Pérez', field: 'El Ombú' }]);

    await h.q(`DELETE FROM field_people WHERE user_id = $1`, [h.userId]);
    await assign('El Ombú', 'Juan Peres');
    await h.send('no, es otro');
    expect(await links()).toEqual([{ who: 'Juan Peres', field: 'El Ombú' }]);
  });

  it('en un mensaje compuesto no frena: no crea el duplicado dudoso y avisa', async () => {
    await seed();
    h.fakeAgent.enqueue([
      { toolName: 'set_field_person', toolInput: { field: 'La Esperanza', person: 'Juan Peres' } },
      { toolName: 'set_field_person', toolInput: { field: 'El Ombú', person: 'Agro Sur' } },
    ]);
    const text = h.allText(await h.send('el campo La Esperanza lo trabaja Juan Peres y el campo El Ombú lo trabaja Agro Sur'));
    if (/¿Confirmo/.test(text)) await h.send('sí');
    expect(await agenda()).toHaveLength(2);
    expect(await links()).toEqual([{ who: 'Agro Sur SA', field: 'El Ombú' }]);
  });

  it('con una pregunta abierta, una asignación nueva la reemplaza (avisando) y nada se cruza', async () => {
    await (await svc()).createPerson(Number(h.userId), { firstName: 'Juan', lastName: 'Pérez' });
    const first = h.allText(await assign('El Ombú', 'Pérez'));
    expect(first).toContain('¿Es Juan Pérez?');

    const second = h.allText(await assign('El Ombú', 'Agro Sur'));
    expect(second).toContain('Dejé sin hacer lo anterior (anotar a *Pérez* en *El Ombú*)');
    expect(second).toContain('*Agro Sur* queda como *productor agropecuario* de *El Ombú*');

    const third = h.allText(await assign('La Esperanza', 'Juan Peres'));
    expect(third).toContain('Ya tenés a *Juan Pérez*');
    expect(await links()).toEqual([{ who: 'Agro Sur', field: 'El Ombú' }]);
  });

  it('tras crear un campo, "Asignar productor" abre la pregunta sobre ESE campo y la respuesta lo asigna', async () => {
    const nuevo = await mk('El Resero');
    try {
      const ask = h.allText(await h.tap('cmd_asignar_productor'));
      expect(ask).toContain('¿Quién trabaja *El Resero*?');
      await h.send('Rosa Quiroga');
      expect(await links()).toEqual([{ who: 'Rosa Quiroga', field: 'El Resero' }]);
    } finally {
      await h.q(`DELETE FROM field_people WHERE field_id = $1`, [nuevo]);
      await h.q(`DELETE FROM field_members WHERE field_id = $1`, [nuevo]);
      await h.q(`DELETE FROM fields WHERE id = $1`, [nuevo]);
    }
  });

  it('el botón está en la sugerencia de campo creado y la ayuda de campos lo enseña', async () => {
    const { getSuggestions } = await import('../../../middleware/contextual-suggestions.js');
    const s = getSuggestions('field_created') as { buttons: Array<{ id: string; title: string }> };
    expect(s.buttons.map((b) => b.id)).toContain('cmd_asignar_productor');
    const { HELP_SECTIONS } = await import('../../../domain/system/help-text.js');
    expect(HELP_SECTIONS.help_campos).toContain('el campo La Esperanza lo trabaja Juan Pérez');
    expect(HELP_SECTIONS.help_campos).toContain('los campos de Pérez');
  });

  it('tip tras "mis campos": con un campo real, solo sin productores, y una sola vez', async () => {
    const { tipEngine } = await import('../../../services/tip-engine.js');
    const ask = () => tipEngine.maybeGetTip(
      { command: 'list_fields' } as never, { messages: ['📍 *Tus campos (2):*'] }, Number(h.userId),
      { phone_number: '5491100000000' } as never,
    );
    await setSetting('TIPS_ENABLED', 'true');
    const reset = () => h.q(`UPDATE user_settings SET tips_shown = '[]'::jsonb, last_tip_date = NULL, last_tip_count = 0, tips_enabled = true WHERE user_id = $1`, [h.userId]);
    try {
      await reset();
      expect(await ask()).toContain('💡 Podés anotar quién trabaja cada campo. Probá: *el campo La Esperanza lo trabaja Juan Pérez*');
      expect((await ask()) ?? '').not.toContain('quién trabaja'); // una sola vez
      await reset();
      await assign('La Esperanza', 'Juan Pérez');
      expect((await ask()) ?? '').not.toContain('quién trabaja'); // ya tiene productor
    } finally {
      await setSetting('TIPS_ENABLED', 'false');
    }
  });
});
