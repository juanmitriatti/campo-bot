import { LivestockRepository } from './livestock.repository.js';
import { canonicalBreedName } from '../../utils/livestock-breeds.js';
import type {
  LivestockCategory,
  LivestockGroupRow,
  LivestockMovementRow,
  LivestockMovementType,
} from './livestock.types.js';
import { LIVESTOCK_CATEGORIES, LIVESTOCK_CATEGORY_LABEL, headsLabel } from './livestock.types.js';
import { PlotDiscoveryService } from '../plots/plot-discovery.service.js';
import { FeedlotService, type ResolvedCorralRef } from '../feedlot/feedlot.service.js';
import { saveExpense, saveIncome } from '../../services/expenses.js';
import { withTransaction } from '../../config/db.js';
import type { UserId, Currency } from '../../types/index.js';

export interface ResolvedPlotRef {
  fieldId: number;
  fieldName: string;
  plotId: number;
  plotName: string;
}

export type ResolvedLocation =
  | { type: 'plot'; fieldId: number; fieldName: string; plotId: number; plotName: string }
  | { type: 'corral'; fieldId: number; fieldName: string; feedlotId: number;
      feedlotName: string; corralId: number; corralName: string };

export interface MovementFinancials {
  unit_price_ars?: number | null;
  unit_price_usd?: number | null;
}

export interface LinkedFinancialRecord {
  type: 'expense' | 'income';
  id: number;
  amount: number;
  currency: Currency;
}

/**
 * Livestock (hacienda) business logic.
 * All mutations are delegated to the repository's atomic methods
 * so that group counts and the movement ledger stay in sync.
 */
/** Marca de la pregunta "¿en qué lote?" (el handler la convierte en pending). */
export const PLOT_CHOICE_RE = /¿En qué lote/;

/**
 * Pregunta del lote agrupada por campo. Antes era "Decime en qué lote.
 * Opciones: navial, Norte, Sur, Norte, Sur, Testing…": seca, y con lotes
 * homónimos de distintos campos repetidos sin decir de cuál (feedback prod
 * 12 oct 2026).
 */
export function plotChoicePrompt(plots: ReadonlyArray<{ name: string; field_name: string }>): string {
  const byField = new Map<string, string[]>();
  for (const p of plots) {
    const list = byField.get(p.field_name) ?? [];
    list.push(p.name);
    byField.set(p.field_name, list);
  }
  const lines = [...byField].map(([field, names]) => `• *${field}*: ${names.join(', ')}`);
  const names = plots.map((p) => p.name.toLowerCase());
  const hasHomonyms = new Set(names).size < names.length;
  return [
    '📍 ¿En qué lote los pongo? Estos son tus lotes:',
    '',
    ...lines,
    '',
    hasHomonyms
      ? 'Respondeme con el nombre del lote. Si se repite en dos campos, sumá el campo (ej: «Norte de La Esperanza»).'
      : 'Respondeme con el nombre del lote.',
  ].join('\n');
}

/** Dónde está un grupo, para los textos (lote o corral + campo). */
function groupPlace(g: { plot_name?: string | null; corral_name?: string | null; field_name?: string | null }): string {
  const place = g.plot_name ?? (g.corral_name ? `corral ${g.corral_name}` : null);
  return [place, g.field_name].filter(Boolean).join(" · ") || "su lugar";
}

export class LivestockService {
  private repo: LivestockRepository;
  private plotDiscovery: PlotDiscoveryService;
  private feedlotService: FeedlotService;

  constructor(repo?: LivestockRepository, plotDiscovery?: PlotDiscoveryService, feedlotService?: FeedlotService) {
    this.repo = repo ?? new LivestockRepository();
    this.plotDiscovery = plotDiscovery ?? new PlotDiscoveryService();
    this.feedlotService = feedlotService ?? new FeedlotService();
  }

  // ========================
  // INTAKE VALIDATION
  // ========================

  /** Normalize + validate a category string from user input */
  static normalizeCategory(raw: string | null | undefined): LivestockCategory | null {
    if (!raw) return null;
    const normalized = raw.toLowerCase().trim()
      .replace(/[áä]/g, 'a')
      .replace(/[éë]/g, 'e')
      .replace(/[íï]/g, 'i')
      .replace(/[óö]/g, 'o')
      .replace(/[úü]/g, 'u');
    // Common aliases
    const aliases: Record<string, LivestockCategory> = {
      vaca: 'vaca',
      vacas: 'vaca',
      vaquillona: 'vaquillona',
      vaquillonas: 'vaquillona',
      vaquilla: 'vaquillona',
      vaquillas: 'vaquillona',
      ternero: 'ternero',
      terneros: 'ternero',
      ternera: 'ternera',
      terneras: 'ternera',
      novillo: 'novillo',
      novillos: 'novillo',
      novillito: 'novillito',
      novillitos: 'novillito',
      toro: 'toro',
      toros: 'toro',
      torito: 'torito',
      toritos: 'torito',
      buey: 'buey',
      bueyes: 'buey',
    };
    if (aliases[normalized]) return aliases[normalized];
    if (LIVESTOCK_CATEGORIES.includes(normalized as LivestockCategory)) {
      return normalized as LivestockCategory;
    }
    return null;
  }

  // ========================
  // LOCATION RESOLUTION
  // ========================

  /**
   * Resolve a location (plot OR corral) for livestock operations.
   * If corralName is provided, resolves via feedlot service.
   * If plotName is provided, resolves via plot discovery service.
   */
  async resolveLocation(
    userId: UserId,
    fieldName?: string | null,
    plotName?: string | null,
    corralName?: string | null,
    opts: { askWhenAmbiguous?: boolean } = {},
  ): Promise<ResolvedLocation> {
    const { askWhenAmbiguous } = opts;
    // Una respuesta a "¿a qué lote o corral?" llega por el slot genérico de
    // LOTE ("corral 2" → plotName) y se buscaba un lote llamado «corral 2»
    // (QA ganadería 9 sep 2026: "No encontré el lote corral 2"). El prefijo
    // decide el tipo, acá y no en cada handler (invariante 3).
    if (!corralName && plotName) {
      const m = plotName.match(/^(?:al?\s+|en\s+(?:el\s+)?)?corral\s+(\S.*)$/i);
      if (m) {
        console.log(`[LIVESTOCK] ubicación «${plotName}» es un corral → corral «${m[1]}»`);
        corralName = m[1].trim();
        plotName = null;
      }
    }
    if (corralName) {
      const ref = await this.feedlotService.resolveCorral(userId, corralName, fieldName);
      return {
        type: 'corral',
        fieldId: ref.fieldId,
        fieldName: ref.fieldName,
        feedlotId: ref.feedlotId,
        feedlotName: ref.feedlotName,
        corralId: ref.corralId,
        corralName: ref.corralName,
      };
    }

    if (plotName) {
      const plot = await this.resolvePlot(userId, fieldName, plotName);
      return {
        type: 'plot',
        fieldId: plot.fieldId,
        fieldName: plot.fieldName,
        plotId: plot.plotId,
        plotName: plot.plotName,
      };
    }

    // Neither specified. Para add_livestock (askWhenAmbiguous) NO caemos al
    // context_stack: crear inventario en el "último lote usado" sin que el
    // usuario lo haya nombrado es asignación silenciosa (hallazgo QA Jun 2026,
    // "agregar 35 terneros" → fue a B2 sin preguntar). Con 2+ lotes preguntamos;
    // con 1 auto-resolvemos. El pronoun-expander ya convirtió cualquier "ahí
    // mismo" a "en lote X" ANTES, así que la continuidad real llega con plotName.
    if (askWhenAmbiguous && !fieldName) {
      const { findAllUserPlots } = await import('../../services/expenses.js');
      const plots = await findAllUserPlots(userId);
      if (plots.length === 0) {
        throw new Error('No tenés lotes todavía. Creá uno con "agregar lote Norte en campo X".');
      }
      if (plots.length > 1) {
        throw new Error(plotChoicePrompt(plots as Array<{ name: string; field_name: string }>));
      }
      // exactamente 1 lote → resolver ese
    }

    // try auto-resolve via plot (existing behavior / single-plot users)
    const plot = await this.resolvePlot(userId, fieldName, null);
    return {
      type: 'plot',
      fieldId: plot.fieldId,
      fieldName: plot.fieldName,
      plotId: plot.plotId,
      plotName: plot.plotName,
    };
  }

