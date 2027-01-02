/// <reference types="node" />
/**
 * Read-only comparison of the places one person is recorded.
 *
 * Reports where the Contact and StudentContactAssociation rows, the guardian
 * rows on students, a family's payer details and a staff record's login
 * disagree, and which staff records and logins look like one person without
 * being joined (same email, phone or name). A match is a candidate for a human
 * to check, not proof. Output is record ids, field names and counts, never a
 * value. Nothing is written.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/person-records-compare.ts --tenant <tenantId> --region <region> \
 *     [--table edforge-academics-basic] [--identity-table edforge-identity-basic]
 *
 * Exit 0 no findings, 2 findings, 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  CONTACT_PERSON_FIELDS,
  createStudentContactEntity,
  type ContactEntity,
  type StudentContactEntity,
} from '../../server/application/microservices/academics/src/common/entities/contact.entity';
import type { Student } from '../../server/application/microservices/academics/src/common/entities/student.entity';
import type { FamilyEntity } from '../../server/application/microservices/academics/src/common/entities/family.entity';
import type { Staff } from '../../server/application/microservices/identity/src/common/entities/staff.entity';
import type { User } from '../../server/application/microservices/identity/src/common/entities/user.entity';
import { ASSOCIATION_FIELDS, contactToPrimaryContact } from '../../server/application/microservices/academics/src/students/contacts/contact-rows';
import { assertTenant, queryAll } from './academics-edfi-contacts-backfill';

export type FindingKind =
  | 'guardian-without-contact'
  | 'guardian-contact-missing'
  | 'guardian-differs-from-contact'
  | 'siblings-disagree'
  | 'association-missing'
  | 'association-differs'
  | 'association-stale'
  | 'family-payer-missing'
  | 'family-payer-differs'
  | 'staff-login-missing'
  | 'staff-differs-from-login'
  | 'unjoined-staff-and-login'
  | 'possible-duplicate-staff'
  | 'possible-duplicate-logins';

export interface Finding {
  kind: FindingKind;
  studentId?: string;
  guardianId?: string;
  contactId?: string;
  familyId?: string;
  staffId?: string;
  otherStaffId?: string;
  userId?: string;
  otherUserId?: string;
  fields?: string[];
}

export interface PersonRows {
  students: Student[];
  contacts: ContactEntity[];
  associations: StudentContactEntity[];
  families: FamilyEntity[];
  staff: Staff[];
  users: User[];
}

/** Absent, null and an empty string are the same thing to a person reading the record. */
const norm = (v: unknown): string => {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'object') return JSON.stringify(v);
  return JSON.stringify(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined && x !== null && x !== '').sort(([a], [b]) => a.localeCompare(b)));
};

const differing = <T>(a: T, b: T, fields: readonly (keyof T & string)[]): string[] => fields.filter((f) => norm(a[f]) !== norm(b[f]));

interface Identifiers {
  email: string;
  phone: string;
  name: string;
}

function identifiers(email?: string, phone?: string, first?: string, last?: string): Identifiers {
  const digits = (phone ?? '').replace(/\D/g, '');
  return {
    email: (email ?? '').trim().toLowerCase(),
    phone: digits.length >= 7 ? digits.slice(-10) : '',
    name: first?.trim() && last?.trim() ? `${first} ${last}`.trim().replace(/\s+/g, ' ').toLowerCase() : '',
  };
}

const shared = (a: Identifiers, b: Identifiers): string[] => (['email', 'phone', 'name'] as const).filter((k) => a[k] !== '' && a[k] === b[k]);

const ofStaff = (s: Staff) => identifiers(s.email, s.phone, s.firstName, s.lastSurname);
const ofUser = (u: User) => identifiers(u.email, u.phone, u.firstName, u.lastName);

function pairs<T>(list: readonly T[]): Array<[T, T]> {
  return list.flatMap((a, i) => list.slice(i + 1).map((b): [T, T] => [a, b]));
}

export function findUnjoined(staff: readonly Staff[], users: readonly User[]): Finding[] {
  const findings: Finding[] = [];
  const named = new Set(staff.map((s) => s.userId).filter(Boolean));
  for (const member of staff) {
    if (member.userId) continue;
    for (const user of users) {
      if (named.has(user.userId)) continue;
      const fields = shared(ofStaff(member), ofUser(user));
      if (fields.length) findings.push({ kind: 'unjoined-staff-and-login', staffId: member.staffId, userId: user.userId, fields });
    }
  }
  for (const [a, b] of pairs(staff)) {
    const fields = shared(ofStaff(a), ofStaff(b));
    if (fields.length) findings.push({ kind: 'possible-duplicate-staff', staffId: a.staffId, otherStaffId: b.staffId, fields });
  }
  for (const [a, b] of pairs(users)) {
    const fields = shared(ofUser(a), ofUser(b));
    if (fields.length) findings.push({ kind: 'possible-duplicate-logins', userId: a.userId, otherUserId: b.userId, fields });
  }
  return findings;
}

