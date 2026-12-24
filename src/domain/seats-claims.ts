// repass-seats-v1 claims: offline licences for self-hosted servers with a concurrent-user limit.
// The contract is Custodia's docs/licensing-contract.md. It is a separate format because
// repass-license-v1 rejects unknown fields and its maxActivations counts devices, not users.
// There is no activation: the customer's own server counts users and never calls home.

import { WIRE_ID_RE } from '../lib/ids.ts';
import { rfc3339 } from '../lib/time.ts';
import { ClaimsError, isEmail, RFC3339_Z, type LicenseClaimsInput } from './v1-claims.ts';

export const SEATS_LICENSE_FORMAT = 'repass-seats-v1';
export const SEATS_EDITIONS = ['small-business', 'business', 'professional', 'enterprise', 'trial'] as const;
/** The only edition without a limit. Unlimited is never inferred from a missing or zero number. */
export const SEATS_UNLIMITED_EDITION = 'enterprise';

const FIELDS = new Set([
  'schemaVersion', 'licenseId', 'customerId', 'productId', 'majorVersion', 'edition', 'organisation',
  'issuedAt', 'perpetual', 'expiresAt', 'maxConcurrentUsers',
]);

/** Optional fields are omitted when absent: a perpetual licence has no expiresAt at all. */
export function buildLicenseClaimsSeatsV1(i: LicenseClaimsInput): Record<string, unknown> {
  const c: Record<string, unknown> = {
    schemaVersion: 1,
    licenseId: i.licenseId,
    customerId: i.customerId,
    productId: i.productId,
    majorVersion: i.majorVersion,
    edition: i.edition,
    organisation: i.organisation,
    issuedAt: rfc3339(i.issuedAt),
    perpetual: i.expiresAt === null,
  };
  if (i.expiresAt !== null) c.expiresAt = rfc3339(i.expiresAt);
  const users = i.maxConcurrentUsers ?? null;
  if (users !== 'unlimited' && users !== null) c.maxConcurrentUsers = users;
  const errs = validateLicenseClaimsSeatsV1(c);
  if (users === null) errs.push('a concurrent-user limit, or explicit unlimited access, is required');
  if (users === 'unlimited' && i.edition !== SEATS_UNLIMITED_EDITION) errs.push(`only ${SEATS_UNLIMITED_EDITION} may be unlimited`);
  if (errs.length) throw new ClaimsError(errs);
  return c;
}

export function validateLicenseClaimsSeatsV1(c: Record<string, unknown>): string[] {
  const e: string[] = [];
  for (const k of Object.keys(c)) if (!FIELDS.has(k)) e.push(`unknown field ${k}`);
  if (c.schemaVersion !== 1) e.push('schemaVersion must be 1');
  for (const k of ['licenseId', 'customerId', 'productId'] as const) {
    if (typeof c[k] !== 'string' || !WIRE_ID_RE.test(c[k])) e.push(`${k} must be a wire identifier`);
    else if (isEmail(c[k])) e.push(`${k} must not be an email address`);
  }
  if (!Number.isSafeInteger(c.majorVersion) || (c.majorVersion as number) < 0) e.push('majorVersion must be a non-negative integer');
  if (!(SEATS_EDITIONS as readonly unknown[]).includes(c.edition)) e.push(`edition must be one of ${SEATS_EDITIONS.join(', ')}`);
  if (typeof c.organisation !== 'string' || c.organisation.trim().length === 0) e.push('organisation is required');
  else if (isEmail(c.organisation)) e.push('organisation must not contain an email address');
  if (typeof c.issuedAt !== 'string' || !RFC3339_Z.test(c.issuedAt)) e.push('issuedAt must be RFC 3339 UTC whole seconds');
  if (typeof c.perpetual !== 'boolean') e.push('perpetual must be boolean');
  else if (c.perpetual) {
    if ('expiresAt' in c) e.push('perpetual licences must not have expiresAt');
  } else if (typeof c.expiresAt !== 'string' || !RFC3339_Z.test(c.expiresAt)) e.push('expiresAt required when not perpetual');
  else if (typeof c.issuedAt === 'string' && c.expiresAt <= c.issuedAt) e.push('expiresAt must be later than issuedAt');
  if (c.edition === 'trial' && c.perpetual !== false) e.push('trial licences must expire');
  if (c.edition === SEATS_UNLIMITED_EDITION) {
    if ('maxConcurrentUsers' in c) e.push(`${SEATS_UNLIMITED_EDITION} is unlimited and must not have maxConcurrentUsers`);
  } else if (!Number.isInteger(c.maxConcurrentUsers) || (c.maxConcurrentUsers as number) < 1 || (c.maxConcurrentUsers as number) > 2_147_483_647) {
    // Upper bound: clients read a 32-bit integer.
    e.push('maxConcurrentUsers must be a positive integer');
  }
  return e;
}
