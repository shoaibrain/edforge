/**
 * CORE-4.B05 (DATA-03): deactivating a role the user never had must not write
 * a phantom role row; it answers 404.
 */
import { NotFoundException } from '@nestjs/common';
import { RolesService } from './roles.service';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

/** UpdateItem as DynamoDB runs it: it creates a missing item unless the condition refuses. */
function table(rows: Map<string, Record<string, unknown>>) {
  return {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, tenantId: string, key: string) => rows.get(`${tenantId}|${key}`) ?? null),
    updateItem: jest.fn(async (_c: unknown, tenantId: string, key: string, _e: string, values: Record<string, unknown>, condition?: string) => {
      const id = `${tenantId}|${key}`;
      if (condition === 'attribute_exists(entityKey)' && !rows.has(id)) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
      const row = { ...(rows.get(id) ?? { tenantId, entityKey: key }), isActive: values[':isActive'], deactivationReason: values[':reason'] };
      rows.set(id, row);
      return row;
    }),
  };
}

describe('deactivateRole (CORE-4.B05)', () => {
  it('a role the user never had is 404, and no row is written', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const ddb = table(rows);
    await expect(new RolesService(ddb as never, {} as never).deactivateRole('nobody', S, { reason: 'x' }, admin)).rejects.toBeInstanceOf(NotFoundException);
    expect(rows.size).toBe(0);
  });

  it('an existing role is deactivated, conditioned on the row existing', async () => {
    const key = `USER#u1#ROLE#${S}`;
    const rows = new Map<string, Record<string, unknown>>([[`${T}|${key}`, { tenantId: T, entityKey: key, role: 'Teacher', isActive: true }]]);
    const ddb = table(rows);
    await new RolesService(ddb as never, {} as never).deactivateRole('u1', S, { reason: 'left' }, admin);
    expect(rows.get(`${T}|${key}`)).toMatchObject({ isActive: false, deactivationReason: 'left' });
    expect(ddb.updateItem.mock.calls[0][5]).toBe('(attribute_exists(entityKey)) AND attribute_not_exists(#version)');
  });

  it('any other failure is not turned into a 404', async () => {
    const ddb = table(new Map());
    ddb.updateItem.mockRejectedValueOnce(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
    await expect(new RolesService(ddb as never, {} as never).deactivateRole('u1', S, { reason: 'x' }, admin)).rejects.toThrow('Rate exceeded');
  });
});