  /**
   * Resolve a plot reference for livestock operations.
   * Throws a user-friendly error if plot cannot be uniquely resolved.
   */
  private async resolvePlot(
    userId: UserId,
    fieldName: string | null | undefined,
    plotName: string | null | undefined,
  ): Promise<ResolvedPlotRef> {
    let result = await this.plotDiscovery.resolve(userId, fieldName, plotName);

    // "Mont" contestando "¿en qué lote?" es Monte: con un único lote a un error
    // de tipeo se usa ese (la confirmación muestra el lote real). Antes se
    // ofrecía crear «Mont» y, con ese botón rechazado por Meta, la pregunta se
    // perdía (prod 12 oct 2026).
    if (result.notFound?.type === 'plot' && plotName) {
      const { findAllUserPlots } = await import('../../services/expenses.js');
      const { uniqueNearName, compactEntityName } = await import('../../utils/entity-matcher.js');
      const all = (await findAllUserPlots(userId)) as Array<{ name: string; field_name: string }>;
      const scoped = fieldName
        ? all.filter((p) => compactEntityName(p.field_name) === compactEntityName(fieldName))
        : all;
      const near = uniqueNearName(plotName, scoped.map((p) => p.name));
      if (near) {
        const owners = scoped.filter((p) => compactEntityName(p.name) === compactEntityName(near));
        const nearField = owners.length === 1 ? owners[0].field_name : fieldName;
        console.log(`[INTERCEPT] lote «${plotName}» no existe → «${near}»${nearField ? ` (${nearField})` : ''}, único parecido`);
        result = await this.plotDiscovery.resolve(userId, nearField, near);
      }
    }

    if (result.notFound) {
      throw new Error(
        result.notFound.type === 'field'
          ? `No encontré el campo "${result.notFound.name}". Creá el campo primero con "nuevo campo ${result.notFound.name}".`
          : `No encontré el lote "${result.notFound.name}". Creá el lote primero con "agregar lote ${result.notFound.name} en campo X".`
      );
    }
    if (result.needPlotCreation) {
      throw new Error(
        `El campo "${result.fieldName}" no tiene lotes. Creá un lote primero con "agregar lote Norte en campo ${result.fieldName}".`
      );
    }
    if (result.needPlotSelection) {
      const sel = result.needPlotSelection;
      throw new Error(plotChoicePrompt(sel.plots.map((p) => ({ name: p.name, field_name: sel.fieldName }))));
    }
    if (!result.plotId || !result.fieldId) {
      throw new Error('Necesito que me digas en qué lote o corral. Ej: "agregá 20 vacas al lote A1" o "al corral 1".');
    }

    return {
      fieldId: result.fieldId,
      fieldName: result.fieldName!,
      plotId: result.plotId,
      plotName: result.plotName!,
    };
  }

  /**
   * Lugar de una operación sobre hacienda que YA existe (venta, muerte, origen
   * de un traslado) cuando solo se nombró el CAMPO: sale de dónde está esa
   * hacienda, no de la lista de lotes del campo. Un grupo en ese campo → ese.
   * Ninguno ahí y sí en otro lado → se dice dónde están (no se descuenta de
   * otro lugar en silencio). Varios → se pregunta entre los que la tienen.
   * Con lote o corral nombrado, o sin campo, no cambia nada.
   */
  private async placeOfExisting(
    userId: UserId,
    category: string,
    place: { fieldName?: string | null; plotName?: string | null; corralName?: string | null },
  ): Promise<{ fieldName?: string | null; plotName?: string | null; corralName?: string | null }> {
    if (!place.fieldName || place.plotName || place.corralName) return place;
    const groups = ((await this.repo.listGroups(Number(userId), { category: category as LivestockCategory })) ?? []).filter(g => g.count > 0);
    if (groups.length === 0) return place;
    const label = `${String(LIVESTOCK_CATEGORY_LABEL[category as LivestockCategory] ?? category).toLowerCase()}s`;
    const describe = (list: typeof groups) => list.slice(0, 5).map(g => `${groupPlace(g)} (${g.count})`).join(', ');
    const { compactEntityName } = await import('../../utils/entity-matcher.js');
    const inField = groups.filter(g => compactEntityName(g.field_name ?? '') === compactEntityName(place.fieldName!));
    if (inField.length === 0) {
      console.log(`[INTERCEPT] hacienda: no hay ${category} en el campo «${place.fieldName}»; están en ${describe(groups)} — no se toca otro lugar`);
      throw new Error(`No hay ${label} en el campo ${place.fieldName}. Tenés en: ${describe(groups)}. Si son esas, decímelo nombrando ese lote.`);
    }
    const places = new Map(inField.map(g => [`${g.plot_name ?? ''}|${g.corral_name ?? ''}`, g]));
    if (places.size > 1) throw new Error(`📍 ¿En qué lote? En ${place.fieldName} tenés ${label} en: ${describe([...places.values()])}.`);
    const g = inField[0];
    return { fieldName: g.field_name ?? place.fieldName, plotName: g.plot_name ?? null, corralName: g.corral_name ?? null };
  }

