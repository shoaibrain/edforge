import { randomUUID } from 'crypto';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { Guardian, Student } from '../../common/entities/student.entity';
import type { FamilyEntity, FamilyMemberEntity } from '../../common/entities/family.entity';
import {
  createContactEntity,
  createContactLookupEntity,
  createStudentContactEntity,
  personOf,
  type ContactPerson,
} from '../../common/entities/contact.entity';
import { lookupValues, matchesPrimaryContact, normaliseEmail, normaliseName, normalisePhone } from './contact-match';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * #1625 — the Ed-Fi contacts back-fill, as a pure plan over one tenant's
 * students and families. Guardian rows become one Contact when, and only
 * when, the match is certain:
 *
 *   1. they carry the same ACAD-6.B02 `contactUniqueId` (or `contactId`);
 *   2. they belong to siblings already grouped in the same live family, with
 *      the same relationship and the same normalised full name. A shared
 *      household phone or email alone never merges two people (HQ ruling:
 *      joint households share one landline).
 *
 * Every other row gets a Contact of its own. Rows of different, ungrouped
 * students that share a phone or email are only reported as
 * `candidateSiblingContacts`, for the school to link through
 * `POST /academics/schools/:schoolId/contacts`. Rows already stamped with a
 * live Contact are left as they are, so a second run plans nothing.
 */

export interface BackfillRowRef {
  studentId: string;
  guardianId: string;
  /** The row's `contactId` when planned (absent, or a Contact no longer live); the write is bound to it. */
  expectedContactId?: string;
}

export interface BackfillGroup {
  contactId: string;
  /** False when the Contact row exists already and rows only join it. */
  create: boolean;
  person: ContactPerson;
  loginUserId?: string;
  /** Rows to stamp with `contactId` and give an association. */
  rows: BackfillRowRef[];
  /** Live families with no payer whose typed `primaryContact` names this person. */
  payerFamilyIds: string[];
}

export interface BackfillCandidate {
  reason: 'phone' | 'email';
  members: BackfillRowRef[];
}

export interface BackfillPlan {
  groups: BackfillGroup[];
  candidateSiblingContacts: BackfillCandidate[];
  /** Rows matched to a group but already linked to another live Contact: left as they are, for the school to link. */
  linkedConflicts: Array<{ contactIds: string[]; members: BackfillRowRef[] }>;
  counts: {
    students: number;
    guardianRows: number;
    alreadyLinked: number;
    contactsToCreate: number;
    rowsToStamp: number;
    mergedByContactUniqueId: number;
    mergedInFamily: number;
    familyPayersToLink: number;
    candidateSiblingContacts: number;
    linkedConflicts: number;
  };
}

interface Node { ref: BackfillRowRef; student: Student; guardian: Guardian; familyId?: string }

class UnionFind {
  private readonly parent = new Map<string, string>();
  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    const p = this.parent.get(x)!;
    if (p === x) return x;
    const root = this.find(p);
    this.parent.set(x, root);
    return root;
  }
  union(a: string, b: string): boolean {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return false;
    this.parent.set(rb, ra);
    return true;
  }
}

const nodeId = (r: BackfillRowRef) => `${r.studentId}:${r.guardianId}`;

/** Two rows already on two different live Contacts are two people as far as the backfill knows. */
const distinctLive = (a: Node, b: Node, live: Set<string>) =>
  !!a.guardian.contactId && !!b.guardian.contactId && a.guardian.contactId !== b.guardian.contactId
  && live.has(a.guardian.contactId) && live.has(b.guardian.contactId);

