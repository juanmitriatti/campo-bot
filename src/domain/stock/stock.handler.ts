import { withTransaction } from '../../config/db.js';
import { paymentFollowUp, readPaymentIntent } from '../financial/payment.service.js';
import { isAmbiguousStockSpend, mentionsPurchase } from '../../utils/lexicon.js';
import { dismissButton } from '../../middleware/dismiss-button.js';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import type { StockRow, StockRenderCtx } from './stock-renderers.js';
import { StockService } from './stock.service.js';
import { isLow as isLowStock } from './stock-renderers.js';
import { formatDateAR } from '../../utils/date.js';
import { saveExpense } from '../../services/expenses.js';
import { PlotDiscoveryService } from '../plots/plot-discovery.service.js';
import type { UserId, User, UserSettings, ParsedCommand, HandlerResponse } from '../../types/index.js';

const stockService = new StockService();

/** El gasto de una compra no se pudo guardar: la compra entera se deshace. */
class PurchaseExpenseError extends Error {}

export class StockHandler {
  private plotDiscovery = new PlotDiscoveryService();

  async handleCommand(
    cmd: ParsedCommand,
    userId: UserId,
    _user: User,
    _settings: UserSettings,
  ): Promise<HandlerResponse> {
    try {
      switch (cmd.command) {
        case 'create_warehouse': return await this.createWarehouse(cmd, userId);
        case 'list_warehouses': return await this.listWarehouses(cmd, userId);
        case 'add_stock': return await this.addStock(cmd, userId);
        case 'remove_stock': return await this.removeStock(cmd, userId);
        case 'adjust_stock': return await this.adjustStock(cmd, userId);
        case 'check_stock': return await this.checkStock(cmd, userId);
        case 'stock_history': return await this.stockHistory(cmd, userId);
        case 'set_min_stock': return await this.setMinStock(cmd, userId);
        case 'check_low_stock': return await this.checkLowStock(userId);
        default:
          return { messages: ['Comando de stock no reconocido.'] };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error en operación de stock';
      return { messages: [`❌ ${msg}`] };
    }
  }

  private async createWarehouse(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const name = cmd.warehouseName as string || cmd.product as string;
    if (!name) return { messages: ['Necesito el nombre del depósito. Ej: "crear depósito Galpón Norte en campo X"'] };

    const { warehouse } = await stockService.createWarehouse(userId, name, cmd.fieldName as string);
    return {
      messages: [`🏭 Depósito *${warehouse.name}* creado correctamente.`],
    };
  }

  private async listWarehouses(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const warehouses = await stockService.listWarehouses(userId, cmd.fieldName as string);

    if (warehouses.length === 0) {
      return { messages: ['No tenés depósitos registrados. Se creará uno automáticamente al cargar stock.'] };
    }

    const productCounts = await stockService.getWarehouseProductCounts(userId);
    const lines = warehouses.map(w => {
      const count = productCounts.get(w.id) || 0;
      const countLabel = count > 0 ? ` — ${count} producto${count > 1 ? 's' : ''}` : '';
      return `  📦 *${w.name}* (${w.field_name})${countLabel}`;
    });
    return {
      messages: [`🏭 *Depósitos*\n\n${lines.join('\n')}`],
    };
  }

  private async addStock(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const product = cmd.product as string;
    const quantity = cmd.quantity as number;
    const unit = cmd.unit as string;

    if (cmd.__directionConfirmed !== true && cmd.unit_price_ars == null && cmd.unit_price_usd == null
        && product && quantity > 0 && unit && isAmbiguousStockSpend(cmd.originalText as string | null)) {
      return this.askStockDirection(cmd, product, quantity, unit);
    }

    // Unified pending-action guard. When the user says "Cargá stock" without
    // specifying product/quantity/unit, persist the partial cmd and let the
    // SlotExtractor merge the next message. Same pattern as fertilization.
    const missing: string[] = [];
    if (!product) missing.push('product');
    if (!quantity || quantity <= 0) missing.push('quantity');
    if (!unit) missing.push('unit');
    if (missing.length > 0) {
      const askParts: string[] = [];
      if (missing.includes('product')) askParts.push('¿qué producto?');
      if (missing.includes('quantity')) askParts.push('¿qué cantidad?');
      if (missing.includes('unit')) askParts.push('¿qué unidad? (lt, kg, bolsas...)');
      const askPrompt = `📦 Cargar stock — me faltan datos: ${askParts.join(' ')}`;
      return {
        messages: [askPrompt],
        sideEffects: {
          setPendingActivity: {
            command: 'add_stock',
            data: { ...cmd },
            missing,
            askPrompt,
          },
        },
      };
    }

    // "compré 200 lt de glifosato para el Norte": el insumo entra al depósito
    // del campo, pero el GASTO es del lote que nombró el usuario. Antes la
    // tool no tenía lote y el gasto nacía a nivel campo: "gastos del Norte"
    // no lo veía y "Para revisar" lo marcaba como gasto sin lote (P1-3, QA
    // sep 2026). Un lote que no resuelve no frena la carga: queda en el log.
    let plotId: number | null = null;
    let plotLabel = '';
    let fieldNameForStock = cmd.fieldName as string | undefined;
    if (cmd.plotName) {
      const resolved = await this.plotDiscovery.resolveFromNames(userId, (cmd.fieldName as string) ?? null, cmd.plotName as string);
      if (resolved.plotId) {
        plotId = resolved.plotId;
        plotLabel = resolved.plotName ?? String(cmd.plotName);
        if (!fieldNameForStock && resolved.fieldName) fieldNameForStock = resolved.fieldName;
      } else {
        console.warn(`[INTERCEPT] add_stock: lote "${cmd.plotName}" no resuelto — gasto a nivel campo`);
      }
    }

    // Compra con precio: el stock y el gasto se guardan JUNTOS o no se guarda
    // ninguno. Antes iban por separado y, si el gasto fallaba, el insumo quedaba
    // en el depósito sin su costo y el usuario no se enteraba.
    const answeredPrice = Number((cmd as Record<string, unknown>).unit_price ?? (cmd as Record<string, unknown>).unitPrice);
    const answeredUsd = (cmd as Record<string, unknown>).currency === 'USD';
    const unitPriceArs = (cmd.unit_price_ars as number | undefined)
      ?? (answeredPrice > 0 && !answeredUsd ? answeredPrice : undefined);
    const unitPriceUsd = (cmd.unit_price_usd as number | undefined)
      ?? (answeredPrice > 0 && answeredUsd ? answeredPrice : undefined);
    let expenseLine = '';
    let purchaseExpense: { id: number; amount: number; currency: string } | null = null;
    let saved: Awaited<ReturnType<typeof stockService.addStock>>;
    try {
      saved = await withTransaction(async () => {
        const added = await stockService.addStock(userId, product, quantity, unit, {
          fieldName: fieldNameForStock as string,
          warehouseName: cmd.warehouseName as string,
          category: cmd.category as string,
          reason: cmd.reason as string,
        });
        if (unitPriceArs || unitPriceUsd) {
          const price = unitPriceArs ?? unitPriceUsd!;
          const currency = unitPriceArs ? 'ARS' : 'USD';
          const totalAmount = quantity * price;
          let expense: { id?: number } | null = null;
          try {
            expense = await saveExpense(
              userId,
              {
                category: 'Insumos',
                description: `Compra insumo: ${quantity} ${unit} de ${product}`,
                amount: totalAmount,
                currency,
                expenseType: 'insumo',
                product,
                quantity,
                unit,
                unit_price: price,
              },
              added.item.field_id ?? null,
              plotId,
            );
          } catch (err) {
            throw new PurchaseExpenseError((err as Error).message);
          }
          if (!expense?.id) throw new PurchaseExpenseError('saveExpense no devolvió id');
          await stockService.linkMovementToExpense(added.movement.id, expense.id);
          purchaseExpense = { id: expense.id, amount: totalAmount, currency };
          const moneyLabel = currency === 'USD'
            ? `USD ${totalAmount.toLocaleString('es-AR')}`
            : `$${totalAmount.toLocaleString('es-AR')}`;
          expenseLine = `\n  💰 Gasto registrado: ${moneyLabel}${plotLabel ? ` · 📍 Lote ${plotLabel}` : ''}`;
        }
        return added;
      });
    } catch (err) {
      if (!(err instanceof PurchaseExpenseError)) throw err;
      console.error(`[STOCK_HANDLER] compra de ${product}: falló el gasto, se deshizo también el stock — ${err.message}`);
      return {
        messages: [`❌ No pude registrar la compra de ${product}: falló el gasto, así que *tampoco cargué el stock*. No quedó nada a medias. Probá de nuevo.`],
        saveFailed: true,
      };
    }
    const { item, created } = saved;

    const newLabel = created ? ' (nuevo)' : '';
    const plural = (n: number, u: string) => (u === 'bolsa' && Number(n) !== 1 ? 'bolsas' : u);
    const stockMsg =
      `📥 *Stock registrado*\n\n` +
      `  📦 *${item.name}*${newLabel}\n` +
      `  ➕ ${quantity} ${unit}\n` +
      `  📊 Total: *${item.current_quantity} ${plural(Number(item.current_quantity), item.unit)}*\n` +
      `  🏭 ${item.warehouse_name || 'Principal'} (${item.field_name || ''})` +
      expenseLine;

    // Una COMPRA sin precio: el stock ya entró, pero falta la plata. Se pregunta
    // con la pregunta abierta (el gasto se arma con la respuesta). Antes el
    // insumo quedaba en el depósito y la compra no aparecía en ningún gasto.
    const bulk = (cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true;
    if (!expenseLine && !bulk && mentionsPurchase(cmd.originalText as string | null)) {
      const unitOne = unit.replace(/s$/, '');
      const ask = `💰 ¿Cuánto pagaste por ${quantity.toLocaleString('es-AR')} ${unit} de ${item.name}? Decime el total o el precio por ${unitOne}.`;
      console.log(`[INTERCEPT] add_stock: compra sin precio (${quantity} ${unit} de ${item.name}) — se pregunta el monto`);
      return {
        messages: [],
        interactive: {
          type: 'buttons',
          body: `${stockMsg}\n\n${ask}`,
          buttons: [dismissButton('Sin precio', '👌 Listo, la compra queda sin precio: el stock ya está cargado y no registré ningún gasto. Cuando lo sepas, contame cuánto salió.', { closes: 'log_expense' })],
        },
        sideEffects: {
          setPendingActivity: {
            command: 'log_expense',
            data: {
              command: 'log_expense', quantity, unit, product: item.name, description: item.name,
              expenseType: 'insumo', category: 'Insumos', // la misma que usa la compra con precio
              plotName: plotLabel || null, fieldName: item.field_name ?? fieldNameForStock ?? null,
              // El insumo ya está en el depósito: el gasto no vuelve a ofrecer cargarlo.
              __stockLoaded: true, isPurchase: true,
            },
            missing: ['amount'],
            askPrompt: ask,
          },
        },
      };
    }

    // Compra con precio: el gasto es lo comprado; cómo se pagó se dice o se pregunta.
    const bought = purchaseExpense as { id: number; amount: number; currency: string } | null; // se asigna dentro de la transacción
    if (bought && !bulk) {
      const intent = readPaymentIntent(cmd.originalText as string | null);
      const payment = await paymentFollowUp(userId, bought.id, { ...bought, paymentCue: intent.cue === 'credit' ? 'credit' : null, isPurchase: true });
      if (payment.ask) return { messages: [payment.line ? `${stockMsg}\n${payment.line}` : stockMsg], interactive: payment.ask };
      if (payment.line) return { messages: [`${stockMsg}\n  ${payment.line}`] };
    }
    return { messages: [stockMsg] };
  }

  /** «gasté 200 litros»: no se toca el stock hasta saber si entraron o salieron. */
  private askStockDirection(cmd: ParsedCommand, product: string, quantity: number, unit: string): HandlerResponse {
    const amount = `${quantity.toLocaleString('es-AR')} ${unit} de ${product}`;
    console.log(`[INTERCEPT] add_stock ambiguo ("gasté"): se pregunta si se compraron o se usaron`);
    // En un mensaje con varias acciones no se frena (invariante 7): se avisa.
    if ((cmd as ParsedCommand & { _bulkMode?: boolean })._bulkMode === true) {
      return { messages: [`📦 No toqué el stock con los ${amount}: decime «compré …» o «usé …».`] };
    }
    // Un solo token para los dos: tocar uno consume el teclado (si no, [Los
    // compré] y después [Los usé] dejaban dos movimientos).
    const token = callbackPayloadStore.set(JSON.stringify({ ...cmd, __directionConfirmed: true }));
    return {
      messages: [],
      interactive: {
        type: 'buttons',
        body: `📦 ${amount}: ¿los *compraste* (entran al stock) o los *usaste* (salen)?`,
        buttons: [
          { id: `stkdir_in_${token}`, title: 'Los compré' },
          { id: `stkdir_out_${token}`, title: 'Los usé' },
          dismissButton('Cancelar', '👌 Listo, no toqué el stock.'),
        ],
      },
    };
  }

  private async removeStock(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const product = cmd.product as string;
    const quantity = cmd.quantity as number;
    const unit = cmd.unit as string;

    if (!product) return { messages: ['Necesito el nombre del producto. Ej: "usé 50lt de glifosato"'] };
    if (!quantity || quantity <= 0) return { messages: ['Necesito la cantidad. Ej: "usé 50lt de glifosato"'] };
    if (!unit) return { messages: ['Necesito la unidad. Ej: "usé 50lt de glifosato"'] };

    const { item } = await stockService.removeStock(userId, product, quantity, unit, {
      fieldName: cmd.fieldName as string,
      warehouseName: cmd.warehouseName as string,
      reason: cmd.reason as string,
    });

    return {
      messages: [
        `📤 *Stock descontado*\n\n` +
        `  📦 *${item.name}*\n` +
        `  ➖ ${quantity} ${unit}\n` +
        `  📊 Quedan: *${item.current_quantity} ${item.unit}*\n` +
        `  🏭 ${item.warehouse_name || 'Principal'} (${item.field_name || ''})`,
      ],
    };
  }

  private async adjustStock(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const product = cmd.product as string;
    const quantity = cmd.quantity as number;
    const unit = cmd.unit as string;

    if (!product) return { messages: ['Necesito el producto. Ej: "tengo 200lt de glifosato"'] };
    if (quantity == null || quantity < 0) return { messages: ['Necesito la cantidad actual. Ej: "tengo 200lt de glifosato"'] };
    if (!unit) return { messages: ['Necesito la unidad. Ej: "tengo 200lt de glifosato"'] };

    const { item } = await stockService.adjustStock(userId, product, quantity, unit, {
      fieldName: cmd.fieldName as string,
      warehouseName: cmd.warehouseName as string,
      reason: cmd.reason as string,
    });

    return {
      messages: [
        `📊 *Stock ajustado*\n\n` +
        `  📦 *${item.name}*\n` +
        `  📊 Cantidad actual: *${item.current_quantity} ${item.unit}*\n` +
        `  🏭 ${item.warehouse_name || 'Principal'} (${item.field_name || ''})`,
      ],
    };
  }

  private async checkStock(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    // ── Unified dispatch path: when ANY new param is present, route to handleQueryStock ──
    const hasNewParam = cmd.view != null || cmd.lowStockOnly != null || cmd.category != null
      || cmd.warehouseName != null || cmd.quantityMin != null || cmd.quantityMax != null
      || cmd.hasMinStock != null || cmd.group_by != null || cmd.aggregateMetric != null
      || cmd.compareWarehouse != null || cmd.compareCategory != null || cmd.compareField != null
      || cmd.inherit != null || cmd.sort_by != null || cmd.sort_desc != null || cmd.top_n != null;
    if (hasNewParam || (!cmd.product && !cmd.fieldName)) {
      return this.handleQueryStock(cmd, userId);
    }
    // Legacy path: single-product lookup (preserves the older response shape for that case)
    const items = await stockService.checkStock(
      userId,
      cmd.product as string,
      cmd.fieldName as string,
    );

    if (items.length === 0) {
      if (cmd.product) {
        return { messages: [`No se encontró "${cmd.product}" en el stock.`] };
      }
      return {
        messages: ['📦 No tenés stock registrado. Cargá insumos con "cargué X de Y".'],
        suggestionKey: 'stock_empty',
      };
    }

    if (items.length === 1) {
      const it = items[0];
      const minLabel = it.min_stock != null ? `  ⚠️ Mínimo: ${it.min_stock} ${it.unit}\n` : '';
      const lowWarning = isLowStock(it) ? '  🔴 *STOCK BAJO*\n' : '';
      const grainInfo = (it.grade || it.humidity_pct != null)
        ? `  🌾 ${it.grade ? `Grado: ${it.grade}` : ''}${it.grade && it.humidity_pct != null ? ' | ' : ''}${it.humidity_pct != null ? `Humedad: ${it.humidity_pct}%` : ''}\n`
        : '';
      return {
        messages: [
          `📦 *${it.name}*\n\n` +
          `  📊 Cantidad: *${it.current_quantity} ${it.unit}*\n` +
          grainInfo +
          minLabel + lowWarning +
          `  🏭 ${it.warehouse_name || 'Principal'} (${it.field_name || ''})`,
        ],
      };
    }

    // Aggregate by unit so a "cuánto en total" question gets a real summary line
    // even when units differ. Mixing lt and kg without breakdown is misleading.
    const totalsByUnit = new Map<string, number>();
    for (const it of items) {
      const unit = String(it.unit).toLowerCase();
      totalsByUnit.set(unit, (totalsByUnit.get(unit) || 0) + Number(it.current_quantity));
    }
    const totalLine = Array.from(totalsByUnit.entries())
      .map(([u, q]) => `${q.toLocaleString('es-AR')} ${u}`)
      .join(' · ');
    const summary = `\n\n📊 *Total*: ${totalLine}`;

    // Same product spread across multiple warehouses — the user asked
    // "cuánto X tengo" and we have it in N depots. Show product-focused
    // header + per-depot breakdown so they see the real picture.
    const allSameProduct = cmd.product && items.every(it => String(it.name).toLowerCase() === String(items[0].name).toLowerCase());
    if (allSameProduct) {
      const breakdown = items
        .map(it => `  • *${it.current_quantity} ${it.unit}* — ${it.warehouse_name || 'Principal'} (${it.field_name || ''})`)
        .join('\n');
      return {
        messages: [`📦 *${items[0].name}* — Total: *${totalLine}*\n\nRepartido en ${items.length} depósitos:\n${breakdown}`],
      };
    }

    // Multiple items — detail when ≤15, compact when more
    if (items.length <= 15) {
      const lines = items.map(it => {
        const minLabel = it.min_stock != null ? `  ⚠️ Mínimo: ${it.min_stock} ${it.unit}\n` : '';
        const lowWarning = isLowStock(it) ? '  🔴 *STOCK BAJO*\n' : '';
        const grainInfo = (it.grade || it.humidity_pct != null)
          ? `  🌾 ${it.grade ? `Grado: ${it.grade}` : ''}${it.grade && it.humidity_pct != null ? ' | ' : ''}${it.humidity_pct != null ? `Humedad: ${it.humidity_pct}%` : ''}\n`
          : '';
        return `📦 *${it.name}*\n` +
          `  📊 Cantidad: *${it.current_quantity} ${it.unit}*\n` +
          grainInfo +
          minLabel + lowWarning +
          `  🏭 ${it.warehouse_name || 'Principal'} (${it.field_name || ''})`;
      });

      return {
        messages: [`📦 *Inventario* (${items.length} productos)\n\n${lines.join('\n\n')}${summary}`],
      };
    }

    const lines = items.map(it => {
      const low = isLowStock(it) ? ' 🔴' : '';
      const grain = it.grade ? ` [G${it.grade}${it.humidity_pct != null ? ` H${it.humidity_pct}%` : ''}]` : '';
      return `  • *${it.name}*: ${it.current_quantity} ${it.unit}${grain}${low} — ${it.warehouse_name} (${it.field_name})`;
    });

    return {
      messages: [`📦 *Inventario* (${items.length} productos)\n\n${lines.join('\n')}${summary}`],
    };
  }

  private async stockHistory(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const product = cmd.product as string;
    if (!product) return { messages: ['Necesito el producto. Ej: "movimientos de glifosato"'] };

    const { item, movements } = await stockService.getStockHistory(
      userId, product, cmd.fieldName as string,
    );

    if (movements.length === 0) {
      return { messages: [`No hay movimientos de *${item.name}*.`] };
    }

    const typeEmoji: Record<string, string> = { entrada: '📥', salida: '📤', ajuste: '📊' };
    const lines = movements.map(m => {
      const emoji = typeEmoji[m.movement_type] || '📋';
      const sign = m.movement_type === 'salida' ? '-' : m.movement_type === 'entrada' ? '+' : '=';
      const date = formatDateAR(m.movement_date as string | Date);
      const reason = m.reason ? ` (${m.reason})` : '';
      const notes = m.notes ? ` | ${m.notes}` : '';
      return `  ${emoji} ${date}: ${sign}${m.quantity} ${item.unit}${reason}${notes}`;
    });

    return {
      messages: [
        `📋 *Movimientos de ${item.name}*\n` +
        `  📊 Stock actual: ${item.current_quantity} ${item.unit}\n\n` +
        lines.join('\n'),
      ],
    };
  }

  private async setMinStock(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const product = cmd.product as string;
    const minStock = cmd.quantity as number;

    if (!product) return { messages: ['Necesito el producto. Ej: "stock mínimo de glifosato 50lt"'] };
    if (minStock == null || minStock < 0) return { messages: ['Necesito la cantidad mínima.'] };

    const item = await stockService.setMinStock(userId, product, minStock, cmd.fieldName as string);

    return {
      messages: [
        `⚠️ *Stock mínimo configurado*\n\n` +
        `  📦 *${item.name}*\n` +
        `  ⚠️ Alerta cuando baje de: ${minStock} ${item.unit}\n` +
        `  📊 Stock actual: ${item.current_quantity} ${item.unit}`,
      ],
    };
  }

  private async checkLowStock(userId: UserId): Promise<HandlerResponse> {
    const items = await stockService.getLowStockItems(userId);

    if (items.length === 0) {
      return { messages: ['✅ No hay productos con stock bajo.'] };
    }

    const lines = items.map(it => {
      const pct = it.min_stock ? Math.round((it.current_quantity / it.min_stock) * 100) : 0;
      const color = pct <= 30 ? '🔴' : '🟡';
      return `  ${color} *${it.name}*: ${it.current_quantity} ${it.unit} (mínimo: ${it.min_stock} ${it.unit}) — ${it.warehouse_name} (${it.field_name})`;
    });

    return {
      messages: [
        `⚠️ *Alertas de stock bajo* (${items.length})\n\n${lines.join('\n')}`,
      ],
    };
  }

  // --- Unified query_stock dispatcher (same shape as financial/scouting/harvest) ---
  private async handleQueryStock(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const { pool } = await import('../../config/db.js');
    const { StockRepository } = await import('./stock.repository.js');
    const renderers = await import('./stock-renderers.js');
    const repo = new StockRepository();

    // ── 1. Multi-turn inherit ──
    // Transient flags (boolean intents that apply ONLY to the current turn) are deliberately
    // excluded so they don't pollute subsequent queries: low_stock_only, has_min_stock, view, top_n.
    // Same for compare_* (compares are always explicit per-turn).
    const TRANSIENT_KEYS = new Set(['lowStockOnly', 'hasMinStock', 'view', 'top_n',
      'compareWarehouse', 'compareCategory', 'compareField']);
    if (cmd.inherit) {
      try {
        const { rows } = await pool.query('SELECT last_stock_query FROM conversation_state WHERE user_id = $1', [userId]);
        const prev = rows[0]?.last_stock_query;
        if (prev && typeof prev === 'object') {
          for (const [k, v] of Object.entries(prev)) {
            if (TRANSIENT_KEYS.has(k)) continue;
            if (cmd[k] == null) cmd[k] = v as never;
          }
        }
      } catch { /* non-fatal */ }
    }

    const sortBy = (cmd.sort_by as 'name' | 'quantity' | 'category' | 'warehouse') || 'name';
    const sortDesc = cmd.sort_desc != null ? !!cmd.sort_desc : false;

    // ── 2. Query ──
    const rows = await repo.queryStock({
      userId: Number(userId),
      fieldName: (cmd.fieldName as string) ?? null,
      warehouseName: (cmd.warehouseName as string) ?? null,
      category: (cmd.category as string) ?? null,
      productSearch: (cmd.product as string) ?? null,
      lowStockOnly: (cmd.lowStockOnly as boolean) ?? null,
      quantityMin: (cmd.quantityMin as number) ?? null,
      quantityMax: (cmd.quantityMax as number) ?? null,
      hasMinStock: (cmd.hasMinStock as boolean) ?? null,
      sortBy, sortDesc, limit: 200,
    });

    // ── 3. Persist for multi-turn ──
    void this.saveStockQuery(userId, cmd).catch(() => {});

    // ── 4. Build scope ──
    const scopeBits: string[] = [];
    if (cmd.fieldName) scopeBits.push(`campo ${cmd.fieldName}`);
    if (cmd.warehouseName) scopeBits.push(`depósito ${cmd.warehouseName}`);
    if (cmd.category) scopeBits.push(String(cmd.category).toLowerCase());
    if (cmd.product) scopeBits.push(`"${cmd.product}"`);
    if (cmd.lowStockOnly) scopeBits.push('bajo stock');
    if (cmd.quantityMin != null) scopeBits.push(`>${cmd.quantityMin}`);
    if (cmd.quantityMax != null) scopeBits.push(`<${cmd.quantityMax}`);
    const scope = scopeBits.length > 0 ? ` — ${scopeBits.join(', ')}` : '';

    const ctx: StockRenderCtx = {
      scope,
      filters: {
        fieldName: cmd.fieldName as string | null,
        warehouseName: cmd.warehouseName as string | null,
        category: cmd.category as string | null,
        productSearch: cmd.product as string | null,
        lowStockOnly: cmd.lowStockOnly as boolean | null,
        aggregateMetric: cmd.aggregateMetric as string | null,
        groupBy: cmd.group_by as string | null,
        sortDesc,
      },
    };

    // ── 5. Determine view ──
    const view = (cmd.view as string)
      || (cmd.compareWarehouse || cmd.compareCategory || cmd.compareField ? 'compare'
        : cmd.group_by ? 'top_locations'
        : 'detail');

    // ── 6. Compare ──
    if (view === 'compare') {
      const optsB = {
        userId: Number(userId),
        fieldName: (cmd.compareField as string) ?? (cmd.fieldName as string) ?? null,
        warehouseName: (cmd.compareWarehouse as string) ?? null,
        category: (cmd.compareCategory as string) ?? (cmd.category as string) ?? null,
        productSearch: (cmd.compareProduct as string) ?? (cmd.product as string) ?? null,
        lowStockOnly: (cmd.lowStockOnly as boolean) ?? null,
        sortBy, sortDesc, limit: 200,
      };
      // If comparing products, query A also filtered by product (the original term)
      if (cmd.compareProduct) {
        const optsA = { ...optsB, productSearch: (cmd.product as string) ?? null };
        const rowsAfiltered = await repo.queryStock(optsA);
        const rowsB = await repo.queryStock(optsB);
        const labelA = (cmd.product as string) || 'A';
        const labelB = (cmd.compareProduct as string) || 'B';
        return renderers.renderStockCompare(rowsAfiltered as StockRow[], rowsB as StockRow[], labelA, labelB);
      }
      const rowsB = await repo.queryStock(optsB);
      const labelA = (cmd.warehouseName as string) || (cmd.category as string) || (cmd.fieldName as string) || (cmd.product as string) || 'A';
      const labelB = (cmd.compareWarehouse as string) || (cmd.compareCategory as string) || (cmd.compareField as string) || (cmd.compareProduct as string) || 'B';
      return renderers.renderStockCompare(rows as StockRow[], rowsB as StockRow[], labelA, labelB);
    }

    // ── 7. Empty + proactive hint ──
    if (rows.length === 0) {
      const all = await repo.queryStock({ userId: Number(userId), limit: 200 });
      const cats = new Set<string>(); const whs = new Set<string>(); const prods = new Set<string>();
      for (const r of all) { cats.add(r.category); if (r.warehouse_name) whs.add(r.warehouse_name); prods.add(r.name); }
      return renderers.renderEmpty(ctx, { categories: [...cats], warehouses: [...whs], products: [...prods] });
    }

    // ── 8. Dispatch ──
    switch (view) {
      case 'aggregate': return renderers.renderStockAggregate(rows as StockRow[], ctx);
      case 'max': return renderers.renderStockExtreme(rows as StockRow[], ctx, 'max');
      case 'min': return renderers.renderStockExtreme(rows as StockRow[], ctx, 'min');
      case 'avg': return renderers.renderStockAvg(rows as StockRow[], ctx);
      case 'rank': return renderers.renderStockRank(rows as StockRow[], ctx, (cmd.top_n as number) || 5);
      case 'top_locations': return renderers.renderStockTopLocations(rows as StockRow[], ctx);
      case 'detail':
      default: return renderers.renderStockDetail(rows as StockRow[], ctx);
    }
  }

  private async saveStockQuery(userId: UserId, cmd: ParsedCommand): Promise<void> {
    const { pool } = await import('../../config/db.js');
    const KEEP = ['fieldName', 'warehouseName', 'category', 'product', 'lowStockOnly',
      'quantityMin', 'quantityMax', 'hasMinStock',
      'view', 'aggregateMetric', 'sort_by', 'sort_desc', 'top_n', 'group_by'];
    const persistable: Record<string, unknown> = {};
    for (const k of KEEP) if (cmd[k] !== undefined && cmd[k] !== null) persistable[k] = cmd[k];
    await pool.query(
      `INSERT INTO conversation_state (user_id, last_stock_query, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET last_stock_query = $2::jsonb, updated_at = NOW()`,
      [userId, JSON.stringify(persistable)],
    );
  }
}