  /** Find-or-create the group for a given location + category + breed */
  private async ensureGroupAtLocation(
    userId: UserId,
    loc: ResolvedLocation,
    category: LivestockCategory,
    breed: string | null,
    opts: { avg_weight_kg?: number | null; notes?: string | null } = {}
  ): Promise<LivestockGroupRow> {
    // Raza canónica en TODA operación, no solo en el alta: "angus" en una muerte
    // o un ajuste no encontraba "Angus" y duplicaba grupos (HAC-6).
    breed = canonicalBreedName(breed);
    if (loc.type === 'corral') {
      const existing = await this.repo.findGroupInCorral(loc.corralId, category, breed);
      if (existing) {
        if (opts.avg_weight_kg !== undefined || opts.notes !== undefined) {
          await this.repo.updateGroupMetadata(existing.id, {
            avg_weight_kg: opts.avg_weight_kg,
            notes: opts.notes,
          });
        }
        return existing;
      }
      return this.repo.createGroupInCorral(Number(userId), loc.fieldId, loc.corralId, category, breed, opts);
    }
    // Plot
    const existing = await this.repo.findGroup(loc.plotId, category, breed);
    if (existing) {
      if (opts.avg_weight_kg !== undefined || opts.notes !== undefined) {
        await this.repo.updateGroupMetadata(existing.id, {
          avg_weight_kg: opts.avg_weight_kg,
          notes: opts.notes,
        });
      }
      return existing;
    }
    return this.repo.createGroup(Number(userId), loc.fieldId, loc.plotId, category, breed, opts);
  }

  /**
   * Find group at a resolved location.
   * When `breed` is provided, performs a strict match (breed-aware).
   * When `breed` is null (user didn't mention raza), falls back to a lenient
   * match: returns the unique group at that location with that category, or
   * throws if multiple breeds coexist so the user can disambiguate.
   *
   * `bulkMode=true` switches the multi-breed path: instead of throwing, pick
   * the group with the HIGHEST count (most likely target). Used when this
   * call happens inside a compound action — the compound must keep moving;
   * the user can edit later if the picked group was wrong.
   */
  private async findGroupAtLocation(
    loc: ResolvedLocation,
    category: LivestockCategory,
    breed: string | null,
    bulkMode = false,
  ): Promise<LivestockGroupRow | null> {
    breed = canonicalBreedName(breed);
    if (breed) {
      if (loc.type === 'corral') {
        return this.repo.findGroupInCorral(loc.corralId, category, breed);
      }
      return this.repo.findGroup(loc.plotId, category, breed);
    }
    const candidates = await this.repo.listGroupsAtLocation(
      loc.type === 'corral' ? { corralId: loc.corralId } : { plotId: loc.plotId },
      category,
    );
    const nonEmpty = candidates.filter((g) => g.count > 0);
    if (nonEmpty.length === 0) return null;
    if (nonEmpty.length === 1) return nonEmpty[0];
    if (bulkMode) {
      // Auto-pick: largest group wins. Don't block the compound.
      return [...nonEmpty].sort((a, b) => b.count - a.count)[0];
    }
    const breedList = nonEmpty
      .map((g) => `${g.breed ?? 'sin raza'} (${g.count})`)
      .join(', ');
    const locLabel = loc.type === 'corral' ? `corral ${loc.corralName}` : `lote ${loc.plotName}`;
    throw new Error(
      `Hay ${LIVESTOCK_CATEGORY_LABEL[category] ?? category} de varias razas en el ${locLabel}: ${breedList}. ¿De cuál? Decime la raza.`
    );
  }

  /** Attach human-readable location names to a group */
  private attachLocationNames(group: LivestockGroupRow, loc: ResolvedLocation): void {
    group.field_name = loc.fieldName;
    if (loc.type === 'corral') {
      group.corral_name = loc.corralName;
      group.feedlot_name = loc.feedlotName;
    } else {
      group.plot_name = loc.plotName;
    }
  }

  /**
   * Resolve (amount, currency) from the unit prices supplied. Prefers ARS when both are set.
   * Returns null if no price info was provided.
   */
  private static resolvePriceTotal(
    count: number,
    opts: {
      unit_price_ars?: number | null;
      unit_price_usd?: number | null;
      price_per_kg_ars?: number | null;
      price_per_kg_usd?: number | null;
      total_weight_kg?: number | null;
      avg_weight_kg?: number | null;
    }
  ): { amount: number; currency: Currency; quantity: number; unit: string; unitPrice: number } | null {
    // PRICE-PER-KILO path (how AR livestock is normally sold): amount =
    // total kilos × price/kg. Total kilos come from total_weight_kg, or from
    // avg_weight_kg × count. We MUST NOT fall back to count × price/kg — that
    // was the original bug (registered ~400× too little). If a $/kg price was
    // given but no weight, we can't compute and return null (no silent wrong
    // amount); the prompt instructs the agent to always capture the weight.
    const perKg = (opts.price_per_kg_ars && opts.price_per_kg_ars > 0)
      ? { price: opts.price_per_kg_ars, currency: 'ARS' as Currency }
      : (opts.price_per_kg_usd && opts.price_per_kg_usd > 0)
        ? { price: opts.price_per_kg_usd, currency: 'USD' as Currency }
        : null;
    if (perKg) {
      const totalKg = (opts.total_weight_kg && opts.total_weight_kg > 0)
        ? opts.total_weight_kg
        : (opts.avg_weight_kg && opts.avg_weight_kg > 0 ? opts.avg_weight_kg * count : null);
      if (!totalKg) return null;
      return {
        amount: Math.round(totalKg * perKg.price * 100) / 100,
        currency: perKg.currency,
        quantity: Math.round(totalKg * 100) / 100,
        unit: 'kg',
        unitPrice: perKg.price,
      };
    }

    // PER-HEAD path (existing behaviour): amount = count × price/head.
    if (opts.unit_price_ars && opts.unit_price_ars > 0) {
      return { amount: Math.round(count * opts.unit_price_ars * 100) / 100, currency: 'ARS', quantity: count, unit: 'cabeza', unitPrice: opts.unit_price_ars };
    }
    if (opts.unit_price_usd && opts.unit_price_usd > 0) {
      return { amount: Math.round(count * opts.unit_price_usd * 100) / 100, currency: 'USD', quantity: count, unit: 'cabeza', unitPrice: opts.unit_price_usd };
    }
    return null;
  }

