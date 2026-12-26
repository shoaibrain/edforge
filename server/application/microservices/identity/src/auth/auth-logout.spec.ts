import { NotFoundException } from '@nestjs/common';
import { AuthService } from './auth.service';

const context = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  email: 'person@example.test',
  globalRole: 'TenantUser',
  jwtToken: 'token',
} as any;

/** Rejects what DynamoDB rejects: a placeholder with no value, or a condition the row fails. */
function sessionTable(row: { userId: string; status: string } | undefined) {
  return {
    getSystemClient: () => ({}),
    updateItem: jest.fn(async (_client, _tenant, _key, update: string, values: Record<string, unknown>, condition?: string) => {
      const used = `${update} ${condition ?? ''}`.match(/:\w+/g) ?? [];
      if (used.some((name) => !(name in values))) {
        throw Object.assign(new Error('An expression attribute value used in expression is not defined'), { name: 'ValidationException' });
      }
      if (condition && row?.userId !== values[':userId']) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
      row!.status = values[':status'] as string;
    }),
  };
}

const analytics = { emitSessionRevoked: jest.fn(), emitLogout: jest.fn() };
const signOut = (table: ReturnType<typeof sessionTable>) =>
  new AuthService(table as any, analytics as any).logout({ sessionId: 's-1' } as any, context);

describe('signing out one session', () => {
  it('revokes the caller\'s session', async () => {
    const row = { userId: 'user-1', status: 'active' };
    await signOut(sessionTable(row));
    expect(row.status).toBe('revoked');
  });

  it('leaves another user\'s session alone', async () => {
    const row = { userId: 'user-2', status: 'active' };
    await expect(signOut(sessionTable(row))).rejects.toThrow(NotFoundException);
    expect(row.status).toBe('active');
  });

  it('answers not found for a session that does not exist', async () => {
    await expect(signOut(sessionTable(undefined))).rejects.toThrow(NotFoundException);
  });
});
