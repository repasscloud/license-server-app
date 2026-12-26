-- Partner programme, part 6: orders a reseller places for a customer. The reseller pays and gets the
-- invoice; the customer is the licensee.

CREATE TABLE partner_orders (
  id                text PRIMARY KEY,                       -- por_…
  partner_id        text NOT NULL REFERENCES partners(customer_id),
  customer_id       text NOT NULL REFERENCES customers(id), -- the licensee
  organisation_name text NOT NULL,                          -- as printed in the licence
  placed_by         text NOT NULL REFERENCES portal_users(id),
  idempotency_key   text NOT NULL,
  reference         text CHECK (length(reference) <= 100),  -- the reseller's own order number
  offer_id          text NOT NULL REFERENCES offers(id),
  price_version_id  text NOT NULL REFERENCES price_versions(id),
  quantity          integer NOT NULL CHECK (quantity >= 1),
  currency          currency_code NOT NULL,
  list_unit_amount  bigint NOT NULL CHECK (list_unit_amount > 0),
  rate_bps          integer NOT NULL CHECK (rate_bps BETWEEN 2500 AND 4000),
  unit_amount       bigint NOT NULL CHECK (unit_amount >= 0),
  subtotal          bigint NOT NULL,
  tax               bigint NOT NULL CHECK (tax >= 0),
  total             bigint NOT NULL,
  snapshot          jsonb NOT NULL,                         -- offer, price and policies as ordered
  livemode          boolean NOT NULL,
  status            text NOT NULL DEFAULT 'awaiting_payment' CHECK (status IN ('awaiting_payment', 'delivered', 'cancelled')),
  checkout_id       text UNIQUE REFERENCES checkouts(id),
  purchase_id       text UNIQUE REFERENCES purchases(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  delivered_at      timestamptz,
  UNIQUE (partner_id, idempotency_key),
  CHECK (customer_id <> partner_id),
  CHECK (subtotal = unit_amount * quantity AND total = subtotal + tax),
  CHECK ((status = 'delivered') = (purchase_id IS NOT NULL AND delivered_at IS NOT NULL))
);
CREATE INDEX partner_orders_partner ON partner_orders (partner_id, created_at DESC);
CREATE INDEX partner_orders_customer ON partner_orders (customer_id);
CREATE TRIGGER partner_orders_immutable BEFORE UPDATE ON partner_orders
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('id', 'partner_id', 'customer_id', 'organisation_name', 'placed_by', 'idempotency_key', 'reference', 'offer_id', 'price_version_id',
    'quantity', 'currency', 'list_unit_amount', 'rate_bps', 'unit_amount', 'subtotal', 'tax', 'total', 'snapshot', 'livemode', 'created_at');

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_partner_order', 'partner_order_delivered', 'en', 'transactional',
 'Your order for {{organisationName}} is complete',
 '<p>{{productSummary}} for <strong>{{organisationName}}</strong> is ready. We have told them by email.</p><p>Licence: <code>{{licenceIds}}</code><br />Your reference: {{reference}}</p><p>{{invoiceText}}</p><p><a href="{{orderUrl}}">Open the order</a></p><p>Questions: <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'{{productSummary}} for {{organisationName}} is ready. We have told them by email.\n\nLicence: {{licenceIds}}\nYour reference: {{reference}}\n\n{{invoiceText}}\n\nOpen the order: {{orderUrl}}\nQuestions: {{supportEmail}}\n'),
('etp_licence_supplied', 'licence_supplied', 'en', 'transactional',
 '{{productSummary}} for {{organisationName}} is ready',
 '<p>{{partnerName}} ordered <strong>{{productSummary}}</strong> for {{organisationName}}.</p><p>Licence: <code>{{licenceIds}}</code></p><p>Sign in to the <a href="{{portalUrl}}">customer portal</a> to install it.</p><p>For help, contact {{partnerName}}{{partnerContact}}.</p>',
 E'{{partnerName}} ordered {{productSummary}} for {{organisationName}}.\n\nLicence: {{licenceIds}}\n\nSign in to the customer portal to install it: {{portalUrl}}\n\nFor help, contact {{partnerName}}{{partnerContact}}.\n')
ON CONFLICT DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN GRANT SELECT, INSERT, UPDATE ON partner_orders TO repass_runtime; END IF;
END $$;