  /**
   * Create an expense/income for a livestock movement that carried a unit price,
   * and link it back to the movement row. Side-effect only — does not throw the
   * livestock operation if the financial write fails (best-effort logging).
   */
  private async createLinkedFinancialRecord(
    userId: UserId,
    movement: LivestockMovementRow,
    kind: 'expense' | 'income',
    fieldId: number,
    plotId: number | null,
    category: LivestockCategory,
    count: number,
    breed: string | null,
    movementDate: string | null | undefined,
    pricing?: {
      price_per_kg_ars?: number | null;
      price_per_kg_usd?: number | null;
      total_weight_kg?: number | null;
      avg_weight_kg?: number | null;
    },
  ): Promise<LinkedFinancialRecord | null> {
    const price = LivestockService.resolvePriceTotal(count, {
      unit_price_ars: movement.unit_price_ars,
      unit_price_usd: movement.unit_price_usd,
      price_per_kg_ars: pricing?.price_per_kg_ars,
      price_per_kg_usd: pricing?.price_per_kg_usd,
      total_weight_kg: pricing?.total_weight_kg,
      avg_weight_kg: pricing?.avg_weight_kg,
    });
    if (!price) return null;

    const label = LIVESTOCK_CATEGORY_LABEL[category].toLowerCase();
    const breedSuffix = breed ? ` ${breed}` : '';
    const description = kind === 'expense'
      ? `Compra hacienda: ${count} ${label}${count > 1 ? 's' : ''}${breedSuffix}`
      : `Venta hacienda: ${count} ${label}${count > 1 ? 's' : ''}${breedSuffix}`;

    try {
      if (kind === 'expense') {
        const { id } = await saveExpense(
          userId,
          {
            type: 'expense',
            amount: price.amount,
            currency: price.currency,
            category: 'Hacienda',
            description,
            expenseType: 'varios',
            expenseDate: movementDate ?? null,
          },
          fieldId,
          plotId,
        );
        await this.repo.setMovementFinancialLink(movement.id, id, null);
        return { type: 'expense', id, amount: price.amount, currency: price.currency };
      }
      const { id } = await saveIncome(
        userId,
        {
          type: 'income',
          amount: price.amount,
          currency: price.currency,
          category: 'Hacienda',
          description,
          // When sold $/kg, the income reads as total kg × $/kg; otherwise per head.
          quantity: price.unit === 'kg' ? price.quantity : count,
          unit: price.unit === 'kg' ? 'kg' : label,
          unit_price: price.unitPrice,
          incomeDate: movementDate ?? null,
        },
        fieldId,
        plotId,
      );
      await this.repo.setMovementFinancialLink(movement.id, null, id);
      return { type: 'income', id, amount: price.amount, currency: price.currency };
    } catch (err) {
      // Financial write is additive — don't fail the livestock operation.
      console.error('[livestock] failed to create linked financial record', err);
      return null;
    }
  }

  /**
   * Adjunta el precio a un movimiento ya registrado (el alta/venta se guardó
   * sin precio y el usuario lo contesta en el mensaje siguiente, vía el
   * pending "¿a cuánto fue la compra?"). Crea el gasto/ingreso vinculado igual
   * que si el precio hubiera venido en la operación original.
   *
   * Sin esto, la respuesta del usuario ("la compra fue a mil pesos por vaca")
   * llegaba al agente SIN pending y Haiku la mapeaba a edit_last_expense —
   * editando el último gasto que existiera (visto live: corrompió un gasto de
   * agroquímicos en USD).
   */
  /** Deja dicho en el movimiento si espera precio (compra/venta sin precio) o no. */
  async setPricePending(userId: number, movementId: string, pending: boolean): Promise<void> {
    await this.repo.setPricePending(userId, movementId, pending);
  }

  /** Delegado para el auto-resolve de precio tardio (ver handler.setLivestockPrice). */
  async findLatestUnpricedMovement(
    userId: number,
    category?: string | null,
    movementType?: 'entrada' | 'salida' | null,
    preferPlotId?: number | null,
  ): Promise<Awaited<ReturnType<LivestockRepository['findLatestUnpricedMovement']>>> {
    return this.repo.findLatestUnpricedMovement(userId, category, movementType, preferPlotId);
  }

  /** Movimiento por id, scopeado al usuario EN la query (el id puede venir de un pending/botón). */
  async findMovementById(userId: number, movementId: string) {
    return this.repo.findMovementById(userId, movementId);
  }

  async attachPriceToMovement(
    userId: UserId,
    movementId: string,
    unitPrice: number,
    currency: Currency,
    kind: 'expense' | 'income',
  ): Promise<{ financial: LinkedFinancialRecord | null; count: number; category: LivestockCategory }> {
    const row = await this.repo.findMovementForPricing(Number(userId), movementId);
    if (!row) throw new Error('No encontré ese movimiento de hacienda para ponerle precio.');
    if (row.linked_expense_id || row.linked_income_id) {
      throw new Error('Ese movimiento ya tiene un registro financiero vinculado.');
    }

    const ars = currency === 'ARS' ? unitPrice : null;
    const usd = currency === 'USD' ? unitPrice : null;
    await this.repo.setMovementUnitPrice(movementId, ars, usd);

    // createLinkedFinancialRecord solo lee id + unit_price_* del movimiento.
    const movement = {
      id: row.id,
      unit_price_ars: ars,
      unit_price_usd: usd,
    } as unknown as LivestockMovementRow;

    const financial = await this.createLinkedFinancialRecord(
      userId, movement, kind, row.field_id, row.plot_id,
      row.category, row.count, row.breed, row.movement_date,
    );
    return { financial, count: row.count, category: row.category };
  }

  /** Get human-readable location label */
  static formatLocation(group: LivestockGroupRow): string {
    if (group.corral_name) {
      return `Corral ${group.corral_name} (${group.feedlot_name || 'Feedlot'} — ${group.field_name || ''})`;
    }
    return `${group.plot_name || '—'} (${group.field_name || ''})`;
  }

  // ========================
  // PUBLIC API
  // ========================

  /**
   * Alta desde una planilla: la ubicación ya viene resuelta y NUNCA es una
   * compra (sin gasto y sin precio pendiente). Con `count` 0 solo asegura el
   * grupo, para colgarle animales que ya estaban contados.
   */
  async importEntry(
    userId: UserId,
    loc: ResolvedLocation,
    category: LivestockCategory,
    breed: string | null,
    count: number,
    opts: { date?: string | null; weight?: number | null; notes?: string | null } = {},
  ): Promise<{ groupId: string; movementId: string | null }> {
    const group = await this.ensureGroupAtLocation(userId, loc, category, breed);
    // El peso de una fila no reemplaza el promedio de un grupo que ya existía.
    if (opts.weight && Number(group.count) === 0 && group.avg_weight_kg == null) {
      await this.repo.updateGroupMetadata(group.id, { avg_weight_kg: opts.weight });
    }
    if (count <= 0) return { groupId: group.id, movementId: null };
    const { movement } = await this.repo.applySingleMovement(Number(userId), 'entrada', group.id, count, {
      avg_weight_kg: opts.weight ?? null,
      reason: 'Importación de planilla',
      notes: opts.notes ?? null,
      movement_date: opts.date ?? null,
    });
    await this.setPricePending(Number(userId), movement.id, false);
    return { groupId: group.id, movementId: movement.id };
  }

