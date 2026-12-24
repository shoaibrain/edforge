/** #2398 — invitations on a test tenant go to the test sink; everywhere else Cognito's RESEND is unchanged. */
import { AdminCreateUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import { testSinkActive } from '@app/common-utils';
import { deliverInvite } from './invite-delivery';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), testSinkActive: jest.fn() }));

const T = 'tenant-a';
function deps(tag: string | undefined) {
  return {
    ddb: { getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === 'METADATA' ? { tenantTag: tag } : null)), putItem: jest.fn(async () => undefined) },
    cognito: { send: jest.fn(async () => ({})) },
    userPoolId: 'pool',
  };
}
const realGate = async (_f: string, _t: string, readTag: () => Promise<string | undefined>) => (await readTag())?.startsWith('internal-') === true;

describe('deliverInvite (#2398)', () => {
  beforeEach(() => (testSinkActive as jest.Mock).mockReset());

  it('sends Cognito RESEND when the sink is off, with the temporary password when given', async () => {
    (testSinkActive as jest.Mock).mockResolvedValue(false);
    const d = deps('production');
    expect(await deliverInvite(d as never, {} as never, T, { username: 'a@example.com', template: 'invite', temporaryPassword: 'Tmp-1' })).toBe('sent');
    expect(d.cognito.send).toHaveBeenCalledTimes(1);
    expect(AdminCreateUserCommand).toHaveBeenLastCalledWith({ UserPoolId: 'pool', Username: 'a@example.com', MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'], TemporaryPassword: 'Tmp-1' });
    expect(d.ddb.putItem).not.toHaveBeenCalled();
  });

  it('on a test tenant with acadTestSinkEmail on, records the invite and Cognito sends nothing', async () => {
    (testSinkActive as jest.Mock).mockImplementation(realGate);
    const d = deps('internal-dev');
    expect(await deliverInvite(d as never, {} as never, T, { username: 'b@example.com', template: 'invite-resend', ref: 'u1', temporaryPassword: 'never-stored' })).toBe('sunk');
    expect(testSinkActive).toHaveBeenCalledWith('acadTestSinkEmail', T, expect.any(Function));
    expect(d.cognito.send).not.toHaveBeenCalled();
    const row = (d.ddb.putItem.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(row).toMatchObject({ tenantId: T, entityType: 'TEST_SINK', channel: 'email', to: 'b@example.com', template: 'invite-resend', ref: 'u1' });
    expect(JSON.stringify(row)).not.toContain('never-stored');
  });

  it('a tag read that fails sends nothing and records nothing', async () => {
    (testSinkActive as jest.Mock).mockRejectedValue(new Error('denied'));
    const d = deps('internal-dev');
    await expect(deliverInvite(d as never, {} as never, T, { username: 'c@example.com', template: 'login-reissue' })).rejects.toThrow('denied');
    expect(d.cognito.send).not.toHaveBeenCalled();
    expect(d.ddb.putItem).not.toHaveBeenCalled();
  });

  it('with the real gate and the flag on, a tag read that throws sends nothing and records nothing', async () => {
    const actual = jest.requireActual('@app/common-utils') as typeof import('@app/common-utils');
    (testSinkActive as jest.Mock).mockImplementation(actual.testSinkActive);
    const saved = process.env.CORE_FLAGS_JSON;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [`acadTestSinkEmail@tenant:${T}`]: 'on' } });
    try {
      const d = deps('internal-dev');
      d.ddb.getItem.mockRejectedValue(new Error('metadata unreadable'));
      await expect(deliverInvite(d as never, {} as never, T, { username: 'd@example.com', template: 'invite' })).rejects.toThrow('metadata unreadable');
      expect(d.ddb.getItem).toHaveBeenCalled();
      expect(d.cognito.send).not.toHaveBeenCalled();
      expect(d.ddb.putItem).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
    }
  });
});
