/**
 * CORE-8.B01 (DATA-10) — `GET /auth/me` self-heals a missing USER row from
 * Cognito. A user Cognito has disabled gets an `inactive` row, never an
 * `active` one; an enabled user gets `active` as before.
 */
import { Logger, UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'sub-1', email: 'asha@example.test', username: 'asha@example.test', globalRole: 'TenantUser', jwtToken: 'a.b.c' } as never;

function build(enabled: boolean) {
  const puts: Array<Record<string, unknown>> = [];
  const ddb = {
    getSystemClient: () => ({}),
    getItem: jest.fn().mockResolvedValue(null),
    putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => { puts.push(item); }),
    query: jest.fn().mockResolvedValue({ items: [] }),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const svc = new AuthService(ddb as never, {} as never);
  Object.assign(svc, {
    cognitoClient: {
      send: jest.fn().mockResolvedValue({
        Username: 'asha@example.test', Enabled: enabled, UserStatus: 'CONFIRMED',
        UserAttributes: [{ Name: 'sub', Value: 'sub-1' }, { Name: 'email', Value: 'asha@example.test' }, { Name: 'given_name', Value: 'Asha' }, { Name: 'family_name', Value: 'Rai' }],
      }),
    },
  });
  return { svc, puts, ddb };
}

describe('JIT self-heal respects Cognito Enabled (CORE-8.B01)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a disabled Cognito user gets an inactive USER row', async () => {
    const { svc, puts } = build(false);
    await svc.getCurrentUser(ctx);
    expect(puts.find((p) => p.entityType === 'USER')).toMatchObject({ userId: 'sub-1', status: 'inactive' });
  });

  it('an enabled Cognito user gets an active USER row', async () => {
    const { svc, puts } = build(true);
    await svc.getCurrentUser(ctx);
    expect(puts.find((p) => p.entityType === 'USER')).toMatchObject({ userId: 'sub-1', status: 'active' });
  });

  it('a token of a login moved to a new email (USER_ALIAS of its sub) grows no second USER row for the person', async () => {
    const { svc, puts, ddb } = build(true);
    ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key === 'USER_ALIAS#sub-1' ? { entityType: 'USER_ALIAS', userId: 'sub-new' } : null));
    await expect(svc.getCurrentUser(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(puts.filter((p) => p.entityType === 'USER')).toEqual([]);
  });

  it('another USER row with the same email (unrelated, or soft-deleted) does not stop the self-heal', async () => {
    const { svc, puts, ddb } = build(true);
    ddb.queryGSI.mockResolvedValue({ items: [{ userId: 'sub-old', email: 'asha@example.test', status: 'inactive', isActive: false }] });
    await svc.getCurrentUser(ctx);
    expect(puts.find((p) => p.entityType === 'USER')).toMatchObject({ userId: 'sub-1', status: 'active' });
  });
});
