-- Who supports or renews a licence, and its region, are not part of the signed licence. Changing them must not make the
-- licence look changed, because the next download would then sign it again with a new issue date.
DROP TRIGGER entitlements_touch ON entitlements;
CREATE TRIGGER entitlements_touch BEFORE UPDATE ON entitlements FOR EACH ROW
  WHEN ((to_jsonb(OLD) - ARRAY['unit_id', 'support_by', 'renewal_by']) IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['unit_id', 'support_by', 'renewal_by']))
  EXECUTE FUNCTION touch_updated_at();
