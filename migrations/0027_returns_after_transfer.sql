-- Partner programme: the seller of a licence can still ask to return it after the customer moved it, but only the customer can agree to end it.

ALTER TABLE partner_returns DROP CONSTRAINT partner_returns_status_check, DROP CONSTRAINT partner_returns_check,
  ADD COLUMN in_time boolean,                          -- asked within 7 days, so staff need not decide. NULL: before this migration
  ADD COLUMN customer_asked_at timestamptz,
  ADD COLUMN customer_agreed_at timestamptz,
  ADD COLUMN customer_agreed_by text REFERENCES portal_users(id),
  ADD CONSTRAINT partner_returns_status_check CHECK (status IN ('customer', 'requested', 'done', 'declined')),   -- customer: waiting for its answer
  ADD CONSTRAINT partner_returns_decided CHECK ((status IN ('customer', 'requested')) = (decided_at IS NULL)),
  ADD CONSTRAINT partner_returns_asked CHECK (status <> 'customer' OR (customer_asked_at IS NOT NULL AND customer_agreed_at IS NULL)),
  ADD CONSTRAINT partner_returns_agreed CHECK ((customer_agreed_at IS NULL) = (customer_agreed_by IS NULL));
CREATE INDEX partner_returns_waiting ON partner_returns (customer_asked_at) WHERE status = 'customer';

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_return_approval', 'return_approval', 'en', 'security',
 '{{partnerName}} asks to return a licence of {{organisationName}}',
 '<p>{{partnerName}} sold <strong>{{productSummary}}</strong> to {{organisationName}} and asks to return it.</p><p>Reason: {{reason}}</p><p>Licence: <code>{{licenceIds}}</code></p><p>If you agree, this licence ends. If you decline, or do not answer by {{answerBy}}, it keeps working and nothing changes.</p><p><a href="{{accessUrl}}">Answer in the portal</a>. Any refund is between {{partnerName}} and RePass Cloud.</p>',
 E'{{partnerName}} sold {{productSummary}} to {{organisationName}} and asks to return it.\n\nReason: {{reason}}\n\nLicence: {{licenceIds}}\n\nIf you agree, this licence ends. If you decline, or do not answer by {{answerBy}}, it keeps working and nothing changes.\n\nAnswer in the portal: {{accessUrl}}\nAny refund is between {{partnerName}} and RePass Cloud.\n'),
('etp_return_of_moved', 'return_of_moved_licence', 'en', 'transactional',
 'Return of a licence of {{organisationName}}: {{result}}',
 '<p>You look after a licence of <strong>{{organisationName}}</strong> that someone else sold.</p><p>{{outcome}}</p><p>{{productSummary}}, licence <code>{{licenceIds}}</code></p>',
 E'You look after a licence of {{organisationName}} that someone else sold.\n\n{{outcome}}\n\n{{productSummary}}, licence {{licenceIds}}\n')
ON CONFLICT DO NOTHING;

UPDATE partner_agreements SET body = replace(body, '- These rules do not limit rights that you or your customer have by law', $T$- You can still ask to return a licence that you sold after the customer moved it to another partner or to us, until its current term ends. The customer must agree within 14 days, and we tell the partner that looks after it. If the customer declines or does not answer, the licence stays and nothing is refunded. A later term that someone else sold is not yours to return.
- These rules do not limit rights that you or your customer have by law$T$)
WHERE kind = 'reseller' AND version = 1 AND status = 'draft';
