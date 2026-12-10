/**
 * tips-catalog.ts — Catálogo de tips contextuales de primera vez.
 *
 * Cada tip enseña UNA capacidad relacionada con la acción que el usuario
 * ACABA de hacer (descubrimiento por goteo, no tutorial). Reglas del motor
 * (tip-engine.ts): máximo TIPS_MAX_PER_DAY por día (default 1), cada tip se
 * muestra UNA sola vez en la vida del usuario, y solo tras acciones exitosas.
 *
 * Convenciones del catálogo:
 *  - `triggerCommands`: comandos (post-router) que habilitan el tip. Un
 *    comando puede disparar varios tips — salen en días distintos, en orden.
 *  - `requiresFeature`: si el tip enseña una feature gateada por plan
 *    (stock/livestock/docs), el motor la verifica antes de mostrarlo — nunca
 *    invitar a algo que el plan no tiene.
 *  - El texto es UNA línea, arranca con 💡 y muestra el fraseo EXACTO que el
 *    usuario puede copiar. Sin explicaciones largas.
 *
 * Para agregar un tip: entrada acá + nada más (el motor y el router ya están
 * cableados). Mantener las keys estables — son el registro de "ya visto".
 */

export interface Tip {
  /** Estable — se persiste en user_settings.tips_shown. */
  key: string;
  /** Comandos que lo habilitan (nombre post-router, ej 'log_expense'). */
  triggerCommands: string[];
  /** Texto completo del tip (una línea, empieza con 💡). */
  text: string;
  /** Feature gateada que el tip enseña (se valida el plan antes de mostrar). */
  requiresFeature?: import('../types/index.js').FeatureKey;
  /** Condición extra sobre el estado del usuario (ej: "tiene un campo sin
   * ubicación"). false → el tip se saltea SIN marcarse visto (puede aplicar
   * más adelante). Best-effort: un throw cuenta como false. */
  condition?: (userId: number) => Promise<boolean>;
  /** Texto armado con datos del usuario (reemplaza a `text`); null → se saltea sin marcarse visto. */
  dynamicText?: (userId: number) => Promise<string | null>;
}