  /**
   * Add animals to a plot or corral (compra o ingreso externo).
   * Creates the group on demand. Returns the updated group + movement.
   */
  async addAnimals(
    userId: UserId,
    opts: {
      category: string;
      count: number;
      fieldName?: string | null;
      plotName?: string | null;
      corralName?: string | null;
      breed?: string | null;
      avg_weight_kg?: number | null;
      total_weight_kg?: number | null;
      unit_price_ars?: number | null;
      unit_price_usd?: number | null;
      price_per_kg_ars?: number | null;
      price_per_kg_usd?: number | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
    },
  ): Promise<{ group: LivestockGroupRow; movement: LivestockMovementRow; created: boolean; financial?: LinkedFinancialRecord }> {
    const category = LivestockService.normalizeCategory(opts.category);
    if (!category) throw new Error(`Categoría no reconocida: "${opts.category}". Usá vaca, vaquillona, ternero, novillo, toro, etc.`);
    if (!opts.count || opts.count <= 0) throw new Error('La cantidad debe ser mayor a 0.');

    // La raza se canoniza ANTES de buscar o crear el grupo. `breed` forma parte
    // del índice único (ubicación × categoría × raza), así que sin esto "Angus",
    // "angus" y "Aberdeen Angus" arman TRES grupos en el mismo lote: el usuario
    // carga 20 y después 10, y ve dos filas en vez de una de 30.
    // Solo en el alta: remove/transfer usan el lookup indulgente ("cualquier
    // vaca en A1"), donde canonizar no cambiaría a qué grupo llegan.
    const breed = canonicalBreedName(opts.breed);

    // askWhenAmbiguous: en alta de hacienda, si no hay lote/corral explícito y
    // el usuario tiene 2+ lotes, preguntar en vez de auto-asignar al último.
    const loc = await this.resolveLocation(userId, opts.fieldName, opts.plotName, opts.corralName, { askWhenAmbiguous: true });

    // Use the strict (breed-aware) lookup for the existing check — when adding without
    // breed, this targets the "sin raza" group specifically and won't error out when
    // a same-category Angus group also exists. The lenient lookup is reserved for
    // remove/transfer/death/etc., where the user expects "any vaca at A1" semantics.
    const existing = loc.type === 'corral'
      ? await this.repo.findGroupInCorral(loc.corralId, category, breed)
      : await this.repo.findGroup(loc.plotId, category, breed);
    const created = !existing;

    const group = await this.ensureGroupAtLocation(userId, loc, category, breed, {
      avg_weight_kg: opts.avg_weight_kg,
      notes: opts.notes,
    });

    const { group: updated, movement } = await this.repo.applySingleMovement(
      Number(userId),
      'entrada',
      group.id,
      opts.count,
      {
        avg_weight_kg: opts.avg_weight_kg,
        unit_price_ars: opts.unit_price_ars,
        unit_price_usd: opts.unit_price_usd,
        reason: opts.reason ?? 'Compra / ingreso',
        notes: opts.notes,
        movement_date: opts.movement_date,
      }
    );

    this.attachLocationNames(updated, loc);

    const financial = await this.createLinkedFinancialRecord(
      userId,
      movement,
      'expense',
      loc.fieldId,
      loc.type === 'plot' ? loc.plotId : null,
      category,
      opts.count,
      opts.breed ?? null,
      opts.movement_date,
      {
        price_per_kg_ars: opts.price_per_kg_ars,
        price_per_kg_usd: opts.price_per_kg_usd,
        total_weight_kg: opts.total_weight_kg,
        avg_weight_kg: opts.avg_weight_kg,
      },
    ) ?? undefined;

    return { group: updated, movement, created, financial };
  }

  /**
   * Remove animals from a plot or corral (venta o egreso externo).
   */
  async removeAnimals(
    userId: UserId,
    opts: {
      category: string;
      count: number;
      fieldName?: string | null;
      plotName?: string | null;
      corralName?: string | null;
      breed?: string | null;
      avg_weight_kg?: number | null;
      total_weight_kg?: number | null;
      unit_price_ars?: number | null;
      unit_price_usd?: number | null;
      price_per_kg_ars?: number | null;
      price_per_kg_usd?: number | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
      /** When true (compound action), auto-pick the largest group on
       *  multi-breed ambiguity instead of throwing. */
      bulkMode?: boolean;
    },
  ): Promise<{ group: LivestockGroupRow; movement: LivestockMovementRow; financial?: LinkedFinancialRecord }> {
    const category = LivestockService.normalizeCategory(opts.category);
    if (!category) throw new Error(`Categoría no reconocida: "${opts.category}".`);
    if (!opts.count || opts.count <= 0) throw new Error('La cantidad debe ser mayor a 0.');

    const named = await this.placeOfExisting(userId, category, opts);
    let loc = await this.resolveLocation(userId, named.fieldName, named.plotName, named.corralName);
    const locLabel = loc.type === 'corral' ? `corral ${loc.corralName}` : `lote ${loc.plotName}`;

    let group = await this.findGroupAtLocation(loc, category, opts.breed ?? null, opts.bulkMode === true);
    // Lote NOMBRADO sin esa hacienda: no se descuenta de otro lugar en silencio
    // ("vendí 10 vacas del lote Norte" con vacas solo en Sur — HAC-31). Se dice
    // dónde están; el usuario confirma nombrándolo.
    if (!group && (opts.plotName || opts.corralName)) {
      const elsewhere = ((await this.repo.listGroups(Number(userId), { category: category as LivestockCategory })) ?? [])
        .filter(g => g.count > 0);
      if (elsewhere.length > 0) {
        const where = elsewhere.slice(0, 4).map(g => `${g.plot_name ?? g.corral_name ?? '—'} (${g.count})`).join(', ');
        console.log(`[INTERCEPT] remove_livestock: no hay ${category} en ${locLabel}; están en ${where} — no se descuenta de otro lugar`);
        throw new Error(`No hay ${LIVESTOCK_CATEGORY_LABEL[category] ?? category}s en el ${locLabel}. Tenés en: ${where}. Si salieron de ahí, decímelo nombrando ese lote.`);
      }
    }
    if (!group) {
      // Fallback: the resolved location is often an INHERITED context plot (the
      // last lote the user mentioned) which may not hold this category. If exactly
      // ONE plot-group of this category exists anywhere, use it — a sale of "30
      // vacas" shouldn't fail because the last message was about terneros in Sur.
      // Defensive: any failure here falls through to the original "No hay…" error.
      try {
        const candidates = (await this.repo.listGroups(Number(userId), { category: category as LivestockCategory }))
          .filter(g => g.count > 0 && g.plot_id != null && (!opts.breed || (g.breed ?? '').toLowerCase() === String(opts.breed).toLowerCase()));
        if (candidates.length === 1) {
          group = candidates[0];
          loc = {
            type: 'plot',
            fieldId: group.field_id,
            fieldName: group.field_name ?? '',
            plotId: group.plot_id as number,
            plotName: group.plot_name ?? '',
          };
        }
      } catch { /* keep group=null → original error below */ }
    }
    if (!group) {
      throw new Error(
        `No hay ${category}${opts.breed ? ` (${opts.breed})` : ''} en el ${locLabel}.`
      );
    }

    const { group: updated, movement } = await this.repo.applySingleMovement(
      Number(userId),
      'salida',
      group.id,
      opts.count,
      {
        unit_price_ars: opts.unit_price_ars,
        unit_price_usd: opts.unit_price_usd,
        reason: opts.reason ?? 'Venta / egreso',
        notes: opts.notes,
        movement_date: opts.movement_date,
      }
    );

    this.attachLocationNames(updated, loc);

    const financial = await this.createLinkedFinancialRecord(
      userId,
      movement,
      'income',
      loc.fieldId,
      loc.type === 'plot' ? loc.plotId : null,
      category,
      opts.count,
      opts.breed ?? null,
      opts.movement_date,
      {
        price_per_kg_ars: opts.price_per_kg_ars,
        price_per_kg_usd: opts.price_per_kg_usd,
        total_weight_kg: opts.total_weight_kg,
        avg_weight_kg: opts.avg_weight_kg,
      },
    ) ?? undefined;

    return { group: updated, movement, financial };
  }

