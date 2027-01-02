/// <reference types="node" />
/**
 * Read-only preview of the one-person record: which person each login and staff
 * record of one school account would belong to, what would need settling first,
 * and which proposed people look like the same human. Nothing is written.
 *
 * A login and a staff record become one person only when each points at the
 * other. A one-sided pointer is listed, not joined. Every other record gets its
 * own person. Parents and students are not covered.
 *
 * An imported staff record can carry a placeholder address that reaches nobody.
 * It is not listed as the person's email, and a pair where one side is a staff
 * record with only that address is marked as a likely import duplicate.
 *
 * The screen shows counts only. The detailed list (ids, names, emails, phones,
 * birth dates) goes to a new file readable by its owner alone.
 *
 * Usage (one school per run):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/person-record-preview.ts --tenant <id> --region <region> --label <test|pilot> --out <dir> \
 *     [--identity-table <identity>]
 *
 * Exit 0 done, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { Staff } from '../../server/application/microservices/identity/src/common/entities/staff.entity';
import type { User } from '../../server/application/microservices/identity/src/common/entities/user.entity';
import { queryAll } from './academics-edfi-contacts-backfill';
import { isPlaceholderEmail } from '../../server/application/libs/common-utils/src/email';
import { parseArgs, readOnly } from './person-access-inspect';

export interface IdentityRows {
  users: User[];
  staff: Staff[];
}

export interface ProposedPerson {
  ref: string;
  userId?: string;
  staffId?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  birthDate?: string;
  phone?: string;
  /** Every number either record holds, with where it came from. */
  phones: Array<{ number: string; from: 'login' | 'staff'; type?: string }>;
  photoKey?: string;
  /** The sign-in email stays on the login; this is every address typed for the person. */
  emails: string[];
  /** A staff record with no login whose only address is an import placeholder. */
  placeholderOnly?: boolean;
  /** Fields the two records disagree on. Left unfilled until someone picks. */
  toSettle: Partial<Record<SharedField, { login: string; staff: string }>>;
}

export type SharedField = 'firstName' | 'lastName' | 'phone' | 'photoKey';

export interface OneSided {
  kind: 'staff-names-a-missing-login' | 'staff-names-a-login-that-does-not-name-it' | 'login-names-a-missing-staff-record' | 'login-names-a-staff-record-that-does-not-name-it';
  userId: string;
  staffId: string;
}

export type MatchReason = 'email' | 'phone' | 'name';

export interface Preview {
  people: ProposedPerson[];
  oneSided: OneSided[];
  possiblySame: Array<{ a: string; b: string; reasons: MatchReason[]; likelyImportDuplicate?: boolean }>;
}

const text = (v?: string) => (v ?? '').trim().replace(/\s+/g, ' ');
/** Numbers too short to carry a country code are compared as typed. */
const phoneKey = (v?: string) => {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length >= 7 ? d.slice(-10) : text(v);
};

function phonesOf(user?: User, staff?: Staff): ProposedPerson['phones'] {
  const all: ProposedPerson['phones'] = [
    { number: text(user?.phone), from: 'login' },
    { number: text(staff?.phone), from: 'staff' },
    ...(staff?.telephones ?? []).map((t) => ({ number: text(t.telephoneNumber), from: 'staff' as const, type: t.telephoneNumberTypeDescriptor })),
  ];
  return all.filter((p) => p.number);
}
const nameKey = (first?: string, last?: string) => (text(first) && text(last) ? `${text(first)} ${text(last)}`.toLowerCase() : '');

interface Source {
  person: ProposedPerson;
  user?: User;
  staff?: Staff;
}

function propose(ref: string, user?: User, staff?: Staff): Source {
  const toSettle: ProposedPerson['toSettle'] = {};
  const pick = (field: SharedField, login?: string, record?: string) => {
    const a = text(login);
    const b = text(record);
    const same = field === 'phone' ? phoneKey(a) === phoneKey(b) : a === b;
    if (a && b && !same) {
      toSettle[field] = { login: a, staff: b };
      return undefined;
    }
    return b || a || undefined;
  };
  const phones = phonesOf(user, staff);
  const staffNumbers = phones.filter((p) => p.from === 'staff').map((p) => p.number);
  const loginPhone = text(user?.phone);
  // With no main number on the staff record, its typed numbers stand in for it.
  const staffPhone = text(staff?.phone) || (staffNumbers.some((n) => phoneKey(n) === phoneKey(loginPhone)) ? loginPhone : staffNumbers.join(', '));
  const typed = [...new Set([user?.email, staff?.email].map((e) => text(e).toLowerCase()).filter(Boolean))];
  const emails = typed.filter((e) => !isPlaceholderEmail(e));
  return {
    user,
    staff,
    person: {
      ref,
      userId: user?.userId,
      staffId: staff?.staffId,
      firstName: pick('firstName', user?.firstName, staff?.firstName),
      middleName: text(staff?.middleName) || undefined,
      lastName: pick('lastName', user?.lastName, staff?.lastSurname),
      birthDate: staff?.birthDate || undefined,
      phone: pick('phone', loginPhone, loginPhone ? staffPhone : staff?.phone),
      phones,
      photoKey: pick('photoKey', user?.photoKey, staff?.photoKey),
      emails,
      ...(!user && typed.length && !emails.length ? { placeholderOnly: true } : {}),
      toSettle,
    },
  };
}

