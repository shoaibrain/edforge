import type { FamilyPrimaryContactDto } from '@aibrains/shared-types';
import type { ContactPerson } from '../../common/entities/contact.entity';

/**
 * #1625 — how a person is matched: the ACAD-5.B02 phone digits and email
 * normalisation, and full names compared case- and space-insensitively.
 * Dependency-free so the operator backfill script can use it as is.
 */
export const normaliseEmail = (email: string | undefined): string | undefined => email?.trim().toLowerCase() || undefined;
export const normalisePhone = (phone: string | undefined): string | undefined => {
  const digits = phone?.replace(/\D/g, '');
  return digits && digits.length >= 7 ? digits : undefined;
};

export function normaliseFullName(name: string | undefined): string | undefined {
  return name?.trim().toLowerCase().replace(/\s+/g, ' ') || undefined;
}

export const normaliseName = (first: string | undefined, last: string | undefined): string | undefined =>
  normaliseFullName(`${first ?? ''} ${last ?? ''}`);

/** The dedupe lookup values of a person: phone digits (phone and alternate) and the email. */
export function lookupValues(p: Partial<ContactPerson>): Array<{ kind: 'phone' | 'email'; value: string }> {
  const out = new Map<string, { kind: 'phone' | 'email'; value: string }>();
  for (const phone of [p.phone, p.alternatePhone]) {
    const digits = normalisePhone(phone);
    if (digits) out.set(`p:${digits}`, { kind: 'phone', value: digits });
  }
  const email = normaliseEmail(p.email);
  if (email) out.set(`e:${email}`, { kind: 'email', value: email });
  return [...out.values()];
}

/**
 * Whether a family's typed `primaryContact` names this person: the same
 * normalised phone, the same normalised email, or the same full name.
 */
export function matchesPrimaryContact(primary: FamilyPrimaryContactDto | undefined, p: Partial<ContactPerson>): boolean {
  if (!primary) return false;
  const phone = normalisePhone(primary.phone);
  if (phone && [p.phone, p.alternatePhone].some((x) => normalisePhone(x) === phone)) return true;
  const email = normaliseEmail(primary.email);
  if (email && normaliseEmail(p.email) === email) return true;
  const name = normaliseFullName(primary.name);
  return !!name && name === normaliseName(p.firstName, p.lastName);
}
