-- Costo unificado (IA + audio + documentos) y topes en dólares (dic 2026).
--
-- Antes: la IA del bot vivía en ai_usage, el audio en audio_transcription_logs y
-- la visión de documentos no guardaba nada. Los totales del panel sumaban solo
-- ai_usage. Acá NO se duplican escrituras: se agrega una columna `source` a
-- ai_usage para marcar la visión de documentos (que no cuenta contra el tope de
-- LLAMADAS de IA del bot) y una vista que une las dos tablas de costo.

-- NULL = llamada del bot (agente, extractor, análisis, agronomía); 'document' =
-- visión de comprobantes. getDailyClaudeCount excluye 'document'.
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS source VARCHAR(20);

-- Los topes suman por día/mes sobre toda la tabla antes de CADA llamada paga.
CREATE INDEX IF NOT EXISTS idx_ai_usage_created_at ON ai_usage (created_at);
CREATE INDEX IF NOT EXISTS idx_ai_usage_user_created ON ai_usage (user_id, created_at);

-- Una fila de costo por evento, de las dos tablas. Las filas de ai_usage sin
-- cost_usd (anteriores a la 139) se estiman con la tarifa de Haiku 4.5, igual
-- que el panel venía haciendo.
CREATE OR REPLACE VIEW usage_costs AS
SELECT user_id,
       created_at,
       CASE WHEN source = 'document' THEN 'document' ELSE 'ai' END AS kind,
       COALESCE(
         cost_usd,
         COALESCE(input_tokens, 0)       / 1000000.0 * 1.00
         + COALESCE(cache_read_tokens, 0)  / 1000000.0 * 0.10
         + COALESCE(cache_write_tokens, 0) / 1000000.0 * 1.25
         + COALESCE(output_tokens, 0)      / 1000000.0 * 5.00
       )::numeric AS cost_usd,
       1 AS calls,
       NULL::numeric AS audio_seconds
  FROM ai_usage
UNION ALL
SELECT user_id,
       created_at,
       'audio' AS kind,
       COALESCE(cost_usd, 0)::numeric AS cost_usd,
       1 AS calls,
       audio_duration_seconds::numeric AS audio_seconds
  FROM audio_transcription_logs;

-- Una alerta al admin por tope, nivel (warning/hit) y día: el reparto lo decide
-- el INSERT … ON CONFLICT (sobrevive reinicios y varias réplicas).
CREATE TABLE IF NOT EXISTS cost_cap_alerts (
  scope_key  TEXT NOT NULL,           -- 'global_daily' | 'global_monthly' | 'user_daily:<id>'
  level      TEXT NOT NULL,           -- 'warning' | 'hit'
  day        DATE NOT NULL DEFAULT CURRENT_DATE,
  used_usd   NUMERIC(12,4),
  cap_usd    NUMERIC(12,4),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope_key, level, day)
);

-- Límite propio del usuario: hasta hoy NULL/50 era "el default" y el sistema lo
-- ignoraba si el plan tenía límite (los cuatro lo tienen). Ahora, si es > 0,
-- GANA sobre el del plan. Para que el default viejo no pise a todos los planes:
-- se quita el DEFAULT 50 y las filas que valen 50 (el default) pasan a NULL.
-- Un 50 puesto a mano es indistinguible del default y vuelve al límite del plan.
ALTER TABLE user_settings ALTER COLUMN claude_daily_limit DROP DEFAULT;
UPDATE user_settings SET claude_daily_limit = NULL WHERE claude_daily_limit = 50;
