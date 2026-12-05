-- Importación de hacienda desde planilla.
--
-- Se guarda qué cargó cada importación para tres cosas: deshacerla, no cargar
-- dos veces la misma fila al volver a subir la planilla (`fingerprint`) y no
-- duplicar si el pedido se repite (`request_id`).

CREATE TABLE IF NOT EXISTS livestock_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INT NOT NULL REFERENCES users(id),
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('animal','group')),
  file_name VARCHAR(200),
  request_id VARCHAR(64) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','undone')),
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_livestock_imports_request
  ON livestock_imports (user_id, request_id);
CREATE INDEX IF NOT EXISTS idx_livestock_imports_user
  ON livestock_imports (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS livestock_import_rows (
  id BIGSERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  import_id UUID NOT NULL REFERENCES livestock_imports(id) ON DELETE CASCADE,
  row_number INT NOT NULL DEFAULT 0,
  action VARCHAR(20) NOT NULL CHECK (action IN ('animal_created','animal_updated','movement')),
  fingerprint VARCHAR(40),
  -- Sin FK: la purga de cuentas borra en varias pasadas y estas filas son un registro.
  animal_id UUID,
  movement_id UUID,
  previous JSONB
);

CREATE INDEX IF NOT EXISTS idx_livestock_import_rows_import
  ON livestock_import_rows (import_id);
CREATE INDEX IF NOT EXISTS idx_livestock_import_rows_fingerprint
  ON livestock_import_rows (user_id, fingerprint) WHERE fingerprint IS NOT NULL;
