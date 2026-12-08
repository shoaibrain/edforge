/**
 * Ed-Fi Contact entities — #1625 (ADR guardian-contact)
 *
 * Key Structure (single table, bare-UUID tenantId, no new GSI):
 *
 *   Contact:      PK tenantId   SK CONTACT#{contactId}
 *     GSI1PK: TENANT#{tid}#CONTACT              ← tenant-wide name listing
 *     GSI1SK: CONTACT#{LAST_FIRST_UPPER}#{contactId}
 *
 *   Lookups:      PK tenantId   SK CONTACT_PHONE#{digits}#{contactId}
 *                               SK CONTACT_EMAIL#{email}#{contactId}
 *     Base-table rows only, so LeadingKeys ABAC covers them.
 *
 *   Association:  PK tenantId   SK STUDENT_CONTACT#{studentId}#{contactId}
 *     GSI2PK: CONTACT#{contactId}               ← "children of this contact"
 *     GSI2SK: STUDENT#{studentId}
 *
 * `CONTACT#` on GSI2 is a namespace of its own: existing GSI2 readers key on a
 * bare studentId, `student#`, `exam#`, `term#`, `enrollment#` or the
 * attendance key, so association rows never enter their reads (and a student
 * merge, which sweeps the bare-studentId partition, does not move them).
 */

import { BaseEntity, EntityKeyBuilder } from './base.entity';
import type { Address, Guardian } from './student.entity';

/** Guardian fields that describe the person, owned by the Contact. */
export const CONTACT_PERSON_FIELDS = [
  'firstName', 'lastName', 'email', 'phone', 'phoneType', 'alternatePhone', 'address', 'occupation', 'employer',
] as const;
export type ContactPersonField = (typeof CONTACT_PERSON_FIELDS)[number];
export type ContactPerson = Pick<Guardian, ContactPersonField>;

export interface ContactEntity extends BaseEntity, ContactPerson {
  entityType: 'CONTACT';
  contactId: string;
  contactUniqueId: string;
  middleName?: string;
  address?: Address;
  /** The portal login of this person, one per person rather than per child. */
  loginUserId?: string;
  isActive: boolean;
  gsi1pk: string;
  gsi1sk: string;
}

export interface ContactLookupEntity extends BaseEntity {
  entityType: 'CONTACT_LOOKUP';
  contactId: string;
  kind: 'phone' | 'email';
}

export interface StudentContactEntity extends BaseEntity {
  entityType: 'STUDENT_CONTACT';
  studentId: string;
  contactId: string;
  schoolId: string;
  guardianId: string;
  relationship: Guardian['relationship'];
  isPrimary: boolean;
  isLegalGuardian?: boolean;
  isLocalGuardian?: boolean;
  isEmergencyContact?: boolean;
  canPickup: boolean;
  contactRestricted?: boolean;
  hasPortalAccess: boolean;
  portalIntent?: boolean;
  linkStatus?: Guardian['linkStatus'];
  beginDate: string;
  endDate?: string;
  isActive: boolean;
  gsi2pk: string;
  gsi2sk: string;
}

export const contactGsi1pk = (tenantId: string): string => `TENANT#${tenantId}#CONTACT`;
export const contactGsi1sk = (person: Pick<ContactPerson, 'firstName' | 'lastName'>, contactId: string): string =>
  `CONTACT#${person.lastName.toUpperCase()}_${person.firstName.toUpperCase()}#${contactId}`;
export const studentContactGsi2pk = (contactId: string): string => `CONTACT#${contactId}`;
export const studentContactGsi2sk = (studentId: string): string => `STUDENT#${studentId}`;

/** The person fields of a guardian row, undefined ones left out. */
export function personOf(g: Partial<ContactPerson>): ContactPerson {
  const person: Record<string, unknown> = {};
  for (const field of CONTACT_PERSON_FIELDS) if (g[field] !== undefined && g[field] !== null) person[field] = g[field];
  return person as unknown as ContactPerson;
}

export function createContactEntity(
  tenantId: string,
  contactId: string,
  person: ContactPerson,
  data: { contactUniqueId?: string; loginUserId?: string; createdBy: string; now: string },
): ContactEntity {
  return {
    tenantId,
    entityKey: EntityKeyBuilder.contact(contactId),
    entityType: 'CONTACT',
    contactId,
    contactUniqueId: data.contactUniqueId ?? contactId,
    ...personOf(person),
    ...(data.loginUserId && { loginUserId: data.loginUserId }),
    isActive: true,
    createdAt: data.now,
    createdBy: data.createdBy,
    updatedAt: data.now,
    updatedBy: data.createdBy,
    version: 1,
    gsi1pk: contactGsi1pk(tenantId),
    gsi1sk: contactGsi1sk(person, contactId),
  };
}

export function createStudentContactEntity(
  tenantId: string,
  studentId: string,
  schoolId: string,
  contactId: string,
  g: Guardian,
  data: { createdBy: string; now: string; beginDate?: string; version?: number },
): StudentContactEntity {
  return {
    tenantId,
    entityKey: EntityKeyBuilder.studentContact(studentId, contactId),
    entityType: 'STUDENT_CONTACT',
    studentId,
    contactId,
    schoolId,
    guardianId: g.guardianId,
    relationship: g.relationship,
    isPrimary: !!g.isPrimary,
    ...(g.isLegalGuardian !== undefined && { isLegalGuardian: g.isLegalGuardian }),
    ...(g.isLocalGuardian !== undefined && { isLocalGuardian: g.isLocalGuardian }),
    ...(g.isEmergencyContact !== undefined && { isEmergencyContact: g.isEmergencyContact }),
    canPickup: g.canPickup !== false,
    ...(g.contactRestricted && { contactRestricted: true }),
    hasPortalAccess: !!g.hasPortalAccess,
    ...(g.portalIntent && { portalIntent: true }),
    ...(g.linkStatus && { linkStatus: g.linkStatus }),
    beginDate: data.beginDate ?? data.now.slice(0, 10),
    isActive: true,
    createdAt: data.now,
    createdBy: data.createdBy,
    updatedAt: data.now,
    updatedBy: data.createdBy,
    version: data.version ?? 1,
    gsi2pk: studentContactGsi2pk(contactId),
    gsi2sk: studentContactGsi2sk(studentId),
  };
}

export function createContactLookupEntity(
  tenantId: string,
  kind: 'phone' | 'email',
  value: string,
  contactId: string,
  data: { createdBy: string; now: string },
): ContactLookupEntity {
  return {
    tenantId,
    entityKey: kind === 'phone' ? EntityKeyBuilder.contactPhone(value, contactId) : EntityKeyBuilder.contactEmail(value, contactId),
    entityType: 'CONTACT_LOOKUP',
    contactId,
    kind,
    createdAt: data.now,
    createdBy: data.createdBy,
    updatedAt: data.now,
    updatedBy: data.createdBy,
    version: 1,
  };
}
