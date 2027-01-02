import { EntityKeyBuilder } from '../entities/base.entity';
import type { Person } from '../entities/person.entity';
import { StaffKeyBuilder } from '../entities/staff.entity';

export const PERSON_FIELDS = ['firstName', 'middleName', 'lastName', 'birthDate', 'phone', 'photoKey', 'photoVersion'] as const;

export type PersonField = (typeof PERSON_FIELDS)[number];
export type PersonChange = Partial<Pick<Person, PersonField>>;

/** Which attribute of each record copies each person field. */
const USER_COPIES: Partial<Record<PersonField, string>> = {
  firstName: 'firstName', lastName: 'lastName', phone: 'phone', photoKey: 'photoKey', photoVersion: 'photoVersion',
};
const STAFF_COPIES: Partial<Record<PersonField, string>> = {
  firstName: 'firstName', middleName: 'middleName', lastName: 'lastSurname', birthDate: 'birthDate',
  phone: 'phone', photoKey: 'photoKey', photoVersion: 'photoVersion',
};

function update(
  table: string,
  tenantId: string,
  entityKey: string,
  set: Array<[string, unknown]>,
  at: { now: string; by: string },
  condition: { expression: string; name: string; value: unknown },
) {
  const all: Array<[string, unknown]> = [...set, ['updatedAt', at.now], ['updatedBy', at.by]];
  return {
    Update: {
      TableName: table,
      Key: { tenantId, entityKey },
      UpdateExpression: `SET ${all.map((_, i) => `#f${i} = :v${i}`).join(', ')}, #version = if_not_exists(#version, :zero) + :one`,
      ConditionExpression: condition.expression,
      ExpressionAttributeNames: {
        ...Object.fromEntries(all.map(([field], i) => [`#f${i}`, field])),
        '#version': 'version',
        '#expect': condition.name,
      },
      ExpressionAttributeValues: {
        ...Object.fromEntries(all.map(([, value], i) => [`:v${i}`, value])),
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
 * Fields left undefined are not touched.
 */
export function personWrite(input: {
  table: string;
  person: Person;
  change: PersonChange;
  now: string;
  by: string;
}) {
  const { table, person, change, now, by } = input;
  const changed = PERSON_FIELDS.filter((f) => change[f] !== undefined && change[f] !== person[f]);
  if (!changed.length) return [];
  const at = { now, by };
  const copy = (entityKey: string, copies: Partial<Record<PersonField, string>>) => {
    const set = changed.flatMap((f): Array<[string, unknown]> => (copies[f] ? [[copies[f]!, change[f]]] : []));
    return set.length
      ? [update(table, person.tenantId, entityKey, set, at, { expression: '#expect = :expect', name: 'personId', value: person.personId })]
      : [];
  };
  return [
    update(table, person.tenantId, EntityKeyBuilder.person(person.personId), changed.map((f): [string, unknown] => [f, change[f]]), at, {
      expression: '#expect = :expect', name: 'version', value: person.version,
    }),
    ...(person.userId ? copy(EntityKeyBuilder.user(person.userId), USER_COPIES) : []),
    ...(person.staffId ? copy(StaffKeyBuilder.staff(person.staffId), STAFF_COPIES) : []),
  ];
}
