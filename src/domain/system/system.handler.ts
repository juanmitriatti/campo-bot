import { UserRepository } from '../users/user.repository.js';
import { PlanRepository } from '../billing/plan.repository.js';
import { pool } from '../../config/db.js';
import { buildHelpText, buildHelpMenu, HELP_SECTIONS } from './help-text.js';
import { localidadLookup } from '../../services/localidad-lookup.service.js';
import { formatLocation } from '../../middleware/pending-field-city-handler.js';
import { getSetting } from '../../services/settings.service.js';
import { interpolate } from '../../utils/template.js';
import type { FinancialService } from '../financial/financial.service.js';
import { logError } from '../../services/error-logger.js';
import { GrainPriceService, formatGrainBoard, normalizeGrainCrop } from '../../services/grain-price.service.js';
import type { UserId, User, UserSettings, ParsedCommand, HandlerResponse, InteractiveMessage, FormAction } from '../../types/index.js';

// Singleton a nivel módulo: el caché de 30 min de la pizarra vive acá.
const grainPriceService = new GrainPriceService();

/** "sábado 28/11" a partir de una fecha ISO (día calendario, sin corrimiento de zona). */
function reminderDay(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const names = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  return `${names[new Date(y, m - 1, d, 12).getDay()]} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
}

/** Confirmación única de un recordatorio: qué, cuándo, y que NO es un registro. */
function reminderCreated(description: string, dueDate: string, when: string): string {
  return `⏰ *Recordatorio creado*\n\n"${description}"\n📅 ${reminderDay(dueDate)} · ${when}\n\n_Es solo un aviso: la actividad todavía no está registrada como hecha._\n_"mis recordatorios" para ver todos._`;
}

export class SystemHandler {
  private financialService: FinancialService | null;
  private planRepo: PlanRepository;

  constructor(private userRepo: UserRepository, financialService?: FinancialService | null) {
    this.financialService = financialService ?? null;
    this.planRepo = new PlanRepository();
  }

  async handleCommand(cmd: ParsedCommand, userId: UserId, user: User, settings: UserSettings): Promise<HandlerResponse> {
    switch (cmd.command) {
      case 'greeting': {
        const nombre = user.name ? `, ${user.name}` : '';
        const botName = (await getSetting('BOT_NAME')) || 'MIA';
        const vars = { nombre, botName };

        // Onboarding: if user has no fields, guide them to create one
        if (this.financialService) {
          const fields = await this.financialService.getUserFields(userId);
          if (fields.length === 0) {
            const template = (await getSetting('GREETING_NEW_USER_MESSAGE')) || '';
            return {
              messages: [interpolate(template, vars)],
              interactive: {
                type: 'buttons',
                body: '\u00bfQuer\u00e9s crear tu primer campo?',
                buttons: [
                  { id: 'cmd_agregar_campo', title: 'Crear Campo' },
                  { id: 'menu_ayuda', title: 'Ayuda' },
                ],
              },
            };
          }

          // Tier 2: has fields but no plots → guide to create a lote
          const allPlots = await this.financialService.findAllUserPlots(userId);
          if (allPlots.length === 0) {
            const fieldName = fields[0].name || 'tu campo';
            const template = (await getSetting('GREETING_NO_PLOTS_MESSAGE')) || '';
            return {
              messages: [interpolate(template, { ...vars, fieldName })],
              interactive: {
                type: 'buttons',
                body: '\u00bfQuer\u00e9s crear tu primer lote?',
                buttons: [
                  { id: 'cmd_agregar_lote', title: 'Crear Lote' },
                  { id: 'menu_ayuda', title: 'Ayuda' },
                ],
              },
            };
          }
        }

        const template = (await getSetting('GREETING_NORMAL_MESSAGE')) || '';
        return {
          messages: [interpolate(template, vars)],
          interactive: {
            type: 'buttons',
            body: '\u00bfQu\u00e9 quer\u00e9s hacer?',
            buttons: [
              { id: 'menu_gastos', title: 'Gastos' },
              { id: 'menu_clima', title: 'Clima' },
              { id: 'back_menu', title: 'Ver Men\u00fa' },
            ],
          },
        };
      }

      case 'support': {
        // "quiero hablar con una persona" / "no me entendés nada" / botón
        // [Soporte] de la salida "no entendí" (oct 2026). Antes caía en el
        // agente o en el fallback conversacional, que sugería escribir *menú*.
        // Siempre: canal de soporte (si está cargado) + el mensaje anotado en
        // parser_errors para que el equipo lo vea en /admin (filtro por reason).
        const frustrated = cmd.frustrated === true;
        const rawText = typeof cmd.rawText === 'string' ? cmd.rawText : null;
        const reason = frustrated ? 'user_frustrated' : 'support_request';
        console.log(`[SUPPORT] user=${userId} reason=${reason} raw="${(rawText ?? '').slice(0, 80)}"`);
        if (rawText) {
          try {
            await pool.query(
              `INSERT INTO parser_errors (user_id, message, normalized_message, parser_output, error_reason, confidence, resolved_intent)
               VALUES ($1, $2, $3, $4, $5, 0, 'support')`,
              [userId, rawText, rawText.toLowerCase(), JSON.stringify({ command: 'support', frustrated }), reason],
            );
          } catch (err) {
            logError('system.handler', 'SUPPORT_LOG_FAILED', err as Error, { userId });
          }
        }
        const { getSupportLine } = await import('../../services/support-contact.js');
        const supportLine = await getSupportLine();
        const lines: string[] = [];
        if (frustrated) {
          lines.push('Perdoná, no te estoy entendiendo bien. Dejé anotado tu mensaje para que el equipo lo revise.');
        } else {
          lines.push('Dejé anotado tu pedido para que el equipo lo vea.');
        }
        if (supportLine) {
          lines.push(`${supportLine}\nEscribiles y te responde una persona.`);
        } else {
          lines.push('Una persona del equipo lo va a revisar.');
        }
        lines.push('Mientras tanto, contame con tus palabras qué querés hacer (ej: *"gasté 50 mil en gasoil"*, *"llovieron 20 mm"*) o elegí una opción:');
        return {
          messages: [lines.join('\n\n')],
          interactive: {
            type: 'buttons',
            body: '¿Qué querés hacer?',
            buttons: [
              { id: 'cmd_formulario', title: 'Cargar paso a paso' },
              { id: 'menu_ayuda', title: 'Ejemplos' },
              { id: 'back_menu', title: 'Ver menú' },
            ],
          },
        };
      }

      case 'help': {
        const helpBotName = (await getSetting('BOT_NAME')) || 'MIA';
        // Direct shortcut: "ayuda gastos" / "ayuda lluvia" / etc → jump
        // straight to that section without the category picker.
        const sectionKey = (cmd.helpSection as string) || '';
        if (sectionKey && HELP_SECTIONS[sectionKey]) {
          return { messages: [HELP_SECTIONS[sectionKey]] };
        }
        // Default: paginated category list
        const { message, interactive } = buildHelpMenu(user.name, helpBotName);
        const { getSupportLine } = await import('../../services/support-contact.js');
        const helpSupport = await getSupportLine();
        return { messages: [helpSupport ? `${message}\n\n${helpSupport}` : message], interactive };
      }

      case 'help_section': {
        const key = (cmd.helpSection as string) || '';
        if (key && HELP_SECTIONS[key]) {
          return { messages: [HELP_SECTIONS[key]] };
        }
        const helpBotName = (await getSetting('BOT_NAME')) || 'MIA';
        const { message, interactive } = buildHelpMenu(user.name, helpBotName);
        return { messages: [message], interactive };
      }

      case 'menu':
        // MAXIMO 10 filas totales: la Cloud API de WhatsApp rechaza listas mas
        // largas (el menu anterior tenia 12 -> probablemente ni se mostraba en
        // WA; en Telegram si porque renderiza distinto). Dolar y Configuracion
        // salieron (se escriben: "dolar" / via ayuda) para hacerle lugar a
        // Actividad — el flow no era descubrible desde ningun menu (QA Jul 2026).
        return {
          messages: [],
          interactive: {
            type: 'list',
            body: '\ud83d\udccb *Men\u00fa principal*\nEleg\u00ed una opci\u00f3n o escrib\u00ed directamente lo que necesit\u00e9s (ej: *dolar*, *pizarra*, *ayuda*).',
            buttonText: 'Ver opciones',
            sections: [
              {
                title: 'Registrar',
                rows: [
                  { id: 'flow_new_expense', title: '\ud83d\udcb8 Nuevo Gasto', description: 'Registrar paso a paso' },
                  { id: 'flow_new_income', title: '\ud83d\udcb0 Nuevo Ingreso', description: 'Registrar paso a paso' },
                  { id: 'flow_new_activity', title: '\ud83c\udf31 Nueva Actividad', description: 'Siembra, fumigaci\u00f3n, cosecha\u2026' },
                  { id: 'menu_documentos', title: '\ud83e\uddfe Cargar Documento', description: 'Factura o remito desde una foto' },
                ],
              },
              {
                title: 'Finanzas',
                rows: [
                  { id: 'cmd_resumen_mensual', title: '\ud83d\udcc8 Resultado Mes', description: 'Ingresos vs gastos' },
                  { id: 'menu_reportes', title: '\ud83d\udcca Reportes', description: 'Semanal, CSV, agron\u00f3mico' },
                ],
              },
              {
                title: 'Campo',
                rows: [
                  { id: 'menu_clima', title: '\u2600\ufe0f Clima', description: 'Pron\u00f3stico del tiempo' },
                  { id: 'menu_lluvia', title: '\ud83c\udf27\ufe0f Lluvia', description: 'Registrar, ver reportes' },
                  { id: 'menu_campos', title: '\ud83c\udfe1 Campos', description: 'Listar, agregar campos' },
                ],
              },
              {
                title: 'Sistema',
                rows: [
                  { id: 'menu_ayuda', title: '\u2753 Ayuda', description: 'Comandos y configuraci\u00f3n' },
                ],
              },
            ],
          },
        };

      case 'open_form':
        // Lista (no botones): WhatsApp admite 3 botones y son 6 formularios.
        return {
          messages: [],
          interactive: {
            type: 'list',
            body: '\ud83d\udcdd \u00bfQu\u00e9 quer\u00e9s cargar con formulario?',
            buttonText: 'Elegir',
            sections: [
              {
                title: 'Formularios',
                rows: [
                  { id: 'form_open_sow', title: '\ud83c\udf31 Siembra', description: 'Lote, cultivo, fecha, variedad' },
                  { id: 'form_open_harvest', title: '\ud83c\udf3e Cosecha', description: 'Rinde, humedad, cargas por cami\u00f3n' },
                  { id: 'form_open_expense', title: '\ud83d\udcb8 Gasto', description: 'Monto, categor\u00eda, lote o campo' },
                  { id: 'form_open_income', title: '\ud83d\udcb0 Ingreso', description: 'Monto, categor\u00eda, lote o campo' },
                  { id: 'form_open_activity', title: '\ud83e\uddea Labor', description: 'Fumigaci\u00f3n, fertilizaci\u00f3n, labranza, riego' },
                  { id: 'form_open_livestock', title: '\ud83d\udc04 Hacienda', description: 'Alta o compra de animales' },
                ],
              },
            ],
          },
        };

      case 'open_form_sow':
      case 'open_form_harvest':
      case 'open_form_expense':
      case 'open_form_income':
      case 'open_form_activity':
      case 'open_form_livestock': {
        const action = ({
          open_form_sow: 'sow_crop',
          open_form_harvest: 'harvest_crop',
          open_form_expense: 'log_expense',
          open_form_income: 'log_income',
          open_form_activity: 'log_activity',
          open_form_livestock: 'add_livestock',
        } as const)[cmd.command];
        // Sin mensaje propio: el \u00edtem de la oferta trae su texto y su bot\u00f3n. Si el
        // canal no puede ofrecerlo (WhatsApp sin flow_id), form-offer avisa.
        return {
          messages: [],
          sideEffects: { offerForm: { action, prefill: {}, explicit: true } },
        };
      }

      case 'edit_record_form': {
        // Corregir con el mismo formulario: se abre cargado con lo guardado y al
        // enviarlo se modifica ESE registro (forms/form-edit.ts).
        const { findEditTarget, EDIT_ACTION, editNoun, EDIT_WINDOW_DAYS } = await import('../../forms/form-edit.js');
        const kind = cmd.kind as 'sow' | 'harvest' | 'livestock';
        const { FeatureGate } = await import('../billing/feature-gate.js');
        if (!(await new FeatureGate().hasFeature(userId, kind === 'livestock' ? 'livestock' : 'agronomy'))) {
          return { messages: ['🔒 Eso no está disponible en tu plan actual.\n\nEscribí *plan* para ver las opciones.'] };
        }
        const plotName = (cmd.plotName as string | null | undefined) ?? null;
        const found = await findEditTarget(Number(userId), kind, plotName);
        if (!found) {
          console.log(`[FORM] corregir ${kind}: sin registro reciente${plotName ? ` en «${plotName}»` : ''} user=${userId}`);
          return { messages: [`No encontré una ${editNoun(kind)} de los últimos ${EDIT_WINDOW_DAYS} días${plotName ? ` en «${plotName}»` : ''} para corregir. Lo más viejo se corrige desde el panel web.`] };
        }
        return {
          messages: [],
          sideEffects: { offerForm: { action: EDIT_ACTION[kind], prefill: { ...found.prefill, _edit: found.target }, explicit: true, edit: true } },
        };
      }

      case 'resume_form':
        // Retomar un formulario conversacional a medio cargar. Lo resuelve
        // form-offer → colector conversacional (necesita el canal, que el
        // handler no tiene). Sin argumento = el último.
        return {
          messages: [],
          sideEffects: { resumeForm: { action: (cmd.formAction as FormAction | null | undefined) ?? null } },
        };

      case 'show_documents_menu':
        return {
          messages: [],
          interactive: {
            type: 'buttons',
            body: '\ud83d\udcc4 \u00bfQu\u00e9 documento quer\u00e9s cargar?\n\nSacale una foto y te registro los datos solos.',
            buttons: [
              { id: 'doc_upload_factura', title: '\ud83e\uddfe Factura' },
              { id: 'doc_upload_remito', title: '\ud83d\udccb Remito' },
              { id: 'back_menu', title: 'Volver' },
            ],
          },
        };

      case 'show_expense_menu':
        return {
          messages: [],
          interactive: {
            type: 'buttons',
            body: '\ud83d\udcb8 *Gastos* \u2014 \u00bfQu\u00e9 quer\u00e9s hacer?',
            buttons: [
              { id: 'cmd_resumen_mensual', title: 'Resumen Mensual' },
              { id: 'cmd_reporte_mensual', title: 'Reporte' },
              { id: 'cmd_borrar_ultimo_gasto', title: 'Borrar \u00daltimo' },
            ],
          },
        };

      case 'show_income_menu':
        return {
          messages: [],
          interactive: {
            type: 'buttons',
            body: '\ud83d\udcb0 *Ingresos* \u2014 \u00bfQu\u00e9 quer\u00e9s hacer?',
            buttons: [
              { id: 'cmd_ingresos_mes', title: 'Ingresos del Mes' },
              { id: 'cmd_reporte_ingresos', title: 'Reporte' },
              { id: 'cmd_borrar_ultimo_ingreso', title: 'Borrar \u00daltimo' },
            ],
          },
        };

      case 'show_rain_menu':
        return {
          messages: [],
          interactive: {
            type: 'buttons',
            body: '\ud83c\udf27\ufe0f *Lluvia* \u2014 \u00bfQu\u00e9 quer\u00e9s hacer?',
            buttons: [
              { id: 'cmd_registrar_lluvia', title: 'Registrar Lluvia' },
              { id: 'cmd_reporte_lluvia', title: 'Reporte Lluvia' },
              { id: 'back_menu', title: 'Volver' },
            ],
          },
        };

      case 'show_fields_menu':
        return {
          messages: [],
          interactive: {
            type: 'buttons',
            body: '\ud83c\udfe1 *Campos* \u2014 \u00bfQu\u00e9 quer\u00e9s hacer?',
            buttons: [
              { id: 'cmd_listar_campos', title: 'Listar Campos' },
              { id: 'cmd_agregar_campo', title: 'Agregar Campo' },
              { id: 'back_menu', title: 'Volver' },
            ],
          },
        };

      case 'show_reports_menu':
        return {
          messages: [],
          interactive: {
            type: 'list',
            body: '📊 *Reportes* — Elegí el que necesités:',
            buttonText: 'Ver Reportes',
            sections: [
              {
                title: '💰 Financiero',
                rows: [
                  { id: 'cmd_resumen_mensual', title: 'Resultado del Mes', description: 'Ingresos vs gastos del mes' },
                  { id: 'cmd_reporte_mensual', title: 'Detalle Mensual', description: 'Gastos desglosados por categoría' },
                  { id: 'cmd_reporte_semanal', title: 'Resumen Semanal', description: 'Movimientos de la semana' },
                  { id: 'cmd_exportar_csv', title: 'Exportar CSV', description: 'Descargar datos en planilla' },
                ],
              },
              {
                title: '🌱 Agronómico',
                rows: [
                  { id: 'cmd_reporte_agro', title: 'Reporte Agronómico', description: 'Actividades y observaciones' },
                  { id: 'cmd_historial_lote', title: 'Historial de Lote', description: 'Timeline completo de un lote' },
                ],
              },
              {
                title: '🌧️ Lluvias',
                rows: [
                  { id: 'cmd_reporte_lluvia', title: 'Reporte de Lluvia', description: 'Acumulados por campo y período' },
                ],
              },
            ],
          },
        };

      case 'show_agro_menu':
        return {
          messages: [],
          interactive: {
            type: 'buttons',
            body: '\ud83c\udf31 *Agronom\u00eda* \u2014 \u00bfQu\u00e9 quer\u00e9s hacer?',
            buttons: [
              { id: 'flow_new_activity', title: '\ud83c\udf31 Actividad' },
              { id: 'cmd_reporte_agro', title: 'Reporte Agro' },
              { id: 'back_menu', title: 'Volver' },
            ],
          },
        };

      case 'prompt_rainfall':
        return {
          messages: ['Para registrar lluvia, escrib\u00ed algo como:\n\n_\"Llovieron 25mm\"_\n_\"Cayeron 40 milimetros en campo norte\"_'],
        };

      case 'prompt_add_field':
        // Invariante 5: el bot\u00f3n "Crear Campo" y "crear otro campo" contestaban
        // con texto suelto ("escrib\u00ed: Agregar campo [nombre]") sin pending. El
        // nombre pelado que el usuario mandaba despu\u00e9s ("Establecimiento Roma")
        // ca\u00eda en el agente, que a veces lo tomaba como add_field y a veces
        // charlaba ("Veo que ten\u00e9s el establecimiento Roma. \u00bfQu\u00e9 necesit\u00e1s?").
        // Prod, 6 sep 2026: 5 intentos hasta dar con la forma que funcionaba.
        // El field_flow ya tiene el paso "\u00bfC\u00f3mo se llama el campo?" con validaci\u00f3n.
        return {
          messages: [],
          sideEffects: { startFlow: { state: 'field_flow', data: {} } },
        };

      case 'prompt_add_plot': {
        // Igual que "Crear Campo": la pregunta del nombre queda abierta.
        const { askPlotName } = await import('../financial/financial.handler.js');
        return askPlotName();
      }

      case 'thanks':
        return { messages: ['De nada \ud83d\udc4d Cualquier cosa, ac\u00e1 estoy.'] };

      case 'ack':
        return { messages: ['\ud83d\udc4d'] };

      case 'dollar': {
        try {
          const resp = await fetch('https://dolarapi.com/v1/dolares');
          const data = await resp.json() as Array<{ nombre: string; compra: number | null; venta: number | null; fechaActualizacion: string }>;
          let msg = '\ud83d\udcb5 *Cotizaci\u00f3n del d\u00f3lar*\n';
          // "cuánto vale el dólar blue" → solo el blue (antes listaba las siete
          // cotizaciones para cualquier pregunta). Sin tipo nombrado, todas.
          const askedDollar = String(cmd.originalText ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
          const names = (n: string) => {
            const k = n.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
            return [k, ...(k === 'bolsa' ? ['mep'] : k.startsWith('contado') ? ['ccl', 'liqui'] : [])];
          };
          const wanted = data.filter(d => names(d.nombre).some(n => new RegExp(`\\b${n.split(' ')[0]}\\b`).test(askedDollar)));
          for (const d of wanted.length > 0 ? wanted : data) {
            const fecha = new Date(d.fechaActualizacion);
            const fechaStr = String(fecha.getDate()).padStart(2, '0') + '/' + String(fecha.getMonth() + 1).padStart(2, '0') + '/' + fecha.getFullYear();
            const compra = d.compra != null ? `$${Number(d.compra).toLocaleString('es-AR')}` : '-';
            const venta = d.venta != null ? `$${Number(d.venta).toLocaleString('es-AR')}` : '-';
            msg += `\n*${d.nombre}*\nCompra: ${compra} | Venta: ${venta}\n\ud83d\udcc5 ${fechaStr}\n`;
          }
          return { messages: [msg] };
        } catch (e: unknown) {
          console.error('DOLLAR API ERROR:', (e as Error).message);
          logError('system', 'DOLLAR_API', e as Error);
          return { messages: ['No pude obtener la cotizaci\u00f3n del d\u00f3lar. Intent\u00e1 m\u00e1s tarde.'] };
        }
      }

      case 'grain_prices': {
        try {
          const requested = normalizeGrainCrop(cmd.crop as string | null);
          if (requested === 'unsupported') {
            return { messages: [`Por ahora solo tengo cotización de *soja, maíz y trigo* (Matba-Rofex no publica disponible de ${cmd.crop}).\nPedime *pizarra* para verlos.`] };
          }
          const board = await grainPriceService.getBoard();
          if (!board) {
            return { messages: ['No pude consultar la pizarra en este momento. Probá de nuevo en unos minutos.'] };
          }
          return { messages: [formatGrainBoard(board, requested)] };
        } catch (e: unknown) {
          console.error('GRAIN_PRICES ERROR:', (e as Error).message);
          logError('system', 'GRAIN_PRICES', e as Error);
          return { messages: ['No pude consultar la pizarra en este momento. Probá de nuevo en unos minutos.'] };
        }
      }

      case 'show_plan': {
        // El CTA de los feature-gates y del trial vencido dice "Escribí *plan*"
        // — este comando cierra ese loop (era un CTA roto, ronda 3 Jul 2026).
        // Costo cero, disponible con trial vencido.
        try {
          const plan = await this.planRepo.getUserPlan(userId);
          const planName = plan?.display_name ?? 'Gratis';

          let trialLine = '';
          try {
            const { rows } = await pool.query(
              `SELECT status, trial_ends_at FROM subscriptions
               WHERE user_id = $1 AND status IN ('trial','active','past_due')
               ORDER BY created_at DESC LIMIT 1`,
              [userId],
            );
            if (rows[0]?.status === 'trial' && rows[0].trial_ends_at) {
              const days = Math.ceil((new Date(rows[0].trial_ends_at).getTime() - Date.now()) / 86400000);
              trialLine = days > 0
                ? ` _(prueba — te quedan ${days} día${days === 1 ? '' : 's'})_`
                : ' _(prueba vencida)_';
            } else if (rows[0]?.status === 'past_due') {
              trialLine = ' _(pago pendiente)_';
            }
          } catch { /* sin tabla subscriptions o sin fila: mostramos solo el plan */ }

          const aiLimit = plan?.daily_ai_limit != null ? Number(plan.daily_ai_limit) : null;
          const limitLine = aiLimit ? `\n🤖 Consultas con IA por día: ${aiLimit}` : '';

          // Los planes salen del catálogo comercial — el MISMO que ve la
          // landing. Antes listaba `getAllPlans()`, así que el bot ofrecía
          // "Gratis — sin costo": un plan que dejó de venderse y al que solo
          // se cae por no pagar.
          const { getPlanCatalog } = await import('../billing/plan-catalog.service.js');
          const { plans: catalog } = await getPlanCatalog();
          const planLines = catalog.map(p => {
            const price = p.custom_pricing
              ? 'a medida'
              : `$${Number(p.price_ars ?? 0).toLocaleString('es-AR')}/mes`;
            const current = plan?.name === p.name ? ' ← tu plan' : '';
            return `• *${p.display_name}* — ${price}${current}`;
          }).join('\n');

          let base = 'https://miagro.app';
          const publicUrl = await getSetting('PUBLIC_URL');
          if (publicUrl && /^https?:\/\//.test(publicUrl)) base = publicUrl.replace(/\/$/, '');

          const { getSupportLine } = await import('../../services/support-contact.js');
          const supportLine = await getSupportLine();

          return {
            messages: [
              `📋 Tu plan: *${planName}*${trialLine}${limitLine}\n\n` +
              `*Planes disponibles:*\n${planLines}\n\n` +
              `Para cambiar de plan entrá a tu panel:\n${base}/dashboard` +
              (supportLine ? `\n\n${supportLine}` : ''),
            ],
          };
        } catch (e: unknown) {
          console.error('SHOW_PLAN ERROR:', (e as Error).message);
          logError('system', 'SHOW_PLAN', e as Error);
          return { messages: ['No pude consultar tu plan en este momento. Probá de nuevo en unos minutos.'] };
        }
      }

      case 'delete_my_account': {
        // La baja nunca se ejecuta por texto: un botón con token atado a este
        // usuario y de 10 min (callbackPayloadStore). Lo atiende el pipeline.
        const { callbackPayloadStore } = await import('../../middleware/callback-payload-store.js');
        const token = callbackPayloadStore.set(JSON.stringify({ kind: 'delete_my_account', userId: Number(userId), ts: Date.now() }));
        const { getSettingBool } = await import('../../services/settings.service.js');
        const purgeOn = (await getSettingBool('ACCOUNT_PURGE_ENABLED')) === true;
        return {
          messages: [],
          interactive: {
            type: 'buttons',
            body:
              '⚠️ *¿Querés dar de baja tu cuenta?*\n\n'
              + '• Dejás de poder usar el bot y el panel web.\n'
              + '• Se borran tu nombre, teléfono y mail.\n'
              + '• Si tenés una suscripción paga, se cancela.\n'
              + (purgeOn ? '• A los 30 días se borran también tus registros (gastos, lotes, hacienda…).\n' : '')
              + '\n'
              + 'Si querés llevarte tus datos, antes descargalos desde *Mi cuenta* en el panel web.\n\n'
              + 'Esto no se puede deshacer.',
            buttons: [
              { id: `acct_del_ok_${token}`, title: 'Sí, borrar mi cuenta' },
              { id: 'cancel_destructive', title: 'No, cancelar' },
            ],
          },
        };
      }

      case 'disable_tips': {
        await pool.query(`UPDATE user_settings SET tips_enabled = FALSE WHERE user_id = $1`, [userId]);
        return { messages: ['👍 Listo, no te muestro más consejos.\n\n_Si los querés de vuelta: "dame tips de nuevo"._'] };
      }

      case 'enable_tips': {
        await pool.query(`UPDATE user_settings SET tips_enabled = TRUE WHERE user_id = $1`, [userId]);
        return { messages: ['💡 Consejos activados de nuevo — te voy mostrando capacidades a medida que uses el bot.'] };
      }

      case 'disable_alerts': {
        await pool.query(`UPDATE user_settings SET alerts_enabled = FALSE WHERE user_id = $1`, [userId]);
        return { messages: ['👍 Listo, no te mando más alertas (clima, monitoreo, stock).\n\n_Los resúmenes y tus recordatorios siguen llegando. Para reactivarlas: "dame alertas de nuevo"._'] };
      }

      case 'enable_alerts': {
        await pool.query(`UPDATE user_settings SET alerts_enabled = TRUE WHERE user_id = $1`, [userId]);
        return { messages: ['🔔 Alertas activadas — te aviso de clima, monitoreos pendientes y stock bajo.'] };
      }

      case 'create_reminder': {
        // Promueve el slot `time` mergeado desde el pending-processor (llega como cmd.time)
        if (!cmd.due_time && typeof cmd.time === 'string') cmd.due_time = cmd.time;

        const desc = (cmd.description as string | null)?.trim();
        if (!desc) {
          // Pregunta con pending, nunca texto suelto (invariante 5 — AGR-12).
          const askWhat = '¿Qué te recuerdo y cuándo? Ej: *"el sábado a las 14:30 fumigar el lote 5"*.';
          return {
            messages: [askWhat],
            sideEffects: { setPendingActivity: { command: 'create_reminder', data: { command: 'create_reminder' }, missing: ['description'], askPrompt: askWhat } },
          };
        }
        const { createReminder, resolveFutureDate, resolveFutureTime, resolveRelativeFutureTime } = await import('../../services/reminder.service.js');
        const { getTodayISO, getNowArgentina } = await import('../../utils/date.js');

        // Offset relativo ("en un minuto / en media hora") PRIMERO y PISA al
        // agente: el modelo no tiene reloj y en prod alucinó due_time=23:59
        // para "en un minuto" (Jul 18). Mismo precedente que relative-dates
        // (el server overridea los días de semana que el agente erraba).
        const relative = resolveRelativeFutureTime(cmd.originalText as string | null)
          ?? resolveRelativeFutureTime(desc);
        if (relative && cmd.due_time && cmd.due_time !== relative.time) {
          console.log(`[INTERCEPT] reminder relative-time override: agent=${cmd.due_time} → server=${relative.time} (${relative.dueDate})`);
        }

        // Override server-side de la FECHA cuando el texto trae una frase
        // resoluble ("el sábado", "mañana", "en 3 días"): el agente aterriza
        // los weekdays corridos (+1) — mismo vicio que relative-dates en el
        // path pasado, misma cura (QA agentes Ago 2026: siendo sábado, "el
        // sábado tengo que fumigar" agendó para el domingo).
        const serverDate = resolveFutureDate(cmd.originalText as string | null) || resolveFutureDate(desc);
        if (serverDate && cmd.due_date && cmd.due_date !== serverDate) {
          console.log(`[INTERCEPT] reminder date override: agent=${cmd.due_date} → server=${serverDate}`);
        }
        // La respuesta a "¿Para cuándo?" llega como texto en due_date o como el
        // texto de la respuesta (_answerText): se resuelve con la misma regla.
        const answerText = (cmd._answerText as string | null) ?? null;
        const dueRaw = (cmd.due_date as string | null) ?? null;
        const dueDate = relative?.dueDate
          || serverDate
          || (dueRaw && /^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? dueRaw : null)
          || resolveFutureDate(dueRaw)
          || resolveFutureDate(answerText);
        if (!dueDate) {
          // Pending machine-readable con la escalera; antes era texto suelto y la
          // respuesta ("el viernes a las 10") se perdía (AGR-12).
          const askWhen = `📅 ¿Para cuándo te recuerdo "${desc}"? (ej: *el viernes a las 9*, *mañana*, *el 15/10*)`;
          return {
            messages: [askWhen],
            sideEffects: {
              setPendingActivity: {
                command: 'create_reminder',
                data: { command: 'create_reminder', description: desc, ...(cmd.due_time ? { due_time: cmd.due_time } : {}) },
                missing: ['due_date'],
                askPrompt: askWhen,
              },
            },
          };
        }

        // Hora: relativo (server) → agente (due_time) → red de seguridad
        // server-side sobre el texto. Fuera del caso relativo, el valor del
        // agente nunca se pisa; si no es HH:MM válido, se re-parsea.
        const agentTime = (cmd.due_time as string | null) ?? null;
        let resolved = relative
          ? { time: relative.time }
          : /^\d{2}:\d{2}$/.test(agentTime ?? '')
            ? { time: agentTime as string }
            : resolveFutureTime(agentTime)
              ?? resolveFutureTime(cmd.originalText as string | null)
              ?? resolveFutureTime(dueRaw)
              ?? resolveFutureTime(answerText)
              ?? resolveFutureTime(desc);

        // 1-11 sin AM/PM → botones (NUNCA adivinar, NUNCA pregunta de texto suelto)
        if (resolved && 'ambiguous' in resolved) {
          const { callbackPayloadStore } = await import('../../middleware/callback-payload-store.js');
          const pad = (n: number) => String(n).padStart(2, '0');
          const am = `${pad(resolved.hour)}:${pad(resolved.minute)}`;
          const pm = `${pad(resolved.hour + 12)}:${pad(resolved.minute)}`;
          const token = callbackPayloadStore.set(JSON.stringify({ d: desc, dd: dueDate }));
          return {
            messages: [],
            interactive: {
              type: 'buttons',
              body: `⏰ Recordatorio del ${dueDate.slice(8, 10)}/${dueDate.slice(5, 7)}: "${desc}"\n\n¿Te referís a las *${am}* o a las *${pm}*?`,
              buttons: [
                { id: `remt_${token}_${am}`, title: `🌅 ${am}` },
                { id: `remt_${token}_${pm}`, title: `🌆 ${pm}` },
              ],
            },
          };
        }

        // Salida "cuando sea"/"sin hora": crear SIN hora exacta — el tick
        // legacy avisa en la franja 07-21. Un plan de día completo no
        // necesita hora (QA agentes Ago 2026).
        const noTimeRaw = `${agentTime ?? ''} | ${(cmd.time as string | null) ?? ''} | ${(cmd.originalText as string | null) ?? ''}`;
        if (!resolved && /\b(?:cuando\s+sea|sin\s+hora|da\s+igual|cualquier\s+hora|no\s+importa(?:\s+la\s+hora)?)\b/i.test(noTimeRaw)) {
          const r0 = await createReminder(Number(userId), desc, dueDate, {});
          const dd0 = `${r0.due_date.slice(8, 10)}/${r0.due_date.slice(5, 7)}`;
          void dd0;
          return { messages: [reminderCreated(r0.description, r0.due_date, 'a la mañana')] };
        }

        // Sin hora → pending machine-readable (missing:['time']) — pero con
        // salida "cuando sea": un plan de día completo no necesita hora exacta
        // (QA agentes Ago 2026); el tick legacy avisa en la franja 07-21.
        if (!resolved) {
          const { answerButton } = await import('../../middleware/answer-button.js');
          return {
            messages: [],
            interactive: {
              type: 'buttons',
              body: `⏰ *Recordatorio* para el ${reminderDay(dueDate)}:\n"${desc}"\n\n_Lo anoto como recordatorio: no registro ninguna actividad como hecha._\n\n¿A qué hora te aviso? Tocá una opción o escribime la hora (ej: *a las 14:30*).`,
              buttons: [
                answerButton('🌅 07:00', 'a las 7 de la mañana', 'create_reminder'),
                answerButton('☀️ 12:00', 'a las 12', 'create_reminder'),
                answerButton('Cuando sea', 'cuando sea', 'create_reminder'),
              ],
            },
            sideEffects: {
              setPendingActivity: {
                command: 'create_reminder',
                data: { description: desc, due_date: dueDate },
                missing: ['time'],
                askPrompt: '⏰ ¿A qué hora te lo recuerdo? (ej: "a las 14:30", o "cuando sea")',
              },
            },
          };
        }

        const dueTime = resolved.time;
        // Hora pasada HOY → ofrecer mañana con botones (no guardar ciego)
        const now = getNowArgentina();
        const nowHM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        if (dueDate === getTodayISO() && dueTime < nowHM) {
          const { callbackPayloadStore } = await import('../../middleware/callback-payload-store.js');
          const token = callbackPayloadStore.set(JSON.stringify({ d: desc, dd: dueDate, t: dueTime }));
          return {
            messages: [],
            interactive: {
              type: 'buttons',
              body: `⏰ Las ${dueTime} de hoy ya pasaron. ¿Te lo recuerdo *mañana* a las ${dueTime}?`,
              buttons: [
                { id: `remtmw_${token}_si`, title: '👍 Sí, mañana' },
                { id: `remtmw_${token}_no`, title: '❌ No, dejalo' },
              ],
            },
          };
        }

        const r = await createReminder(Number(userId), desc, dueDate, { dueTime });
        const dd = `${r.due_date.slice(8, 10)}/${r.due_date.slice(5, 7)}`;
        void dd;
        return { messages: [reminderCreated(r.description, r.due_date, dueTime)] };
      }

      case 'noop_reminder_cancel': {
        // Tap de "❌ No, dejalo" en la pregunta de hora pasada: confirmamos que no hicimos nada.
        console.log('[reminders] noop_reminder_cancel: usuario eligió no reprogramar el recordatorio');
        return { messages: ['👍 Listo, no guardé el recordatorio.'] };
      }

      case 'list_reminders': {
        const { listReminders, formatReminderList } = await import('../../services/reminder.service.js');
        const rs = await listReminders(Number(userId));
        return { messages: [formatReminderList(rs)] };
      }

      case 'complete_reminder': {
        const { completeReminder } = await import('../../services/reminder.service.js');
        const done = await completeReminder(Number(userId), {
          id: cmd.reminderId ? Number(cmd.reminderId) : null,
          descriptionLike: (cmd.description as string | null) || null,
          cancel: cmd.cancel === true,
        });
        if (!done) return { messages: ['No encontré ese recordatorio pendiente. *mis recordatorios* para ver la lista.'] };
        return { messages: [done.status === 'cancelled' ? `🗑️ Cancelado: "${done.description}"` : `✅ Hecho: "${done.description}"`] };
      }

      case 'show_alerts': {
        const dayNames = ['Domingo', 'Lunes', 'Martes', 'Mi\u00e9rcoles', 'Jueves', 'Viernes', 'S\u00e1bado'];
        let msg = '\u2699\ufe0f *Tu configuraci\u00f3n de alertas*\n\n';
        msg += `\ud83c\udf27\ufe0f Alertas de lluvia: ${settings.rain_alerts ? '\u2705 Activado' : '\u274c Desactivado'}\n`;
        msg += `   Umbral: ${settings.rain_alert_mm || 10}mm\n`;
        msg += `\ud83d\udcb0 Alertas de presupuesto: ${settings.budget_alerts ? '\u2705 Activado' : '\u274c Desactivado'}\n`;
        msg += `\ud83d\udcca Resumen semanal: ${settings.weekly_summary ? '\u2705 Activado' : '\u274c Desactivado'}\n`;
        if (settings.weekly_summary) {
          msg += `   ${dayNames[settings.weekly_summary_day || 0]} a las ${String(settings.weekly_summary_hour || 19).padStart(2, '0')}:00\n`;
        }
        msg += `\u2705 Confirmar antes de guardar: ${settings.confirm_before_save ? 'S\u00ed' : 'No'}\n`;
        msg += `\n_Comandos: activar/desactivar lluvia, presupuesto, resumen_\n`;
        msg += `_Ej: alerta lluvia 20mm_`;
        return { messages: [msg] };
      }

      case 'set_rain_threshold':
        await this.userRepo.updateSetting(userId, 'rain_alert_mm', cmd.mm as number);
        return { messages: [`\ud83c\udf27\ufe0f Umbral de alerta de lluvia actualizado a *${cmd.mm}mm*\nVas a recibir alertas cuando se pronostiquen lluvias de ${cmd.mm}mm o m\u00e1s.`] };

      case 'enable_rain_alerts':
        await this.userRepo.updateSetting(userId, 'rain_alerts', true);
        return { messages: ['\ud83c\udf27\ufe0f Alertas de lluvia *activadas*.\nUmbral actual: ' + (settings.rain_alert_mm || 10) + 'mm'] };

      case 'disable_rain_alerts':
        await this.userRepo.updateSetting(userId, 'rain_alerts', false);
        return { messages: ['\ud83c\udf27\ufe0f Alertas de lluvia *desactivadas*.'] };

      case 'enable_budget_alerts':
        await this.userRepo.updateSetting(userId, 'budget_alerts', true);
        return { messages: ['\ud83d\udcb0 Alertas de presupuesto *activadas*.'] };

      case 'disable_budget_alerts':
        await this.userRepo.updateSetting(userId, 'budget_alerts', false);
        return { messages: ['\ud83d\udcb0 Alertas de presupuesto *desactivadas*.'] };

      case 'enable_weekly_summary':
        await this.userRepo.updateSetting(userId, 'weekly_summary', true);
        return { messages: ['\ud83d\udcca Resumen semanal *activado*.'] };

      case 'disable_weekly_summary':
        await this.userRepo.updateSetting(userId, 'weekly_summary', false);
        return { messages: ['\ud83d\udcca Resumen semanal *desactivado*.'] };

      case 'enable_monthly_summary':
        await this.userRepo.updateSetting(userId, 'monthly_summary', true);
        return { messages: ['📅 Resumen mensual *activado*.'] };

      case 'disable_monthly_summary':
        await this.userRepo.updateSetting(userId, 'monthly_summary', false);
        return { messages: ['📅 Resumen mensual *desactivado*. Para volver a recibirlo: «activar resumen mensual».'] };

      case 'set_name':
        await this.userRepo.updateSetting(userId, 'confirm_before_save', settings.confirm_before_save);
        await this.userRepo.setName(userId, cmd.name as string);
        return { messages: [`\u2705 Listo, ${cmd.name}. Ya te tengo registrado.`] };

      case 'set_city': {
        const cityInput = cmd.city as string;
        const lookupResult = localidadLookup.lookup(cityInput);

        if (lookupResult.status === 'exact') {
          const loc = lookupResult.matches[0];
          await this.userRepo.setCity(userId, loc.nombre, loc.provincia);
          return { messages: [`\ud83d\udccd Ubicaci\u00f3n guardada: *${formatLocation(loc.nombre, loc.provincia)}*\nAhora el clima va a ser de tu zona.`] };
        }

        if (lookupResult.status === 'disambiguate') {
          const options = lookupResult.matches.map(m => `\u2022 ${m.nombre}, ${m.provincia}`).join('\n');
          return { messages: [`Hay varias localidades con ese nombre:\n${options}\n\nIndic\u00e1me la provincia para guardar tu ubicaci\u00f3n.`] };
        }

        if (lookupResult.status === 'suggestions') {
          const suggestions = lookupResult.matches.map(m => `\u2022 ${m.nombre}, ${m.provincia}`).join('\n');
          return { messages: [`No encontr\u00e9 "${cityInput}". \u00bfQuisiste decir?\n${suggestions}`] };
        }

        // not_found — save as-is without province
        await this.userRepo.setCity(userId, cityInput);
        return { messages: [`\ud83d\udccd Ubicaci\u00f3n guardada: *${cityInput}*\n\u26a0\ufe0f No encontr\u00e9 esa localidad en el listado censal \u2014 la guard\u00e9 tal cual, pero el clima puede no encontrarla. Si fue un error de tipeo, escribila de nuevo (ej: *estoy en Pergamino*).`] };
      }

      case 'request_more_messages': {
        // Log the request for analytics
        try {
          const plan = await this.planRepo.getUserPlan(userId);
          const dailyCount = await this.userRepo.getDailyClaudeCount(userId);
          await pool.query(
            `INSERT INTO ai_limit_requests (user_id, plan_name, daily_count) VALUES ($1, $2, $3)`,
            [userId, plan?.name ?? 'unknown', dailyCount],
          );
        } catch {
          // Fire-and-forget
        }
        return {
          messages: [
            '\ud83d\udce9 Registramos tu solicitud de m\u00e1s mensajes.\n\n'
            + 'Tu plan actual tiene un l\u00edmite diario de mensajes con IA. '
            + 'Pod\u00e9s seguir usando comandos directos (registrar gastos, ver reportes, etc.) sin l\u00edmite.\n\n'
            + 'Para ampliar tu l\u00edmite, consult\u00e1 con el administrador sobre los planes disponibles.',
          ],
        };
      }

      default:
        return { messages: [] };
    }
  }
}
