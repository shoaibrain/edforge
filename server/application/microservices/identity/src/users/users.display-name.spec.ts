import { UsersService } from './users.service';

const service = (rows: Record<string, unknown>) => {
  const subject = Object.create(UsersService.prototype) as UsersService;
  Object.assign(subject, {
    dynamoDBClient: { getClient: async () => ({}), getItem: async (_c: unknown, _t: string, key: string) => rows[key] ?? null },
  });
  return subject;
};
const context = { tenantId: 't', jwtToken: '' } as never;

describe('getUserDisplayName', () => {
  it('names a replaced or retired login after the login that took its place', async () => {
    const rows = { 'USER_ALIAS#old': { userId: 'kept' }, 'USER#kept': { firstName: 'Asha', lastName: 'Admin' } };
    await expect(service(rows).getUserDisplayName('old', context)).resolves.toBe('Asha Admin');
  });

  it('has no name for an id with neither a login nor an alias', async () => {
    await expect(service({}).getUserDisplayName('gone', context)).resolves.toBeNull();
  });
});