export function planContactsBackfill(input: {
  students: Student[];
  families: FamilyEntity[];
  members: FamilyMemberEntity[];
  /** Ids of live Contact rows already in the table. */
  existingContactIds: Set<string>;
  schoolId?: string;
  newId?: () => string;
}): BackfillPlan {
  const newId = input.newId ?? randomUUID;
  const liveFamilies = new Map(input.families.filter((f) => f.isActive).map((f) => [f.familyId, f]));
  const familyOf = new Map<string, string>();
  for (const m of input.members) if (liveFamilies.has(m.familyId)) familyOf.set(m.studentId, m.familyId);

  const students = input.students.filter((s) => !s.mergedIntoStudentId && (!input.schoolId || s.primarySchoolId === input.schoolId));
  const nodes: Node[] = students.flatMap((student) => (student.guardians ?? []).map((guardian) => ({
    ref: { studentId: student.studentId, guardianId: guardian.guardianId },
    student,
    guardian,
    familyId: familyOf.get(student.studentId),
  })));

  const uf = new UnionFind();
  nodes.forEach((n) => uf.find(nodeId(n.ref)));
  let mergedByContactUniqueId = 0;
  let mergedInFamily = 0;

  const byShared = new Map<string, Node>();
  for (const n of nodes) {
    for (const key of [n.guardian.contactId, n.guardian.contactUniqueId].filter((k): k is string => !!k)) {
      const first = byShared.get(key);
      if (!first) byShared.set(key, n);
      else if (uf.union(nodeId(first.ref), nodeId(n.ref))) mergedByContactUniqueId++;
    }
  }

  const byFamilyPerson = new Map<string, Node>();
  for (const n of nodes) {
    const name = normaliseName(n.guardian.firstName, n.guardian.lastName);
    if (!n.familyId || !name) continue;
    const key = `${n.familyId}|${n.guardian.relationship}|${name}`;
    const first = byFamilyPerson.get(key);
    if (!first) byFamilyPerson.set(key, n);
    else if (first.student.studentId !== n.student.studentId && !distinctLive(first, n, input.existingContactIds) && uf.union(nodeId(first.ref), nodeId(n.ref))) mergedInFamily++;
  }

  const sets = new Map<string, Node[]>();
  for (const n of nodes) {
    const root = uf.find(nodeId(n.ref));
    sets.set(root, [...(sets.get(root) ?? []), n]);
  }

  const groups: BackfillGroup[] = [];
  const payerTaken = new Set<string>();
  const linkedConflicts: BackfillPlan['linkedConflicts'] = [];
  let alreadyLinked = 0;
  for (const set of sets.values()) {
    const ordered = [...set].sort((a, b) => Number(!!b.guardian.isPrimary) - Number(!!a.guardian.isPrimary));
    const live = (n: Node) => !!n.guardian.contactId && input.existingContactIds.has(n.guardian.contactId);
    const existing = ordered.find(live)?.guardian.contactId;
    const contactId = existing ?? ordered.map((n) => n.guardian.contactUniqueId).find((c) => !!c) ?? newId();
    // A row already on another live Contact is never re-pointed here: that is a merge, done through the contacts link route.
    const conflicting = ordered.filter((n) => live(n) && n.guardian.contactId !== contactId);
    if (conflicting.length) {
      linkedConflicts.push({ contactIds: [...new Set([contactId, ...conflicting.map((n) => n.guardian.contactId!)])].sort(), members: ordered.map((n) => n.ref) });
    }
    const rows = ordered.filter((n) => !live(n));
    alreadyLinked += ordered.filter((n) => live(n) && n.guardian.contactId === contactId).length;
    const create = !input.existingContactIds.has(contactId);
    const seed = ordered[0].guardian;
    const person = personOf(seed);
    const payerFamilyIds: string[] = [];
    for (const familyId of new Set(ordered.map((n) => n.familyId).filter((f): f is string => !!f))) {
      const family = liveFamilies.get(familyId)!;
      if (family.payerContactId || payerTaken.has(familyId)) continue;
      if (matchesPrimaryContact(family.primaryContact, person)) {
        payerFamilyIds.push(familyId);
        payerTaken.add(familyId);
      }
    }
    if (!rows.length && !payerFamilyIds.length) continue;
    groups.push({
      contactId,
      create,
      person,
      ...(ordered.find((n) => n.guardian.userId) && { loginUserId: ordered.find((n) => n.guardian.userId)!.guardian.userId }),
      rows: rows.map((n) => ({ ...n.ref, ...(n.guardian.contactId && { expectedContactId: n.guardian.contactId }) })),
      payerFamilyIds,
    });
  }

  const candidateSiblingContacts = candidates(nodes, uf);
  return {
    groups,
    candidateSiblingContacts,
    linkedConflicts,
    counts: {
      students: students.length,
      guardianRows: nodes.length,
      alreadyLinked,
      contactsToCreate: groups.filter((g) => g.create).length,
      rowsToStamp: groups.reduce((n, g) => n + g.rows.length, 0),
      mergedByContactUniqueId,
      mergedInFamily,
      familyPayersToLink: groups.reduce((n, g) => n + g.payerFamilyIds.length, 0),
      candidateSiblingContacts: candidateSiblingContacts.length,
      linkedConflicts: linkedConflicts.length,
    },
  };
}

/** Rows of different students, not grouped in one family and not merged, sharing a phone or email. */
function candidates(nodes: Node[], uf: UnionFind): BackfillCandidate[] {
  const by = new Map<string, { reason: 'phone' | 'email'; nodes: Node[] }>();
  for (const n of nodes) {
    const phones = [n.guardian.phone, n.guardian.alternatePhone].map(normalisePhone).filter((x): x is string => !!x);
    const email = normaliseEmail(n.guardian.email);
    for (const p of new Set(phones)) by.set(`p:${p}`, { reason: 'phone', nodes: [...(by.get(`p:${p}`)?.nodes ?? []), n] });
    if (email) by.set(`e:${email}`, { reason: 'email', nodes: [...(by.get(`e:${email}`)?.nodes ?? []), n] });
  }
  const out: BackfillCandidate[] = [];
  for (const { reason, nodes: group } of by.values()) {
    const students = new Set(group.map((n) => n.student.studentId));
    const roots = new Set(group.map((n) => uf.find(nodeId(n.ref))));
    const families = new Set(group.map((n) => n.familyId ?? `none:${n.student.studentId}`));
    if (students.size < 2 || roots.size < 2 || families.size < 2) continue;
    out.push({ reason, members: group.map((n) => n.ref) });
  }
  return out;
}

