-- Offline licences for self-hosted servers (repass-seats-v1): a limit on concurrent users, no
-- activation keys and no device certificates. Existing products, offers and licences keep their
-- current values and behaviour.

INSERT INTO license_protocols (id, name, license_format, activation_format, schema_version, max_signatures, description) VALUES
  ('repass-seats-v1', 'RePass shared-server licence protocol v1', 'repass-seats-v1', NULL, 1, 8,
   'Offline licence bound to an organisation name. Limits concurrent users, or is explicitly unlimited (enterprise). Signed with ECDSA P-256 only. No activation.');

INSERT INTO edition_definitions (id, wire_id, name, description) VALUES
  ('small-business', 'small-business', 'Small Business', 'Small team edition label'),
  ('professional',   'professional',   'Professional',   'Larger team edition label'),
  ('trial',          'trial',          'Trial',          'Time-limited evaluation edition label')
ON CONFLICT DO NOTHING;

ALTER TABLE product_edition_policies DROP CONSTRAINT product_edition_policies_activation_model_check;
ALTER TABLE product_edition_policies ADD CONSTRAINT product_edition_policies_activation_model_check
  CHECK (activation_model IN ('none', 'device_seats', 'concurrent_users'));

-- Users are not devices, so they get their own columns. Unlimited must be stated; it is never
-- inferred from a missing or zero number.
ALTER TABLE offer_entitlement_components
  ADD COLUMN concurrent_users_per_unit integer CHECK (concurrent_users_per_unit BETWEEN 1 AND 100000),
  ADD COLUMN unlimited_users boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT offer_entitlement_components_one_limit
    CHECK (num_nonnulls(seats_per_unit, concurrent_users_per_unit) + unlimited_users::int <= 1);

-- quantity_scales_seats now also multiplies concurrent users: 5 users x quantity 2 = one 10-user licence.
ALTER TABLE offer_entitlement_components DROP CONSTRAINT offer_entitlement_components_check2;
ALTER TABLE offer_entitlement_components ADD CONSTRAINT offer_entitlement_components_scaling_check
  CHECK (NOT quantity_scales_seats OR num_nonnulls(seats_per_unit, concurrent_users_per_unit) = 1);
