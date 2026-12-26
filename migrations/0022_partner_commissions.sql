-- Partner programme, part 10: commission on direct sales that a referral or sales partner brought.

ALTER TABLE partners ADD COLUMN code text UNIQUE CHECK (code ~ '^[A-Z2-9]{8}$');   -- in links and at checkout

CREATE TABLE partner_commissions (
  id          text PRIMARY KEY,                          -- pcm_…
  partner_id  text NOT NULL REFERENCES partners(customer_id),
  purchase_id text NOT NULL UNIQUE REFERENCES purchases(id),   -- one sale, one partner
  livemode    boolean NOT NULL,
  currency    currency_code NOT NULL,
  basis       bigint NOT NULL CHECK (basis >= 0),        -- what the customer paid, without tax
  rate_bps    integer NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  amount      bigint NOT NULL CHECK (amount >= 0),       -- before any refund
  earned_at   timestamptz NOT NULL,                      -- 7 days after payment
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX partner_commissions_partner ON partner_commissions (partner_id, livemode);
CREATE TRIGGER partner_commissions_append_only BEFORE UPDATE OR DELETE ON partner_commissions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE commission_payments (
  id         text PRIMARY KEY,                           -- pcp_…
  partner_id text NOT NULL REFERENCES partners(customer_id),
  livemode   boolean NOT NULL,
  currency   currency_code NOT NULL,
  amount     bigint NOT NULL CHECK (amount <> 0),        -- without GST. A payment taken back is a second, negative row
  reference  text NOT NULL CHECK (length(reference) BETWEEN 1 AND 200),
  corrects   text UNIQUE REFERENCES commission_payments(id),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((corrects IS NULL) = (amount > 0))
);
CREATE INDEX commission_payments_partner ON commission_payments (partner_id, livemode);
CREATE TRIGGER commission_payments_append_only BEFORE UPDATE OR DELETE ON commission_payments FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- What each commission is worth now. It follows the payment, so no refund can be forgotten.
CREATE VIEW partner_commission_values AS
SELECT c.id, c.partner_id, c.livemode, c.currency, c.earned_at, c.created_at, c.rate_bps, c.purchase_id,
  CASE WHEN p.status IN ('refunded', 'disputed') THEN 0
       WHEN p.amount_total > 0 AND p.amount_refunded > 0 THEN round(c.amount * greatest(p.amount_total - p.amount_refunded, 0)::numeric / p.amount_total)::bigint
       ELSE c.amount END AS amount,
  p.status AS payment_status
FROM partner_commissions c JOIN purchases p ON p.id = c.purchase_id;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN
    GRANT SELECT, INSERT ON partner_commissions, commission_payments TO repass_runtime;
    GRANT SELECT ON partner_commission_values TO repass_runtime;
  END IF;
END $$;
