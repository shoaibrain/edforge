import { ConflictException } from '@nestjs/common';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { FamilyPrimaryContactDto } from '@aibrains/shared-types';
import { EntityKeyBuilder, type RequestContext } from '../../common/entities/base.entity';
import type { Guardian, Student } from '../../common/entities/student.entity';
import type { FamilyEntity } from '../../common/entities/family.entity';
import {
  CONTACT_PERSON_FIELDS,
  contactGsi1sk,
  createContactLookupEntity,
  type ContactEntity,
  type ContactPerson,
  type StudentContactEntity,
} from '../../common/entities/contact.entity';
import { lookupValues } from './contact-match';

export type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** One transaction holds 100 operations; the audit row takes the last. */
export const MAX_CONTACT_TRANSACT_ITEMS = 99;

/** DynamoDB's limit on one TransactWriteItems call. */
export const MAX_TRANSACT_ITEMS = 100;

/**
 * The whole transaction a guardian write commits (its own rows, the contact
 * rows and the audit rows) fits one call; checked by the caller, which alone
 * knows all of it, so the limit is a clean 409 rather than a DynamoDB 500.
 */
export function assertTransactionFits(total: number, id: string): void {
  if (total > MAX_TRANSACT_ITEMS) {
    throw new ConflictException({ code: 'CONTACT_TOO_MANY_ROWS', message: 'This change touches too many linked records to write at once', meta: { id, rows: total } });
  }
}

/** Guardian fields that describe this child and this person, owned by the association. */
export const ASSOCIATION_FIELDS = [
  'relationship', 'isPrimary', 'isLegalGuardian', 'isLocalGuardian', 'isEmergencyContact',
  'canPickup', 'contactRestricted', 'hasPortalAccess', 'portalIntent', 'linkStatus',
] as const;

export interface PersonChange {
  set: Partial<ContactPerson>;
  remove: string[];
}

/** The person fields that differ between two versions of a guardian row. */
export function personChange(before: Partial<ContactPerson>, after: Partial<ContactPerson>): PersonChange {
  const set: Record<string, unknown> = {};
  const remove: string[] = [];
  for (const field of CONTACT_PERSON_FIELDS) {
    const a = after[field];
    const b = before[field];
    if (a === undefined || a === null) {
      if (b !== undefined && b !== null) remove.push(field);
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      set[field] = a;
    }
  }
  return { set: set as Partial<ContactPerson>, remove };
}

export function isEmptyChange(c: PersonChange): boolean {
  return Object.keys(c.set).length === 0 && c.remove.length === 0;
}

export function changedFields(c: PersonChange): string[] {
  return [...Object.keys(c.set), ...c.remove].sort();
}

export function associationChanged(before: Guardian, after: Guardian): boolean {
  return before.guardianId !== after.guardianId || ASSOCIATION_FIELDS.some((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
}

function lookupKey(kind: 'phone' | 'email', value: string, contactId: string): string {
  return kind === 'phone' ? EntityKeyBuilder.contactPhone(value, contactId) : EntityKeyBuilder.contactEmail(value, contactId);
}

/** Lookup rows to add and drop when a contact's person fields go from `before` to `after`. */
export function lookupItems(
  table: string, context: RequestContext, contactId: string, before: Partial<ContactPerson>, after: Partial<ContactPerson>, now: string,
): TransactItem[] {
  const was = new Map(lookupValues(before).map((l) => [lookupKey(l.kind, l.value, contactId), l]));
  const is = new Map(lookupValues(after).map((l) => [lookupKey(l.kind, l.value, contactId), l]));
  const items: TransactItem[] = [];
  for (const [key] of was) {
    if (!is.has(key)) items.push({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: key } } });
  }
  for (const [key, l] of is) {
    if (!was.has(key)) {
      items.push({ Put: { TableName: table, Item: createContactLookupEntity(context.tenantId, l.kind, l.value, contactId, { createdBy: context.userId, now }) } });
    }
  }
  return items;
}

export function contactPut(table: string, contact: ContactEntity): TransactItem {
  return { Put: { TableName: table, Item: contact, ConditionExpression: 'attribute_not_exists(entityKey)' } };
}

/** The contact's person fields changed, bound to the version read. */
export function contactUpdate(table: string, context: RequestContext, contact: ContactEntity, change: PersonChange, now: string, extra: Record<string, unknown> = {}): TransactItem {
  const names: Record<string, string> = { '#version': 'version' };
  const values: Record<string, unknown> = { ':now': now, ':by': context.userId, ':one': 1, ':v': contact.version };
  const sets = ['updatedAt = :now', 'updatedBy = :by', '#version = #version + :one'];
  for (const [field, value] of Object.entries({ ...change.set, ...extra })) {
    names[`#f_${field}`] = field;
    values[`:f_${field}`] = value;
    sets.push(`#f_${field} = :f_${field}`);
  }
  if (change.set.firstName !== undefined || change.set.lastName !== undefined) {
    values[':gsi1sk'] = contactGsi1sk({ firstName: change.set.firstName ?? contact.firstName, lastName: change.set.lastName ?? contact.lastName }, contact.contactId);
    sets.push('gsi1sk = :gsi1sk');
  }
  const removes = change.remove.map((field) => {
    names[`#f_${field}`] = field;
    return `#f_${field}`;
  });
  return {
    Update: {
      TableName: table,
      Key: { tenantId: context.tenantId, entityKey: contact.entityKey },
      UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      ConditionExpression: '#version = :v',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    },
  };
}