export const TIPS_CATALOG: Tip[] = [
  // ── Productor de cada campo ────────────────────────────────────────────
  {
    // Descubrimiento: tras "mis campos", solo si NINGÚN campo suyo tiene productor, con un campo real.
    key: 'productor_campo',
    triggerCommands: ['list_fields'],
    text: '💡 Podés anotar quién trabaja cada campo.',
    dynamicText: async (userId: number) => {
      const { pool } = await import('../config/db.js');
      const { rows } = await pool.query(
        `SELECT f.name FROM fields f
          WHERE f.user_id = $1 AND f.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM field_people fp JOIN fields f2 ON f2.id = fp.field_id
                             WHERE f2.user_id = $1 AND f2.deleted_at IS NULL AND fp.deleted_at IS NULL)
          ORDER BY f.id LIMIT 1`,
        [userId],
      );
      const name = (rows[0] as { name?: string } | undefined)?.name;
      return name ? `💡 Podés anotar quién trabaja cada campo. Probá: *el campo ${name} lo trabaja Juan Pérez*` : null;
    },
  },
  // ── Setup ──────────────────────────────────────────────────────────────
  {
    // El alta en compound crea el campo SIN ciudad a propósito (para no
    // bloquear las tools siguientes) — este tip es el follow-up que faltaba:
    // nada volvía a ofrecer cargar la ubicación (test de usuario Ago 2026).
    key: 'ubicar_campo',
    triggerCommands: ['add_field', 'add_plots_batch', 'set_plot_area', 'sow_crop'],
    text: '💡 Un campo tuyo quedó *sin ubicación* — decime "El campo <nombre> está en <localidad>" y te habilito el clima y las alertas de lluvia para esa zona.',
    condition: async (userId: number) => {
      const { pool } = await import('../config/db.js');
      const { rows } = await pool.query(
        `SELECT 1 FROM fields WHERE user_id = $1 AND deleted_at IS NULL AND (city IS NULL OR city = '') LIMIT 1`,
        [userId],
      );
      return rows.length > 0;
    },
  },
  // ── Gastos / ingresos ──────────────────────────────────────────────────
  {
    key: 'audio',
    triggerCommands: ['log_expense', 'log_income'],
    text: '💡 También podés mandarme un *audio*: decí "gasté 20 mil en gasoil" hablando y lo registro igual.',
  },
  {
    key: 'query_gastos',
    triggerCommands: ['log_expense'],
    text: '💡 Preguntame *"cuánto gasté este mes"* o *"gastos del lote X"* — tus números siempre a mano.',
  },
  {
    key: 'factura_foto',
    triggerCommands: ['log_expense'],
    text: '💡 Sacale una *foto a la factura* y mandámela — leo el monto y el proveedor solos.',
    requiresFeature: 'documents',
  },
  {
    key: 'pizarra',
    triggerCommands: ['log_income', 'harvest_crop'],
    text: '💡 Preguntame *"a cuánto está la soja"* o mandá *"pizarra"* — te doy los precios de Rosario al día.',
  },
  {
    key: 'balance',
    triggerCommands: ['log_income'],
    text: '💡 Mandá *"cómo venimos de plata"* y te armo el balance del mes (ingresos − gastos, ARS y USD).',
  },

  // ── Agro: siembra / cosecha / labores ──────────────────────────────────
  {
    key: 'que_sembrado',
    triggerCommands: ['sow_crop'],
    text: '💡 Preguntame *"qué tengo sembrado"* cuando quieras — te muestro todos los cultivos activos por lote.',
  },
  {
    key: 'recordatorio',
    triggerCommands: ['sow_crop', 'log_spraying', 'log_fertilization', 'log_tillage'],
    text: '💡 ¿Labor a futuro? Decime *"acordame el sábado de fumigar"* y te aviso ese día.',
  },
  {
    key: 'stock_insumos',
    triggerCommands: ['log_spraying', 'log_fertilization'],
    text: '💡 Cargá tus insumos ("compré 100 lt de glifosato") y cuando fumigues te ofrezco *descontar el stock* solo.',
    requiresFeature: 'stock',
  },
  {
    key: 'cargas_camion',
    triggerCommands: ['harvest_crop'],
    text: '💡 En la cosecha podés pasarme los camiones: *"Pérez 28000 kg a Cargill, Gómez 30000 a ACA"* — llevo la cuenta por acopio.',
  },
  {
    key: 'saldo_acopio',
    triggerCommands: ['query_harvest_loads'],
    text: '💡 También: *"cuánta soja tengo en Cargill"* o *"cuánto entregué a cada acopio"*.',
  },
  {
    key: 'reporte_agro',
    triggerCommands: ['harvest_crop', 'campaign_stats'],
    text: '💡 Tengo 3 reportes en PDF: resultado de campaña, gastos e ingresos y cuaderno de campo. Escribí *reportes* y te cuento qué trae cada uno.',
  },
  {
    key: 'monitoreo',
    triggerCommands: ['log_observation'],
    text: '💡 Si me das datos ("soja V3 con 15% rama negra") guardo un *monitoreo estructurado* — después pedí "cómo viene la sanidad".',
  },
  {
    key: 'obs_natural',
    triggerCommands: ['log_observation'],
    text: '💡 Tus notas se consultan: preguntame *"qué anoté esta semana"* o *"observaciones del lote X"*.',
  },
  {
    key: 'scouting_queries',
    triggerCommands: ['log_crop_scouting'],
    text: '💡 Sobre tus monitoreos podés preguntarme: *"presión de plagas"*, *"qué malezas aparecieron"* o *"cuál es el lote más sano"*.',
  },

  // ── Lluvia / clima ──────────────────────────────────────────────────────
  {
    key: 'lluvia_mes',
    triggerCommands: ['log_rainfall'],
    text: '💡 Preguntame *"cuánto llovió este mes"* o *"lluvias del año"* — llevo el acumulado por campo.',
  },
  {
    key: 'clima',
    triggerCommands: ['log_rainfall', 'sow_crop'],
    text: '💡 Mandá *"clima"* y te doy el pronóstico de tu zona (o *"clima en Pergamino"* para otra).',
  },

  // ── Hacienda ────────────────────────────────────────────────────────────
  {
    key: 'sanidad',
    triggerCommands: ['add_livestock'],
    text: '💡 Registrá la sanidad: *"vacuné las vacas contra aftosa"* — después preguntá "cuándo se vacunó".',
    requiresFeature: 'livestock',
  },
  {
    key: 'pesaje',
    triggerCommands: ['add_livestock', 'log_health_event'],
    text: '💡 Anotá pesadas: *"pesé los novillos a 380 kg"* — te calculo la ganancia diaria (GDPV) entre pesajes.',
    requiresFeature: 'livestock',
  },

  // ── Setup / general ─────────────────────────────────────────────────────
  {
    key: 'todo_junto',
    triggerCommands: ['add_plot', 'add_plots_batch'],
    text: '💡 Podés mandarme *todo junto*: "sembré soja en el Norte, gasté 80 mil en gasoil y llovieron 20mm" — registro las tres cosas.',
  },
  {
    key: 'dashboard',
    triggerCommands: ['financial_report'],
    text: '💡 Tenés un *panel web* con todos tus datos y gráficos — entrá con tu email en el sitio del bot.',
  },
];
