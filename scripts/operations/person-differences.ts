/// <reference types="node" />
/**
 * Read-only difference report between each person record and the login and
 * staff record that copy it, for one school account. Nothing is written.
 * Zero findings is what has to hold before person writes resume after a code
 * revert, and before one place to edit a person goes live.
 *
 * The screen shows counts only. The detailed list (ids, field names and both
 * values) goes to a new file readable by its owner alone.
 *
 * Usage (one school per run):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/person-differences.ts --tenant <id> --region <region> --label <test|pilot> --out <dir> \
 *     [--identity-table <identity>]
 *
 * Exit 0 no differences, 2 differences, 1 error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { Person } from '../../server/application/microservices/identity/src/common/entities/person.entity';
import type { Staff } from '../../server/application/microservices/identity/src/common/entities/staff.entity';
import type { User } from '../../server/application/microservices/identity/src/common/entities/user.entity';
import {
  PERSON_FIELDS,
  STAFF_COPIES,
  USER_COPIES,
  type PersonField,
} from '../../server/application/microservices/identity/src/common/services/person-writer';
import { isPlaceholderEmail } from '../../server/application/libs/common-utils/src/email';
import { queryAll } from './academics-edfi-contacts-backfill';
import { parseArgs, readOnly } from './person-access-inspect';

export interface PersonCopies {
  persons: Person[];
  users: User[];
  staff: Staff[];
}

export interface Difference {
  kind:
    | 'copy-differs'
    | 'person-names-a-missing-record'
    | 'person-names-a-record-that-does-not-name-it'
    | 'record-names-a-missing-person'
    | 'record-names-a-person-that-does-not-name-it'
    | 'linked-records-on-different-persons'
    | 'person-holds-records-that-are-not-linked';
  record: 'login' | 'staff';
  personId: string;
  recordId: string;
  field?: string;
  person?: unknown;
  copy?: unknown;
}

// Same value, whatever order the table returns keys in.
const ordered = (_: string, v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v;
const blank = (v: unknown) => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) ? '' : JSON.stringify(v, ordered));

export function differences(rows: PersonCopies): Difference[] {
  const found: Difference[] = [];
  const persons = new Map(rows.persons.map((p) => [p.personId, p]));
  const sides = [
    { record: 'login' as const, copies: USER_COPIES, back: 'userId' as const, rows: new Map(rows.users.map((u) => [u.userId, u as User | Staff])), id: (r: User | Staff) => r.userId! },
    { record: 'staff' as const, copies: STAFF_COPIES, back: 'staffId' as const, rows: new Map(rows.staff.map((s) => [s.staffId, s as User | Staff])), id: (r: User | Staff) => (r as Staff).staffId },
  ];

  for (const side of sides) {
    for (const person of rows.persons) {
      const recordId = person[side.back];
      if (!recordId) continue;
      const at = { record: side.record, personId: person.personId, recordId };
      const copy = side.rows.get(recordId);
      if (!copy) {
        found.push({ kind: 'person-names-a-missing-record', ...at });
        continue;
      }
      if (copy.personId !== person.personId) {
        found.push({ kind: 'person-names-a-record-that-does-not-name-it', ...at });
        continue;
      }
      const compare = (field: string, mine: unknown, theirs: unknown) => {
        if (blank(mine) !== blank(theirs)) found.push({ kind: 'copy-differs', ...at, field, person: mine, copy: theirs });
      };
      for (const field of PERSON_FIELDS) {
        const attribute = side.copies[field as PersonField];
        if (attribute) compare(field, person[field], (copy as unknown as Record<string, unknown>)[attribute]);
      }
      // The staff record holds one address: the person's work email.
      if (side.record === 'staff') {
        const work = person.emails?.find((e) => e.type === 'work')?.address;
        const held = (copy as Staff).email?.trim().toLowerCase();
        // An import placeholder is no address, so a person is not given it.
        compare('emails', work?.trim().toLowerCase(), isPlaceholderEmail(held) ? undefined : held);
      }
    }

    for (const copy of side.rows.values()) {
      if (!copy.personId) continue;
      const at = { record: side.record, personId: copy.personId, recordId: side.id(copy) };
      const person = persons.get(copy.personId);
      if (!person) found.push({ kind: 'record-names-a-missing-person', ...at });
      else if (person[side.back] !== at.recordId) found.push({ kind: 'record-names-a-person-that-does-not-name-it', ...at });
    }
  }

  // Code that predates persons changes the login-to-staff link and leaves the persons as they were.
  const logins = new Map(rows.users.map((u) => [u.userId, u]));
  const staff = new Map(rows.staff.map((s) => [s.staffId, s]));
  const linked = new Map<string, [User, Staff]>();
  for (const u of rows.users) {
    const s = u.staffId ? staff.get(u.staffId) : undefined;
    if (s) linked.set(`${u.userId} ${s.staffId}`, [u, s]);
  }
  for (const s of rows.staff) {
    const u = s.userId ? logins.get(s.userId) : undefined;
    if (u) linked.set(`${u.userId} ${s.staffId}`, [u, s]);
  }
  for (const [u, s] of linked.values()) {
    if (u.personId !== s.personId) {
      found.push({ kind: 'linked-records-on-different-persons', record: 'staff', personId: (u.personId ?? s.personId)!, recordId: s.staffId, field: 'link', person: u.personId, copy: s.personId });
    }
  }
  for (const p of rows.persons) {
    if (!p.userId || !p.staffId || !logins.has(p.userId) || !staff.has(p.staffId)) continue;
    if (logins.get(p.userId)!.staffId !== p.staffId || staff.get(p.staffId)!.userId !== p.userId) {
      found.push({ kind: 'person-holds-records-that-are-not-linked', record: 'staff', personId: p.personId, recordId: p.staffId });
    }
  }
  return found;
}

/** Counts only: no id or value. */
export function screenReport(label: string, rows: PersonCopies, found: Difference[]): string {
  const counts = new Map<string, number>();
  for (const d of found) {
    const key = `${d.record} ${d.kind}${d.field ? ` (${d.field})` : ''}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [
    `== ${label} school: person records against their copies ==`,
    `  person records: ${rows.persons.length}`,
    `  differences: ${found.length}`,
    ...[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `    ${k}: ${n}`),
  ].join('\n');
}

export async function loadCopies(doc: DynamoDBDocumentClient, args: { tenant: string; identityTable: string }): Promise<PersonCopies> {
  const [persons, users, staff] = await Promise.all([
    queryAll<Person>(doc, args.identityTable, args.tenant, 'PERSON#', 'PERSON'),
    queryAll<User>(doc, args.identityTable, args.tenant, 'USER#', 'USER'),
    queryAll<Staff>(doc, args.identityTable, args.tenant, 'STAFF#', 'STAFF'),
  ]);
  return { persons, users, staff };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = readOnly(DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region })));
  const meta = (await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }))).Item;
  if (!meta) throw new Error('The school has no METADATA row');
  const rows = await loadCopies(doc, args);
  const found = differences(rows);
  fs.writeFileSync(path.join(args.out, `${args.label}-differences-private.json`), `${JSON.stringify(found, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  process.stdout.write(`${screenReport(args.label, rows, found)}\n`);
  process.exitCode = found.length ? 2 : 0;
}

if (require.main === module) {
  main().catch((e: unknown) => {
    // Error text can quote a record; the name says enough to act on.
    const err = e as { name?: string; message?: string };
    process.stderr.write(`[person-differences] stopped: ${err?.name === 'Error' ? err.message : err?.name}\n`);
    process.exit(1);
  });
}