/** A contact merged into another: kept as history, out of every read. */
export function contactTombstone(table: string, context: RequestContext, contact: ContactEntity, mergedInto: string, now: string): TransactItem {
  return {
    Update: {
      TableName: table,
      Key: { tenantId: context.tenantId, entityKey: contact.entityKey },
      UpdateExpression: 'SET isActive = :false, mergedIntoContactId = :into, updatedAt = :now, updatedBy = :by, #version = #version + :one',
      ConditionExpression: '#version = :v',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':false': false, ':into': mergedInto, ':now': now, ':by': context.userId, ':one': 1, ':v': contact.version },
    },
  };
}

/** The association written whole: it is derived from the guardian row it projects. */
export function associationPut(table: string, association: StudentContactEntity): TransactItem {
  return { Put: { TableName: table, Item: association } };
}

/** The guardian left the student: the association is ended, kept as history. */
export function associationEnd(table: string, context: RequestContext, studentId: string, contactId: string, now: string): TransactItem {
  return {
    Update: {
      TableName: table,
      Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.studentContact(studentId, contactId) },
      UpdateExpression: 'SET isActive = :false, endDate = :end, updatedAt = :now, updatedBy = :by',
      ConditionExpression: 'attribute_exists(entityKey)',
      ExpressionAttributeValues: { ':false': false, ':end': now.slice(0, 10), ':now': now, ':by': context.userId },
    },
  };
}

export interface ProjectionEntry { index: number; set: Record<string, unknown>; remove: string[] }

/**
 * One guardian row's fields on a student, bound to the student version read
 * and to the row still being at that position (ACAD-6.B02 `rowUpdate`).
 */
export function projectionUpdate(
  table: string, context: RequestContext, student: Student, index: number, set: Record<string, unknown>, remove: string[], now: string,
): TransactItem {
  return projectionUpdateMany(table, context, student, [{ index, set, remove }], now);
}

/**
 * Several guardian rows of one student in one update: a transaction may hold
 * only one operation per item, so every row change on a student is folded
 * into a single `STUDENT#` update with one version bump.
 */
export function projectionUpdateMany(table: string, context: RequestContext, student: Student, entries: ProjectionEntry[], now: string): TransactItem {
  const names: Record<string, string> = { '#version': 'version' };
  const values: Record<string, unknown> = { ':now': now, ':by': context.userId, ':one': 1, ':zero': 0, ':v': student.version ?? 0 };
  const sets: string[] = [];
  const removes: string[] = [];
  const conditions = ['(attribute_not_exists(#version) OR #version = :v)'];
  for (const { index, set, remove } of entries) {
    const path = (field: string) => {
      names[`#f_${field}`] = field;
      return `guardians[${index}].#f_${field}`;
    };
    for (const [field, value] of Object.entries(set)) {
      values[`:f_${field}_${index}`] = value;
      sets.push(`${path(field)} = :f_${field}_${index}`);
    }
    removes.push(...remove.map(path));
    values[`:gid_${index}`] = student.guardians![index].guardianId;
    conditions.push(`guardians[${index}].guardianId = :gid_${index}`);
  }
  return {
    Update: {
      TableName: table,
      Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(student.studentId) },
      UpdateExpression: `SET ${[...sets, 'updatedAt = :now', 'updatedBy = :by', '#version = if_not_exists(#version, :zero) + :one'].join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      ConditionExpression: conditions.join(' AND '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    },
  };
}

/** The family snapshot of its payer, as a family stores it. */
export function contactToPrimaryContact(p: Pick<ContactPerson, 'firstName' | 'lastName' | 'phone' | 'email'>): FamilyPrimaryContactDto {
  const name = `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim().slice(0, 120);
  return {
    name,
    ...(p.phone && { phone: p.phone.slice(0, 20) }),
    ...(p.email && { email: p.email }),
  };
}

/** A family's fields, bound to its version and, for a payer sync, to the payer still being this contact. */
export function familyUpdate(
  table: string, context: RequestContext, family: FamilyEntity, set: Record<string, unknown>, now: string, opts: { payerContactId?: string; removePayer?: boolean } = {},
): TransactItem {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = { ':now': now, ':by': context.userId, ':one': 1, ':v': family.version };
  const sets = ['updatedAt = :now', 'updatedBy = :by', 'version = version + :one'];
  for (const [field, value] of Object.entries(set)) {
    names[`#f_${field}`] = field;
    values[`:f_${field}`] = value;
    sets.push(`#f_${field} = :f_${field}`);
  }
  let condition = 'version = :v';
  if (opts.payerContactId) {
    values[':payer'] = opts.payerContactId;
    condition += ' AND payerContactId = :payer';
  }
  return {
    Update: {
      TableName: table,
      Key: { tenantId: context.tenantId, entityKey: family.entityKey },
      UpdateExpression: `SET ${sets.join(', ')}${opts.removePayer ? ' REMOVE payerContactId' : ''}`,
      ConditionExpression: condition,
      ...(Object.keys(names).length > 0 && { ExpressionAttributeNames: names }),
      ExpressionAttributeValues: values,
    },
  };
}
