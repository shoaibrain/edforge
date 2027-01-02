import { EntityKeyBuilder } from '../entities/base.entity';
import { StaffKeyBuilder } from '../entities/staff.entity';

/**
 * The one way to join a login or a staff record to a person, as items for a
 * single transaction (`person-link.guard.spec.ts` fails on any other writer).
 *
 * The person row is created if it is not there. The write fails if the person
 * already has a different login or staff record, or if the record is missing or
 * already belongs to another person.
 */
export function personLink(input: {
  table: string;
  tenantId: string;
  personId: string;
  userId?: string;
  staffId?: string;
  now: string;
  by: string;
}) {
  const { table, tenantId, personId, userId, staffId, now, by } = input;
  const records = [
    ...(userId ? [{ slot: 'userId', id: userId, entityKey: EntityKeyBuilder.user(userId) }] : []),
    ...(staffId ? [{ slot: 'staffId', id: staffId, entityKey: StaffKeyBuilder.staff(staffId) }] : []),
  ];
  if (!records.length) throw new Error('A person link needs a login or a staff record');

  return [
    {
      Update: {
        TableName: table,
        Key: { tenantId, entityKey: EntityKeyBuilder.person(personId) },
        UpdateExpression:
          'SET entityType = :type, personId = :personId, sourceSystem = :source, '
          + records.map((r) => `${r.slot} = :${r.slot}`).join(', ')
          + ', createdAt = if_not_exists(createdAt, :now), createdBy = if_not_exists(createdBy, :by), '
          + 'updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :one',
        ConditionExpression: records.map((r) => `(attribute_not_exists(${r.slot}) OR ${r.slot} = :${r.slot})`).join(' AND '),
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: {
          ':type': 'PERSON',
          ':personId': personId,
          ':source': 'edforge',
          ...Object.fromEntries(records.map((r) => [`:${r.slot}`, r.id])),
          ':now': now,
          ':by': by,
          ':zero': 0,
          ':one': 1,
        },
      },
    },
    ...records.map((r) => ({
      Update: {
        TableName: table,
        Key: { tenantId, entityKey: r.entityKey },
        UpdateExpression: 'SET personId = :personId, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :one',
        ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(personId) OR personId = :personId)',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':personId': personId, ':now': now, ':by': by, ':zero': 0, ':one': 1 },
      },
    })),
  ];
}