  /**
   * Move animals between two locations (plot↔plot, plot↔corral, corral↔corral).
   * Or recategorize within the same location. Atomic: both groups are locked.
   */
  async transferAnimals(
    userId: UserId,
    opts: {
      category: string;
      count: number;
      sourceField?: string | null;
      sourcePlot?: string | null;
      sourceCorral?: string | null;
      destField?: string | null;
      destPlot?: string | null;
      destCorral?: string | null;
      breed?: string | null;
      destCategory?: string | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
    }
  ): Promise<{
    sourceGroup: LivestockGroupRow;
    destGroup: LivestockGroupRow;
    movement: LivestockMovementRow;
  }> {
    const category = LivestockService.normalizeCategory(opts.category);
    if (!category) throw new Error(`Categoría no reconocida: "${opts.category}".`);
    if (!opts.count || opts.count <= 0) throw new Error('La cantidad debe ser mayor a 0.');

    const destCategory = opts.destCategory
      ? LivestockService.normalizeCategory(opts.destCategory)
      : category;
    if (!destCategory) throw new Error(`Categoría destino no reconocida: "${opts.destCategory}".`);

    const from = await this.placeOfExisting(userId, category, { fieldName: opts.sourceField, plotName: opts.sourcePlot, corralName: opts.sourceCorral });
    const source = await this.resolveLocation(userId, from.fieldName, from.plotName, from.corralName);
    const dest = await this.resolveLocation(userId, opts.destField, opts.destPlot, opts.destCorral);

    // Detect same location
    const sameLocation =
      (source.type === 'plot' && dest.type === 'plot' && source.plotId === dest.plotId) ||
      (source.type === 'corral' && dest.type === 'corral' && source.corralId === dest.corralId);

    const isRecategorization = sameLocation && category !== destCategory;
    const movementType: 'transferencia' | 'recategorizacion' =
      isRecategorization ? 'recategorizacion' : 'transferencia';

    if (sameLocation && category === destCategory) {
      const locLabel = source.type === 'corral' ? 'corral' : 'lote';
      throw new Error(`El ${locLabel} origen y destino son iguales y no hay recategorización.`);
    }

    const sourceLocLabel = source.type === 'corral' ? `corral ${source.corralName}` : `lote ${source.plotName}`;

    const sourceGroup = await this.findGroupAtLocation(source, category, opts.breed ?? null);
    if (!sourceGroup) {
      throw new Error(
        `No hay ${category}${opts.breed ? ` (${opts.breed})` : ''} en el ${sourceLocLabel}.`
      );
    }

    // La raza viaja con los animales: "pasé 20 vacas del Sur al Norte" sin
    // nombrar la raza creaba en destino un grupo "Vaca" sin raza al lado del
    // "Vaca Angus" de origen, y al volverlas quedaban dos grupos en el mismo
    // lote (QA prod, 7 sep 2026). Si el usuario no dijo raza, hereda la del
    // grupo origen; en una recategorización (ternero → novillo) también.
    const destBreed = opts.breed ?? sourceGroup.breed ?? null;
    const destGroup = await this.ensureGroupAtLocation(userId, dest, destCategory, destBreed);

    const result = await this.repo.applyTransferMovement(
      Number(userId),
      movementType,
      sourceGroup.id,
      destGroup.id,
      opts.count,
      {
        reason: opts.reason ?? (isRecategorization ? 'Recategorización' : 'Transferencia'),
        notes: opts.notes,
        movement_date: opts.movement_date,
      }
    );

    this.attachLocationNames(result.sourceGroup, source);
    this.attachLocationNames(result.destGroup, dest);

    return result;
  }

  /** Record a death (baja) */
  async recordDeath(
    userId: UserId,
    opts: {
      category: string;
      count: number;
      fieldName?: string | null;
      plotName?: string | null;
      corralName?: string | null;
      breed?: string | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
    }
  ): Promise<{ group: LivestockGroupRow; movement: LivestockMovementRow }> {
    const category = LivestockService.normalizeCategory(opts.category);
    const place = category ? await this.placeOfExisting(userId, category, opts) : opts;
    return this.#singleMovement(userId, 'muerte', { ...opts, ...place });
  }

  /** Record a birth (alta) */
  async recordBirth(
    userId: UserId,
    opts: {
      category: string;
      count: number;
      fieldName?: string | null;
      plotName?: string | null;
      corralName?: string | null;
      breed?: string | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
    }
  ): Promise<{ group: LivestockGroupRow; movement: LivestockMovementRow; created: boolean }> {
    const category = LivestockService.normalizeCategory(opts.category);
    if (!category) throw new Error(`Categoría no reconocida: "${opts.category}".`);
    if (!opts.count || opts.count <= 0) throw new Error('La cantidad debe ser mayor a 0.');

    const loc = await this.resolveLocation(userId, opts.fieldName, opts.plotName, opts.corralName);
    const existing = await this.findGroupAtLocation(loc, category, opts.breed ?? null);
    const created = !existing;
    // Sin raza nombrada, el grupo que YA está ahí (HAC-5): antes se creaba uno
    // "sin raza" al lado de "Vaca Angus" y el total se duplicaba.
    const group = existing ?? await this.ensureGroupAtLocation(userId, loc, category, opts.breed ?? null);

    const { group: updated, movement } = await this.repo.applySingleMovement(
      Number(userId),
      'nacimiento',
      group.id,
      opts.count,
      {
        reason: opts.reason ?? 'Nacimiento',
        notes: opts.notes,
        movement_date: opts.movement_date,
      }
    );

    this.attachLocationNames(updated, loc);
    return { group: updated, movement, created };
  }