function matches(a: Source, b: Source): MatchReason[] {
  const keys = (s: Source) => ({
    email: s.person.emails,
    phone: s.person.phones.map((p) => phoneKey(p.number)),
    name: [nameKey(s.user?.firstName, s.user?.lastName), nameKey(s.staff?.firstName, s.staff?.lastSurname)].filter(Boolean),
  });
  const left = keys(a);
  const right = keys(b);
  return (['email', 'phone', 'name'] as const).filter((k) => left[k].some((v) => right[k].includes(v)));
}

export function previewPeople(rows: IdentityRows): Preview {
  // Disabled logins and archived staff are included: their history still belongs to a person.
  const users = [...rows.users].sort((a, b) => a.userId.localeCompare(b.userId));
  const staff = [...rows.staff].sort((a, b) => a.staffId.localeCompare(b.staffId));
  const userById = new Map(users.map((u) => [u.userId, u]));
  const staffById = new Map(staff.map((s) => [s.staffId, s]));

  const oneSided: OneSided[] = [];
  const paired = new Map<string, Staff>();
  for (const s of staff) {
    if (!s.userId) continue;
    const user = userById.get(s.userId);
    if (user?.staffId === s.staffId) paired.set(user.userId, s);
    else oneSided.push({ kind: user ? 'staff-names-a-login-that-does-not-name-it' : 'staff-names-a-missing-login', userId: s.userId, staffId: s.staffId });
  }
  for (const u of users) {
    if (!u.staffId || paired.get(u.userId)?.staffId === u.staffId) continue;
    const record = staffById.get(u.staffId);
    oneSided.push({ kind: record ? 'login-names-a-staff-record-that-does-not-name-it' : 'login-names-a-missing-staff-record', userId: u.userId, staffId: u.staffId });
  }

  const pairedStaff = new Set([...paired.values()].map((s) => s.staffId));
  const records: Array<[User | undefined, Staff | undefined]> = [
    ...users.map((u): [User, Staff | undefined] => [u, paired.get(u.userId)]),
    ...staff.filter((s) => !pairedStaff.has(s.staffId)).map((s): [undefined, Staff] => [undefined, s]),
  ];
  const sources = records.map(([u, s], i) => propose(`P${i + 1}`, u, s));

  const possiblySame = sources.flatMap((a, i) =>
    sources.slice(i + 1).flatMap((b) => {
      const reasons = matches(a, b);
      // Only against a record that has a real address: two placeholders prove neither is the original.
      const likelyImportDuplicate = reasons.includes('name')
        && [[a, b], [b, a]].some(([dup, real]) => dup.person.placeholderOnly && real.person.staffId && real.person.emails.length);
      return reasons.length ? [{ a: a.person.ref, b: b.person.ref, reasons, ...(likelyImportDuplicate && { likelyImportDuplicate }) }] : [];
    }),
  );

  return {
    people: sources.map((s) => s.person),
    oneSided,
    possiblySame,
  };
}

function tally(values: string[]): string[] {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `    ${k}: ${n}`);
}

/** Counts only: no id, name, email, phone or date. */
export function screenReport(label: string, preview: Preview): string {
  const { people, oneSided, possiblySame } = preview;
  const section = (title: string, values: string[]) => (values.length ? [`  ${title}:`, ...tally(values)] : [`  ${title}: none`]);
  return [
    `== ${label} school: person record preview (nothing written) ==`,
    `  people that would be made: ${people.length}`,
    `    from a login and a staff record that name each other: ${people.filter((p) => p.userId && p.staffId).length}`,
    `    from a login alone: ${people.filter((p) => p.userId && !p.staffId).length}`,
    `    from a staff record alone: ${people.filter((p) => !p.userId).length}`,
    `  people with a field to settle: ${people.filter((p) => Object.keys(p.toSettle).length).length}`,
    ...section('fields to settle', people.flatMap((p) => Object.keys(p.toSettle))),
    ...section('one-sided pointers', oneSided.map((o) => o.kind)),
    `  pairs that may be the same person: ${possiblySame.length}`,
    ...section('matched on', possiblySame.flatMap((m) => m.reasons)),
    `  likely import duplicates: ${possiblySame.filter((m) => m.likelyImportDuplicate).length}`,
  ].join('\n');
}

export async function loadIdentityRows(doc: DynamoDBDocumentClient, args: { tenant: string; identityTable: string }): Promise<IdentityRows> {
  const [users, staff] = await Promise.all([
    queryAll<User>(doc, args.identityTable, args.tenant, 'USER#', 'USER'),
    queryAll<Staff>(doc, args.identityTable, args.tenant, 'STAFF#', 'STAFF'),
  ]);
  return { users, staff };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = readOnly(DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region })));
  const meta = (await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }))).Item;
  if (!meta) throw new Error('The school has no METADATA row');
  const preview = previewPeople(await loadIdentityRows(doc, args));
  const file = path.join(args.out, `${args.label}-preview-private.json`);
  fs.writeFileSync(file, `${JSON.stringify(preview, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  process.stdout.write(`${screenReport(args.label, preview)}\n`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    // Error text can quote a record; the name says enough to act on.
    const err = e as { name?: string; message?: string };
    process.stderr.write(`[person-record-preview] stopped: ${err?.name === 'Error' ? err.message : err?.name}\n`);
    process.exit(1);
  });
}
