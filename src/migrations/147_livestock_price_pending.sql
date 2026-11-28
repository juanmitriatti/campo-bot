-- Precio pendiente de un movimiento de hacienda (nov 2026).
-- "¿Qué compra o venta está esperando su precio?" se deducía: cualquier entrada
-- sin gasto vinculado. Un alta que NO era compra ("tengo 7 vacas en el 5g")
-- contaba igual, y un precio dicho después ("las vacas salieron 900 mil") se
-- le ponía a esa alta en vez de a la compra. Ahora es un dato del movimiento.
-- NULL = movimiento anterior a esta columna (se sigue tratando como candidato).
ALTER TABLE livestock_movements ADD COLUMN IF NOT EXISTS price_pending BOOLEAN;
COMMENT ON COLUMN livestock_movements.price_pending IS
  'true: compra/venta registrada sin precio, a completar. false: no espera precio (alta sin compra, o ya con precio). NULL: fila vieja.';
