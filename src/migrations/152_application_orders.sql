-- Órdenes de aplicación (dic 2026): lo que un ingeniero o un productor le entrega
-- al contratista antes de una fumigación o fertilización. NO es la receta
-- agronómica oficial ni una labor hecha: es un pedido (plan). Se guardan los
-- DATOS; el PDF se arma de nuevo cada vez que se pide.
--
-- Los nombres (lote, campo, cultivo, propietario, quién la generó) se guardan
-- como texto tal como estaban al generarla: una orden emitida no cambia porque
-- después se renombre el lote o cambie el productor del campo.
-- `user_id` es el AUTOR. `order_number` es correlativo por usuario.
CREATE TABLE IF NOT EXISTS application_orders (
  id               SERIAL PRIMARY KEY,
  user_id          INT NOT NULL REFERENCES users(id),
  order_number     INT NOT NULL CHECK (order_number > 0),
  field_id         INT REFERENCES fields(id) ON DELETE SET NULL,
  plot_id          INT REFERENCES plots(id) ON DELETE SET NULL,
  field_name       VARCHAR(150) NOT NULL,
  plot_name        VARCHAR(150) NOT NULL,
  crop             VARCHAR(60),
  hectares         NUMERIC(10,2) NOT NULL CHECK (hectares > 0 AND hectares < 100000),
  contractor       VARCHAR(120) NOT NULL CHECK (btrim(contractor) <> ''),
  owner_name       VARCHAR(160),
  -- [{ "product": "glifosato", "dose": 2, "unit": "lt/ha" }, …] (1 a 5)
  products         JSONB NOT NULL CHECK (jsonb_typeof(products) = 'array' AND jsonb_array_length(products) BETWEEN 1 AND 5),
  application_date DATE,
  notes            VARCHAR(500),
  generated_by     VARCHAR(160) NOT NULL,
  -- Cuándo se registró la labor a partir de esta orden (una sola vez). NULL = sigue siendo un pedido.
  labor_registered_at TIMESTAMP,
  created_at       TIMESTAMP NOT NULL DEFAULT NOW(),
  deleted_at       TIMESTAMP,
  UNIQUE (user_id, order_number)
);

CREATE INDEX IF NOT EXISTS idx_application_orders_user ON application_orders (user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_application_orders_field ON application_orders (field_id) WHERE deleted_at IS NULL;

COMMENT ON TABLE application_orders IS 'Órdenes de aplicación generadas (pedido al contratista). No es una labor registrada ni la receta agronómica oficial.';
COMMENT ON COLUMN application_orders.user_id IS 'Autor: quien generó la orden.';
