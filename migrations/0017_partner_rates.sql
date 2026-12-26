-- Partner programme, part 5: what each kind of partner earns or saves, per product.

ALTER TABLE partners ADD COLUMN currency currency_code NOT NULL DEFAULT 'aud';   -- what we charge or pay this partner in

CREATE TABLE partner_rates (
  id          text PRIMARY KEY,                        -- prt_…
  kind        text NOT NULL,
  product_id  text NOT NULL REFERENCES products(id),
  partner_id  text REFERENCES partners(customer_id),   -- NULL: the usual rate for this kind of partner
  rate_bps    integer NOT NULL,                        -- commission (referral, sales) or discount (reseller), in 1/100 of a percent
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz,                             -- replaced or removed; orders keep the rate they were placed with
  CONSTRAINT partner_rates_range CHECK (CASE kind
    WHEN 'referral' THEN rate_bps BETWEEN 1000 AND 1500
    WHEN 'sales'    THEN rate_bps BETWEEN 2000 AND 3000
    WHEN 'reseller' THEN rate_bps BETWEEN 2500 AND 4000
    ELSE false END)
);
CREATE UNIQUE INDEX partner_rates_one_current ON partner_rates (kind, product_id, coalesce(partner_id, '')) WHERE ended_at IS NULL;
CREATE TRIGGER partner_rates_immutable BEFORE UPDATE ON partner_rates
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('id', 'kind', 'product_id', 'partner_id', 'rate_bps', 'created_by', 'created_at');

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN GRANT SELECT, INSERT, UPDATE ON partner_rates TO repass_runtime; END IF;
END $$;
