-- Partner programme: credit set aside for an order is used once or released once, never both, and every step is in the audit history.

-- Cancelling an order releases its credit too, whatever way it was to be paid.
CREATE FUNCTION partner_order_credit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' AND NEW.credit > 0 AND NEW.credit_released_at IS NULL THEN NEW.credit_released_at := now(); END IF;
  IF OLD.credit_released_at IS NOT NULL AND NEW.credit_released_at IS DISTINCT FROM OLD.credit_released_at THEN
    RAISE EXCEPTION 'released credit cannot be used again' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'delivered' AND OLD.credit_released_at IS NULL AND NEW.credit_released_at IS NOT NULL THEN
    RAISE EXCEPTION 'used credit cannot be released' USING ERRCODE = 'check_violation';
  END IF;
  -- Without its credit, an order needs that much from somewhere else first.
  IF NEW.status = 'delivered' AND OLD.status <> 'delivered' AND NEW.credit_released_at IS NOT NULL
     AND coalesce((SELECT sum(amount) FROM partner_entries WHERE order_id = NEW.id AND kind = 'payment'), 0) < NEW.credit THEN
    RAISE EXCEPTION 'the order is not fully paid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
UPDATE partner_orders SET credit_released_at = now() WHERE status = 'cancelled' AND credit > 0 AND credit_released_at IS NULL;
CREATE TRIGGER partner_orders_credit_guard BEFORE UPDATE ON partner_orders FOR EACH ROW EXECUTE FUNCTION partner_order_credit_guard();

-- Written here because a release can come from a page, a Stripe event or a background check.
CREATE FUNCTION partner_credit_released() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO audit_events (actor_type, actor_id, action, resource_type, resource_id, outcome, detail)
    VALUES ('system', NULL, 'partner.credit_released', 'partner_order', NEW.id, 'success', jsonb_build_object('partnerId', NEW.partner_id, 'amount', NEW.credit, 'currency', NEW.currency));
  RETURN NULL;
END $$;
CREATE TRIGGER partner_orders_credit_released AFTER UPDATE ON partner_orders FOR EACH ROW
  WHEN (OLD.credit_released_at IS NULL AND NEW.credit_released_at IS NOT NULL) EXECUTE FUNCTION partner_credit_released();
