-- Comprar, deber y pagar (nov 2026).
-- Todo gasto con monto contaba, de hecho, como plata que ya salió. Ahora cada
-- gasto lleva su condición de pago y lo pagado hasta el momento; cada pago es
-- una fila aparte (una compra se puede pagar en varias veces sin tocarla).
-- Lo anterior queda 'unknown': no se asume pagado ni adeudado.
ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(12) NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC NOT NULL DEFAULT 0;
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_expenses_payment_status') THEN
    ALTER TABLE expenses ADD CONSTRAINT chk_expenses_payment_status
      CHECK (payment_status IN ('unknown', 'paid', 'credit', 'partial', 'pending'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_expenses_paid_amount') THEN
    ALTER TABLE expenses ADD CONSTRAINT chk_expenses_paid_amount CHECK (paid_amount >= 0);
  END IF;
END $do$;

CREATE TABLE IF NOT EXISTS expense_payments (
  id         BIGSERIAL PRIMARY KEY,
  expense_id INT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  user_id    INT NOT NULL REFERENCES users(id),
  amount     NUMERIC NOT NULL CHECK (amount > 0),
  paid_at    DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_expense_payments_expense ON expense_payments(expense_id);
CREATE INDEX IF NOT EXISTS idx_expenses_payables ON expenses(user_id)
  WHERE deleted_at IS NULL AND payment_status IN ('credit', 'partial', 'pending');

COMMENT ON COLUMN expenses.payment_status IS
  'Condición de pago: unknown (nadie lo dijo) | paid | credit | partial | pending. El gasto es lo comprado; lo pagado está en paid_amount / expense_payments.';
