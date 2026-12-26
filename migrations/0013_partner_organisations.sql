-- Partner programme, part 1: who an organisation is, who supplies it and in which region (ADR-0007).
-- `customers` stays the legal licensee and keeps its IDs, so licence files do not change.

-- One person may run several organisations with one email address. The store still finds one
-- customer per address: the default one, which every existing customer is.
ALTER TABLE customers ADD COLUMN store_default boolean NOT NULL DEFAULT true;
DROP INDEX customers_billing_email;
CREATE UNIQUE INDEX customers_billing_email ON customers (billing_email) WHERE store_default;
CREATE INDEX customers_billing_email_all ON customers (billing_email);

-- Regions or divisions of one organisation.
CREATE TABLE organisation_units (
  id           text PRIMARY KEY,                       -- oun_…
  customer_id  text NOT NULL REFERENCES customers(id),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, customer_id)
);
CREATE UNIQUE INDEX organisation_units_name ON organisation_units (customer_id, lower(name)) WHERE status = 'active';
CREATE TRIGGER organisation_units_immutable BEFORE UPDATE ON organisation_units
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('id', 'customer_id');

-- An organisation that sells for us. It is also an ordinary organisation, so it can hold licences itself.
CREATE TABLE partners (
  customer_id  text PRIMARY KEY REFERENCES customers(id),
  kind         text NOT NULL CHECK (kind IN ('referral', 'sales', 'reseller')),
  status       text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'approved', 'rejected', 'suspended', 'terminated')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER partners_immutable BEFORE UPDATE ON partners FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('customer_id');
CREATE TRIGGER partners_touch BEFORE UPDATE ON partners FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- A customer that accepted a partner. It gives the partner no licence the partner did not supply.
CREATE TABLE partner_relationships (
  id           text PRIMARY KEY,                       -- prl_…
  partner_id   text NOT NULL REFERENCES partners(customer_id),
  customer_id  text NOT NULL REFERENCES customers(id),
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  accepted_by  text REFERENCES portal_users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  ended_at     timestamptz,
  ended_reason text,
  CHECK (partner_id <> customer_id),
  CHECK ((status = 'ended') = (ended_at IS NOT NULL))
);
CREATE UNIQUE INDEX partner_relationships_one_active ON partner_relationships (partner_id, customer_id) WHERE status = 'active';
CREATE INDEX partner_relationships_customer ON partner_relationships (customer_id);
CREATE TRIGGER partner_relationships_immutable BEFORE UPDATE ON partner_relationships
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('id', 'partner_id', 'customer_id', 'accepted_by', 'created_at');

-- An invitation is not authority. Only the invited address can accept it, once, for an organisation it manages.
CREATE TABLE partner_invitations (
  id                   text PRIMARY KEY,               -- piv_…
  partner_id           text NOT NULL REFERENCES partners(customer_id),
  email                text NOT NULL CHECK (email = lower(email)),
  organisation_name    text NOT NULL,                  -- what the partner calls the prospect
  token_hash           bytea NOT NULL UNIQUE,
  status               text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
  expires_at           timestamptz NOT NULL,
  invited_by           text NOT NULL REFERENCES portal_users(id),
  accepted_customer_id text REFERENCES customers(id),
  decided_by           text REFERENCES portal_users(id),
  decided_at           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'accepted') = (accepted_customer_id IS NOT NULL))
);
CREATE UNIQUE INDEX partner_invitations_one_pending ON partner_invitations (partner_id, email) WHERE status = 'pending';
CREATE TRIGGER partner_invitations_immutable BEFORE UPDATE ON partner_invitations
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('id', 'partner_id', 'email', 'token_hash', 'invited_by', 'created_at');

-- Who supplied each licence, for ever. NULL is RePass Cloud directly, which is true of every existing licence.
ALTER TABLE entitlements
  ADD COLUMN supplied_by text REFERENCES partners(customer_id),
  ADD COLUMN unit_id text,
  ADD CONSTRAINT entitlements_unit FOREIGN KEY (unit_id, customer_id) REFERENCES organisation_units (id, customer_id);
CREATE INDEX entitlements_supplied_by ON entitlements (supplied_by) WHERE supplied_by IS NOT NULL;
CREATE INDEX entitlements_unit ON entitlements (unit_id) WHERE unit_id IS NOT NULL;
CREATE TRIGGER entitlements_supplier_immutable BEFORE UPDATE ON entitlements
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('supplied_by');

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_partner_invite', 'partner_invitation', 'en', 'transactional',
 '{{partnerName}} asks to supply RePass Cloud software to {{organisationName}}',
 '<p>{{partnerName}} wants to supply and support RePass Cloud software for <strong>{{organisationName}}</strong>.</p><p><a href="{{inviteUrl}}">Review the request</a></p><p>Sign in with this email address. You choose which organisation it is for. {{partnerName}} will only see licences it supplies, and you can end this at any time. The link works until {{expiresAt}}.</p><p>If you do not know {{partnerName}}, ignore this email. Questions: <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'{{partnerName}} wants to supply and support RePass Cloud software for {{organisationName}}.\n\nReview the request: {{inviteUrl}}\n\nSign in with this email address. You choose which organisation it is for. {{partnerName}} will only see licences it supplies, and you can end this at any time. The link works until {{expiresAt}}.\n\nIf you do not know {{partnerName}}, ignore this email. Questions: {{supportEmail}}\n'),
('etp_partner_accepted', 'partner_invitation_accepted', 'en', 'transactional',
 '{{organisationName}} accepted your invitation',
 '<p><strong>{{organisationName}}</strong> accepted your invitation. You can now supply licences to it.</p><p><a href="{{portalUrl}}">Open the portal</a></p>',
 E'{{organisationName}} accepted your invitation. You can now supply licences to it.\n\nPortal: {{portalUrl}}\n')
ON CONFLICT DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON organisation_units, partners, partner_relationships, partner_invitations TO repass_runtime;
  END IF;
END $$;
