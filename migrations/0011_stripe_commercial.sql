-- Stripe readiness for real sales: IDs per mode, refund records, operator alerts.

-- ---------------------------------------------------------------------------------------------
-- 1. A Stripe ID exists in test mode or in live mode, never both. Record which.
--    Unlabelled rows are test rows unless a live Checkout Session proves otherwise. A wrong guess
--    is harmless: the server then looks the object up in Stripe again, or creates it. The defaults
--    keep the previous Worker version working between this migration and the next deployment.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE checkouts ADD COLUMN livemode boolean NOT NULL DEFAULT false;
UPDATE checkouts SET livemode = true WHERE stripe_checkout_session_id LIKE 'cs\_live\_%';

ALTER TABLE subscriptions ADD COLUMN livemode boolean NOT NULL DEFAULT false;
UPDATE subscriptions s SET livemode = true FROM checkouts c WHERE c.id = s.checkout_id AND c.livemode;

ALTER TABLE stripe_product_mappings ADD COLUMN livemode boolean NOT NULL DEFAULT false;
UPDATE stripe_product_mappings m SET livemode = true
 WHERE EXISTS (SELECT 1 FROM checkouts c WHERE c.livemode AND c.stripe_product_id = m.stripe_product_id);
ALTER TABLE stripe_product_mappings DROP CONSTRAINT stripe_product_mappings_pkey;
ALTER TABLE stripe_product_mappings ADD PRIMARY KEY (offer_id, livemode);

ALTER TABLE stripe_tax_rates ADD COLUMN livemode boolean NOT NULL DEFAULT false;
ALTER TABLE stripe_tax_rates DROP CONSTRAINT stripe_tax_rates_display_name_tax_rate_bps_key;
ALTER TABLE stripe_tax_rates ADD UNIQUE (display_name, tax_rate_bps, livemode);

CREATE TABLE stripe_customers (
  customer_id        text NOT NULL REFERENCES customers(id),
  livemode           boolean NOT NULL,
  stripe_customer_id text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, livemode),
  UNIQUE (stripe_customer_id)
);
INSERT INTO stripe_customers (customer_id, livemode, stripe_customer_id)
SELECT c.id, EXISTS (SELECT 1 FROM checkouts k WHERE k.customer_id = c.id AND k.livemode), c.stripe_customer_id
  FROM customers c WHERE c.stripe_customer_id IS NOT NULL;
COMMENT ON COLUMN customers.stripe_customer_id IS 'Superseded by stripe_customers (0011). No longer read or written.';

-- ---------------------------------------------------------------------------------------------
-- 2. A paid order that cannot be delivered is not a failed payment.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE checkouts DROP CONSTRAINT checkouts_status_check;
ALTER TABLE checkouts ADD CONSTRAINT checkouts_status_check
  CHECK (status IN ('creating', 'open', 'awaiting_payment', 'completed', 'expired', 'failed', 'needs_review'));
-- Payment intent (one-time) or invoice (subscription) of an order that was paid but not delivered.
ALTER TABLE checkouts ADD COLUMN stripe_payment_ref text, ADD COLUMN refunded_at timestamptz;
-- Keyed hash of the buyer's browser cookie: only that browser, or the signed-in owner, may close the checkout.
ALTER TABLE checkouts ADD COLUMN buyer_hash text;
CREATE INDEX checkouts_payment_ref ON checkouts (stripe_payment_ref) WHERE stripe_payment_ref IS NOT NULL;
CREATE INDEX checkouts_customer_unfinished ON checkouts (customer_id) WHERE status IN ('open', 'awaiting_payment', 'needs_review');

CREATE TABLE operator_alerts (
  id            text PRIMARY KEY,                    -- alt_…
  kind          text NOT NULL,
  subject_type  text NOT NULL,
  subject_id    text NOT NULL,
  livemode      boolean NOT NULL,
  summary       text NOT NULL,
  action        text NOT NULL,                       -- what the operator should do
  due_at        timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  resolved_by   text,
  resolution    text
);
CREATE UNIQUE INDEX operator_alerts_one_open ON operator_alerts (kind, subject_id) WHERE resolved_at IS NULL;

-- ---------------------------------------------------------------------------------------------
-- 3. Refunds are recorded as numbered adjustment notes beside the paid invoices.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE customer_invoices DROP CONSTRAINT customer_invoices_kind_check, DROP CONSTRAINT customer_invoices_check;
ALTER TABLE customer_invoices
  ADD COLUMN adjusts_invoice_id text REFERENCES customer_invoices(id),
  ADD COLUMN refund_ref text UNIQUE,                 -- Stripe charge and its refunded total
  ADD CONSTRAINT customer_invoices_kind_check CHECK (kind IN ('purchase', 'renewal', 'refund')),
  ADD CONSTRAINT customer_invoices_source_check CHECK (
    CASE WHEN kind = 'refund' THEN adjusts_invoice_id IS NOT NULL AND refund_ref IS NOT NULL
         ELSE purchase_id IS NOT NULL OR stripe_invoice_id IS NOT NULL END);
CREATE INDEX customer_invoices_adjusts ON customer_invoices (adjusts_invoice_id) WHERE adjusts_invoice_id IS NOT NULL;

-- Offline server licences never contact this server, so the notice asks for the licence to be removed. An edited template is kept.
UPDATE email_templates SET
  html_body = replace(html_body, 'Installations will stop accepting it when they next contact the licensing server.', 'Please remove it from your computers or server.'),
  text_body = replace(text_body, 'Installations will stop accepting it when they next contact the licensing server.', 'Please remove it from your computers or server.')
WHERE template_key = 'entitlement_revoked';

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_refund', 'refund_confirmation', 'en', 'transactional',
 'Refund of {{amount}} for {{productSummary}}',
 '<p>Hello {{customerName}},</p><p>We have refunded <strong>{{amount}}</strong> for {{productSummary}}. It goes back to the payment method you used, usually within 5 to 10 business days.</p><p>{{licenceText}}</p><p>{{documentName}} {{invoiceNumber}} is attached (PDF).</p><p>Questions? <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'Hello {{customerName}},\n\nWe have refunded {{amount}} for {{productSummary}}. It goes back to the payment method you used, usually within 5 to 10 business days.\n\n{{licenceText}}\n\n{{documentName}} {{invoiceNumber}} is attached (PDF).\n\nQuestions? {{supportEmail}}\n'),
('etp_order_review', 'order_under_review', 'en', 'transactional',
 'We are checking your order for {{productSummary}}',
 '<p>We received your payment for {{productSummary}}, but could not deliver the licence automatically. We have been alerted and will contact you. You do not need to pay again.</p><p>Order: <code>{{checkoutId}}</code></p><p>Questions? <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'We received your payment for {{productSummary}}, but could not deliver the licence automatically. We have been alerted and will contact you. You do not need to pay again.\n\nOrder: {{checkoutId}}\nQuestions? {{supportEmail}}\n'),
('etp_operator_alert', 'operator_alert', 'en', 'transactional',
 '[Action needed] {{summary}}',
 '<p><strong>{{summary}}</strong></p><p>{{action}}</p><p>{{subject}}{{due}}</p><p><a href="{{adminUrl}}">Open the admin overview</a></p>',
 E'{{summary}}\n\n{{action}}\n\n{{subject}}{{due}}\n\nAdmin overview: {{adminUrl}}\n')
ON CONFLICT DO NOTHING;

-- New tables: give the Worker's role access without a manual step (sql/roles.sql covers new databases).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON stripe_customers, operator_alerts TO repass_runtime;
  END IF;
END $$;
