-- Operaciones agrupadas (nov 2026).
-- "Coseché todos los lotes del campo 2" es UNA operación sobre varios lotes, no
-- tres registros sueltos que después se muestran juntos. El grupo existe en la
-- base: permite confirmar antes, deshacer todo de una vez y recordar cómo se
-- repartió un rinde total. Vale para cualquier actividad sobre varios lotes
-- (siembra, cosecha, fumigación, fertilización, labranza, riego).
CREATE TABLE IF NOT EXISTS operation_groups (
  id               BIGSERIAL PRIMARY KEY,
  user_id          INT NOT NULL REFERENCES users(id),
  kind             VARCHAR(30) NOT NULL,           -- event_type de sus eventos
  field_id         INT REFERENCES fields(id),
  -- Rinde total informado para el grupo y cómo se repartió entre los lotes.
  total_yield_kg   NUMERIC,
  yield_allocation VARCHAR(40),                    -- 'proportional_by_area' = estimado
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_operation_groups_user ON operation_groups(user_id);

ALTER TABLE domain_events
  ADD COLUMN IF NOT EXISTS operation_group_id BIGINT REFERENCES operation_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_domain_events_operation_group
  ON domain_events(operation_group_id) WHERE operation_group_id IS NOT NULL;

COMMENT ON COLUMN domain_events.operation_group_id IS
  'Operación agrupada a la que pertenece el evento (varios lotes en una sola instrucción). NULL = evento suelto.';
