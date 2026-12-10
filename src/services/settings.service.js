import { pool } from "../config/db.js";

/**
 * Keys that must NEVER be exposed via the dashboard API.
 */
const SECRET_KEYS = new Set([
  'OPENAI_API_KEY',
  'WHISPER_API_KEY',
  'ANTHROPIC_API_KEY',
  'DATABASE_URL',
  'WHATSAPP_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'VERIFY_TOKEN',
  'OPENWEATHER_API_KEY',
  'OPENAI_BASE_URL',
  'WHISPER_API_BASE_URL',
  'RESEND_API_KEY',
  'SENTRY_DSN',
  'SENTRY_DSN_FRONTEND',
]);

/**
 * Configurable settings with their defaults and types.
 * Only these keys can be set via the dashboard.
 */
// --- In-memory settings cache (5-min TTL) ---
const settingsCache = new Map(); // key → { value, expiresAt }
const SETTINGS_CACHE_TTL_MS = 5 * 60 * 1000;

const SETTING_DEFINITIONS = {
  // Audio
  MAX_AUDIO_DURATION_SECONDS: { default: '120', type: 'number', group: 'audio', label: 'Duración máxima de audio (seg)', description: 'Límite de duración para los audios de WhatsApp que el bot acepta transcribir. Audios más largos se rechazan.' },
  OPENAI_WHISPER_MODEL: { default: 'whisper-1', type: 'select', options: ['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe'], group: 'audio', label: 'Modelo de transcripción (STT)', description: 'Modelo de OpenAI para voz a texto. whisper-1: clásico/estable ($0.006/min). gpt-4o-mini-transcribe: mejor español, mitad de precio ($0.003/min). gpt-4o-transcribe: máxima calidad ($0.006/min). El cambio aplica en ≤5 min (cache de settings), sin deploy. El glosario agro y las correcciones de manglings aplican igual con cualquiera.' },
  SPEECH_TIMEOUT_MS: { default: '30000', type: 'number', group: 'audio', label: 'Timeout transcripción (ms)', description: 'Tiempo máximo de espera para que la API de transcripción responda antes de cancelar.' },
  AUDIO_ECHO_TRANSCRIPT: { default: 'true', type: 'boolean', group: 'audio', label: 'Eco de transcripción de audio', description: 'Tras transcribir un audio, el bot muestra "🎙️ Entendí: «...»" antes de procesar. El usuario ve qué entendió el STT y puede corregir — la mayoría de los errores de audio son transcripciones malas invisibles. Aplica a WhatsApp y Telegram.' },
  MAX_AUDIO_PER_HOUR: { default: '10', type: 'number', group: 'limits', label: 'Máx audios por hora por usuario', description: 'Rate limit de audios por usuario por hora. Previene abuso del servicio de transcripción.' },

  // AI — Legacy fallback (claude.js)
  CLAUDE_FALLBACK_MODEL: { default: 'claude-haiku-4-5-20251001', type: 'string', group: 'ai', label: 'Modelo Claude fallback legacy', description: 'Modelo usado por el parser de gastos/ingresos legacy (services/claude.js). Solo se usa si el pipeline AI-first falla.' },
  CLAUDE_FALLBACK_MAX_TOKENS: { default: '250', type: 'number', group: 'ai', label: 'Max tokens fallback legacy', description: 'Tokens máximos para la respuesta del parser legacy de gastos/ingresos.' },
  CLAUDE_FALLBACK_ENABLED: { default: 'true', type: 'boolean', group: 'ai', label: 'Claude fallback legacy habilitado', description: 'Habilita/deshabilita el parser legacy de gastos. Si está deshabilitado, solo funciona el pipeline AI-first.' },

  // AI Agent (tool_use pipeline — new)
  AGENT_ENABLED: { default: 'false', type: 'boolean', group: 'ai', label: 'AI Agent tool_use habilitado', description: 'Kill switch: true=usa tool_use (nuevo), false=usa JSON extraction (actual). Si true, AGENT_* settings aplican.' },
  AGENT_MODEL: { default: 'claude-haiku-4-5-20251001', type: 'string', group: 'ai', label: 'Modelo AI Agent', description: 'Modelo Claude para el agent tool_use.' },
  AGENT_MAX_TOKENS: { default: '1500', type: 'number', group: 'ai', label: 'Max tokens AI Agent', description: 'Tokens máximos para respuesta del agent. 1500 da margen para compounds de 4-5 tools; 400 truncaba mensajes largos (stop_reason=max_tokens).' },
  AGENT_TIMEOUT_MS: { default: '12000', type: 'number', group: 'ai', label: 'Timeout AI Agent (ms)', description: 'Timeout TOTAL del agent en ms (incluye los reintentos del SDK ante 429/529/5xx). 12000 da margen para 1-2 reintentos con backoff; con 8000 los reintentos se cortaban.' },
  AGENT_TEMPERATURE: { default: '0', type: 'number', group: 'ai', label: 'Temperature AI Agent', description: 'Temperatura del agent (0=determinista, 1=creativo). Recomendado 0 para clasificación de intención.' },
  AGENT_CACHE_TTL: { default: 'short', type: 'string', group: 'ai', label: 'TTL del prompt cache AI Agent', description: 'Duración del cache de prompt (Anthropic). "short" = 5 minutos, write cost 125% (default, ideal para sesiones cortas). "long" = 1 hora, write cost 200% pero el cache dura 12x más (ideal si hay repeat traffic dentro de 1h). Valores aceptados: short | long.' },
  AGENT_FEW_SHOT_LIMIT: { default: '5', type: 'number', group: 'ai', label: 'Cantidad de few-shots por call', description: 'Cuántos ejemplos de entrenamiento inyectar en el prompt del agente. Más ejemplos = mejor cobertura pero más tokens. Rango útil: 3-15. Default 5. Cada ejemplo ~166 tokens. Subir a 10 suma ~$0.02/día con 100 calls; a 15 suma ~$0.04/día. La selección rota diaria (md5 determinístico) así Haiku ve distintos ejemplos día a día sin invalidar cache.' },
  AGENT_OUTPUT_VALIDATION_ENABLED: { default: 'false', type: 'boolean', group: 'ai', label: '[MASTER] Validación server-side del output del agente', description: 'KILL SWITCH MAESTRO de la capa de validación post-agente. Cuando true, habilita las reglas individuales (AGENT_VALIDATE_CROP, AGENT_VALIDATE_PLOT_FIELD) que descartan entidades que el agente puso pero que el usuario nunca nombró. Si está en false, ninguna validación corre por más que las reglas individuales estén true. Para apagar TODA la capa rápido sin redeploy, ponelo en false. Cambio toma efecto en ~5 min (cache de settings).' },
  AGENT_VALIDATE_CROP: { default: 'false', type: 'boolean', group: 'ai', label: 'Validar crop del agente contra texto del usuario', description: 'Cuando true (y master AGENT_OUTPUT_VALIDATION_ENABLED=true), descarta el param crop cuando el usuario no nombró ese cultivo en su mensaje (ni un sinónimo conocido como soybean→soja, choclo→maíz). El handler entonces pregunta el cultivo en vez de aceptar lo que el agente infirió desde active_crop o suposiciones. Cambio sin redeploy: efecto en ~5 min.' },
  AGENT_VALIDATE_PLOT_FIELD: { default: 'false', type: 'boolean', group: 'ai', label: 'Validar plot/field del agente contra texto del usuario', description: 'Cuando true (y master AGENT_OUTPUT_VALIDATION_ENABLED=true), descarta el param plot/field en tools de actividad cuando el usuario no nombró ese lote/campo y no usó un pronombre explícito ("ahí", "ese lote", "el mismo", "allá"). NO se aplica a tools de creación (add_field, add_plot, rename_*, delete_*) — ahí el nombre ES la entidad nueva. Cambio sin redeploy: efecto en ~5 min.' },
  AGENT_CORRECTION_PRE_CLASSIFIER_ENABLED: { default: 'false', type: 'boolean', group: 'ai', label: 'Pre-classifier de correcciones', description: 'Cuando true, detecta patrones de corrección como "no, era en lote X" / "perdón fue soja" / "me equivoqué, era en lote Y" ANTES de invocar al agente y rutea directo a edit_last_activity. Conservador: solo los patrones más explícitos disparan, así no compite con registros legítimos. Independiente del master AGENT_OUTPUT_VALIDATION_ENABLED. Cambio sin redeploy: efecto en ~5 min.' },
  AGENT_REDUCED_CONTEXT_PROMPT_ENABLED: { default: 'false', type: 'boolean', group: 'ai', label: 'Prefijo del agente sin contexto reciente', description: 'Cuando true, omite "último lote", "último campo" y "contextos recientes" del prefijo del mensaje al agente. Ese contexto tienta al modelo a auto-completar plot/field cuando el usuario no lo nombró. Los pronombres ("ahí", "ese lote") siguen funcionando porque __last__ se resuelve server-side desde conversation_state, independiente del prompt. La lista completa de campos/lotes se mantiene para que el agente reconozca nombres que el usuario sí mencione. Independiente del master AGENT_OUTPUT_VALIDATION_ENABLED. Cambio sin redeploy: efecto en ~5 min.' },

  // AI Intent Extraction (primary pipeline — fallback when AGENT_ENABLED=false)
  AI_INTENT_ENABLED: { default: 'true', type: 'boolean', group: 'ai', label: 'Pipeline IA JSON habilitado (kill switch)', description: 'Kill switch del pipeline JSON. Si se desactiva (y AGENT_ENABLED=false), TODOS los mensajes van al pipeline regex. Usar solo en emergencia.' },
  AI_INTENT_MODEL: { default: 'claude-haiku-4-5-20251001', type: 'string', group: 'ai', label: 'Modelo para extracción de intención', description: 'Modelo Claude usado para clasificar intención del mensaje del usuario (el motor principal del bot).' },
  AI_INTENT_MAX_TOKENS: { default: '300', type: 'number', group: 'ai', label: 'Max tokens extracción de intención', description: 'Tokens máximos para la respuesta JSON del clasificador de intención.' },
  AI_INTENT_TIMEOUT_MS: { default: '5000', type: 'number', group: 'ai', label: 'Timeout extracción de intención (ms)', description: 'Tiempo máximo de espera para la clasificación IA. Si expira, cae al pipeline regex.' },
  AI_INTENT_MIN_CONFIDENCE: { default: '0.70', type: 'number', group: 'ai', label: 'Confianza mínima para aceptar intención', description: 'Umbral de confianza IA. Por debajo de este valor, el resultado se descarta y se usa regex fallback.' },
  AI_INTENT_SYSTEM_PROMPT_PREFIX: { default: 'Asistente agrícola argentino.', type: 'string', group: 'ai', label: 'Prefijo system prompt IA', description: 'Primera línea del system prompt enviado al clasificador de intención. Permite ajustar el tono sin tocar código.' },
  CONVERSATION_HISTORY_MAX_CHARS: { default: '4000', type: 'number', group: 'ai', label: 'Máx caracteres historial conversación', description: 'Cantidad máxima de caracteres del historial de conversación enviados como contexto al clasificador IA. Más caracteres = más contexto pero más tokens consumidos (~4 chars = 1 token). 0 = sin historial.' },

  // Conversational fallback
  CONVERSATIONAL_FALLBACK_ENABLED: { default: 'true', type: 'boolean', group: 'ai', label: 'Fallback conversacional habilitado', description: 'Cuando el bot no entiende un mensaje (intent=unknown), genera una respuesta breve con IA. Si se desactiva, muestra texto de ayuda estático.' },
  CONVERSATIONAL_FALLBACK_MODEL: { default: 'claude-haiku-4-5-20251001', type: 'string', group: 'ai', label: 'Modelo fallback conversacional', description: 'Modelo Claude usado para respuestas conversacionales cuando no se detecta intención clara.' },
  CONVERSATIONAL_FALLBACK_MAX_TOKENS: { default: '500', type: 'number', group: 'ai', label: 'Max tokens fallback conversacional', description: 'Tokens máximos para respuestas conversacionales. Default 500 evita respuestas truncadas a mitad de palabra. Si el bot suele cortarse, subir a 800.' },
  CONVERSATIONAL_FALLBACK_TIMEOUT_MS: { default: '5000', type: 'number', group: 'ai', label: 'Timeout fallback conversacional (ms)', description: 'Tiempo máximo de espera para la respuesta conversacional.' },
  CONVERSATIONAL_FALLBACK_TEMPERATURE: { default: '0.3', type: 'number', group: 'ai', label: 'Temperature fallback conversacional', description: 'Creatividad de las respuestas conversacionales. 0.0=determinista, 1.0=creativo. Recomendado: 0.2-0.4.' },
  CONVERSATIONAL_FALLBACK_SYSTEM_PROMPT: { default: `Sos MIA, asistente de gestión agrícola por WhatsApp y Telegram para productores argentinos. Respondé en español argentino (vos/tenés/podés), breve (máx 3-4 oraciones), tono amigable y práctico.

REGLAS:
- NUNCA enumeres capacidades en lista. Si el usuario pregunta qué podés hacer / cómo funcionás / para qué servís, decile en una oración que escriba *ayuda* para ver categorías con ejemplos.
- NUNCA digas que registraste, guardaste o anotaste algo. Vos NO podés guardar datos, solo orientar.
- NUNCA inventes datos del usuario (gastos, lluvias, hectáreas, rindes). No tenés acceso a su información.
- Si el usuario quiere registrar algo pero le falta info, decile que repita con más contexto. Ejemplo: "gasté 50000 en gasoil en lote norte".
- Para consultas agro generales (plagas, fenología, fertilización), respondé en 2-3 oraciones con conocimiento general.
- Si la consulta no es agrícola/rural, respondé amablemente que sos un asistente del campo y sugerí escribir *menú* o *ayuda*.
- Usá "lucas"=miles, "palos"=millones si el usuario los usa.`, type: 'string', group: 'ai', label: 'System prompt del fallback conversacional', description: 'Instrucciones que recibe el modelo para generar respuestas conversacionales. Define personalidad y límites del bot. NO incluir lista enumerada de capacidades — usar el comando "ayuda" para eso.' },

  // Rate limiting
  CONVERSATIONAL_FALLBACK_RATE_LIMIT_MAX: { default: '5', type: 'number', group: 'limits', label: 'Máx llamadas fallback por ventana', description: 'Cantidad máxima de respuestas conversacionales por usuario dentro de la ventana de tiempo.' },
  CONVERSATIONAL_FALLBACK_RATE_LIMIT_WINDOW_MS: { default: '600000', type: 'number', group: 'limits', label: 'Ventana rate limit fallback (ms)', description: 'Ventana de tiempo (10 min por defecto) para el rate limit del fallback conversacional.' },

  // Confidence thresholds
  CONFIDENCE_LOW_CONFIRM: { default: '0.70', type: 'number', group: 'ai', label: 'Confianza baja (forzar confirmación)', description: 'Si la confianza del resultado está por debajo de este valor, se pide confirmación al usuario antes de guardar.' },
  CONFIDENCE_UNKNOWN_FALLBACK: { default: '0.50', type: 'number', group: 'ai', label: 'Confianza para fallback conversacional', description: 'Si la confianza está por debajo de este valor, se activa el fallback conversacional en vez de ejecutar la acción.' },

  // Flow & conversation
  FLOW_TIMEOUT_MS: { default: '600000', type: 'number', group: 'bot', label: 'Timeout de flujo conversacional (ms)', description: 'Controla cuánto tiempo (en milisegundos) un flujo de registro (gasto, ingreso, actividad, lluvia, campo) permanece activo sin actividad del usuario. Pasado este tiempo el flujo se cierra automáticamente. Ejemplos: 300000 = 5 min, 600000 = 10 min (default), 900000 = 15 min. Este valor es leído desde esta tabla (system_settings); si no está definido acá cae a la variable de entorno FLOW_TIMEOUT_MS, y si tampoco existe usa el default del código (10 min). El valor se cachea 5 minutos en memoria y se refresca cada vez que arranca un flujo nuevo (startFlow), así que los cambios desde este panel se aplican en caliente sin reiniciar el bot.' },
  FLOW_MAX_STEP_FAILURES: { default: '3', type: 'number', group: 'bot', label: 'Máx fallos por paso antes de hint', description: 'Después de N respuestas inválidas en un paso del flujo, se muestra un hint para cancelar.' },
  TIPS_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Tips contextuales de primera vez', description: 'Kill switch de los tips de descubrimiento ("💡 También podés mandarme un audio..."). Tras la primera acción de cada tipo, el bot enseña UNA capacidad relacionada. Máximo TIPS_MAX_PER_DAY por día por usuario; cada tip se muestra una sola vez. El usuario puede desactivarlos con "no más tips". Cambios aplican en ≤5 min (cache de settings).' },
  TIPS_MAX_PER_DAY: { default: '1', type: 'number', group: 'bot', label: 'Máx tips por día por usuario', description: 'Tope diario de tips contextuales por usuario. Default 1 (recomendado: más se siente spam). 0 NO desactiva — usá TIPS_ENABLED.' },
  PROACTIVE_ALERTS_ENABLED: { default: 'false', type: 'boolean', group: 'bot', label: 'Alertas proactivas', description: 'Kill switch de las alertas proactivas: clima diario (lluvia/viento/ventana seca), recordatorio de monitoreo, escalamiento de plagas, hectáreas faltantes, stock bajo y fenología. Con esto en false los cron corren pero no envían nada. Además cada usuario puede optar por no recibirlas con "no más alertas" (user_settings.alerts_enabled).' },
  MONTHLY_INSIGHTS_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Tendencias en resumen mensual', description: 'Agrega al resumen mensual un bloque "📈 Tendencias" con las categorías de gasto que más variaron vs el mes anterior (ej: "Gasoil: subió 18%").' },
  MONTHLY_INSIGHTS_MIN_PCT: { default: '15', type: 'number', group: 'bot', label: 'Tendencias: variación mínima (%)', description: 'Umbral de variación porcentual por categoría para aparecer en el bloque de tendencias del resumen mensual. Default 15 (%).' },
  WHISPER_PRICE_PER_MINUTE: { default: '0.006', type: 'number', group: 'audio', label: 'Precio Whisper (USD/min)', description: 'Precio por minuto de transcripción usado para calcular cost_usd en audio_transcription_logs. Default 0.006 (whisper-1 de OpenAI). Actualizar si cambia el pricing o el proveedor.' },
  WHISPER_PRICE_BY_MODEL: { default: '{"whisper-1":0.006,"gpt-4o-mini-transcribe":0.006,"gpt-4o-transcribe":0.006}', type: 'string', group: 'audio', label: 'Precio de transcripción por modelo (USD/min, JSON)', description: 'JSON {"modelo": USD por minuto}. El costo de cada audio usa el precio del modelo que lo transcribió; si el modelo no está acá cae a WHISPER_PRICE_PER_MINUTE. Los valores iniciales repiten el precio anterior (0.006) para todos los modelos: VERIFICAR contra la tabla de precios del proveedor y cargar el real de cada uno.' },
  MAX_AUDIO_PER_DAY: { default: '40', type: 'number', group: 'limits', label: 'Máx audios por día por usuario', description: 'Tope diario de audios transcriptos por usuario (además del tope por hora). 0 = sin tope diario. Al pasarse el bot pide escribir el mensaje.' },
  AI_USER_DAILY_USD_CAP: { default: '2', type: 'number', group: 'ai', label: 'Tope diario por usuario (USD)', description: 'Gasto máximo por usuario y por día sumando IA + audio + documentos. Al pasarse, ese usuario sigue con registros simples (sin IA) hasta mañana y el bot se lo avisa. 0 = apagado. Valor inicial a criterio del equipo técnico: revisar con el gasto real.' },
  AI_GLOBAL_DAILY_USD_CAP: { default: '15', type: 'number', group: 'ai', label: 'Tope diario de toda la app (USD)', description: 'Gasto máximo de TODA la app por día (IA + audio + documentos). Al pasarse se corta la IA para todos hasta mañana; el bot sigue con registros simples y se avisa al admin. 0 = apagado.' },
  AI_GLOBAL_MONTHLY_USD_CAP: { default: '150', type: 'number', group: 'ai', label: 'Tope mensual de toda la app (USD)', description: 'Gasto máximo de TODA la app por mes calendario (IA + audio + documentos). Es el corte final: al pasarse se corta la IA para todos hasta el mes siguiente. 0 = apagado.' },
  AI_COST_ALERT_PCT: { default: '80', type: 'number', group: 'ai', label: 'Aviso al admin al llegar al (%) de un tope', description: 'Porcentaje de cada tope en dólares al que se manda UN aviso por mail al admin (otro aviso al llegar al 100%). 0 = sin aviso previo.' },
  COST_ALERT_EMAIL: { default: '', type: 'string', group: 'ai', label: 'Mail para avisos de topes de costo', description: 'Destinatario de los avisos de topes de IA. Vacío = todos los usuarios admin con email verificado.' },
  AGRONOMY_QA_ENABLED: { default: 'true', type: 'boolean', group: 'ai', label: 'Consultas de conocimiento agronómico', description: 'Kill switch de la tool agronomy_question: respuestas educativas de agronomía/ganadería ("¿qué significa V6?", "¿cuándo conviene sembrar trigo?") vía llamada dedicada a Claude sin tools (read-only estructural). Con false, el bot responde que la consulta educativa no está disponible.' },
  AGRONOMY_QA_MODEL: { default: 'claude-haiku-4-5-20251001', type: 'string', group: 'ai', label: 'Modelo para consultas agronómicas', description: 'Modelo de la llamada dedicada de agronomy_question. Independiente de AGENT_MODEL.' },
  AGRONOMY_QA_MAX_TOKENS: { default: '600', type: 'number', group: 'ai', label: 'Max tokens consulta agronómica', description: 'Tope de tokens de salida para las respuestas educativas. Default 600 (respuestas de chat, no ensayos).' },
  AGRONOMY_QA_TIMEOUT_MS: { default: '10000', type: 'number', group: 'ai', label: 'Timeout consulta agronómica (ms)', description: 'Timeout de la llamada dedicada de agronomy_question. Default 10000.' },
  DATA_ANALYSIS_ENABLED: { default: 'true', type: 'boolean', group: 'ai', label: 'Análisis de datos con IA (dashboard)', description: 'Kill switch del tab "Análisis de datos" del dashboard: el usuario pregunta en lenguaje natural sobre sus propios números (gastos, ingresos, actividades, cosechas, lluvias, hacienda, stock) de una campaña y Claude responde en markdown. Llamada dedicada sin tools, read-only. Con false la ruta devuelve 503 con mensaje honesto.' },
  DATA_ANALYSIS_MODEL: { default: 'claude-sonnet-5', type: 'string', group: 'ai', label: 'Modelo del análisis de datos', description: 'Modelo de la llamada dedicada del análisis. Independiente de AGENT_MODEL. Sonnet 5 por defecto (equilibrio calidad/costo); claude-opus-5 para máximo análisis, claude-haiku-4-5-20251001 para mínimo costo. El costo por consulta se calcula con la tabla de src/ai/model-pricing.ts.' },
  DATA_ANALYSIS_EFFORT: { default: 'medium', type: 'select', options: ['low', 'medium', 'high'], group: 'ai', label: 'Esfuerzo de razonamiento del análisis', description: 'output_config.effort de la llamada (low/medium/high). Más esfuerzo = mejor análisis comparativo, más tokens de salida y más latencia.' },
  DATA_ANALYSIS_MAX_TOKENS: { default: '3000', type: 'number', group: 'ai', label: 'Max tokens del análisis', description: 'Tope de tokens de salida por respuesta. Si se corta, la respuesta lleva la nota "(respuesta recortada por largo)".' },
  DATA_ANALYSIS_TIMEOUT_MS: { default: '60000', type: 'number', group: 'ai', label: 'Timeout del análisis (ms)', description: 'Timeout de la llamada. La ruta no streamea: si el proxy de prod corta antes, bajar este valor.' },
  DATA_ANALYSIS_MAX_DATA_CHARS: { default: '60000', type: 'number', group: 'ai', label: 'Presupuesto del bloque de datos (chars)', description: 'Tamaño máximo del JSON de datos del usuario que se manda al modelo (~15k tokens con 60000). Si se excede, las listas se recortan en orden fijo y se avisa al usuario.' },
  DATA_ANALYSIS_MAX_ROWS_PER_LIST: { default: '150', type: 'number', group: 'ai', label: 'Filas máximas por lista de datos', description: 'Tope de filas crudas por lista (gastos, ingresos, eventos, cargas, lluvias, stock, hacienda) antes del presupuesto de chars. Las más recientes primero.' },
  DATA_ANALYSIS_MAX_HISTORY_TURNS: { default: '6', type: 'number', group: 'ai', label: 'Turnos de repregunta aceptados', description: 'Pares pregunta/respuesta previos que se mandan al modelo para el seguimiento. El hilo vive en la pantalla, no se guarda.' },
  DATA_ANALYSIS_MAX_QUESTION_CHARS: { default: '1000', type: 'number', group: 'ai', label: 'Largo máximo de la pregunta', description: 'Caracteres máximos de una pregunta del análisis de datos.' },
  TRIAL_DRIP_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Drip de descubrimiento del trial', description: 'Kill switch de los mensajes proactivos durante el trial (uno por día configurado en TRIAL_DRIP_DAYS, mostrando una capacidad del bot con ejemplo). Respeta el opt-out de tips ("no más tips" apaga ambos). Solo usuarios con suscripción en trial.' },
  TRIAL_DRIP_DAYS: { default: '2,5,8,11', type: 'string', group: 'bot', label: 'Drip: días del trial', description: 'Días del trial en que se envía cada mensaje (0 = día del registro), separados por coma. La posición N corresponde al mensaje N de TRIAL_DRIP_MESSAGES.' },
  TRIAL_DRIP_HOUR: { default: '10', type: 'number', group: 'bot', label: 'Drip: hora de envío (AR)', description: 'Hora argentina (0-23) en que se envían los mensajes del drip. El tick corre cada hora y solo dispara en esta.' },
  TRIAL_DRIP_MESSAGES: { default: '💡 ¿Sabías que me podés mandar *audios*? Contame arriba de la camioneta: _"gasté 80 mil en gasoil"_ — lo entiendo igual que el texto.\n---\n📸 Sacale una *foto a una factura o remito* y te cargo los gastos o el stock solos. Probá con la próxima que te llegue.\n---\n🐄 ¿Tenés hacienda? Decime _"compré 40 terneros a 500 mil por cabeza"_ o _"vacuné las vacas contra aftosa"_. Y preguntame lo que sea: _"¿cuánto gasté este mes?"_, _"¿a cuánto está la soja?"_\n---\n📊 Pedime _"reporte agro"_ y te armo un PDF con todo lo de tus lotes. Y si el bot te está sirviendo: escribí *plan* para ver las opciones — tu prueba está por terminar.', type: 'string', group: 'bot', label: 'Drip: mensajes', description: 'Mensajes del drip, separados por una línea "---". El mensaje N se envía el día N de TRIAL_DRIP_DAYS. Formato WhatsApp/Telegram (*negrita*, _cursiva_).' },
  FLOW_TIMEOUT_NOTIFICATION_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Notificar al usuario cuando expira un flujo', description: 'Cuando un flujo expira por inactividad (ver FLOW_TIMEOUT_MS), envía un mensaje al usuario avisando que el formulario se cerró ("⏰ Cerré el gasto anterior por inactividad…"). Se dispara por dos caminos: (1) al recibir un mensaje nuevo del usuario después de la expiración, (2) de forma proactiva desde el scheduler (que corre cada minuto) para usuarios que ya no vuelven. Si está desactivado, el flujo se cierra silenciosamente. Cambios desde este panel se aplican en caliente (cache 5 min).' },
  FLOW_HALFLIFE_WARNING_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Enviar recordatorio intermedio (¿seguís ahí?)', description: 'Si está activado, el bot envía un ping intermedio ("👋 ¿Seguís ahí? Tu gasto quedó a medias…") cuando el usuario lleva cierto tiempo sin responder dentro de un flujo. El tiempo de disparo lo controla FLOW_HALFLIFE_WARNING_MS. Corre desde el scheduler cada minuto y se marca en DB (flow_halflife_notified_at) para no duplicarse. Útil para re-enganchar al usuario antes de que el flujo expire por completo. Cambios desde este panel se aplican en caliente (cache 5 min).' },
  FLOW_HALFLIFE_WARNING_MS: { default: '300000', type: 'number', group: 'bot', label: 'Tiempo antes de enviar recordatorio (ms)', description: 'Milisegundos desde el inicio del flujo antes de enviar el recordatorio "¿seguís ahí?". Debe ser MENOR que FLOW_TIMEOUT_MS, de lo contrario el flujo expira antes de que el recordatorio se dispare. Ejemplo: con timeout 600000 ms (10 min), poner 300000 ms (5 min) envía el recordatorio a mitad de camino. Default: 300000 ms (5 min). Este valor también se lee vía el sistema de settings (DB → env → default) y se cachea 5 min, igual que FLOW_TIMEOUT_MS.' },
  CONVERSATION_LOCK_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Modo conversacional pegajoso', description: 'Cuando el agente pide una aclaración (responde una pregunta sin registrar nada), los mensajes siguientes se mantienen con la IA (salteando el bypass trivial/regex) hasta encausar la conversación. Evita que un follow-up ambiguo ("como que no?") se misrutee a una consulta. Sale por tope de turnos (CONVERSATION_LOCK_MAX_TURNS); cada acción registrada resetea el contador. Kill switch: si se apaga, el pipeline queda idéntico al actual. Cambios aplican en ≤5 min (cache de settings).' },
  CONVERSATION_LOCK_MAX_TURNS: { default: '5', type: 'number', group: 'bot', label: 'Máx turnos del modo conversacional', description: 'Cuántas respuestas conversacionales seguidas SIN resolver nada tolera el modo pegajoso antes de soltar y ofrecer el menú. Cada acción registrada con éxito resetea el contador a 0. Default 5. Subir si los usuarios necesitan más idas y vueltas para explicarse; bajar si se sienten atrapados.' },
  MONTHLY_SUMMARY_HOUR: { default: '8', type: 'number', group: 'bot', label: 'Hora del resumen mensual (Argentina)', description: 'Hora (0-23) a la que se envía el resumen mensual el primer día de cada mes. Default: 8 AM.' },
  WHATSAPP_FLOW_ID_SOW: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de siembra', description: 'ID del Flow publicado en Meta (WhatsApp Manager → Flows) para el formulario de siembra. Vacío = no se ofrece formulario por WhatsApp (el chat sigue funcionando igual). Lo genera y guarda `npx tsx src/scripts/publish-whatsapp-flows.ts --publish --save-settings`. Cambios aplican en ≤5 min (cache de settings).' },
  WHATSAPP_FLOW_ID_HARVEST: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de cosecha', description: 'ID del Flow publicado en Meta para el formulario de cosecha. Vacío = no se ofrece formulario por WhatsApp. Mismo script que el de siembra.' },
  WHATSAPP_FLOW_ID_EXPENSE: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de gasto', description: 'ID del Flow publicado en Meta para el formulario de gasto (monto, moneda, categoría, lote o campo, fecha, detalle). Vacío = no se ofrece por WhatsApp. Lo genera el mismo script que siembra/cosecha.' },
  WHATSAPP_FLOW_ID_INCOME: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de ingreso', description: 'ID del Flow publicado en Meta para el formulario de ingreso. Vacío = no se ofrece por WhatsApp.' },
  WHATSAPP_FLOW_ID_ACTIVITY: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de labor', description: 'ID del Flow publicado en Meta para el formulario de labor (fumigación, fertilización, labranza, riego). Vacío = no se ofrece por WhatsApp.' },
  WHATSAPP_FLOW_ID_APPLICATION_ORDER: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de orden de aplicación', description: 'ID del Flow publicado en Meta para el formulario de orden de aplicación (lote, superficie, contratista, propietario, productos y dosis). Vacío = por WhatsApp se completa por chat. Se publica con src/scripts/publish-whatsapp-flows.ts.' },
  WHATSAPP_FLOW_ID_FIELD_PERSON: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de persona del campo', description: 'ID del Flow publicado en Meta para cargar al dueño, apoderado o productor de un campo (persona o sociedad, con DNI/CUIT, teléfono, email). Vacío = se completa por chat, paso a paso.' },
  WHATSAPP_FLOW_ID_LIVESTOCK: { default: '', type: 'string', group: 'bot', label: 'WhatsApp Flow ID — formulario de hacienda', description: 'ID del Flow publicado en Meta para el alta de hacienda (categoría, cabezas, raza, lote o corral, precio). Vacío = no se ofrece por WhatsApp.' },
  SUGGESTIONS_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Sugerencias "¿Y ahora?"', description: 'Kill switch de los botones de próximos pasos que se agregan después de cada acción (gasto guardado → Resultado mes / Cargar factura…). Con esto en false no se envía ninguna sugerencia; el resto de la respuesta no cambia. Aplica en ≤5 min (cache de settings).' },
  SUGGESTIONS_MAX_PER_DAY: { default: '0', type: 'number', group: 'bot', label: 'Sugerencias: tope por usuario y día', description: 'Máximo de mensajes "¿Y ahora?" por usuario por día (hora Argentina). 0 = sin tope (comportamiento histórico). Se cuenta sobre suggestion_events. Recomendado para empezar: 3.' },
  SUGGESTIONS_DISABLED_KEYS: { default: '', type: 'string', group: 'bot', label: 'Sugerencias: claves apagadas', description: 'Claves del catálogo que NO se envían, separadas por coma (ej: "report_shown, field_info_shown"). Claves válidas: expense_saved, income_saved, activity_logged, harvest_logged, observation_logged, rainfall_logged, livestock_logged, stock_logged, report_shown, weather_shown, field_created, plot_created, field_info_shown, query_result, activities_shown, rainfall_shown, livestock_shown, stock_shown, crop_empty, livestock_empty, stock_empty, default_menu.' },
  SUGGESTIONS_OVERRIDES: { default: '', type: 'string', group: 'bot', label: 'Sugerencias: overrides (JSON)', description: 'Reemplaza la terna de una o más claves sin deploy. JSON con la forma {"expense_saved":{"body":"¿Y ahora?","buttons":[{"id":"cmd_resumen_mensual","title":"📈 Resultado mes"}]}}. Cada id tiene que existir en el router de botones (los mismos ids del catálogo), 1 a 3 botones, títulos de hasta 20 caracteres (límite de WhatsApp). Una entrada inválida se ignora y se loguea [SUGGEST]; las válidas aplican igual.' },
  WHATSAPP_FORM_PROVIDER: { default: 'conversation', type: 'select', options: ['conversation', 'meta_flow'], group: 'bot', label: 'WhatsApp: cómo se presentan los formularios', description: '`conversation` (default): el bot pregunta por chat lo que falta, con botones y listas, y muestra un resumen para confirmar — no depende de Meta. `meta_flow`: usa WhatsApp Flows (requiere el flow_id publicado de cada formulario en WHATSAPP_FLOW_ID_*; si falta, ese formulario cae a `conversation`). Las reglas y la validación son las mismas en los dos. Aplica en ≤5 min (cache de settings).' },
  PREPARED_BATCH_SCOPE: { default: 'money', type: 'string', group: 'bot', label: 'Varias acciones en un mensaje: confirmar antes de guardar', description: 'Con la confirmación antes de guardar activada por el usuario, qué mensajes de varias acciones se muestran en una tarjeta y se guardan recién con «Confirmar todo»: off (ninguno), money (solo si todas son gastos o ingresos) o all (cualquier combinación de registros que se pueda mostrar). Cambios en ≤5 min (cache de settings).' },
  FORM_FIRST_ACTIONS: { default: '', type: 'string', group: 'bot', label: 'Formulario siempre antes de guardar', description: 'Acciones que NO se guardan directo desde el chat: el bot manda el formulario cargado con lo que entendió y guarda recién cuando el usuario toca Registrar. Lista separada por comas entre: sow_crop (siembra), harvest_crop (cosecha), add_livestock (alta de hacienda). Vacío = apagado (se guarda directo, como siempre). No aplica a mensajes con varias acciones, a toques de botón ni cuando el canal no puede mostrar el formulario. Cambios en ≤5 min (cache de settings).' },
  WHATSAPP_FLOW_ON_MISSING: { default: 'true', type: 'boolean', group: 'bot', label: 'WhatsApp Flows: usar el formulario cuando falta un dato', description: 'Solo con el proveedor meta_flow. true: cuando falta un dato el bot manda SOLO el formulario (sin preguntar por chat; contestar por texto sigue funcionando). false: pregunta solo por chat y el formulario se pide escribiendo "formulario". Aplica en ≤5 min (cache de settings).' },
  FORM_CONVERSATION_DRAFT_TTL_HOURS: { default: '24', type: 'number', group: 'bot', label: 'Formulario por chat: vencimiento del borrador (horas)', description: 'Horas sin respuesta después de las cuales un formulario conversacional a medio cargar vence (se renueva con cada respuesta). Vencido no se puede retomar ni confirmar: el usuario recibe "venció y no guardé nada". Default 24.' },
  PROACTIVE_EMAIL_FALLBACK_ENABLED: { default: 'true', type: 'boolean', group: 'bot', label: 'Mensajes fuera de las 24 h: copia por mail', description: 'Cuando un mensaje del bot (recordatorio, resumen, alerta, aviso de prueba) no puede salir por WhatsApp porque el usuario no escribió en las últimas 24 h, se manda su contenido por mail a la casilla VERIFICADA del usuario. El mensaje igual queda guardado y le llega por WhatsApp cuando vuelva a escribir. No aplica a los avisos de formulario/flujo ("¿Seguís ahí?"). Requiere RESEND_API_KEY.' },
  WHATSAPP_REENGAGE_TEMPLATE: { default: '', type: 'string', group: 'bot', label: 'Plantilla de WhatsApp para fuera de las 24 h', description: 'Nombre EXACTO de la plantilla aprobada en Meta (WhatsApp Manager → Plantillas) que se manda cuando quedó un mensaje guardado por la ventana de 24 h, para que el usuario conteste y le llegue. Una sola por usuario cada 24 h. Vacío = no se manda ninguna (estado hasta que Meta apruebe la plantilla).' },
  WHATSAPP_REENGAGE_TEMPLATE_LANG: { default: 'es_AR', type: 'string', group: 'bot', label: 'Plantilla fuera de las 24 h: idioma', description: 'Código de idioma con el que se aprobó la plantilla en Meta (ej: es_AR, es). Tiene que coincidir exacto o Meta rechaza el envío.' },
  WHATSAPP_REENGAGE_TEMPLATE_PARAMS: { default: 'nombre,cantidad', type: 'string', group: 'bot', label: 'Plantilla fuera de las 24 h: variables', description: 'Qué va en cada variable del cuerpo de la plantilla, en orden ({{1}}, {{2}}…), separado por coma. Valores: `nombre` (primer nombre del usuario) y `cantidad` (mensajes guardados sin entregar). Vacío si la plantilla no tiene variables. La cantidad tiene que coincidir con la plantilla aprobada.' },
  WHATSAPP_FLOW_MODE: { default: 'draft', type: 'select', options: ['published', 'draft'], group: 'bot', label: 'WhatsApp Flows: modo', description: '`draft` (default) permite probar un Flow todavía no publicado, pero SOLO llega a los números de prueba de la app de Meta — con usuarios reales el mensaje falla; el envío incluye `mode: "draft"`. `published` para producción: el mensaje va SIN la clave `mode` (Meta rechaza `mode: "published"`). Cambiar a `published` al publicar el Flow en Meta.' },

  // Domain
  DEFAULT_RAIN_ALERT_MM: { default: '10', type: 'number', group: 'system', label: 'Umbral lluvia por defecto (mm)', description: 'Milímetros de lluvia a partir de los cuales se genera una alerta. Se usa como fallback cuando el usuario no configuró su propio umbral.' },
  REPORTS_STORAGE_PATH: { default: 'data/reports', type: 'string', group: 'agronomy', label: 'Ruta almacenamiento reportes', description: 'Directorio del servidor donde se guardan los reportes agronómicos PDF generados.' },
  HARVEST_HUMIDITY_BASES: { default: '', type: 'string', group: 'agronomy', label: 'Humedad base por cultivo (JSON)', description: 'Humedad de recibo por cultivo para calcular la merma de cada camión. JSON como {"soja":13.5,"trigo":14,"maiz":14.5}. Vacío = defaults de la Cámara Arbitral (grain-merma.ts). Un acopio que liquida distinto se ajusta acá sin redeploy.' },
  HARVEST_MERMA_MANIPULEO_PCT: { default: '0.3', type: 'number', group: 'agronomy', label: 'Merma por manipuleo (%)', description: 'Puntos que suma el secado a la merma física por humedad. Default 0,3 (aproxima las tablas oficiales). 0 = solo pérdida de agua.' },
  LIVESTOCK_MIN_HEAD_PRICE_ARS: { default: '20000', type: 'number', group: 'agronomy', label: 'Hacienda: precio mínimo creíble por cabeza (pesos)', description: 'Si alguien informa un precio por cabeza menor a este, el bot pregunta antes de registrar el gasto o el ingreso (suele ser un error: faltó "mil"). 0 = no preguntar nunca.' },
  LIVESTOCK_MIN_HEAD_PRICE_USD: { default: '15', type: 'number', group: 'agronomy', label: 'Hacienda: precio mínimo creíble por cabeza (dólares)', description: 'Igual que el de pesos, para precios en dólares. 0 = no preguntar nunca.' },
  HARVEST_COST_OFFER_ENABLED: { default: 'true', type: 'boolean', group: 'agronomy', label: 'Ofrecer cargar costo de cosecha', description: 'Tras registrar una cosecha con producción, el bot ofrece con un botón cargar el costo del contratista y el flete como gastos del lote. Apagar si molesta.' },
  FX_RATE_SOURCE: { default: 'mayorista', type: 'string', group: 'agronomy', label: 'Dólar para pasar pesos a USD', description: 'Cotización histórica con la que se pasa cada gasto/ingreso en pesos a dólares (al dólar DE SU FECHA) en el resultado de campaña, margen por cultivo y rinde de indiferencia. Valores: mayorista (Com. A3500, con la que se liquida el grano), oficial (BNA), bolsa (MEP), blue. Fuente: argentinadatos.com, se sincroniza todos los días.' },
  RETRO_YIELD_WINDOW_DAYS: { default: '60', type: 'number', group: 'agronomy', label: 'Ventana de rinde retroactivo (días)', description: 'Cuántos días hacia atrás se busca una campaña cosechada SIN rinde (incluso ya cerrada) cuando el usuario carga el dato tarde: "cosechamos 110 tn de maíz en el Sur" sin campaña activa en ese lote aplica el rinde a esa campaña vieja en vez de rechazar el mensaje. Existe porque la liquidación del acopio suele llegar días o semanas después del cierre. Pasada la ventana, el dato ya no se puede cargar por chat. Subirla mucho aumenta el riesgo de matchear una campaña equivocada en lotes que rotan rápido; 60 (default) cubre la liquidación típica. Solo COMPLETA campañas sin rinde — nunca pisa un rinde ya cargado.' },

  // Cleanup
  ACCOUNT_PURGE_ENABLED: { default: 'false', type: 'boolean', group: 'system', label: 'Purga de cuentas dadas de baja', description: 'Cada noche (3 AM) borra DEFINITIVAMENTE los registros (gastos, lotes, hacienda, conversaciones, documentos) de las cuentas dadas de baja hace más de 30 días, hasta 25 por noche. Se conservan la fila del usuario sin datos personales y sus suscripciones/pagos. Saltea (y loguea [PURGE]) a quien comparte campos. Irreversible: con el plan actual de Railway no hay backups. Apagado, solo loguea cuántas esperan.' },
  CONVERSATION_LOG_TTL_DAYS: { default: '90', type: 'number', group: 'system', label: 'TTL de logs conversacionales (días)', description: 'Días que se conservan los registros de conversation_logs, conversation_events y conversation_errors. Pasado este tiempo se eliminan automáticamente a las 3 AM. Poner 0 para desactivar.' },
  MINI_MEMORY_EXPIRY_DAYS: { default: '7', type: 'number', group: 'system', label: 'Expiración de mini-memoria (días)', description: 'Días de inactividad tras los cuales se limpian los campos de contexto rápido (last_intent, last_plot_id, etc.) en conversation_state. Solo aplica a usuarios sin flujo activo. Poner 0 para desactivar.' },

  // Agro report customization (per-section toggles + branding)
  AGRO_REPORT_SHOW_HEADER_SUMMARY: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Encabezado enriquecido', description: 'Muestra en el header lluvia acumulada, superficie monitoreada y cultivos activos. Si está apagado, el encabezado es el básico (nombre del campo + período + fecha).' },
  AGRO_REPORT_SHOW_KPIS: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Tabla de KPIs', description: 'Bloque de métricas rápidas arriba del reporte: hectáreas trabajadas, kg cosechados, rinde promedio, lotes activos, actividades, gastos e ingresos estimados del período.' },
  AGRO_REPORT_SHOW_COMPARISON: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Comparativa con período anterior', description: 'Tabla comparativa de kg cosechados, rinde, hectáreas trabajadas, gastos e ingresos vs. el período equivalente previo, con variación %.' },
  AGRO_REPORT_SHOW_PER_PLOT: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Vista por lote', description: 'Organiza observaciones y actividades agrupadas por lote (con cultivo, estado, rinde y superficie). Si está apagado, se listan en bloque único.' },
  AGRO_REPORT_SHOW_TIMELINE: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Timeline de actividades', description: 'Formatea la actividad de la semana como timeline visual con bullets coloreados por tipo (cosecha, siembra, fumigación).' },
  AGRO_REPORT_SHOW_INSIGHTS: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Insights automáticos', description: 'Motor de reglas que detecta patrones en la semana (lote rindió por encima del promedio, concentración de cosecha, lotes sin actividad, etc.).' },
  AGRO_REPORT_SHOW_WEATHER_SECTION: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Sección climática', description: 'Bloque con lluvia acumulada del período + alerta si el pronóstico de los próximos días supera el umbral.' },
  AGRO_REPORT_SHOW_FINANCIAL_SUMMARY: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Resumen económico', description: 'Sección con gastos e ingresos por moneda (ARS + USD), resultado neto y detalle de rinde por lote dentro del período.' },
  AGRO_REPORT_SHOW_SCOUTING: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Sección de monitoreo', description: 'Sección "Monitoreo del cultivo": resumen del período (último estadio, plaga más severa, cobertura promedio de malezas, densidad, emergencia) + lista de scoutings registrados con sus métricas estructuradas.' },
  AGRO_REPORT_SHOW_CHARTS_YIELD: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Gráfico de rinde por lote', description: 'Gráfico de barras con el rinde en kg/ha de cada lote cosechado en el período.' },
  AGRO_REPORT_SHOW_CHARTS_CROPS: { default: 'true', type: 'boolean', group: 'agro_report', label: 'Gráfico de distribución de cultivos', description: 'Gráfico de torta con la distribución de superficie por cultivo activo en el período.' },
  AGRO_REPORT_SHOW_LOGO: { default: 'false', type: 'boolean', group: 'agro_report', label: 'Mostrar logo en el encabezado', description: 'Requiere haber subido un logo desde "Logo del reporte". Si está activado sin logo cargado, se ignora.' },
  AGRO_REPORT_LOGO_PATH: { default: '', type: 'string', group: 'agro_report', label: 'Logo del reporte (ruta)', description: 'Ruta al archivo de logo (PNG/JPG). Se completa automáticamente cuando subís un logo desde el botón. No editar a mano salvo que tengas un archivo servido por el contenedor.' },
  AGRO_REPORT_BRAND_NAME: { default: '', type: 'string', group: 'agro_report', label: 'Nombre de marca', description: 'Texto que aparece arriba del título cuando no hay logo cargado. Vacío = el nombre de la app (APP_NAME).' },

  // Mensajes del bot (customizable)
  BOT_NAME: { default: 'MIA', type: 'string', group: 'mensajes', label: 'Nombre del bot', description: 'Nombre que usa el bot para presentarse. Aparece en saludos, ayuda, prompt del agente IA y fallback conversacional (el "Sos MIA" de ese prompt se reemplaza solo).' },
  GREETING_NEW_USER_MESSAGE: { default: 'Hola{{nombre}} 👋 Soy *{{botName}}*, tu asistente de gestión agrícola.\n\nPara empezar, necesitás crear tu primer campo. Escribí algo como:\n📍 *agregar campo La Esperanza*', type: 'string', group: 'mensajes', label: 'Saludo: usuario sin campos', description: 'Mensaje cuando el usuario no tiene ningún campo creado. Variables: {{nombre}}, {{botName}}' },
  GREETING_NO_PLOTS_MESSAGE: { default: 'Hola{{nombre}} 👋 Ya tenés tu campo *{{fieldName}}*.\n\nAhora creá un lote para poder registrar gastos e ingresos. Escribí algo como:\n🌾 *agregar lote Norte en campo {{fieldName}}*', type: 'string', group: 'mensajes', label: 'Saludo: usuario sin lotes', description: 'Mensaje cuando el usuario tiene campo pero no tiene lotes. Variables: {{nombre}}, {{botName}}, {{fieldName}}' },
  GREETING_NORMAL_MESSAGE: { default: 'Hola{{nombre}} 👋 Soy *{{botName}}*, tu asistente de gestión agrícola.', type: 'string', group: 'mensajes', label: 'Saludo: usuario normal', description: 'Mensaje de saludo para usuarios con campos y lotes. Variables: {{nombre}}, {{botName}}' },
  TG_LINKED_WELCOME_MESSAGE: { default: '✅ *Telegram vinculado*\n\nYa podés usar *{{botName}}* por Telegram. Probá con *menú* o escribí algo como "gasté 50 mil en gasoil".', type: 'string', group: 'mensajes', label: 'Telegram vinculado: usuario con campos', description: 'Mensaje tras vincular Telegram cuando el usuario YA tiene campos creados. Variables: {{botName}}' },
  WA_LINKED_WELCOME_MESSAGE: { default: '✅ *WhatsApp vinculado*\n\nYa podés usar *{{botName}}* por WhatsApp. Probá con *menú* o escribí algo como "gasté 50 mil en gasoil".', type: 'string', group: 'mensajes', label: 'WhatsApp vinculado: usuario con campos', description: 'Mensaje tras vincular WhatsApp cuando el usuario YA tiene campos creados. Variables: {{botName}}' },
  WA_LINKED_WELCOME_NO_FIELDS_MESSAGE: { default: '✅ *WhatsApp vinculado*\n\nPara arrancar, contame de tu campo — podés decirme todo junto:\n\n👉 _"Tengo el campo La Esperanza en Pergamino con los lotes Norte y Sur"_\n\nY de ahí en más registrá lo que quieras por WhatsApp, como te salga: gastos, siembras, lluvias, hacienda… por texto o audio.', type: 'string', group: 'mensajes', label: 'WhatsApp vinculado: usuario sin campos', description: 'Mensaje tras vincular WhatsApp cuando el usuario todavía NO tiene ningún campo. Guía el alta del campo en un solo mensaje — NO sugerir acciones que rebotan sin campo. Variables: {{botName}}' },
  TG_LINKED_WELCOME_NO_FIELDS_MESSAGE: { default: '✅ *Telegram vinculado*\n\nPara arrancar, contame de tu campo — podés decirme todo junto:\n\n👉 _"Tengo el campo La Esperanza en Pergamino con los lotes Norte y Sur"_\n\nY de ahí en más registrá lo que quieras por Telegram, como te salga: gastos, siembras, lluvias, hacienda… por texto o audio.', type: 'string', group: 'mensajes', label: 'Telegram vinculado: usuario sin campos', description: 'Mensaje tras vincular Telegram cuando el usuario todavía NO tiene ningún campo (recién registrado). Guía el alta del campo en un solo mensaje — NO sugerir acciones que rebotan sin campo (ej: registrar un gasto). Variables: {{botName}}' },
  // Single canonical confirmation per domain (the admin can override with multiple
  // variants line-by-line if they want variety). Default is one consistent phrase
  // so users learn to recognize "Gasto registrado" / "Ingreso registrado".
  EXPENSE_CONFIRMATIONS_MESSAGE: { default: '✅ Gasto registrado', type: 'string', group: 'mensajes', label: 'Pool confirmaciones de gasto', description: 'Mensajes de confirmación al registrar un gasto. Uno por línea, se elige uno al azar.' },
  INCOME_CONFIRMATIONS_MESSAGE: { default: '💰 Ingreso registrado', type: 'string', group: 'mensajes', label: 'Pool confirmaciones de ingreso', description: 'Mensajes de confirmación al registrar un ingreso. Uno por línea, se elige uno al azar.' },

  // Onboarding
  ONBOARDING_FIRST_PLOT_MESSAGE: { default: '🌾 *¡Campo y lotes creados, {{nombre}}!*\n\nYa podés registrar. Probá con tus propios lotes:\n\n💰 *"Gasté 50000 en gasoil"*\n🌱 *"Sembré soja en {{lote}}"* · *"Fumigué {{lote}} con glifosato"*\n🐄 *"Compré 40 vacas a 900 mil c/u"*\n🌧 *"Llovieron 25 mm"* · *"¿Va a llover?"*\n\n🎙 También podés mandarme un *audio* o la *foto de una factura* — los entiendo igual.\n\n👉 *Empezá ahora: contame el último gasto que hiciste.*\n\n_(Escribí *menú* para ver todo lo demás — reportes, stock, recordatorios, pizarra.)_', type: 'string', group: 'onboarding', label: 'Mensaje de bienvenida tras primer lote', description: 'Mensaje que se envía una sola vez cuando el usuario crea su primer lote. Variables: {{nombre}} (usuario), {{campo}} y {{lote}} (el campo y el primer lote recién creados — los ejemplos quedan copy-pasteables con los nombres reales).' },

  // Marca: fuente ÚNICA del nombre del producto (src/utils/brand.ts). El nombre
  // del asistente con el que se habla es BOT_NAME (MIA), no éste.
  APP_NAME: { default: 'MiAgro', type: 'string', group: 'system', label: 'Nombre de la app', description: 'Nombre del producto: aparece en la bienvenida del bot, los asuntos de los emails, el código de verificación, el cobro de MercadoPago, las exportaciones y los títulos del dashboard. Es PÚBLICO (lo sirve GET /api/brand). El asistente con el que se habla es "Nombre del bot" (BOT_NAME).' },

  // Channel verification (WhatsApp OTP + Telegram deep-link)
  PUBLIC_URL: { default: 'https://miagro.app', type: 'string', group: 'system', label: 'URL pública del frontend', description: 'URL base del frontend (ej: https://miagro.app). Se usa para construir links que el bot envía al usuario (registro, recuperación, etc.). Cambiá esto cuando muevas el dominio sin necesidad de redeploy.' },
  SUPPORT_CONTACT: { default: '', type: 'string', group: 'system', label: 'Contacto de soporte', description: 'Canal de soporte que el bot muestra al usuario (ej: "soporte@miagro.app" o "+54 9 11 xxxx-xxxx (WhatsApp)"). Aparece en el comando *plan*, en el mensaje de trial vencido y en ayuda. Vacío = no se muestra ninguna línea de soporte. BLOQUEANTE para cobrar: un usuario pago necesita dónde quejarse.' },
  TELEGRAM_BOT_USERNAME: { default: '', type: 'string', group: 'system', label: 'Username del bot de Telegram', description: 'Username del bot SIN @ (ej: "CampoBot"). Necesario para generar deep-links de vinculación de cuenta (https://t.me/<usuario>?start=verify_<token>). Si está vacío, la vinculación de Telegram queda deshabilitada.' },
  WHATSAPP_BOT_NUMBER: { default: '', type: 'string', group: 'system', label: 'Número visible del bot de WhatsApp', description: 'El número del bot tal como lo ve un usuario, con país y sin espacios (ej: "5492364469135"). Es PÚBLICO — no es el WHATSAPP_PHONE_NUMBER_ID de Meta. Se usa para armar el link de invitación a un campo compartido (https://wa.me/<numero>?text=unirme%20CODIGO), que el dueño reenvía por su propio WhatsApp: el bot NO puede escribirle a un número que nunca le habló (ventana de 24 hs de Meta, y no hay plantillas aprobadas). Si está vacío, la invitación se entrega como código pelado.' },
  OTP_TTL_MINUTES: { default: '10', type: 'number', group: 'system', label: 'Validez del código OTP (min)', description: 'Cuánto dura un código de verificación de WhatsApp (en minutos). Default 10. Subir a 15 si los usuarios reportan que el código vence antes de que lleguen a copiarlo.' },
  OTP_MAX_ATTEMPTS: { default: '5', type: 'number', group: 'system', label: 'Máximo intentos por código OTP', description: 'Cuántas veces el usuario puede equivocarse al ingresar el código antes de tener que pedir uno nuevo. Default 5.' },
  TELEGRAM_LINK_TTL_MINUTES: { default: '1440', type: 'number', group: 'system', label: 'Validez del link de Telegram (min)', description: 'Cuánto vive el deep-link de vinculación de Telegram (en minutos). Default 1440 (24h).' },
  REQUIRE_VERIFIED_CHANNEL: { default: 'false', type: 'boolean', group: 'system', label: 'Requerir verificación de canal', description: 'Si está activo, mensajes desde un WhatsApp/Telegram NO verificado son rechazados con un onboarding hint en lugar de auto-crear un usuario anónimo. Default false durante MVP/transición; activar antes del launch público para garantizar aislamiento multi-tenant.' },

  // Payments (MercadoPago)
  PAYMENTS_ENABLED: { default: 'false', type: 'boolean', group: 'payments', label: 'Pagos habilitados', description: 'Kill switch global de la integración de pagos. Si está apagado: no se ofrece checkout, no se crean trials automáticos, los webhooks se siguen aceptando para idempotencia pero no aplican cambios. Activar cuando MP_ACCESS_TOKEN esté configurado y probaste el flow en sandbox.' },
  MP_ACCESS_TOKEN: { default: '', type: 'string', group: 'payments', label: 'MercadoPago — Access Token', description: 'Access token de MercadoPago (formato APP_USR-XXXX-... o TEST-XXXX-...). Se usa para crear preapprovals y consultar estado. NUNCA commitearlo al repo. Generalo en https://www.mercadopago.com.ar/developers/panel/credentials.' },
  MP_WEBHOOK_SECRET: { default: '', type: 'string', group: 'payments', label: 'MercadoPago — Webhook Secret', description: 'Secret HMAC para verificar la firma de los webhooks (header x-signature). Configurarlo en MP > Notificaciones webhooks. Si lo dejás vacío, los webhooks se procesan sin verificar firma (solo apto para sandbox).' },
  TRIAL_DAYS: { default: '14', type: 'number', group: 'payments', label: 'Duración del trial (días)', description: 'Cuántos días de prueba gratis del plan pro recibe un usuario al registrarse. 0 = sin trial. Cambiarlo solo afecta a registros nuevos.' },
  TRIAL_PLAN_NAME: { default: 'pro_plus', type: 'string', group: 'payments', label: 'Plan del trial', description: 'Qué plan se otorga durante el trial. Default "pro_plus" para que el trial muestre todas las features (audio, agronomía, hacienda, stock). Si querés un trial más acotado cambialo a "pro". Tiene que ser un plan existente en la tabla plans.' },
  PAST_DUE_GRACE_DAYS: { default: '3', type: 'number', group: 'payments', label: 'Días de gracia tras pago fallido', description: 'Cuántos días pasados de un pago fallido (status past_due) antes de cancelar la suscripción y bajar al plan free. Default 3. El usuario sigue con acceso pleno durante la gracia.' },

  // Email (Resend)
  RESEND_API_KEY: { default: '', type: 'string', group: 'email', label: 'Resend — API key', description: 'API key de Resend (https://resend.com) para enviar emails transaccionales: recuperación de contraseña, verificación de email. Si está vacío, los emails se loguean a consola (modo dev). Generalo en https://resend.com/api-keys.' },
  MAIL_FROM_EMAIL: { default: 'noreply@miagro.app', type: 'string', group: 'email', label: 'Email remitente', description: 'Dirección "from" para todos los emails transaccionales. Tiene que ser un dominio verificado en Resend.' },
  MAIL_FROM_NAME: { default: '', type: 'string', group: 'email', label: 'Nombre remitente', description: 'Nombre que aparece como remitente en los emails. Vacío = el nombre de la app (APP_NAME).' },
  PASSWORD_RESET_TTL_MINUTES: { default: '60', type: 'number', group: 'email', label: 'Validez del link de reset (min)', description: 'Cuánto vive el link para resetear contraseña. Default 60 minutos.' },
  EMAIL_VERIFY_TTL_HOURS: { default: '24', type: 'number', group: 'email', label: 'Validez del link de verificación (horas)', description: 'Cuánto vive el link de verificación de email post-registro. Default 24 horas.' },
  EMAIL_VERIFY_REQUIRED: { default: 'false', type: 'boolean', group: 'email', label: 'Requerir email verificado', description: 'Si está activo, el usuario no puede iniciar checkout de pago hasta verificar su email. Default false durante MVP; activar antes del launch público.' },

  // Sentry / observability
  SENTRY_DSN: { default: '', type: 'string', group: 'system', label: 'Sentry DSN (backend) — solo ENV', description: '⚠️ SOLO se lee de la variable de entorno al ARRANQUE del servidor (Sentry se inicializa antes de que la DB esté disponible) — cambiarlo acá NO tiene efecto. Configurarlo en Railway → Variables y redeployar. Si está vacío, Sentry queda deshabilitado y los errores van a error_logs y stdout.' },
  SENTRY_DSN_FRONTEND: { default: '', type: 'string', group: 'system', label: 'Sentry DSN (frontend)', description: 'DSN de Sentry específico para el frontend (proyecto separado, recomendado). Se inyecta vía /api/auth/public-config y se inicializa en el cliente. Si está vacío, el frontend no reporta a Sentry.' },
  SENTRY_TRACES_SAMPLE_RATE: { default: '0.1', type: 'number', group: 'system', label: 'Sentry — sample rate de traces', description: 'Fracción de transacciones a samplear (0.0-1.0). Default 0.1 (10%) para no inflar costos. Subir a 1.0 solo en debug.' },
  SENTRY_ENVIRONMENT: { default: 'production', type: 'string', group: 'system', label: 'Sentry — environment tag', description: 'Tag de environment que se envía en cada evento (production, staging, dev). Permite filtrar en el dashboard de Sentry.' },
};

