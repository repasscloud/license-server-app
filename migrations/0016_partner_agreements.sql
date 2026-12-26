-- Partner programme, part 4: applications, and agreements a partner must accept before doing anything else.

ALTER TABLE partners
  ADD COLUMN website text CHECK (length(website) <= 300),
  ADD COLUMN about text CHECK (length(about) <= 2000),
  ADD COLUMN applied_by text REFERENCES portal_users(id),
  ADD COLUMN decision_reason text,
  ADD COLUMN decided_at timestamptz;

CREATE TABLE partner_agreements (
  id           text PRIMARY KEY,                       -- agv_…
  kind         text NOT NULL CHECK (kind IN ('referral', 'sales', 'reseller')),
  version      integer NOT NULL CHECK (version > 0),
  title        text NOT NULL CHECK (length(title) BETWEEN 3 AND 200),
  body         text NOT NULL CHECK (length(body) BETWEEN 100 AND 100000),
  changes      text,                                   -- what changed, shown to partners who accepted an earlier version
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  published_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, version),
  CHECK ((status = 'published') = (published_at IS NOT NULL))
);
CREATE UNIQUE INDEX partner_agreements_one_draft ON partner_agreements (kind) WHERE status = 'draft';
-- What someone agreed to can never change.
CREATE FUNCTION partner_agreement_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'published' THEN RAISE EXCEPTION 'a published agreement cannot change' USING ERRCODE = 'restrict_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER partner_agreements_frozen BEFORE UPDATE ON partner_agreements FOR EACH ROW EXECUTE FUNCTION partner_agreement_frozen();

CREATE TABLE partner_agreement_acceptances (
  partner_id     text NOT NULL REFERENCES partners(customer_id),
  agreement_id   text NOT NULL REFERENCES partner_agreements(id),
  accepted_by    text NOT NULL REFERENCES portal_users(id),
  accepted_email text NOT NULL,                        -- who it was at the time
  accepted_name  text NOT NULL CHECK (length(accepted_name) BETWEEN 2 AND 200),
  accepted_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (partner_id, agreement_id)
);
CREATE FUNCTION partner_acceptance_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'agreement acceptances cannot change' USING ERRCODE = 'restrict_violation'; END $$;
CREATE TRIGGER partner_agreement_acceptances_frozen BEFORE UPDATE OR DELETE ON partner_agreement_acceptances FOR EACH ROW EXECUTE FUNCTION partner_acceptance_frozen();

/* The agreement a kind of partner must have accepted now: the newest published one. */
CREATE FUNCTION current_partner_agreement(k text) RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT id FROM partner_agreements WHERE kind = k AND status = 'published' ORDER BY version DESC LIMIT 1 $$;

-- As in 0014, and nothing at all until the current agreement is accepted.
CREATE OR REPLACE VIEW partner_licence_access AS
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
  WHERE r.status = 'active'
    AND EXISTS (SELECT 1 FROM partner_agreement_acceptances x WHERE x.partner_id = r.partner_id AND x.agreement_id = current_partner_agreement(p.kind))) x
WHERE level > 0;

INSERT INTO role_permissions (role_id, permission) VALUES
  ('superadmin', 'partners:read'), ('superadmin', 'partners:manage'), ('support', 'partners:read'), ('billing', 'partners:read'), ('auditor', 'partners:read')
ON CONFLICT DO NOTHING;

INSERT INTO email_templates (id, template_key, locale, category, subject, html_body, text_body) VALUES
('etp_partner_application', 'partner_application', 'en', 'transactional',
 'Partner application: {{organisationName}}',
 '<p><strong>{{organisationName}}</strong> applied to be a {{kindText}}.</p><p><a href="{{reviewUrl}}">Review the application</a></p>',
 E'{{organisationName}} applied to be a {{kindText}}.\n\nReview the application: {{reviewUrl}}\n'),
('etp_partner_decision', 'partner_decision', 'en', 'transactional',
 'Your partner account for {{organisationName}}: {{decision}}',
 '<p>Your {{kindText}} account for <strong>{{organisationName}}</strong> is {{decision}}.</p><p>{{nextStep}}</p><p><a href="{{portalUrl}}">Open the portal</a></p><p>Questions: <a href="mailto:{{supportEmail}}">{{supportEmail}}</a></p>',
 E'Your {{kindText}} account for {{organisationName}} is {{decision}}.\n\n{{nextStep}}\n\nPortal: {{portalUrl}}\nQuestions: {{supportEmail}}\n'),
('etp_agreement_updated', 'partner_agreement_updated', 'en', 'transactional',
 'Please accept the updated {{agreementTitle}}',
 '<p>We published version {{version}} of the {{agreementTitle}}.</p><p>What changed: {{changes}}</p><p>{{organisationName}} needs to accept it before anyone can use the partner workspace again. Your customers'' licences keep working.</p><p><a href="{{reviewUrl}}">Read and accept</a></p>',
 E'We published version {{version}} of the {{agreementTitle}}.\n\nWhat changed: {{changes}}\n\n{{organisationName}} needs to accept it before anyone can use the partner workspace again. Your customers'' licences keep working.\n\nRead and accept: {{reviewUrl}}\n')