export function comparePersonRows(rows: PersonRows): Finding[] {
  const findings: Finding[] = [];
  const contacts = new Map(rows.contacts.filter((c) => c.isActive !== false).map((c) => [c.contactId, c]));
  const associations = new Map(rows.associations.filter((a) => a.isActive !== false).map((a) => [`${a.studentId}#${a.contactId}`, a]));
  const expected = new Set<string>();
  const siblings = new Map<string, Array<{ studentId: string; guardian: Student['guardians'][number] }>>();

  for (const student of rows.students) {
    if (student.mergedIntoStudentId) continue;
    for (const guardian of student.guardians ?? []) {
      const ref = { studentId: student.studentId, guardianId: guardian.guardianId };
      const contactId = guardian.contactId;
      if (!contactId) {
        findings.push({ kind: 'guardian-without-contact', ...ref });
        continue;
      }
      expected.add(`${student.studentId}#${contactId}`);
      const contact = contacts.get(contactId);
      if (!contact) {
        findings.push({ kind: 'guardian-contact-missing', ...ref, contactId });
        continue;
      }
      siblings.set(contactId, [...(siblings.get(contactId) ?? []), { studentId: student.studentId, guardian }]);
      const person = differing(guardian as never, contact as never, CONTACT_PERSON_FIELDS as never);
      if (person.length) findings.push({ kind: 'guardian-differs-from-contact', ...ref, contactId, fields: person });

      const association = associations.get(`${student.studentId}#${contactId}`);
      if (!association) {
        findings.push({ kind: 'association-missing', ...ref, contactId });
        continue;
      }
      const want = createStudentContactEntity(student.tenantId, student.studentId, student.primarySchoolId, contactId, guardian, { createdBy: '', now: '' });
      const facts = differing(want, association, ['guardianId', ...ASSOCIATION_FIELDS]);
      if (facts.length) findings.push({ kind: 'association-differs', ...ref, contactId, fields: facts });
    }
  }

  for (const [contactId, children] of siblings) {
    const fields = CONTACT_PERSON_FIELDS.filter((f) => new Set(children.map((c) => norm(c.guardian[f]))).size > 1);
    if (fields.length) findings.push({ kind: 'siblings-disagree', contactId, fields });
  }

  for (const [key, a] of associations) {
    if (!expected.has(key)) findings.push({ kind: 'association-stale', studentId: a.studentId, contactId: a.contactId });
  }

  for (const family of rows.families) {
    if (family.isActive === false || !family.payerContactId) continue;
    const contact = contacts.get(family.payerContactId);
    const ref = { familyId: family.familyId, contactId: family.payerContactId };
    if (!contact) {
      findings.push({ kind: 'family-payer-missing', ...ref });
      continue;
    }
    const fields = differing(contactToPrimaryContact(contact), family.primaryContact, ['name', 'phone', 'email']);
    if (fields.length) findings.push({ kind: 'family-payer-differs', ...ref, fields });
  }

  const users = new Map(rows.users.map((u) => [u.userId, u]));
  for (const member of rows.staff) {
    if (!member.userId) continue;
    const user = users.get(member.userId);
    if (!user) {
      findings.push({ kind: 'staff-login-missing', staffId: member.staffId });
      continue;
    }
    const fields = [
      ...(norm(member.firstName) !== norm(user.firstName) ? ['firstName'] : []),
      ...(norm(member.lastSurname) !== norm(user.lastName) ? ['lastName'] : []),
      ...(norm(member.email?.trim().toLowerCase()) !== norm(user.email?.trim().toLowerCase()) ? ['email'] : []),
      ...(norm(member.phone) !== norm(user.phone) ? ['phone'] : []),
    ];
    if (fields.length) findings.push({ kind: 'staff-differs-from-login', staffId: member.staffId, fields });
  }
  findings.push(...findUnjoined(rows.staff, rows.users));
  return findings;
}

export function countsOf(findings: Finding[]): Partial<Record<FindingKind, number>> {
  const counts: Partial<Record<FindingKind, number>> = {};
  for (const f of findings) counts[f.kind] = (counts[f.kind] ?? 0) + 1;
  return counts;
}

export function parseArgs(argv: string[]): { tenant: string; region: string; table: string; identityTable: string } {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const region = get('--region');
  const tenant = get('--tenant');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  return {
    tenant,
    region,
    table: get('--table') ?? 'edforge-academics-basic',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
  };
}

export async function loadPersonRows(doc: DynamoDBDocumentClient, args: { tenant: string; table: string; identityTable: string }): Promise<PersonRows> {
  const [students, contacts, associations, families, staff, users] = await Promise.all([
    queryAll<Student>(doc, args.table, args.tenant, 'STUDENT#', 'STUDENT'),
    queryAll<ContactEntity>(doc, args.table, args.tenant, 'CONTACT#', 'CONTACT'),
    queryAll<StudentContactEntity>(doc, args.table, args.tenant, 'STUDENT_CONTACT#', 'STUDENT_CONTACT'),
    queryAll<FamilyEntity>(doc, args.table, args.tenant, 'FAMILY#', 'FAMILY'),
    queryAll<Staff>(doc, args.identityTable, args.tenant, 'STAFF#', 'STAFF'),
    queryAll<User>(doc, args.identityTable, args.tenant, 'USER#', 'USER'),
  ]);
  return { students, contacts, associations, families, staff, users };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, { apply: false, production: false });
  const findings = comparePersonRows(await loadPersonRows(doc, args));
  process.stdout.write(`${JSON.stringify({ counts: countsOf(findings), findings }, null, 2)}\n`);
  process.exit(findings.length ? 2 : 0);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[person-records-compare] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
