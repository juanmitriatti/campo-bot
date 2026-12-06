/**
 * Formulario SIEMPRE antes de guardar (dic 2026): siembra, cosecha y alta de
 * hacienda no se guardan directo desde el chat; el bot manda el formulario
 * cargado y guarda recién al enviarlo. Pipeline completo con FakeAgent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPipelineHarness, type PipelineHarness } from '../pipeline-harness.js';
import { submitForm } from '../../../forms/form-submit.service.js';
import { setSetting } from '../../../services/settings.service.js';
import { setFormFirstForTests } from '../../../forms/form-first.js';
import { getTodayISO } from '../../../utils/date.js';
import type { BotResponseItem } from '../../../services/message-pipeline.js';

const dbAvailable = !!process.env.DATABASE_URL;

describe.skipIf(!dbAvailable)('formulario antes de guardar (form-first)', () => {
  let h: PipelineHarness;
  let monte: number;
  let norte: number;

  const formToken = (items: BotResponseItem[]): string | null => {
    for (const i of items) for (const b of i.interactive?.buttons ?? []) {
      const url = (b as { webAppUrl?: string }).webAppUrl;
      if (url?.includes('/form/')) return url.split('/form/')[1];
    }
    return null;
  };
  const prefillOf = async (token: string) =>
    ((await h.q(`SELECT prefill FROM form_sessions WHERE token = $1`, [token]))[0] as { prefill: Record<string, unknown> }).prefill;
  const sowings = async () => (await h.q(
    `SELECT pc.crop, p.name, pc.sowed_hectares::float AS ha FROM plot_crops pc JOIN plots p ON p.id = pc.plot_id
      JOIN fields f ON f.id = p.field_id WHERE f.user_id = $1 ORDER BY pc.id`, [h.userId]))
    .map(r => `${r.crop}@${r.name}${r.ha ? `:${r.ha}` : ''}`);
  const heads = async () => (await h.q(
    `SELECT category::text AS c, count FROM livestock_groups WHERE user_id = $1 AND deleted_at IS NULL AND count > 0 ORDER BY 1`, [h.userId]))
    .map(r => `${r.c}:${r.count}`);

  beforeAll(async () => {
    await setSetting('PUBLIC_URL', 'https://campo.test');
    h = await createPipelineHarness('formfirst');
    const f = await h.q(`INSERT INTO fields (user_id, name) VALUES ($1, 'El Tala') RETURNING id`, [h.userId]);
    const fid = (f[0] as { id: number }).id;
    monte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Monte', 150) RETURNING id`, [fid]))[0] as { id: number }).id;
    norte = ((await h.q(`INSERT INTO plots (field_id, name, area_hectares) VALUES ($1, 'Norte', 100) RETURNING id`, [fid]))[0] as { id: number }).id;
  });
  afterAll(async () => {
    setFormFirstForTests(null);
    await h?.cleanup();
    await setSetting('PUBLIC_URL', '');
  });
  beforeEach(async () => {
    setFormFirstForTests(['sow_crop', 'harvest_crop', 'add_livestock']);
    await h.send('cancelar');
    await h.q(`DELETE FROM domain_events WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM plot_crops WHERE plot_id IN ($1, $2)`, [monte, norte]);
    await h.q(`DELETE FROM livestock_movements WHERE user_id = $1`, [h.userId]);
    await h.q(`DELETE FROM livestock_groups WHERE user_id = $1`, [h.userId]);
  });

  it('siembra completa: no guarda, manda el formulario cargado y guarda al enviarlo', async () => {
    h.fakeAgent.enqueueTool('sow_crop', { crop: 'trigo', plot: 'Monte', hectares: 50 });
    const items = await h.send('sembramos 50 hectáreas de trigo en el monte');
    expect(h.allText(items)).toMatch(/Revisá los datos y tocá \*Registrar\*[\s\S]*Todavía no guardé nada/);
    expect(h.allText(items)).not.toMatch(/Siembra registrada/);
    expect(await sowings()).toEqual([]);

    const token = formToken(items)!;
    expect(token).toBeTruthy();
    // El lote va con el nombre RESUELTO («el monte» → Monte), no con lo que tipeó.
    expect(await prefillOf(token)).toMatchObject({ plotName: 'Monte', fieldName: 'El Tala', crop: 'trigo', hectares: 50 });

    const done = await submitForm(token, { plot_id: String(monte), crop: 'trigo', event_date: getTodayISO(), hectares: '50' });
    expect(done.ok).toBe(true);
    expect(await sowings()).toEqual(['trigo@Monte:50']);
  });

  it('con el modo apagado se guarda directo, como siempre', async () => {
    setFormFirstForTests([]);
    h.fakeAgent.enqueueTool('sow_crop', { crop: 'trigo', plot: 'Monte' });
    expect(h.allText(await h.send('sembré trigo en el monte'))).toMatch(/Siembra registrada/);
    expect(await sowings()).toEqual(['trigo@Monte']);
  });

  it('sin formulario disponible en el canal se guarda directo (nunca silencio)', async () => {
    await setSetting('PUBLIC_URL', '');
    try {
      h.fakeAgent.enqueueTool('sow_crop', { crop: 'trigo', plot: 'Monte' });
      expect(h.allText(await h.send('sembré trigo en el monte'))).toMatch(/Siembra registrada/);
      expect(await sowings()).toEqual(['trigo@Monte']);
    } finally {
      await setSetting('PUBLIC_URL', 'https://campo.test');
    }
  });

  it('dos siembras en un mensaje se guardan directo (un compuesto no frena)', async () => {
    h.fakeAgent.enqueue([
      { toolName: 'sow_crop', toolInput: { crop: 'maíz', plot: 'Monte' } },
      { toolName: 'sow_crop', toolInput: { crop: 'girasol', plot: 'Norte' } },
    ]);
    await h.send('sembré maíz en el monte y girasol en el norte');
    expect(await sowings()).toEqual(['maíz@Monte', 'girasol@Norte']);
  });

  it('cosecha: formulario con el rinde dicho; el botón de una pregunta previa guarda directo', async () => {
    await h.q(`INSERT INTO plot_crops (plot_id, crop, season_year, season_type, start_date) VALUES ($1, 'soja', 2026, 'gruesa', CURRENT_DATE - 120)`, [norte]);
    h.fakeAgent.enqueueTool('harvest_crop', { plot: 'Norte', crop: 'soja', yield_kg_per_ha: 3800 });
    const items = await h.send('coseché el norte, rindió 38 quintales');
    expect(h.allText(items)).toMatch(/Todavía no guardé nada/);
    expect(await h.q(`SELECT 1 FROM domain_events WHERE user_id = $1 AND event_type = 'harvest'`, [h.userId])).toHaveLength(0);
    expect(await prefillOf(formToken(items)!)).toMatchObject({ plotName: 'Norte', yield_kg_per_ha: 3800 });

    // Rinde improbable: pregunta con botones; tocar «Sí» guarda, no vuelve a mandar el formulario.
    await h.send('cancelar');
    h.fakeAgent.enqueueTool('harvest_crop', { plot: 'Norte', crop: 'soja', yield_kg_per_ha: 42000 });
    const ask = await h.send('coseché el norte, rindió 42000 kg por hectárea');
    const yes = h.allButtons(ask).find(b => /Sí/.test(b.title))!;
    expect(yes).toBeTruthy();
    expect(h.allText(await h.tap(yes.id))).toMatch(/Cosecha registrada/);
    expect(await h.q(`SELECT 1 FROM domain_events WHERE user_id = $1 AND event_type = 'harvest'`, [h.userId])).toHaveLength(1);
  });

  it('alta de hacienda: formulario con categoría, cabezas y lote; nada cargado hasta enviar', async () => {
    h.fakeAgent.enqueueTool('add_livestock', { category: 'vaquillona', count: 50, plot: 'Monte' });
    const items = await h.send('compré 50 vaquillonas en el monte');
    expect(h.allText(items)).toMatch(/50 vaquillonas[\s\S]*Todavía no guardé nada/);
    expect(await heads()).toEqual([]);
    const token = formToken(items)!;
    expect(await prefillOf(token)).toMatchObject({ category: 'vaquillona', count: 50, plotName: 'Monte' });

    const done = await submitForm(token, { category: 'vaquillona', count: '50', location: `p:${monte}`, event_date: getTodayISO() });
    expect(done.ok).toBe(true);
    expect(await heads()).toEqual(['vaquillona:50']);
  });

  it('falta un dato: sigue preguntando como antes (pregunta + formulario), sin cambios', async () => {
    h.fakeAgent.enqueueTool('sow_crop', { plot: 'Monte' });
    const items = await h.send('sembré en el monte');
    expect(h.allText(items)).toMatch(/¿Qué cultivo sembraste\?/);
    expect(formToken(items)).toBeTruthy();
    // Contestar por chat registra directo: el usuario eligió el chat.
    expect(h.allText(await h.send('soja'))).toMatch(/Siembra registrada/);
    expect(await sowings()).toEqual(['soja@Monte']);
  });
});
