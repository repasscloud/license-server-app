-- Partner programme, corrections from review: credit keeps its currency, can be taken back when the same money also went back
-- to a card, and a mistaken payout can be undone.
ALTER TABLE partner_entries DROP CONSTRAINT partner_entries_kind_check, DROP CONSTRAINT partner_entries_order_check, DROP CONSTRAINT partner_entries_check,
  ADD CONSTRAINT partner_entries_kind_check CHECK (kind IN ('payment', 'correction', 'cancelled', 'returned', 'credit_added', 'credit_taken', 'credit_paid', 'credit_unpaid')),
  ADD CONSTRAINT partner_entries_order_check CHECK ((order_id IS NULL) = (kind IN ('credit_paid', 'credit_unpaid'))),   -- credit_unpaid: a payout that did not happen
  ADD CONSTRAINT partner_entries_check CHECK (CASE kind WHEN 'correction' THEN amount < 0 AND corrects IS NOT NULL WHEN 'credit_unpaid' THEN amount > 0 AND corrects IS NOT NULL ELSE amount > 0 AND corrects IS NULL END);

CREATE OR REPLACE VIEW partner_order_balances AS
  SELECT o.id AS order_id, o.partner_id, o.livemode, o.currency, o.due_at,
    o.total - o.credit - coalesce((SELECT sum(e.amount) FROM partner_entries e WHERE e.order_id = o.id AND e.kind NOT IN ('credit_added', 'credit_taken')), 0)::bigint AS owed
  FROM partner_orders o WHERE o.payment = 'terms';

-- The one definition of the credit a reseller can still spend, in each currency. Below zero when credit it already spent was taken back.
CREATE OR REPLACE VIEW partner_credit AS
  SELECT partner_id, livemode, sum(amount)::bigint AS balance, currency FROM (
    SELECT partner_id, livemode, currency, CASE WHEN kind IN ('credit_added', 'credit_unpaid') THEN amount ELSE -amount END AS amount FROM partner_entries WHERE kind IN ('credit_added', 'credit_taken', 'credit_paid', 'credit_unpaid')
    UNION ALL
    SELECT o.partner_id, o.livemode, o.currency, -o.credit FROM partner_orders o LEFT JOIN checkouts k ON k.id = o.checkout_id
    WHERE o.credit > 0 AND o.status <> 'cancelled'
      AND NOT (o.status = 'awaiting_payment' AND k.id IS NOT NULL AND (k.status = 'expired' OR (k.status = 'failed' AND k.stripe_checkout_session_id IS NOT NULL)))) x
  GROUP BY partner_id, livemode, currency;
