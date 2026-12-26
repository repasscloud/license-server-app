-- Partner programme, part 9: who looks after a licence can change. Who supplied it never does.

ALTER TABLE entitlements
  ADD COLUMN support_by text REFERENCES partners(customer_id),   -- NULL: RePass Cloud
  ADD COLUMN renewal_by text REFERENCES partners(customer_id);   -- NULL: bought from RePass Cloud directly
UPDATE entitlements SET support_by = supplied_by, renewal_by = supplied_by WHERE supplied_by IS NOT NULL;
CREATE INDEX entitlements_support_by ON entitlements (support_by) WHERE support_by IS NOT NULL;
CREATE INDEX entitlements_renewal_by ON entitlements (renewal_by) WHERE renewal_by IS NOT NULL;

CREATE TABLE licence_handovers (
  id             text PRIMARY KEY,                       -- lho_…
  entitlement_id text NOT NULL REFERENCES entitlements(id),
  duty           text NOT NULL CHECK (duty IN ('support', 'renewals')),
  from_partner   text REFERENCES partners(customer_id),
  to_partner     text REFERENCES partners(customer_id),
  decided_by     text NOT NULL CHECK (decided_by IN ('customer', 'partner', 'staff')),
  actor          text NOT NULL,
  reason         text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (from_partner IS DISTINCT FROM to_partner)
);
CREATE INDEX licence_handovers_entitlement ON licence_handovers (entitlement_id);
CREATE TRIGGER licence_handovers_append_only BEFORE UPDATE OR DELETE ON licence_handovers FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- A partner reaches the licences it looks after now, not the ones it once supplied.
CREATE OR REPLACE VIEW partner_licence_access AS
SELECT * FROM (
  SELECT r.partner_id, r.customer_id, e.id AS entitlement_id, l.id AS license_id,
    greatest(
      CASE WHEN e.support_by = r.partner_id THEN access_rank(r.supplied_access) ELSE 0 END,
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
  WHERE r.status = 'active'
    AND EXISTS (SELECT 1 FROM partner_agreement_acceptances x WHERE x.partner_id = r.partner_id AND x.agreement_id = current_partner_agreement(p.kind))) x
WHERE level > 0;

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_partner_ended', 'partner_ended', 'en', 'transactional',
 '{{partnerName}} no longer looks after licences of {{organisationName}}',
 '<p>{{partnerName}} and <strong>{{organisationName}}</strong> no longer work together here.</p><p>Every licence keeps working. {{partnerName}} can no longer see or manage them, or order new ones for {{organisationName}}.</p><p>RePass Cloud now helps with these licences: <a href="mailto:{{supportEmail}}">{{supportEmail}}</a>. The customer can choose another partner in the <a href="{{portalUrl}}">portal</a>, under Partners and access.</p>',
 E'{{partnerName}} and {{organisationName}} no longer work together here.\n\nEvery licence keeps working. {{partnerName}} can no longer see or manage them, or order new ones for {{organisationName}}.\n\nRePass Cloud now helps with these licences: {{supportEmail}}. The customer can choose another partner in the portal, under Partners and access: {{portalUrl}}\n'),
('etp_licence_handover', 'licence_handover', 'en', 'transactional',
 'Change of {{duty}} for {{organisationName}}',
 '<p>{{organisationName}} chose who handles {{duty}} for {{count}}.</p><p>Before: {{fromName}}<br />Now: <strong>{{toName}}</strong></p><p>Licences: <code>{{licenceIds}}</code></p><p>Earlier orders and invoices do not change. <a href="{{portalUrl}}">Open the portal</a></p>',
 E'{{organisationName}} chose who handles {{duty}} for {{count}}.\n\nBefore: {{fromName}}\nNow: {{toName}}\n\nLicences: {{licenceIds}}\n\nEarlier orders and invoices do not change.\nPortal: {{portalUrl}}\n'),
('etp_partner_renewal', 'partner_renewal_due', 'en', 'transactional',
 '{{productSummary}} for {{organisationName}} ends on {{expiresAt}}',
 '<p>{{productSummary}} for <strong>{{organisationName}}</strong> ends on {{expiresAt}}. You handle its renewal.</p><p>Licence: <code>{{licenseId}}</code></p><p><a href="{{orderUrl}}">Order the next one</a></p>',
 E'{{productSummary}} for {{organisationName}} ends on {{expiresAt}}. You handle its renewal.\n\nLicence: {{licenseId}}\n\nOrder the next one: {{orderUrl}}\n')
ON CONFLICT DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN GRANT SELECT, INSERT ON licence_handovers TO repass_runtime; END IF;
END $$;
