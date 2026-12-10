import type { Intent, ParsedCommand } from '../../types/index.js';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';

export const CALLBACK_MAP: Record<string, ParsedCommand> = {
  // Main menu options
  'menu_gastos': { command: 'show_expense_menu' },
  'menu_ingresos': { command: 'show_income_menu' },
  'menu_agro': { command: 'show_agro_menu' },
  'menu_campos': { command: 'show_fields_menu' },
  'menu_clima': { command: 'weather_full' },
  'menu_lluvia': { command: 'show_rain_menu' },
  'menu_reportes': { command: 'show_reports_menu' },
  'menu_config': { command: 'show_alerts' },
  'menu_ayuda': { command: 'help' },
  'menu_dolar': { command: 'dollar' },
  'menu_documentos': { command: 'show_documents_menu' },
  // Sub-menu: Gastos
  'cmd_resumen_mensual': { command: 'monthly_result' },
  'cmd_reporte_mensual': { command: 'monthly_report' },
  'cmd_borrar_ultimo_gasto': { command: 'delete_last' },
  // Sub-menu: Ingresos
  'cmd_ingresos_mes': { command: 'monthly_result' },
  'cmd_reporte_ingresos': { command: 'monthly_report' },
  'cmd_borrar_ultimo_ingreso': { command: 'delete_last_income' },
  // Sub-menu: Lluvia
  'cmd_registrar_lluvia': { command: 'prompt_rainfall' },
  'cmd_reporte_lluvia': { command: 'rainfall_report' },
  // Sub-menu: Campos
  'cmd_listar_campos': { command: 'list_fields' },
  'cmd_agregar_campo': { command: 'prompt_add_field' },
  'cmd_agregar_lote': { command: 'prompt_add_plot' },
  // Sub-menu: Reportes
  'cmd_reporte_semanal': { command: 'weekly_report' },
  'cmd_exportar_csv': { command: 'export_csv' },
  'cmd_reporte_agro': { command: 'generate_agro_report' },
  'cmd_pdf_cuaderno': { command: 'generate_agro_report' },
  'cmd_pdf_campania': { command: 'share_report', reportType: 'campaign' },
  'cmd_pdf_gastos': { command: 'share_report', reportType: 'financial' },
  'cmd_historial_lote': { command: 'query_plot_history' },
  // Post-acción hacienda / stock (botones de "¿y ahora?")
  'cmd_listar_hacienda': { command: 'list_livestock' },
  'cmd_ver_stock': { command: 'check_stock' },
  // Back to main menu
  'back_menu': { command: 'menu' },
  // Salida de "no entendí" (unknown-fallback.ts): soporte y carga guiada
  'cmd_soporte': { command: 'support' },
  // "Asignar productor" tras crear un campo: abre la pregunta "¿Quién trabaja <campo>?" como pending.
  'cmd_asignar_productor': { command: 'set_field_person', askProductor: true },
  'cmd_formulario': { command: 'open_form' },
  // Help category sections
  'help_gastos': { command: 'help_section', helpSection: 'help_gastos' },
  'help_actividades': { command: 'help_section', helpSection: 'help_actividades' },
  'help_lluvia': { command: 'help_section', helpSection: 'help_lluvia' },
  'help_cosecha': { command: 'help_section', helpSection: 'help_cosecha' },
  'help_hacienda': { command: 'help_section', helpSection: 'help_hacienda' },
  'help_campos': { command: 'help_section', helpSection: 'help_campos' },
  'help_reportes': { command: 'help_section', helpSection: 'help_reportes' },
  'help_editar': { command: 'help_section', helpSection: 'help_editar' },
  'help_config': { command: 'help_section', helpSection: 'help_config' },
  // Formulario picker — abre Mini App para siembra / cosecha
  'form_open_sow': { command: 'open_form_sow' },
  'form_open_harvest': { command: 'open_form_harvest' },
  'form_open_expense': { command: 'open_form_expense' },
  'form_open_income': { command: 'open_form_income' },
  'form_open_activity': { command: 'open_form_activity' },
  'form_open_livestock': { command: 'open_form_livestock' },
  'form_open_field_person': { command: 'open_form_field_person' },
  'form_open_application_order': { command: 'open_form_application_order' },
  'cmd_ordenes_aplicacion': { command: 'list_application_orders' },
  // Document upload entry points
  'doc_upload_factura': { command: 'start_document_upload', documentType: 'factura' },
  'doc_upload_remito': { command: 'start_document_upload', documentType: 'remito' },
  // Flow entry points (intercepted early in controller, here as documentation/fallback)
  'flow_new_expense': { command: 'start_flow', flow: 'expense_flow' },
  'flow_new_income': { command: 'start_flow', flow: 'income_flow' },
  'flow_new_field': { command: 'start_flow', flow: 'field_flow' },
  'flow_new_rainfall': { command: 'start_flow', flow: 'rainfall_flow' },
  'flow_new_activity': { command: 'start_flow', flow: 'activity_flow' },
  // Flow control (intercepted early in controller)
  'flow_confirm': { command: 'flow_confirm' },
  'flow_cancel': { command: 'flow_cancel' },
  'flow_skip': { command: 'flow_skip' },
  'flow_back': { command: 'flow_back' },
};