ON CONFLICT DO NOTHING;

-- Starting points for a lawyer to review. They are drafts: no partner can be approved until staff publish one.
INSERT INTO partner_agreements (id, kind, version, title, body) VALUES
('agv_referral_1', 'referral', 1, 'Referral Partner Agreement', $T$This agreement is between RePass Cloud Pty Ltd ("we", "us") and the organisation that accepts it in the partner portal ("you").

## 1. What you do
You introduce customers to us. We sell to them, invoice them, supply the software and support them. You do not quote prices other than our published prices, and you cannot make promises or agree terms for us.

## 2. How a sale counts as yours
A sale counts as yours when the customer buys through your referral link or enters your referral code, and pays in full. If two partners referred the same order, the code or link used for that order decides.
You cannot earn commission on purchases for your own organisation.

## 3. Commission
- Your commission rate for each product is shown in the portal. It is between 10% and 15% of the price the customer paid, without GST or other sales tax.
- We can change a rate for future orders. Orders already paid keep the rate that applied when they were placed.
- Commission is earned 7 days after payment. If the order is refunded, reversed or charged back at any time, its commission is cancelled. If we already paid it, we take it off later commission.
- We pay earned commission by bank transfer after you send us a valid tax invoice, or agree in writing to invoices we create for you. If you are registered for GST, GST is added.

## 4. How you behave
- Be truthful about our software, and tell people that you earn a commission.
- Do not send spam, bid on our names in search advertising, or use a website or company name that could be mistaken for ours.
- You may use our name and logo only to say that you are a RePass Cloud Referral Partner.

## 5. Privacy and confidential information
Tell a person before you give us their details, and give us only what we need. Keep our partner rates and any information that is not public confidential. Each of us follows the privacy law that applies to it, including the Privacy Act 1988 (Cth).

## 6. Your relationship with us
You are independent. Nothing here makes you our employee, agent, franchisee or legal partner. This agreement is not exclusive.

## 7. Changes
We can publish a new version. You must accept it in the portal before you use the partner workspace again. If you do not agree, you can end this agreement.

## 8. Ending
Either of us can end this agreement with 30 days' written notice, or at once if the other seriously breaks it. We can suspend your account while we look into a suspected serious breach. We still pay commission that you had earned.

## 9. Responsibility
Nothing here removes rights that the law, including the Australian Consumer Law, does not allow us to remove. Otherwise neither of us is responsible to the other for lost profit or indirect loss, and our total responsibility to you is limited to the commission we paid you in the last 12 months.

## 10. Law
The law of South Australia applies, and its courts decide disputes. Before going to court, we both try to settle a dispute by talking for at least 14 days.$T$),
('agv_sales_1', 'sales', 1, 'Authorised Sales Partner Agreement', $T$This agreement is between RePass Cloud Pty Ltd ("we", "us") and the organisation that accepts it in the partner portal ("you").

## 1. What you do
You find customers, help them choose the right licence and may help them to install it. The customer buys from us. We invoice the customer, and the customer's licence is with us. You may quote our published prices. You cannot change them or agree other terms for us.

## 2. How a sale counts as yours
A sale counts as yours when the customer buys through your partner link or enters your partner code, and pays in full. If two partners worked on the same order, the code or link used for that order decides.
You cannot earn commission on purchases for your own organisation.

## 3. Commission
- Your commission rate for each product is shown in the portal. It is between 20% and 30% of the price the customer paid, without GST or other sales tax.
- We can change a rate for future orders. Orders already paid keep the rate that applied when they were placed.
- Commission is earned 7 days after payment. If the order is refunded, reversed or charged back at any time, its commission is cancelled. If we already paid it, we take it off later commission.
- We pay earned commission by bank transfer after you send us a valid tax invoice, or agree in writing to invoices we create for you. If you are registered for GST, GST is added.

## 4. Working with customers
- Know the products you sell, and answer first questions about choosing and installing them. Send faults and security reports to us promptly.
- Be truthful, and tell customers that you earn a commission.
- Look at or change a customer's licences only as the customer approved in the portal, and only to help that customer.

## 5. Brand and conduct
You may use our name and logo only to say that you are a RePass Cloud Authorised Sales Partner. Do not send spam, bid on our names in search advertising, or use a name that could be mistaken for ours. Do not offer or accept bribes.

## 6. Accounts and security
Everyone who works in the portal uses their own sign-in and an authenticator app. Remove people who leave. Tell us within 24 hours if you think an account, licence file or activation key was misused.

## 7. Privacy and confidential information
Use customer details only for the sale and support they agreed to. Keep partner rates, activation keys and any information that is not public confidential. Each of us follows the privacy law that applies to it, including the Privacy Act 1988 (Cth).

## 8. Your relationship with us
You are independent. Nothing here makes you our employee, agent, franchisee or legal partner. This agreement is not exclusive.

## 9. Changes
We can publish a new version. You must accept it in the portal before you use the partner workspace again. If you do not agree, you can end this agreement.

## 10. Ending
Either of us can end this agreement with 30 days' written notice, or at once if the other seriously breaks it. We can suspend your account while we look into a suspected serious breach. When it ends, your portal access stops, your customers keep their licences, and we still pay commission that you had earned.

## 11. Responsibility
Nothing here removes rights that the law, including the Australian Consumer Law, does not allow us to remove. Otherwise neither of us is responsible to the other for lost profit or indirect loss, and our total responsibility to you is limited to the commission we paid you in the last 12 months.

## 12. Law
The law of South Australia applies, and its courts decide disputes. Before going to court, we both try to settle a dispute by talking for at least 14 days.$T$),
('agv_reseller_1', 'reseller', 1, 'Authorised Reseller Agreement', $T$This agreement is between RePass Cloud Pty Ltd ("we", "us") and the organisation that accepts it in the partner portal ("you").

## 1. What you do
You buy licences from us and sell them to your customers in your own name. You set your own prices, invoice your customers and give them first-line support. The customer is the licence holder named in the licence, and our software licence terms apply between the customer and us.

## 2. Orders
- Order only for a customer that accepted your invitation in the portal and asked for the licence. Name the customer correctly: a licence cannot be moved to another organisation.
- An order is binding when you place it. We supply when payment is received, or at once if you have an account with enough credit left.
- You may not sell on through other resellers unless we agree in writing.

## 3. Prices
Your discount for each product is shown in the portal. It is between 25% and 40% off our published price. We can change prices and discounts for future orders. Orders already placed keep their price. The portal shows each price and whether it includes GST.

## 4. Payment
- We send you a tax invoice for each order. Your payment terms are shown in the portal: payment with the order, or 14 days, 30 days or another number of days from the invoice.
- If we give you an account, you can order up to the credit limit shown in the portal. Unpaid invoices count towards it. We can change or withdraw an account for future orders.
- If an invoice is overdue, we can stop new orders until it is paid. You owe us the full amount even if your customer has not paid you.

## 5. Returns
- Within 7 days of an order you can return a licence that does not suit, in the portal. We refund what you paid, or take it off what you owe.
- After 7 days a return needs our approval. If we approve it, you get credit on your account for later orders, less our payment processing costs. It is not paid in cash.
- Either way the licence is revoked. You must make sure the customer removes any offline licence file, and you confirm this in the portal.
- These rules do not limit rights that you or your customer have by law if a product is faulty.

## 6. Working with customers
- Answer your customers' first questions, and send faults and security reports to us promptly.
- Be truthful about our software. You are responsible for promises you make beyond our documentation.
- Look at or change a customer's other licences only as the customer approved in the portal.
- A customer can end its work with you, or move to another partner or to us, at any time. You will not make that difficult.

## 7. Brand and conduct
You may use our name and logo only to say that you are a RePass Cloud Authorised Reseller. Do not use a name that could be mistaken for ours. Follow export control and sanctions law. Do not offer or accept bribes.

## 8. Accounts and security
Everyone who works in the portal uses their own sign-in and an authenticator app. Remove people who leave. You are responsible for orders placed by your people. Tell us within 24 hours if you think an account, licence file or activation key was misused.

## 9. Privacy and confidential information
Use customer details only to supply and support that customer. Keep your discounts, activation keys and any information that is not public confidential. Each of us follows the privacy law that applies to it, including the Privacy Act 1988 (Cth).

## 10. Your relationship with us
You are independent. Nothing here makes you our employee, agent, franchisee or legal partner. This agreement is not exclusive, and we may also sell directly.

## 11. Changes
We can publish a new version. You must accept it in the portal before you use the partner workspace again. Orders already placed keep the terms they were placed under. If you do not agree, you can end this agreement.

## 12. Ending
Either of us can end this agreement with 30 days' written notice, or at once if the other seriously breaks it or cannot pay its debts. We can suspend new orders while we look into a suspected serious breach. When it ends, your portal access and new orders stop, unpaid invoices stay due, and your customers keep the licences you supplied.

## 13. Responsibility
Nothing here removes rights that the law, including the Australian Consumer Law, does not allow us to remove. Otherwise neither of us is responsible to the other for lost profit or indirect loss, and our total responsibility to you is limited to what you paid us in the last 12 months.

## 14. Law
The law of South Australia applies, and its courts decide disputes. Before going to court, we both try to settle a dispute by talking for at least 14 days.$T$);

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repass_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON partner_agreements TO repass_runtime;
    GRANT SELECT, INSERT ON partner_agreement_acceptances TO repass_runtime;
  END IF;
END $$;