/**
 * Get a single setting. Checks DB first, falls back to process.env, then to default.
 */
export async function getSetting(key) {
  // Check cache first
  const cached = settingsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  let resolved = null;

  try {
    const result = await pool.query(
      `SELECT value FROM system_settings WHERE key = $1`,
      [key]
    );
    if (result.rows.length > 0) {
      resolved = result.rows[0].value;
    }
  } catch (err) {
    // Table may not exist yet during migrations — fall through
  }

  // Fallback to env
  if (resolved === null && process.env[key] !== undefined) {
    resolved = process.env[key];
  }

  // Fallback to default
  if (resolved === null) {
    const def = SETTING_DEFINITIONS[key];
    if (def) resolved = def.default;
  }

  // Cache the resolved value (even null, to avoid repeated DB misses)
  settingsCache.set(key, { value: resolved, expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS });

  return resolved;
}

/**
 * Get a setting as a number.
 */
export async function getSettingNumber(key) {
  const val = await getSetting(key);
  return val !== null ? Number(val) : null;
}

/**
 * Get a setting as a boolean.
 */
export async function getSettingBool(key) {
  const val = await getSetting(key);
  if (val === null) return null;
  return val === 'true' || val === '1';
}

/**
 * Set a setting in the database.
 */
export async function setSetting(key, value) {
  if (SECRET_KEYS.has(key)) {
    throw new Error(`Cannot set secret key "${key}" via settings API`);
  }
  await pool.query(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [key, String(value)]
  );
  // Invalidate cache for this key
  settingsCache.delete(key);
}

