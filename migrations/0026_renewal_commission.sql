-- Partner programme: every renewal is a sale of its own. Its commission goes to the partner that manages the licence at that time.

ALTER TABLE invoices ADD COLUMN amount_refunded bigint NOT NULL DEFAULT 0, ADD COLUMN disputed boolean NOT NULL DEFAULT false;

-- A commission belongs to one payment: a purchase, or the invoice of an automatic renewal.
ALTER TABLE partner_commissions ALTER COLUMN purchase_id DROP NOT NULL,
  ADD COLUMN invoice_id text UNIQUE REFERENCES invoices(id),
  ADD COLUMN renewal boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT partner_commissions_one_payment CHECK (num_nonnulls(purchase_id, invoice_id) = 1);

CREATE OR REPLACE VIEW partner_commission_values AS
SELECT id, partner_id, livemode, currency, earned_at, created_at, rate_bps, purchase_id,
  CASE WHEN payment_status IN ('refunded', 'disputed') THEN 0
       WHEN total > 0 AND refunded > 0 THEN round(full_amount * greatest(total - refunded, 0)::numeric / total)::bigint
       ELSE full_amount END AS amount,
  payment_status, invoice_id, renewal
FROM (
  SELECT c.*, c.amount AS full_amount, coalesce(p.amount_total, i.amount_paid) AS total, coalesce(p.amount_refunded, i.amount_refunded) AS refunded,
    coalesce(p.status, CASE WHEN i.disputed THEN 'disputed' WHEN i.amount_paid > 0 AND i.amount_refunded >= i.amount_paid THEN 'refunded' WHEN i.amount_refunded > 0 THEN 'partially_refunded' ELSE 'completed' END) AS payment_status
  FROM partner_commissions c LEFT JOIN purchases p ON p.id = c.purchase_id LEFT JOIN invoices i ON i.id = c.invoice_id) x;

-- The templates say the same. A version that was already published cannot change: publish a new one.
UPDATE partner_agreements SET body = replace(body, '- Commission is earned 7 days after payment.', $T$- Each paid renewal is a new sale. Its commission goes to the partner that manages the licence's renewals on that day, at that partner's own rate. That is you, until the customer chooses another partner or us. Moving a licence never changes commission on payments already made.
- A customer who buys the same product again without a code, within 90 days before or after a licence ends, is renewing it.
- Renewals paid while your account is suspended, or after this agreement ends, earn no commission.
- Commission is earned 7 days after payment.$T$)
WHERE kind IN ('referral', 'sales') AND version = 1 AND status = 'draft';
