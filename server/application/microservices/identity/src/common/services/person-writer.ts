import { EntityKeyBuilder } from '../entities/base.entity';
import type { Person } from '../entities/person.entity';
import { StaffKeyBuilder } from '../entities/staff.entity';

export const PERSON_FIELDS = ['firstName', 'middleName', 'lastName', 'birthDate', 'phone', 'telephones', 'emails', 'photoKey', 'photoVersion'] as const;

export type PersonField = (typeof PERSON_FIELDS)[number];
/** `null` clears a field; a field left out is not touched. A name cannot be cleared. */
export type PersonChange = { [F in PersonField]?: F extends 'firstName' | 'lastName' ? Person[F] : Person[F] | null };

/** Which attribute of each record copies each person field. */
export const USER_COPIES: Partial<Record<PersonField, string>> = {
  firstName: 'firstName', lastName: 'lastName', phone: 'phone', photoKey: 'photoKey', photoVersion: 'photoVersion',
};
export const STAFF_COPIES: Partial<Record<PersonField, string>> = {
  firstName: 'firstName', middleName: 'middleName', lastName: 'lastSurname', birthDate: 'birthDate',
  phone: 'phone', telephones: 'telephones', photoKey: 'photoKey', photoVersion: 'photoVersion',
};

function update(
  table: string,
  tenantId: string,
  entityKey: string,
  fields: Array<[string, unknown]>,
  at: { now: string; by: string },
  condition: { expression: string; name: string; value: unknown },
) {
  const set: Array<[string, unknown]> = [...fields.filter(([, v]) => v !== null), ['updatedAt', at.now], ['updatedBy', at.by]];
  const removed = fields.filter(([, v]) => v === null).map(([field]) => field);
  return {
    Update: {
      TableName: table,
      Key: { tenantId, entityKey },
      UpdateExpression: `SET ${set.map((_, i) => `#f${i} = :v${i}`).join(', ')}, #version = if_not_exists(#version, :zero) + :one`
        + (removed.length ? ` REMOVE ${removed.map((_, i) => `#r${i}`).join(', ')}` : ''),
      ConditionExpression: condition.expression,
      ExpressionAttributeNames: {
        ...Object.fromEntries(set.map(([field], i) => [`#f${i}`, field])),
        ...Object.fromEntries(removed.map((field, i) => [`#r${i}`, field])),
        '#version': 'version',
        '#expect': condition.name,
      },
      ExpressionAttributeValues: {
        ...Object.fromEntries(set.map(([, value], i) => [`:v${i}`, value])),
        ':zero': 0,
        ':one': 1,
        ':expect': condition.value,
      },
    },
  };
}

/**
 * The one way to change a person: the person row and every record that copies it,
 * as items for a single transaction. The person write fails if the row changed
 * since `person` was read; a copy fails if it no longer belongs to this person.
 * Every field passed is written, so a copy that drifted is put right.
 *
 * Callers also keep what is derived from a name: a login's `displayName` and the
 * `staffName` on staff assignments.
 */
export function personWrite(input: {
  table: string;
  person: Person;
  change: PersonChange;
  now: string;
  by: string;
  /** The record whose update the caller writes itself, in the same transaction, on condition of `personId`. */
  except?: 'user' | 'staff';
}) {
  const { table, person, change, now, by, except } = input;
  const passed = PERSON_FIELDS.filter((f) => change[f] !== undefined);
  if (!passed.length) return [];
  const at = { now, by };
  const staffExtra: Array<[string, unknown]> = [];
  if (change.emails !== undefined) {
    const work = change.emails?.find((e) => e.type === 'work')?.address.trim().toLowerCase();
    if (person.staffId && !work) throw new Error('A person with a staff record needs a work email');
    if (work) staffExtra.push(['email', work], ['gsi2pk', StaffKeyBuilder.emailLookup(work)]);
  }
  const copy = (entityKey: string, copies: Partial<Record<PersonField, string>>, extra: Array<[string, unknown]> = []) => {
    const set = [...passed.flatMap((f): Array<[string, unknown]> => (copies[f] ? [[copies[f]!, change[f]]] : [])), ...extra];
    return set.length
      ? [update(table, person.tenantId, entityKey, set, at, { expression: '#expect = :expect', name: 'personId', value: person.personId })]
      : [];
  };
  return [
    update(table, person.tenantId, EntityKeyBuilder.person(person.personId), passed.map((f): [string, unknown] => [f, change[f]]), at, {
      expression: '#expect = :expect', name: 'version', value: person.version,
    }),
    ...(person.userId && except !== 'user' ? copy(EntityKeyBuilder.user(person.userId), USER_COPIES) : []),
    ...(person.staffId && except !== 'staff' ? copy(StaffKeyBuilder.staff(person.staffId), STAFF_COPIES, staffExtra) : []),
  ];
}