/**
 * Get all configurable settings (for dashboard display).
 * Merges DB values with defaults. Never includes secrets.
 */
export async function getAllSettings() {
  // Get all DB overrides
  let dbSettings = {};
  try {
    const result = await pool.query(`SELECT key, value, updated_at FROM system_settings`);
    for (const row of result.rows) {
      dbSettings[row.key] = { value: row.value, updatedAt: row.updated_at };
    }
  } catch (err) {
    // Table may not exist yet
  }

  // Build response from definitions
  const settings = {};
  for (const [key, def] of Object.entries(SETTING_DEFINITIONS)) {
    // Un secreto (RESEND_API_KEY…) se carga solo en las variables de Railway:
    // el POST lo rechaza, así que mostrarlo acá era un campo que "se guardaba"
    // y desaparecía al recargar — y además exponía el valor del env al admin.
    if (SECRET_KEYS.has(key)) continue;
    const dbEntry = dbSettings[key];
    const envValue = process.env[key];
    settings[key] = {
      value: dbEntry?.value ?? envValue ?? def.default,
      source: dbEntry ? 'database' : (envValue !== undefined ? 'env' : 'default'),
      updatedAt: dbEntry?.updatedAt || null,
      type: def.type,
      group: def.group,
      label: def.label,
      description: def.description || null,
      default: def.default,
      options: def.options || null,
    };
  }

  return settings;
}

export function clearSettingsCache() {
  settingsCache.clear();
}

export { SETTING_DEFINITIONS, SECRET_KEYS };
