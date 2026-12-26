-- Partner programme, part 7: paying by invoice, accounts with a credit limit, and what each reseller owes.

ALTER TABLE partners
  ADD COLUMN terms_days   integer NOT NULL DEFAULT 0 CHECK (terms_days BETWEEN 0 AND 365),   -- 0: pay with the order
  ADD COLUMN credit_limit bigint CHECK (credit_limit > 0),                                    -- set: an account, so licences come before payment
  ADD CONSTRAINT partners_account_needs_terms CHECK (credit_limit IS NULL OR terms_days > 0);

ALTER TABLE partner_orders
  ADD COLUMN payment    text NOT NULL DEFAULT 'card' CHECK (payment IN ('card', 'terms')),
  ADD COLUMN terms_days integer,
  ADD COLUMN on_account boolean NOT NULL DEFAULT false,   -- the licence was issued before payment
  ADD COLUMN due_at     timestamptz,
  ADD CONSTRAINT partner_orders_terms CHECK ((payment = 'terms') = (due_at IS NOT NULL AND terms_days IS NOT NULL AND terms_days > 0)),
  ADD CONSTRAINT partner_orders_account CHECK (NOT on_account OR payment = 'terms');
CREATE TRIGGER partner_orders_terms_immutable BEFORE UPDATE ON partner_orders
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('payment', 'terms_days', 'on_account', 'due_at');

-- Every change to what a reseller owes, or to its credit with us. Never edited: a mistake gets a second entry.
CREATE TABLE partner_entries (
  id          text PRIMARY KEY,                         -- ple_…
  partner_id  text NOT NULL REFERENCES partners(customer_id),
  order_id    text REFERENCES partner_orders(id),
  kind        text NOT NULL CHECK (kind IN ('payment', 'correction', 'cancelled', 'returned', 'credit_added', 'credit_used')),
  currency    currency_code NOT NULL,
  amount      bigint NOT NULL,                          -- in minor units; what it takes off the order, or adds to the credit
  reference   text NOT NULL CHECK (length(reference) BETWEEN 1 AND 200),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (CASE WHEN kind = 'correction' THEN amount < 0 ELSE amount > 0 END),
  CHECK (order_id IS NOT NULL OR kind = 'credit_added')
);
CREATE INDEX partner_entries_order ON partner_entries (order_id);
CREATE INDEX partner_entries_partner ON partner_entries (partner_id, created_at DESC);
-- One bank reference pays one order once, so recording it twice is caught.
CREATE UNIQUE INDEX partner_entries_reference ON partner_entries (order_id, kind, lower(reference)) WHERE kind IN ('payment', 'correction');
CREATE TRIGGER partner_entries_append_only BEFORE UPDATE OR DELETE ON partner_entries FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The one definition of what is still owed on an invoiced order.
CREATE VIEW partner_order_balances AS
  SELECT o.id AS order_id, o.partner_id, o.currency, o.due_at,
    o.total - coalesce((SELECT sum(e.amount) FROM partner_entries e WHERE e.order_id = o.id AND e.kind <> 'credit_added'), 0)::bigint AS owed
  FROM partner_orders o WHERE o.payment = 'terms';

ALTER TABLE purchases DROP CONSTRAINT purchases_source_check, ADD CONSTRAINT purchases_source_check CHECK (source IN ('stripe_checkout', 'admin_grant', 'partner_terms'));

-- An invoice that is sent before payment belongs to the order: the purchase may only exist later.
ALTER TABLE customer_invoices ADD COLUMN partner_order_id text UNIQUE REFERENCES partner_orders(id);
ALTER TABLE customer_invoices DROP CONSTRAINT customer_invoices_source_check, ADD CONSTRAINT customer_invoices_source_check CHECK (
  CASE WHEN kind = 'refund' THEN adjusts_invoice_id IS NOT NULL AND refund_ref IS NOT NULL
       ELSE purchase_id IS NOT NULL OR stripe_invoice_id IS NOT NULL OR partner_order_id IS NOT NULL END);

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_partner_invoice', 'partner_invoice', 'en', 'transactional',
 'Invoice {{invoiceNumber}} for {{organisationName}}: due {{dueDate}}',
 '<p>Thank you for your order of {{productSummary}} for <strong>{{organisationName}}</strong>.</p><p>Invoice {{invoiceNumber}} for <strong>{{amount}}</strong> is attached (PDF). It is due on {{dueDate}}.</p><p>{{nextStep}}</p><p>Your reference: {{reference}}</p><p><a href="{{orderUrl}}">Open the order</a></p><p>Questions: <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'Thank you for your order of {{productSummary}} for {{organisationName}}.\n\nInvoice {{invoiceNumber}} for {{amount}} is attached (PDF). It is due on {{dueDate}}.\n\n{{nextStep}}\n\nYour reference: {{reference}}\n\nOpen the order: {{orderUrl}}\nQuestions: {{supportEmail}}\n')
ON CONFLICT DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN
    GRANT SELECT, INSERT ON partner_entries TO repass_runtime;
    GRANT SELECT ON partner_order_balances TO repass_runtime;
  END IF;
END $$;
