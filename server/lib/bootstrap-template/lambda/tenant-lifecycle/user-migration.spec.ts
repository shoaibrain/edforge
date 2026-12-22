import { migrateUser, migratedAttributes, type UserMigrationEvent } from './user-migration';

const TENANT = 'tenant-a';
type Cmd = { constructor: { name: string }; input: Record<string, any> };

function cognitoWith(opts: { tag?: string; user?: Record<string, string> | null; enabled?: boolean; auth?: 'ok' | 'wrong'; challenge?: string }) {
  const calls: Cmd[] = [];
  return {
    calls,
    send: async (c: unknown) => {
      const cmd = c as Cmd;
      calls.push(cmd);
      switch (cmd.constructor.name) {
        case 'DescribeUserPoolCommand':
          return { UserPool: { UserPoolTags: opts.tag === undefined ? { 'edforge:tenantId': TENANT } : opts.tag ? { 'edforge:tenantId': opts.tag } : {} } };
        case 'AdminGetUserCommand':
          if (opts.user === null) throw Object.assign(new Error('x'), { name: 'UserNotFoundException' });
          return {
            Enabled: opts.enabled ?? true,
            UserAttributes: Object.entries(opts.user ?? { sub: 'old-sub', email: 'a@example.test', 'custom:tenantId': TENANT, 'custom:userRole': 'TenantUser' }).map(([Name, Value]) => ({ Name, Value })),
          };
        case 'InitiateAuthCommand':
          if (opts.auth === 'wrong') throw Object.assign(new Error('x'), { name: 'NotAuthorizedException' });
          return opts.challenge ? { ChallengeName: opts.challenge } : { AuthenticationResult: { IdToken: 't' } };
        default:
          return {};
      }
    },
  };
}

let poolSeq = 0;
function event(triggerSource: string, password?: string): UserMigrationEvent {
  return { triggerSource, userPoolId: `own-pool-${++poolSeq}`, userName: 'a@example.test', request: { password }, response: {} };
}
const deps = (cognito: ReturnType<typeof cognitoWith>) => ({ cognito, sharedUserPoolId: 'shared-pool', sharedAppClientId: 'shared-client' });

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

describe('#1785 user-migration trigger', () => {
  it('moves a user of the pool\'s tenant on sign-in with the right password, keeping their stable id', async () => {
    const c = cognitoWith({});
    const out = await migrateUser(event('UserMigration_Authentication', 'pw'), deps(c));
    expect(out.response).toEqual({
      userAttributes: { email: 'a@example.test', 'custom:tenantId': TENANT, 'custom:userRole': 'TenantUser', email_verified: 'true', 'custom:edforgeUserId': 'old-sub' },
      finalUserStatus: 'CONFIRMED',
      messageAction: 'SUPPRESS',
    });
    const auth = c.calls.find((x) => x.constructor.name === 'InitiateAuthCommand')!.input;
    expect(auth).toMatchObject({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: 'shared-client' });
    expect(c.calls.find((x) => x.constructor.name === 'AdminGetUserCommand')!.input.UserPoolId).toBe('shared-pool');
  });

  it('counts a new-password challenge as a correct password', async () => {
    const out = await migrateUser(event('UserMigration_Authentication', 'pw'), deps(cognitoWith({ challenge: 'NEW_PASSWORD_REQUIRED' })));
    expect(out.response.finalUserStatus).toBe('CONFIRMED');
  });

  it.each(['SOFTWARE_TOKEN_MFA', 'SMS_MFA', 'EMAIL_OTP', 'SELECT_MFA_TYPE', 'MFA_SETUP'])(
    'refuses a sign-in that needs a second factor (%s): the user moves through forgot-password instead',
    async (challenge) => {
      await expect(migrateUser(event('UserMigration_Authentication', 'pw'), deps(cognitoWith({ challenge })))).rejects.toThrow('User does not exist.');
      const out = await migrateUser(event('UserMigration_ForgotPassword'), deps(cognitoWith({ challenge })));
      expect(out.response.userAttributes?.email).toBe('a@example.test');
    },
  );

  it('keeps an existing stable id rather than the old sub', () => {
    expect(migratedAttributes({ sub: 's', 'custom:edforgeUserId': 'first-sub' })['custom:edforgeUserId']).toBe('first-sub');
  });

  it('moves a user on forgot-password into reset, without a password check', async () => {
    const c = cognitoWith({});
    const out = await migrateUser(event('UserMigration_ForgotPassword'), deps(c));
    expect(out.response.finalUserStatus).toBeUndefined();
    expect(out.response.userAttributes?.['custom:edforgeUserId']).toBe('old-sub');
    expect(c.calls.some((x) => x.constructor.name === 'InitiateAuthCommand')).toBe(false);
  });

  it.each([
    ['a wrong password', { auth: 'wrong' as const }, 'pw'],
    ['no password', {}, undefined],
    ['a user of another tenant', { user: { sub: 's', 'custom:tenantId': 'tenant-b' } }, 'pw'],
    ['an unknown user', { user: null }, 'pw'],
    ['a disabled user', { enabled: false }, 'pw'],
    ['a pool without the tenant tag', { tag: '' }, 'pw'],
  ])('refuses %s with the same not-found answer', async (_case, opts, password) => {
    await expect(migrateUser(event('UserMigration_Authentication', password), deps(cognitoWith(opts)))).rejects.toThrow('User does not exist.');
  });

  it('never migrates into the shared pool itself', async () => {
    const e = { ...event('UserMigration_Authentication', 'pw'), userPoolId: 'shared-pool' };
    await expect(migrateUser(e, deps(cognitoWith({})))).rejects.toThrow('User does not exist.');
  });
});