  /** Shared helper for death/salida-style single movements */
  async #singleMovement(
    userId: UserId,
    movementType: LivestockMovementType,
    opts: {
      category: string;
      count: number;
      fieldName?: string | null;
      plotName?: string | null;
      corralName?: string | null;
      breed?: string | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
    }
  ): Promise<{ group: LivestockGroupRow; movement: LivestockMovementRow }> {
    const category = LivestockService.normalizeCategory(opts.category);
    if (!category) throw new Error(`Categoría no reconocida: "${opts.category}".`);
    if (!opts.count || opts.count <= 0) throw new Error('La cantidad debe ser mayor a 0.');

    const loc = await this.resolveLocation(userId, opts.fieldName, opts.plotName, opts.corralName);
    const locLabel = loc.type === 'corral' ? `corral ${loc.corralName}` : `lote ${loc.plotName}`;

    const group = await this.findGroupAtLocation(loc, category, opts.breed ?? null);
    if (!group) {
      throw new Error(
        `No hay ${category}${opts.breed ? ` (${opts.breed})` : ''} en el ${locLabel}.`
      );
    }

    const { group: updated, movement } = await this.repo.applySingleMovement(
      Number(userId),
      movementType,
      group.id,
      opts.count,
      {
        reason: opts.reason ?? null,
        notes: opts.notes,
        movement_date: opts.movement_date,
      }
    );

    this.attachLocationNames(updated, loc);
    return { group: updated, movement };
  }

  /**
   * Adjust animals to an absolute count (corrección).
   * Creates the group on demand if it doesn't exist.
   */
  async adjustAnimals(
    userId: UserId,
    opts: {
      category: string;
      count: number;
      fieldName?: string | null;
      plotName?: string | null;
      corralName?: string | null;
      breed?: string | null;
      reason?: string | null;
      notes?: string | null;
      movement_date?: string | null;
    },
  ): Promise<{ group: LivestockGroupRow; movement: LivestockMovementRow; previousCount: number; created: boolean }> {
    const category = LivestockService.normalizeCategory(opts.category);
    if (!category) throw new Error(`Categoría no reconocida: "${opts.category}". Usá vaca, vaquillona, ternero, novillo, toro, etc.`);
    if (opts.count == null || opts.count < 0) throw new Error('La cantidad debe ser 0 o mayor.');

    const loc = await this.resolveLocation(userId, opts.fieldName, opts.plotName, opts.corralName);

    const existing = await this.findGroupAtLocation(loc, category, opts.breed ?? null);
    const created = !existing;
    const previousCount = existing ? Number(existing.count) : 0;

    // Sin raza nombrada, el grupo que YA está ahí (HAC-5): "hay 45 vacas" con 50
    // Angus creaba un grupo sin raza y el total daba 95.
    const group = existing ?? await this.ensureGroupAtLocation(userId, loc, category, opts.breed ?? null, {
      notes: opts.notes,
    });

    const { group: updated, movement } = await this.repo.applySingleMovement(
      Number(userId),
      'ajuste',
      group.id,
      opts.count,
      {
        reason: opts.reason ?? 'Corrección manual',
        notes: opts.notes,
        movement_date: opts.movement_date,
      }
    );

    this.attachLocationNames(updated, loc);
    return { group: updated, movement, previousCount, created };
  }

  /** List current livestock inventory */
  async listInventory(
    userId: UserId,
    opts: { fieldName?: string | null; plotName?: string | null; corralName?: string | null; category?: string | null } = {}
  ): Promise<{ groups: LivestockGroupRow[]; total: number }> {
    const filters: { fieldId?: number; plotId?: number; corralId?: number; category?: LivestockCategory } = {};

    if (opts.corralName) {
      const ref = await this.feedlotService.resolveCorral(userId, opts.corralName, opts.fieldName);
      filters.corralId = ref.corralId;
      filters.fieldId = ref.fieldId;
    } else if (opts.fieldName || opts.plotName) {
      const plot = opts.plotName
        ? await this.resolvePlot(userId, opts.fieldName ?? null, opts.plotName)
        : null;
      if (plot) {
        filters.fieldId = plot.fieldId;
        filters.plotId = plot.plotId;
      } else if (opts.fieldName) {
        const result = await this.plotDiscovery.resolve(userId, opts.fieldName, null);
        if (result.notFound) throw new Error(`No encontré el campo "${opts.fieldName}".`);
        if (result.fieldId) filters.fieldId = result.fieldId;
      }
    }

    if (opts.category) {
      const cat = LivestockService.normalizeCategory(opts.category);
      if (cat) filters.category = cat;
    }

    const groups = await this.repo.listGroups(Number(userId), filters);
    const total = groups.reduce((sum, g) => sum + Number(g.count), 0);
    return { groups, total };
  }

  /** Get movement history for a location/category group */
  async getHistory(
    userId: UserId,
    opts: { fieldName?: string | null; plotName?: string | null; corralName?: string | null; category: string; breed?: string | null }
  ): Promise<{ group: LivestockGroupRow; movements: LivestockMovementRow[] }> {
    const category = LivestockService.normalizeCategory(opts.category);
    if (!category) throw new Error(`Categoría no reconocida: "${opts.category}".`);

    if (!opts.plotName && !opts.corralName) {
      throw new Error('Necesito saber el lote o corral. Ej: "historial vacas lote A1" o "historial novillos corral 1".');
    }

    const loc = await this.resolveLocation(userId, opts.fieldName, opts.plotName, opts.corralName);
    const locLabel = loc.type === 'corral' ? `corral ${loc.corralName}` : `lote ${loc.plotName}`;

    const group = await this.findGroupAtLocation(loc, category, opts.breed ?? null);
    if (!group) {
      throw new Error(`No hay ${category} en el ${locLabel}.`);
    }
    this.attachLocationNames(group, loc);

    const movements = await this.repo.getMovementsForGroup(group.id, 50);
    return { group, movements };
  }

  async countUserMovements(userId: UserId): Promise<number> {
    return this.repo.countUserMovements(Number(userId));
  }

  async findGroupsByCategory(userId: UserId, category: string | null) {
    return this.repo.findGroupsByCategory(Number(userId), category);
  }

  async softDeleteDomainEvent(userId: UserId, eventId: number): Promise<boolean> {
    return this.repo.softDeleteDomainEvent(Number(userId), eventId);
  }

  /**
   * Undo a livestock movement by inserting a compensating row + adjusting group counts.
   * Refuses when the reversal would leave a group with negative count.
   * Ajuste is not undoable (would need previous-count history).
   */
  /**
   * "perdón, quise decir 20" justo después de un alta o nacimiento: corrige la
   * cantidad de ESE movimiento en vez de registrar otro (prod 12 oct 2026: 9
   * vaquillonas + "quise decir 20" quedaron en 29). Devuelve null si el último
   * movimiento no es corregible (viejo, de otro tipo, revertido, otra categoría)
   * y el caller sigue por el camino normal.
   */
  async correctLatestEntryCount(
    userId: UserId,
    newCount: number,
    category?: string | null,
  ): Promise<{ category: string; location: string; oldCount: number; newCount: number; total: number; expense: { amount: number; currency: string } | null } | null> {
    const m = await this.repo.findLatestMovementWithin(Number(userId), 30);
    if (!m || !m.dest_group_id || m.reverses_movement_id || m.already_reversed) return null;
    if (m.movement_type !== 'entrada' && m.movement_type !== 'nacimiento') return null;
    const group = await this.repo.getGroupById(m.dest_group_id);
    if (!group) return null;
    if (category && String(category).toLowerCase() !== String(group.category).toLowerCase()) return null;
    const location = group.corral_name ? `Corral ${group.corral_name}` : `${group.plot_name ?? ''} (${group.field_name})`;
    const label = LIVESTOCK_CATEGORY_LABEL[group.category as keyof typeof LIVESTOCK_CATEGORY_LABEL] ?? group.category;
    if (newCount === m.count) {
      return { category: label, location, oldCount: m.count, newCount, total: Number(group.count), expense: null };
    }
    const r = await withTransaction(() =>
      this.repo.correctEntryMovementCount(Number(userId), m.id, m.count, newCount));
    console.log(`[LIVESTOCK] corrección de cantidad: movimiento ${m.id} ${m.count} → ${newCount} (grupo ${group.id})`);
    return { category: label, location, oldCount: m.count, newCount, total: r.groupCount, expense: r.expense };
  }

  /** Texto único de una reversa hecha (botón o pedido escrito). */
  static formatReversal(r: { label: string; notes?: string }): string {
    const lines = [r.label, ...(r.notes ? r.notes.split('\n') : [])].filter(Boolean).map(l => `• ${l}`);
    return `↩️ *Movimiento deshecho*\n\n${lines.join('\n')}\n\n_El movimiento original queda en el historial._`;
  }

  async undoMovement(userId: UserId, movementId: string): Promise<{ reversed: boolean; label: string; notes?: string }> {
    // Todo junto: la reversa, la plata vinculada y los animales (HAC-11/17).
    return withTransaction(() => this.undoMovementInner(userId, movementId));
  }

  /** Lo que acompaña a una reversa: borra el gasto/ingreso vinculado y revive los animales. */
  private async undoSideEffects(
    userId: UserId,
    m: { id: string; linked_expense_id: number | null; linked_income_id: number | null },
  ): Promise<string> {
    const notes: string[] = [];
    const money = await this.repo.softDeleteLinkedMoney(Number(userId), m);
    const fmt = (x: { amount: number; currency: string }) =>
      `${x.currency === 'USD' ? 'US$' : '$'}${x.amount.toLocaleString('es-AR')}`;
    if (money.expense) notes.push(`Gasto asociado de ${fmt(money.expense)}: borrado.`);
    if (money.income) notes.push(`Ingreso asociado de ${fmt(money.income)}: borrado.`);
    const revived = await this.repo.reviveAnimalsOfMovement(Number(userId), m.id);
    if (revived > 0) notes.push(`${revived} animal${revived === 1 ? '' : 'es'} con caravana volvió a estar activo.`);
    if (notes.length) console.log(`[LIVESTOCK] reversa ${m.id}: ${notes.join(' ')}`);
    return notes.join('\n');
  }

  private async undoMovementInner(userId: UserId, movementId: string): Promise<{ reversed: boolean; label: string; notes?: string }> {
    const m = await this.repo.findMovementById(Number(userId), movementId);
    if (!m) throw new Error('No encontré el movimiento.');

    if (m.movement_type === 'ajuste') {
      throw new Error('Los ajustes manuales no se pueden deshacer automáticamente.');
    }

    // Dos taps del botón de deshacer (doble toque, retry de Telegram, solape de
    // deploy) aplicaban dos contra-asientos y descuadraban el inventario en
    // silencio. El chequeo acá da el mensaje; el índice único
    // `uq_movement_single_reversal` es la red si dos taps entran a la vez.
    if (m.already_reversed) {
      throw new Error('Ese movimiento ya fue revertido.');
    }
    if (m.reverses_movement_id) {
      throw new Error('Ese movimiento ES una reversa — revertirlo volvería al estado anterior. Registrá el movimiento que corresponda.');
    }

    if (m.movement_type === 'entrada' || m.movement_type === 'nacimiento') {
      if (!m.dest_group_id) throw new Error('Movimiento sin grupo destino — no se puede deshacer.');
      const g = await this.repo.getGroupById(m.dest_group_id);
      if (!g || g.count < m.count) {
        throw new Error(`No se puede deshacer: actualmente hay ${g?.count ?? 0} animales, restaría a un negativo.`);
      }
      await this.repo.applySingleMovement(Number(userId), 'salida', m.dest_group_id, m.count, {
        reason: `Reversa del movimiento ${m.id}`, reverses_movement_id: m.id, created_by: Number(userId),
      });
      const extra = await this.undoSideEffects(userId, m);
      return { reversed: true, label: `Stock: ${headsLabel(m.count, g.category)} descontad${/a$/i.test(String(g.category)) ? 'as' : 'os'} de ${groupPlace(g)}.`, notes: extra };
    }

    if (m.movement_type === 'salida' || m.movement_type === 'muerte') {
      if (!m.source_group_id) throw new Error('Movimiento sin grupo origen — no se puede deshacer.');
      await this.repo.applySingleMovement(Number(userId), 'entrada', m.source_group_id, m.count, {
        reason: `Reversa del movimiento ${m.id}`, reverses_movement_id: m.id, created_by: Number(userId),
      });
      const extra = await this.undoSideEffects(userId, m);
      const src = await this.repo.getGroupById(m.source_group_id);
      return { reversed: true, label: `Stock: ${headsLabel(m.count, src?.category ?? null)} de vuelta${src ? ` en ${groupPlace(src)}` : ''}.`, notes: extra };
    }

    if (m.movement_type === 'transferencia' || m.movement_type === 'recategorizacion') {
      if (!m.source_group_id || !m.dest_group_id) {
        throw new Error('Movimiento de transferencia incompleto — no se puede deshacer.');
      }
      const destGroup = await this.repo.getGroupById(m.dest_group_id);
      if (!destGroup || destGroup.count < m.count) {
        throw new Error(`No se puede deshacer: el destino tiene ${destGroup?.count ?? 0} animales, restaría a un negativo.`);
      }
      await this.repo.applyTransferMovement(
        Number(userId),
        m.movement_type,
        m.dest_group_id,
        m.source_group_id,
        m.count,
        { reason: `Reversa del movimiento ${m.id}`, reverses_movement_id: m.id, created_by: Number(userId) },
      );
      return { reversed: true, label: `Stock: ${headsLabel(m.count, destGroup.category)} volvieron a donde estaban.` };
    }

    throw new Error('Tipo de movimiento no se puede deshacer.');
  }
}
