-- Partner programme, part 8: returns that resellers log themselves, and the account credit they can lead to.

-- Credit used by an order is fixed when it is placed. It counts as spent until the order can no longer be paid.
ALTER TABLE partner_orders ADD COLUMN credit bigint NOT NULL DEFAULT 0, ADD CONSTRAINT partner_orders_credit CHECK (credit BETWEEN 0 AND total);
CREATE TRIGGER partner_orders_credit_immutable BEFORE UPDATE ON partner_orders FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('credit');

CREATE TABLE partner_returns (
  id           text PRIMARY KEY,                        -- prr_…
  order_id     text NOT NULL REFERENCES partner_orders(id),
  partner_id   text NOT NULL REFERENCES partners(customer_id),
  status       text NOT NULL CHECK (status IN ('requested', 'done', 'declined')),   -- requested: after 7 days, staff decide
  reason       text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  refund       bigint NOT NULL CHECK (refund >= 0),     -- back to the card
  off          bigint NOT NULL CHECK (off >= 0),        -- off what is owed
  credit       bigint NOT NULL CHECK (credit >= 0),     -- to the account
  cost         bigint NOT NULL CHECK (cost >= 0),       -- card processing cost kept
  requested_by text NOT NULL,                           -- this person also confirmed that offline files were removed
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by   text,
  decided_at   timestamptz,
  note         text CHECK (length(note) <= 500),
  refunded_at  timestamptz,                             -- when Stripe accepted the card refund
  CHECK ((status = 'requested') = (decided_at IS NULL)),
  CHECK (refund = 0 OR cost = 0)
);
CREATE UNIQUE INDEX partner_returns_one ON partner_returns (order_id) WHERE status <> 'declined';
CREATE INDEX partner_returns_partner ON partner_returns (partner_id, requested_at DESC);
CREATE TRIGGER partner_returns_immutable BEFORE UPDATE ON partner_returns
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('id', 'order_id', 'partner_id', 'reason', 'requested_by', 'requested_at');

ALTER TABLE partner_entries ALTER COLUMN order_id DROP NOT NULL, DROP CONSTRAINT partner_entries_kind_check,
  ADD CONSTRAINT partner_entries_kind_check CHECK (kind IN ('payment', 'correction', 'cancelled', 'returned', 'credit_added', 'credit_paid')),
  ADD CONSTRAINT partner_entries_order_check CHECK ((order_id IS NULL) = (kind = 'credit_paid'));   -- credit_paid: sent to their bank
CREATE UNIQUE INDEX partner_entries_one_credit ON partner_entries (order_id) WHERE kind = 'credit_added';

CREATE OR REPLACE VIEW partner_order_balances AS
  SELECT o.id AS order_id, o.partner_id, o.livemode, o.currency, o.due_at,
    o.total - o.credit - coalesce((SELECT sum(e.amount) FROM partner_entries e WHERE e.order_id = o.id AND e.kind <> 'credit_added'), 0)::bigint AS owed
  FROM partner_orders o WHERE o.payment = 'terms';

-- The one definition of the credit a reseller can still spend.
CREATE VIEW partner_credit AS
  SELECT partner_id, livemode, sum(amount)::bigint AS balance FROM (
    SELECT partner_id, livemode, CASE kind WHEN 'credit_added' THEN amount ELSE -amount END AS amount FROM partner_entries WHERE kind IN ('credit_added', 'credit_paid')
    UNION ALL
    SELECT o.partner_id, o.livemode, -o.credit FROM partner_orders o LEFT JOIN checkouts k ON k.id = o.checkout_id
    WHERE o.credit > 0 AND o.status <> 'cancelled'
      AND NOT (o.status = 'awaiting_payment' AND k.id IS NOT NULL AND (k.status = 'expired' OR (k.status = 'failed' AND k.stripe_checkout_session_id IS NOT NULL)))) x
  GROUP BY partner_id, livemode;

ALTER TABLE revocations DROP CONSTRAINT revocations_source_check,
  ADD CONSTRAINT revocations_source_check CHECK (source IN ('admin', 'stripe_refund', 'stripe_dispute', 'system', 'partner_return'));

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_partner_return', 'partner_return', 'en', 'transactional',
 'Return of {{productSummary}} for {{organisationName}}: {{result}}',
 '<p>{{outcome}}</p><p>{{licenceText}}</p><p>Your reference: {{reference}}</p><p><a href="{{orderUrl}}">Open the order</a></p><p>Questions: <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'{{outcome}}\n\n{{licenceText}}\n\nYour reference: {{reference}}\n\nOpen the order: {{orderUrl}}\nQuestions: {{supportEmail}}\n')
ON CONFLICT DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON partner_returns TO repass_runtime;
    GRANT SELECT ON partner_credit TO repass_runtime;
  END IF;
END $$;
