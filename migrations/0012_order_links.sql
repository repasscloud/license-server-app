-- Disputes, refunds and their alerts carry only Stripe's own IDs. Remember which order they belong to,
-- including for subscription payments, so support sees them on the order. Existing tables, so no new grants.
ALTER TABLE stripe_events ADD COLUMN checkout_id text REFERENCES checkouts(id) ON DELETE SET NULL;
ALTER TABLE operator_alerts ADD COLUMN checkout_id text REFERENCES checkouts(id) ON DELETE SET NULL;
CREATE INDEX stripe_events_checkout ON stripe_events (checkout_id) WHERE checkout_id IS NOT NULL;
CREATE INDEX operator_alerts_checkout ON operator_alerts (checkout_id) WHERE checkout_id IS NOT NULL;
