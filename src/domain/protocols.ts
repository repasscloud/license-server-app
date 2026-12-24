// Wire-protocol registry. A protocol is CODE: it defines the claims and rules a client
// release verifies. Products select a protocol per major in the database; only protocols
// implemented here can be used. See ADR-0001.

import { ALGORITHMS, type SignatureAlgorithm } from '../crypto/algorithms.ts';
import type { EffectivePolicy, PolicyProblem } from './policy.ts';
import { buildLicenseClaimsSeatsV1, SEATS_EDITIONS, SEATS_LICENSE_FORMAT, SEATS_UNLIMITED_EDITION } from './seats-claims.ts';
import {
  V1_ACTIVATION_FORMAT,
  V1_EDITIONS,
  V1_LICENSE_FORMAT,
  buildActivationClaimsV1,
  buildLicenseClaimsV1,
  type ActivationClaimsInput,
  type LicenseClaimsInput,
} from './v1-claims.ts';

export interface LicenseProtocol {
  id: string;
  licenseFormat: string;
  maxSignatures: number;
  /** Algorithms clients verify. A key of any other kind cannot sign for this protocol. */
  signatureAlgorithms: readonly SignatureAlgorithm[];
  /** Activation keys and device certificates. Null: licences work offline and every device operation is refused. */
  activation: { format: string; buildClaims(i: ActivationClaimsInput): Record<string, unknown> } | null;
  validatePolicy(p: EffectivePolicy): PolicyProblem[];
  buildLicenseClaims(i: LicenseClaimsInput): Record<string, unknown>;
}

const repassV1: LicenseProtocol = {
  id: 'repass-v1',
  licenseFormat: V1_LICENSE_FORMAT,
  maxSignatures: 8,
  signatureAlgorithms: ALGORITHMS,
  activation: { format: V1_ACTIVATION_FORMAT, buildClaims: buildActivationClaimsV1 },
  validatePolicy(p) {
    const out: PolicyProblem[] = [];
    const wire = p.edition.wireId;
    if (!(V1_EDITIONS as readonly string[]).includes(wire)) {
      out.push({ rule: 'v1.edition', message: `repass-v1 clients only understand editions ${V1_EDITIONS.join(', ')}` });
    }
    const isBusiness = wire === 'business';
    if (p.term.type !== 'perpetual' && !isBusiness) {
      out.push({ rule: 'v1.perpetual', message: `repass-v1 clients reject non-perpetual ${wire} licences; only business may be ${p.term.type}` });
    }
    if (isBusiness && p.activationModel !== 'device_seats') {
      out.push({ rule: 'v1.business.seats', message: 'repass-v1 business licences require maxActivations and device activation' });
    }
    if (!isBusiness && p.activationModel !== 'none') {
      out.push({ rule: 'v1.device.business_only', message: 'repass-v1 only supports device activation for business' });
    }
    if (p.certificateLifetimeSeconds !== null && p.activationModel !== 'device_seats') {
      out.push({ rule: 'v1.certificate', message: 'Activation certificate lifetime applies only to device-seat editions' });
    }
    if (p.offlinePolicy === 'periodic_check' && p.certificateLifetimeSeconds === null) {
      out.push({ rule: 'v1.periodic', message: 'repass-v1 periodic online checks are expressed via a certificate lifetime' });
    }
    return out;
  },
  buildLicenseClaims: buildLicenseClaimsV1,
};

const repassSeatsV1: LicenseProtocol = {
  id: 'repass-seats-v1',
  licenseFormat: SEATS_LICENSE_FORMAT,
  maxSignatures: 8,
  signatureAlgorithms: ['ECDSA-P256-SHA256'],
  activation: null,
  validatePolicy(p) {
    const out: PolicyProblem[] = [];
    const wire = p.edition.wireId;
    if (!(SEATS_EDITIONS as readonly string[]).includes(wire)) {
      out.push({ rule: 'seats1.edition', message: `repass-seats-v1 clients only understand editions ${SEATS_EDITIONS.join(', ')}` });
    }
    if (p.activationModel !== 'concurrent_users') {
      out.push({ rule: 'seats1.model', message: 'repass-seats-v1 licences limit concurrent users; they have no device activation' });
    }
    // The licence names an organisation, so checkout must collect one.
    if (p.ownership === 'individual') out.push({ rule: 'seats1.ownership', message: 'repass-seats-v1 licences belong to an organisation or institution' });
    if (wire === SEATS_UNLIMITED_EDITION && p.concurrentUsers !== 'unlimited') {
      out.push({ rule: 'seats1.unlimited', message: `${SEATS_UNLIMITED_EDITION} must be set to unlimited users` });
    }
    if (wire !== SEATS_UNLIMITED_EDITION && p.concurrentUsers === 'unlimited') {
      out.push({ rule: 'seats1.limit', message: `Only ${SEATS_UNLIMITED_EDITION} may have unlimited users` });
    }
    if (p.term.type === 'subscription') {
      out.push({ rule: 'seats1.term', message: 'repass-seats-v1 licences never call home, so a subscription cannot extend an installed file; use perpetual or fixed_term' });
    }
    if (wire === 'trial' && p.term.type !== 'fixed_term') out.push({ rule: 'seats1.trial', message: 'Trials must have a fixed term' });
    if (p.offlinePolicy !== 'indefinite' || p.certificateLifetimeSeconds !== null) {
      out.push({ rule: 'seats1.offline', message: 'repass-seats-v1 has no online checks or activation certificates' });
    }
    return out;
  },
  buildLicenseClaims: buildLicenseClaimsSeatsV1,
};

const REGISTRY = new Map<string, LicenseProtocol>([[repassV1.id, repassV1], [repassSeatsV1.id, repassSeatsV1]]);

export function getProtocol(id: string): LicenseProtocol | undefined {
  return REGISTRY.get(id);
}

export function implementedProtocolIds(): string[] {
  return [...REGISTRY.keys()];
}
