-- Partner programme, part 2: what a partner may do with a customer's licences, and authenticator
-- codes for the customer portal (ADR-0007).

ALTER TABLE portal_users
  ADD COLUMN totp_secret_ciphertext bytea,             -- AES-GCM under APP_DATA_KEY
  ADD COLUMN totp_key_version       integer,
  ADD COLUMN totp_enrolled_at       timestamptz,
  ADD COLUMN totp_last_step         bigint;            -- replay protection

-- view: see it. support: also download the file and release devices. manage: also activation keys.
CREATE DOMAIN access_level AS text CHECK (VALUE IN ('view', 'support', 'manage'));
CREATE FUNCTION access_rank(l text) RETURNS integer LANGUAGE sql IMMUTABLE AS
  $$ SELECT CASE l WHEN 'view' THEN 1 WHEN 'support' THEN 2 WHEN 'manage' THEN 3 ELSE 0 END $$;

-- What the partner may do with the licences it supplied itself. The customer can lower it.
ALTER TABLE partner_relationships
  ADD COLUMN supplied_access text NOT NULL DEFAULT 'manage' CHECK (supplied_access IN ('none', 'view', 'support', 'manage'));

-- More than that needs the customer's approval. The partner says what it wants; the customer decides what it gets.
CREATE TABLE access_grants (
  id               text PRIMARY KEY,                   -- agr_…
  partner_id       text NOT NULL REFERENCES partners(customer_id),
  customer_id      text NOT NULL REFERENCES customers(id),
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'active', 'rejected', 'revoked')),
  requested_scope  text NOT NULL CHECK (requested_scope IN ('licence', 'unit', 'organisation')),
  requested_level  access_level NOT NULL,
  reason           text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  requested_by     text NOT NULL REFERENCES portal_users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  scope            text CHECK (scope IN ('licence', 'unit', 'organisation')),
  unit_id          text,
  level            access_level,
  expires_at       timestamptz,
  decided_by       text REFERENCES portal_users(id),
  decided_at       timestamptz,
  revoked_at       timestamptz,
  FOREIGN KEY (unit_id, customer_id) REFERENCES organisation_units (id, customer_id),
  CHECK ((scope = 'unit') = (unit_id IS NOT NULL) OR scope IS NULL),
  CHECK (status <> 'active' OR (scope IS NOT NULL AND level IS NOT NULL AND decided_by IS NOT NULL))
);
CREATE INDEX access_grants_active ON access_grants (partner_id, customer_id) WHERE status = 'active';
CREATE INDEX access_grants_customer ON access_grants (customer_id);
CREATE TRIGGER access_grants_immutable BEFORE UPDATE ON access_grants
  FOR EACH ROW EXECUTE FUNCTION forbid_column_changes('id', 'partner_id', 'customer_id', 'requested_scope', 'requested_level', 'reason', 'requested_by', 'created_at');

CREATE TABLE access_grant_licences (
  grant_id    text NOT NULL REFERENCES access_grants(id),
  license_id  text NOT NULL REFERENCES licenses(id),
  PRIMARY KEY (grant_id, license_id)
);

-- The one definition of a partner's reach. Lists and permission checks both read it, so they cannot
-- disagree. Suspension, expiry and revocation take effect on the next query.
CREATE VIEW partner_licence_access AS
SELECT * FROM (
  SELECT r.partner_id, r.customer_id, e.id AS entitlement_id, l.id AS license_id,
    greatest(
      CASE WHEN e.supplied_by = r.partner_id THEN access_rank(r.supplied_access) ELSE 0 END,
      coalesce((SELECT max(access_rank(g.level)) FROM access_grants g
        WHERE g.partner_id = r.partner_id AND g.customer_id = r.customer_id AND g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > now())
          AND (g.scope = 'organisation' OR (g.scope = 'unit' AND g.unit_id = e.unit_id)
            OR (g.scope = 'licence' AND EXISTS (SELECT 1 FROM access_grant_licences gl WHERE gl.grant_id = g.id AND gl.license_id = l.id)))), 0)) AS level
  FROM partner_relationships r
  JOIN partners p ON p.customer_id = r.partner_id AND p.status = 'approved'
  JOIN customers pc ON pc.id = r.partner_id AND pc.status = 'active'
  JOIN customers cc ON cc.id = r.customer_id AND cc.status = 'active'
  JOIN entitlements e ON e.customer_id = r.customer_id
  JOIN licenses l ON l.entitlement_id = e.id
  WHERE r.status = 'active') x
WHERE level > 0;

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_access_requested', 'access_requested', 'en', 'security',
 '{{partnerName}} asks for access to licences of {{organisationName}}',
 '<p>{{partnerName}} asks to {{levelText}} for <strong>{{organisationName}}</strong>.</p><p>Reason: {{reason}}</p><p>Nothing changes unless you approve it. <a href="{{reviewUrl}}">Review the request</a>. You need your authenticator app to approve.</p>',
 E'{{partnerName}} asks to {{levelText}} for {{organisationName}}.\nReason: {{reason}}\n\nNothing changes unless you approve it. Review the request: {{reviewUrl}}\nYou need your authenticator app to approve.\n'),
('etp_access_changed', 'access_changed', 'en', 'security',
 'Access of {{partnerName}} to {{organisationName}}: {{change}}',
 '<p>Access of {{partnerName}} to licences of <strong>{{organisationName}}</strong>: {{change}}.</p><p><a href="{{portalUrl}}">Open the portal</a></p>',
 E'Access of {{partnerName}} to licences of {{organisationName}}: {{change}}.\n\nPortal: {{portalUrl}}\n')
ON CONFLICT DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON access_grants TO repass_runtime;
    GRANT SELECT, INSERT ON access_grant_licences TO repass_runtime;
    GRANT SELECT ON partner_licence_access TO repass_runtime;
  END IF;
END $$;