export class InteractiveRouter {
  route(callbackId: string): Intent | null {
    const cmd = CALLBACK_MAP[callbackId];
    if (cmd) return { type: 'command', data: cmd };

    // Dynamic callbacks: cmd_historial_<plotId> → query_plot_history with plotId
    const historialMatch = callbackId.match(/^cmd_historial_(\d+)$/);
    if (historialMatch) {
      return { type: 'command', data: { command: 'query_plot_history', plotId: parseInt(historialMatch[1], 10) } };
    }

    // Weather city pick: wcity_<token> → weather_full with the chosen locality +
    // provincia (resuelve a exact). El token apunta a {c,p} en callbackPayloadStore
    // (respeta el límite de 64 bytes de callback_data de Telegram).
    const wcityMatch = callbackId.match(/^wcity_([A-Za-z0-9_-]+)$/);
    if (wcityMatch) {
      const payload = callbackPayloadStore.get(wcityMatch[1]);
      if (payload) {
        try {
          const { c, p } = JSON.parse(payload) as { c: string; p: string };
          if (c) return { type: 'command', data: { command: 'weather_full', city: c, province: p ?? null } };
        } catch {
          // fall through to null
        }
      }
    }

    // Campo de una lluvia: rainfld_<token>_<i> → {mm, eventDate, fields[i]} (AGR-5).
    const rainTokMatch = callbackId.match(/^rainfld_([A-Za-z0-9_-]{8})_(\d+)$/);
    if (rainTokMatch) {
      try {
        const resolved = callbackPayloadStore.get(rainTokMatch[1]);
        if (resolved === null) throw new Error('token vencido o ajeno');
        const p = JSON.parse(resolved) as { mm: number; eventDate: string | null; fields: string[]; another?: boolean };
        const fieldName = p.fields?.[Number(rainTokMatch[2])];
        if (fieldName && Number(p.mm) > 0) {
          return { type: 'command', data: { command: 'log_rainfall', fieldName, mm: Number(p.mm), eventDate: p.eventDate ?? undefined, ...(p.another ? { __rainConfirmed: true } : {}) } as never };
        }
      } catch {
        console.log(`[INTERCEPT] rainfld sin token vigente: ${callbackId.slice(0, 40)}`);
      }
    }

    // Legacy (teclados viejos): rain_field_<fieldName>_<mm> → log_rainfall with field + mm
    const rainMatch = callbackId.match(/^rain_field_(.+)_(\d+(?:\.\d+)?)$/);
    if (rainMatch) {
      return { type: 'command', data: { command: 'log_rainfall', fieldName: rainMatch[1], mm: parseFloat(rainMatch[2]) } };
    }

    // Lote de caravanas: animal_batch_move_<token> / animal_batch_cancel_<token>.
    // El token resuelve a {batchId} en callbackPayloadStore — un UUID no entra
    // cómodo en los 64 bytes de callback_data de Telegram.
    const animalBatchMatch = callbackId.match(/^animal_batch_(move|cancel)_([A-Za-z0-9_-]+)$/);
    if (animalBatchMatch) {
      // El token resuelve al UUID del batch. Si expiró, `batchId` queda null y
      // el handler contesta que la lectura ya no está disponible — nunca aplica
      // sobre un batch adivinado.
      const batchId = callbackPayloadStore.get(animalBatchMatch[2]);
      return {
        type: 'command',
        data: {
          command: animalBatchMatch[1] === 'move' ? 'animal_batch_move' : 'animal_batch_cancel',
          batchId,
        },
      };
    }

    // Batched callbacks: rain_batch_<fieldName>_<tokenOrBase64> → log_rainfall_batch.
    // El builder ahora registra el payload en callbackPayloadStore (límite de 64
    // bytes de Telegram). Sin token vigente (o de otro usuario) el botón está vencido.
    const rainBatchMatch = callbackId.match(/^rain_batch_(.+)_([A-Za-z0-9_-]{8})$/);
    if (rainBatchMatch) {
      try {
        const resolved = callbackPayloadStore.get(rainBatchMatch[2]);
        if (resolved === null) throw new Error('token vencido o ajeno');
        const json = Buffer.from(resolved, 'base64url').toString('utf-8');
        const items = JSON.parse(json) as Array<{ mm: number; date: string | null }>;
        if (Array.isArray(items) && items.length > 0) {
          return {
            type: 'command',
            data: { command: 'log_rainfall_batch', fieldName: rainBatchMatch[1], items },
          };
        }
      } catch {
        // fall through to null
      }
    }

    // Costo de cosecha (migración 120): harvest_cost_yes_<plotCropId> → el
    // handler sin montos deja el pending machine-readable y pregunta.
    const costMatch = callbackId.match(/^harvest_cost_yes_(\d+)$/);
    if (costMatch) {
      return { type: 'command', data: { command: 'log_harvest_costs', plotCropId: Number(costMatch[1]) } };
    }

    // Comando completo guardado por token (cmdtok_<token>): un botón que repite
    // la operación del usuario con el dato que faltaba ya puesto (p. ej. el lote
    // de unas cargas — AGR-11). Sin token vigente el botón está vencido.
    // «gasté 200 litros»: el mismo comando guardado, como carga o como consumo.
    const stockDirection = callbackId.match(/^stkdir_(in|out)_([A-Za-z0-9_-]{8})$/);
    if (stockDirection) {
      const stored = callbackPayloadStore.get(stockDirection[2]);
      if (stored !== null) {
        const cmd = JSON.parse(stored) as Record<string, unknown>;
        if (stockDirection[1] === 'out') cmd.command = 'remove_stock';
        return { type: 'command', data: cmd as never };
      }
      console.log(`[INTERCEPT] stkdir sin token vigente: ${callbackId.slice(0, 40)}`);
    }

    const cmdTokMatch = callbackId.match(/^cmdtok_([A-Za-z0-9_-]{8})$/);
    if (cmdTokMatch) {
      try {
        const resolved = callbackPayloadStore.get(cmdTokMatch[1]);
        if (resolved === null) throw new Error('token vencido o ajeno');
        const cmd = JSON.parse(resolved) as Record<string, unknown>;
        if (typeof cmd.command === 'string') return { type: 'command', data: cmd as never };
      } catch {
        console.log(`[INTERCEPT] cmdtok sin token vigente: ${callbackId.slice(0, 40)}`);
      }
    }

    // Sow+harvest offer: sowharv_<token> → el harvest_crop ENTERO (camiones,
    // fecha, ha, rinde por ha) con _autoSow, para que el handler registre la
    // siembra que falta primero (P1-3). Antes el botón llevaba en base64 solo
    // lote/cultivo/rinde total y "Sí, registrar" perdía camiones y fecha y
    // decía "registrada" igual (AGR-7). Sin token vigente el botón está vencido.
    const sowHarvMatch = callbackId.match(/^sowharv_([A-Za-z0-9_-]{8})$/);
    if (sowHarvMatch) {
      try {
        const resolved = callbackPayloadStore.get(sowHarvMatch[1]);
        if (resolved === null) throw new Error('token vencido o ajeno');
        const cmd = JSON.parse(resolved) as Record<string, unknown>;
        if (cmd.crop) {
          return { type: 'command', data: { ...cmd, command: 'harvest_crop', _autoSow: true } as never };
        }
      } catch {
        console.log(`[INTERCEPT] sowharv sin token vigente: ${callbackId.slice(0, 40)}`);
      }
    }

    // Botones de categoría: cat_pick_<exp|inc>_<token>_<categoryId>,
    // cat_new_<exp|inc>_<token>, cat_sim_use_<exp|inc>_<token>_<categoryId> y
    // cat_sim_new_<exp|inc>_<token>_<nombre>. El token (8 chars, ver
    // callback-payload-store) resuelve al gasto/ingreso pendiente y solo lo
    // resuelve el usuario al que se le mandó el botón. Hasta oct 2026 el router
    // aceptaba el payload INLINE si el token no existía: un botón armado a mano
    // con el campo/lote de otro usuario guardaba el gasto ahí (AIS-1). Token
    // vencido o ajeno → payload null → el handler contesta "botón vencido".
    // pick/sim_use terminan en el id numérico de la categoría; new no tiene
    // cola; sim_new termina en un nombre (que puede tener "_"), así que ahí el
    // token se toma de 8 chars exactos.
    const catMatch =
      callbackId.match(/^cat_(pick|sim_use)_(exp|inc)_([A-Za-z0-9_-]+)_(\d+)$/)
      ?? callbackId.match(/^cat_(new)_(exp|inc)_([A-Za-z0-9_-]+)()$/)
      ?? callbackId.match(/^cat_(sim_new)_(exp|inc)_([A-Za-z0-9_-]{8})_(.+)$/);
    if (catMatch) {
      const [, action, k, token, tail] = catMatch;
      const kind = k === 'exp' ? 'expense' : 'income';
      const payload = callbackPayloadStore.get(token);
      if (payload === null) console.log(`[INTERCEPT] botón de categoría sin token vigente: ${callbackId.slice(0, 40)}`);
      if (action === 'pick' && tail) {
        return { type: 'command', data: { command: 'pick_category', kind, payload, categoryId: tail } };
      }
      if (action === 'new' && !tail) {
        return { type: 'command', data: { command: 'create_category', kind, payload } };
      }
      if (action === 'sim_use' && tail) {
        return { type: 'command', data: { command: 'category_similar_use', kind, payload, categoryId: tail } };
      }
      if (action === 'sim_new' && tail) {
        return { type: 'command', data: { command: 'category_similar_new', kind, payload, newName: tail } };
      }
    }

    // Category similarity: cancel
    if (callbackId === 'cat_sim_cancel') {
      return {
        type: 'command',
        data: { command: 'category_similar_cancel' },
      };
    }

    // Bulk plot assignment after a compound — V2 (any kind, any count).
    // Format: bap2_<tokenOrBase64>_<plotId>
    //   plotId="0" → leave at field-level
    //   byKindMap = { expense?: number[], income?: number[], activity?: number[], ... }
    // El builder registra el payload en callbackPayloadStore y embebe solo el
    // token (límite Telegram 64 bytes). Sin token vigente el botón está vencido.
    const bap2Match = callbackId.match(/^bap2_([A-Za-z0-9_-]+)_(\d+)$/);
    if (bap2Match) {
      try {
        const resolvedBap2 = callbackPayloadStore.get(bap2Match[1]);
        if (resolvedBap2 === null) throw new Error('token vencido o ajeno');
        const decoded = JSON.parse(Buffer.from(resolvedBap2, 'base64url').toString('utf-8')) as Record<string, unknown>;
        // La cola de registros que todavía hay que preguntar viaja en el botón.
        const { __next: nextRecords, __progress: progress, ...byKind } = decoded;
        const plotId = parseInt(bap2Match[2], 10);
        return {
          type: 'command',
          data: {
            command: 'assign_bulk_plot',
            plotId: plotId === 0 ? null : plotId,
            records: byKind as Record<string, number[]>,
            nextRecords: Array.isArray(nextRecords) ? nextRecords : [],
            progress: progress ?? null,
          },
        };
      } catch {
        // fall through
      }
    }

    // Legacy bulk plot assignment (V1 — expenses + incomes only). Kept for
    // in-flight buttons rendered before V2 ship.
    const bapMatch = callbackId.match(/^bap_(\d+)_([\d,]+|n)_([\d,]+|n)$/);
    if (bapMatch) {
      const plotId = parseInt(bapMatch[1], 10);
      const expenseIds = bapMatch[2] === 'n' ? [] : bapMatch[2].split(',').map(s => parseInt(s, 10)).filter(n => !Number.isNaN(n));
      const incomeIds = bapMatch[3] === 'n' ? [] : bapMatch[3].split(',').map(s => parseInt(s, 10)).filter(n => !Number.isNaN(n));
      return {
        type: 'command',
        data: {
          command: 'assign_bulk_plot',
          plotId: plotId === 0 ? null : plotId,
          records: { expense: expenseIds, income: incomeIds },
        },
      };
    }

    // Gap 4 — pick location for sanidad/repro/pesaje
    // Format: lv_pick_loc_<kind>_<payload>_<plotIdOrNull>_<corralIdOrNull>
    const pickLocMatch = callbackId.match(/^lv_pick_loc_(health|repro|weigh)_/);
    if (pickLocMatch) {
      const kind = pickLocMatch[1];
      const rest = callbackId.slice(`lv_pick_loc_${kind}_`.length);
      const parts = rest.split('_');
      if (parts.length >= 3) {
        const corralIdStr = parts[parts.length - 1];
        const plotIdStr = parts[parts.length - 2];
        const payload = parts.slice(0, -2).join('_');
        return {
          type: 'command',
          data: { command: 'livestock_pick_location', kind, payload, plotIdStr, corralIdStr },
        };
      }
    }

    // Gap 5 — apply animals_affected (all/skip)
    // Format: lv_animals_<mode>_<kind>_<payload>
    if (callbackId.startsWith('lv_animals_all_') || callbackId.startsWith('lv_animals_skip_')) {
      const mode = callbackId.startsWith('lv_animals_all_') ? 'all' : 'skip';
      const prefix = `lv_animals_${mode}_`;
      const rest = callbackId.slice(prefix.length);
      const underscoreIdx = rest.indexOf('_');
      if (underscoreIdx > 0) {
        return {
          type: 'command',
          data: {
            command: 'livestock_apply_animals',
            kind: rest.slice(0, underscoreIdx),
            payload: rest.slice(underscoreIdx + 1),
            mode,
          },
        };
      }
    }

    // Gap 3 — create-and-continue (corral / plot / feedlot / field)
    const createMatch = callbackId.match(/^lv_create_(corral|plot|feedlot|field)_continue_/);
    if (createMatch) {
      const subType = createMatch[1];
      return {
        type: 'command',
        data: {
          command: 'livestock_create_continue',
          subType,
          payload: callbackId.slice(`lv_create_${subType}_continue_`.length),
        },
      };
    }
    if (callbackId === 'lv_create_cancel') {
      return { type: 'command', data: { command: 'livestock_create_cancel' } };
    }

    // Trigo sin cosecha registrada + soja nueva: "Sí, ya se cosechó" → soja de 2da.
    if (callbackId.startsWith('sow_after_harvest_')) {
      return { type: 'command', data: { command: 'sow_after_harvest_confirm', payload: callbackId.slice('sow_after_harvest_'.length) } };
    }

    // Guard anti-pisada de campaña (sembrar cultivo distinto en lote con activa)
    if (callbackId.startsWith('sow_replace_')) {
      if (callbackId === 'sow_replace_cancel') {
        return { type: 'command', data: { command: 'sow_replace_cancel' } };
      }
      return {
        type: 'command',
        // sow_replace_<token>[_<motivo>]: el motivo del cierre sin cosecha viaja en el id.
        data: {
          command: 'sow_replace_confirm',
          payload: callbackId.slice('sow_replace_'.length, 'sow_replace_'.length + 8),
          reason: callbackId.slice('sow_replace_'.length + 9) || null,
        },
      };
    }

    // "Metí 10 terneros al corral" con terneros existentes en otro lote:
    // ¿mover o alta nueva? (barrido de agentes Ago 2026 — el alta duplicaba
    // inventario en silencio).
    const moveMatch = callbackId.match(/^lv_move_(yes|new)_(.+)$/);
    if (moveMatch) {
      return {
        type: 'command',
        data: {
          command: 'livestock_move_choice',
          moveChoice: moveMatch[1],
          payload: moveMatch[2],
        },
      };
    }

    // Deterministic lote-vs-feedlot choice (token from callbackPayloadStore).
    const locTypeMatch = callbackId.match(/^lv_loc_(lote|feedlot)_(.+)$/);
    if (locTypeMatch) {
      return {
        type: 'command',
        data: {
          command: 'livestock_place_choice',
          placeChoice: locTypeMatch[1] === 'feedlot' ? 'feedlot' : 'lote',
          payload: locTypeMatch[2],
        },
      };
    }
    // Specific corral choice: lv_loc_corralpick_<token> (token carries the corral).
    if (callbackId.startsWith('lv_loc_corralpick_')) {
      return {
        type: 'command',
        data: {
          command: 'livestock_place_corral',
          payload: callbackId.slice('lv_loc_corralpick_'.length),
        },
      };
    }

    // Gap 8 — post-action shortcuts
    if (callbackId.startsWith('lv_post_stock_')) {
      const rest = callbackId.slice('lv_post_stock_'.length);
      const parts = rest.split('_');
      return { type: 'command', data: { command: 'livestock_post_stock', plotIdStr: parts[0], corralIdStr: parts[1] } };
    }
    if (callbackId.startsWith('lv_post_weigh_')) {
      return { type: 'command', data: { command: 'livestock_post_weigh', groupId: callbackId.slice('lv_post_weigh_'.length) } };
    }
    if (callbackId.startsWith('lv_post_gdpv_')) {
      return { type: 'command', data: { command: 'livestock_post_gdpv', groupId: callbackId.slice('lv_post_gdpv_'.length) } };
    }
    if (callbackId.startsWith('lv_post_health_hist_')) {
      return { type: 'command', data: { command: 'livestock_post_health_hist', groupId: callbackId.slice('lv_post_health_hist_'.length) } };
    }
    if (callbackId.startsWith('lv_post_repro_hist_')) {
      return { type: 'command', data: { command: 'livestock_post_repro_hist', groupId: callbackId.slice('lv_post_repro_hist_'.length) } };
    }
    if (callbackId === 'lv_post_resumen_mes') {
      // El botón HACE lo que dice (antes contestaba "escribí resumen del mes").
      return { type: 'command', data: { command: 'financial_report', period: 'month' } };
    }
    if (callbackId.startsWith('lv_post_undo_movement_')) {
      // Por el mismo camino que "deshacé eso" escrito: muestra el movimiento y
      // pide confirmación (antes revertía con un toque, sin preguntar).
      return { type: 'command', data: { command: 'revert_livestock_movement', movementId: callbackId.slice('lv_post_undo_movement_'.length) } };
    }
    if (callbackId.startsWith('lv_post_undo_event_')) {
      return { type: 'command', data: { command: 'livestock_post_undo_event', eventId: callbackId.slice('lv_post_undo_event_'.length) } };
    }
    if (callbackId.startsWith('lv_post_new_event_')) {
      // format: lv_post_new_event_<groupId>_<subKind>
      const rest = callbackId.slice('lv_post_new_event_'.length);
      const lastUnderscore = rest.lastIndexOf('_');
      if (lastUnderscore > 0) {
        return {
          type: 'command',
          data: { command: 'livestock_post_new_event', groupId: rest.slice(0, lastUnderscore), subKind: rest.slice(lastUnderscore + 1) },
        };
      }
    }

    // Recordatorio — desambiguación AM/PM: remt_<token>_<HH:MM>
    const remtMatch = callbackId.match(/^remt_([A-Za-z0-9_-]+)_(\d{2}:\d{2})$/);
    if (remtMatch) {
      const payload = callbackPayloadStore.get(remtMatch[1]);
      if (payload) {
        try {
          const { d, dd } = JSON.parse(payload) as { d: string; dd: string };
          return { type: 'command', data: { command: 'create_reminder', description: d, due_date: dd, due_time: remtMatch[2] } };
        } catch { /* fall through */ }
      }
      // Token vencido o payload corrupto → pipeline aplica STALE_BUTTON_ITEM
      console.log(`[INTERCEPT] remt_ token vencido o payload inválido: ${callbackId}`);
      return null;
    }

    // Recordatorio — hora pasada hoy: remtmw_<token>_si|no
    const remtmwMatch = callbackId.match(/^remtmw_([A-Za-z0-9_-]+)_(si|no)$/);
    if (remtmwMatch) {
      if (remtmwMatch[2] === 'no') {
        // Usuario eligió no reprogramar — respuesta amigable vía noop_reminder_cancel
        console.log(`[reminders] remtmw_ no: usuario canceló la reprogramación de recordatorio`);
        return { type: 'command', data: { command: 'noop_reminder_cancel' } };
      }
      const payload = callbackPayloadStore.get(remtmwMatch[1]);
      if (!payload) {
        console.log(`[INTERCEPT] remtmw_ token vencido: ${callbackId}`);
        return null; // → STALE_BUTTON_ITEM
      }
      try {
        const { d, dd, t } = JSON.parse(payload) as { d: string; dd: string; t: string };
        const next = new Date(dd + 'T12:00:00');
        next.setDate(next.getDate() + 1);
        const tomorrow = next.toISOString().slice(0, 10);
        return { type: 'command', data: { command: 'create_reminder', description: d, due_date: tomorrow, due_time: t } };
      } catch {
        console.log(`[INTERCEPT] remtmw_ payload corrupto: ${callbackId}`);
        return null; // → STALE_BUTTON_ITEM
      }
    }

    return null;
  }
}