/**
 * The writes of one group, against the student rows as read just now: the
 * Contact and its lookups when new, then per row the association and the
 * `contactId` stamp (bound to the student version and the row still being at
 * its position), then each payer family (bound to its version and to having
 * no payer yet).
 */
export function groupItems(
  table: string,
  tenantId: string,
  group: BackfillGroup,
  students: Map<string, Student>,
  families: Map<string, FamilyEntity>,
  actor: string,
  now: string,
): TransactItem[] {
  const items: TransactItem[] = [];
  if (group.create) {
    const contact = createContactEntity(tenantId, group.contactId, group.person, { loginUserId: group.loginUserId, createdBy: actor, now });
    items.push({ Put: { TableName: table, Item: contact, ConditionExpression: 'attribute_not_exists(entityKey)' } });
    for (const l of lookupValues(group.person)) {
      items.push({ Put: { TableName: table, Item: createContactLookupEntity(tenantId, l.kind, l.value, group.contactId, { createdBy: actor, now }) } });
    }
  }
  const byStudent = new Map<string, number[]>();
  const expected = new Map<string, string | undefined>();
  for (const ref of group.rows) {
    const student = students.get(ref.studentId);
    const index = student?.guardians?.findIndex((g) => g.guardianId === ref.guardianId) ?? -1;
    if (!student || index < 0) continue;
    byStudent.set(student.studentId, [...(byStudent.get(student.studentId) ?? []), index]);
    expected.set(`${student.studentId}:${index}`, ref.expectedContactId);
  }
  // One association and one student update per child: a transaction may hold only one operation per item.
  for (const [studentId, indexes] of byStudent) {
    const student = students.get(studentId)!;
    const lead = [...indexes].sort((a, b) => Number(!!student.guardians![b].isPrimary) - Number(!!student.guardians![a].isPrimary))[0];
    items.push({ Put: { TableName: table, Item: createStudentContactEntity(tenantId, studentId, student.primarySchoolId, group.contactId, student.guardians![lead], { createdBy: actor, now }) } });
    const values: Record<string, unknown> = { ':cid': group.contactId, ':now': now, ':by': actor, ':zero': 0, ':one': 1, ':v': student.version ?? 0 };
    // Each row is bound to the contactId it had when planned, so a Contact a live write stamped meanwhile is never overwritten.
    const contactGuards = indexes.map((i) => {
      const old = expected.get(`${studentId}:${i}`);
      if (!old) return `attribute_not_exists(guardians[${i}].contactId)`;
      values[`:old_${i}`] = old;
      return `guardians[${i}].contactId = :old_${i}`;
    });
    indexes.forEach((i) => { values[`:gid_${i}`] = student.guardians![i].guardianId; });
    items.push({
      Update: {
        TableName: table,
        Key: { tenantId, entityKey: EntityKeyBuilder.student(studentId) },
        UpdateExpression: `SET ${indexes.map((i) => `guardians[${i}].contactId = :cid`).join(', ')}, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :one`,
        ConditionExpression: ['(attribute_not_exists(#version) OR #version = :v)', ...indexes.map((i) => `guardians[${i}].guardianId = :gid_${i}`), ...contactGuards].join(' AND '),
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: values,
      },
    });
  }
  for (const familyId of new Set(group.payerFamilyIds)) {
    const family = families.get(familyId);
    if (!family) continue;
    items.push({
      Update: {
        TableName: table,
        Key: { tenantId, entityKey: family.entityKey },
        UpdateExpression: 'SET payerContactId = :cid, contactIds = :ids, updatedAt = :now, updatedBy = :by, version = version + :one',
        ConditionExpression: 'version = :v AND attribute_not_exists(payerContactId)',
        ExpressionAttributeValues: {
          ':cid': group.contactId, ':ids': [...new Set([...(family.contactIds ?? []), group.contactId])],
          ':now': now, ':by': actor, ':one': 1, ':v': family.version,
        },
      },
    });
  }
  return items;
}

/** The schools a group's writes touch, for its audit rows. */
export function groupSchools(group: BackfillGroup, students: Map<string, Student>): string[] {
  return [...new Set(group.rows.map((r) => students.get(r.studentId)?.primarySchoolId).filter((s): s is string => !!s))];
}
