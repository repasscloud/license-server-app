-- Selling and supporting offline server licences: install instructions per product major,
-- replacement licences for edition upgrades, and the emails that go with them.

ALTER TABLE product_majors
  ADD COLUMN install_instructions text NOT NULL DEFAULT '' CHECK (length(install_instructions) <= 2000);

-- An edition never changes on an existing entitlement. An upgrade is a new licence that points at
-- the one it replaces; the old one is revoked in the same transaction.
ALTER TABLE entitlements ADD COLUMN replaces_license_id text REFERENCES licenses(id);
CREATE UNIQUE INDEX entitlements_replaces ON entitlements (replaces_license_id) WHERE replaces_license_id IS NOT NULL;

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_licence_updated', 'licence_updated', 'en', 'transactional',
 'Your {{productSummary}} licence file has been updated',
 '<p>A new licence file is ready for {{productSummary}}: <strong>{{change}}</strong>.</p><p>Licence ID: <code>{{licenseId}}</code></p><p>Download it from the <a href="{{portalUrl}}">customer portal</a> and install it in place of the current file. Your server keeps using the old file until you do.</p><p>Support: <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'A new licence file is ready for {{productSummary}}: {{change}}.\nLicence ID: {{licenseId}}\n\nDownload it from the customer portal and install it in place of the current file. Your server keeps using the old file until you do.\n\nCustomer portal: {{portalUrl}}\nSupport: {{supportEmail}}\n'),
('etp_server_expiring', 'server_licence_expiring', 'en', 'transactional',
 'Your {{productSummary}} licence ends on {{expiresAt}}',
 '<p>Licence <code>{{licenseId}}</code> for {{productSummary}} ends on <strong>{{expiresAt}}</strong> and does not renew by itself. To keep working after that date, install a new licence file on your server before then.</p><p><a href="{{storeUrl}}">See licence options</a> or contact <a href="mailto:{{supportEmail}}">{{supportEmail}}</a>.</p>',
 E'Licence {{licenseId}} for {{productSummary}} ends on {{expiresAt}} and does not renew by itself.\nTo keep working after that date, install a new licence file on your server before then.\n\nLicence options: {{storeUrl}}\nSupport: {{supportEmail}}\n')
ON CONFLICT DO NOTHING;
