import {
  createClientInput,
  createPoolInput,
  ensureTenantPool,
  poolPerTenant,
  removeTenantPool,
  tenantPoolOf,
  tenantPoolParameterName,
  TENANT_POOL_TAG,
  type Sender,
} from './tenant-pool';

type Cmd = { constructor: { name: string }; input: Record<string, any> };
const nameOf = (c: unknown) => (c as Cmd).constructor.name;

const TEMPLATE = { userPoolId: 'shared-pool', appClientId: 'shared-client' };
const TENANT = 'tenant-a';

function notFound(name: string) {
  return Object.assign(new Error(name), { name });
}

function fakes(opts: { parameter?: Record<string, unknown>; existingPool?: boolean; existingClient?: boolean; protection?: 'ACTIVE' | 'INACTIVE'; tag?: string } = {}) {
  const cognitoCalls: Cmd[] = [];
  const ssmCalls: Cmd[] = [];
  const cognito: Sender = {
    send: async (c) => {
      const cmd = c as Cmd;
      cognitoCalls.push(cmd);
      switch (nameOf(cmd)) {
        case 'ListUserPoolsCommand':
          return { UserPools: [{ Id: 'other', Name: 'edforge-tenant-tenant-b' }, ...(opts.existingPool ? [{ Id: 'own-pool', Name: `edforge-tenant-${TENANT}` }] : [])] };
        case 'DescribeUserPoolCommand':
          if (cmd.input.UserPoolId === TEMPLATE.userPoolId) {
            return {
              UserPool: {
                Id: TEMPLATE.userPoolId,
                Name: 'shared',
                Policies: { PasswordPolicy: { MinimumLength: 8 } },
                MfaConfiguration: 'OPTIONAL',
                AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
                DeletionProtection: 'ACTIVE',
                SchemaAttributes: [
                  { Name: 'sub', Required: true, Mutable: false },
                  { Name: 'email', Required: true, Mutable: true },
                  { Name: 'phone_number', Required: false },
                  { Name: 'custom:tenantId', AttributeDataType: 'String', Mutable: true },
                  { Name: 'custom:edforgeUserId', AttributeDataType: 'String', Mutable: true },
                ],
                UserPoolTags: { app: 'edforge' },
              },
            };
          }
          return { UserPool: { Id: cmd.input.UserPoolId, DeletionProtection: opts.protection ?? 'INACTIVE', UserPoolTags: { [TENANT_POOL_TAG]: opts.tag ?? TENANT } } };
        case 'CreateUserPoolCommand':
          return { UserPool: { Id: 'own-pool' } };
        case 'GetUserPoolMfaConfigCommand':
          return { MfaConfiguration: 'OPTIONAL', SoftwareTokenMfaConfiguration: { Enabled: true } };
        case 'ListUserPoolClientsCommand':
          return { UserPoolClients: opts.existingClient ? [{ ClientId: 'own-client', ClientName: 'edforge-tenant-app' }] : [] };
        case 'DescribeUserPoolClientCommand':
          return { UserPoolClient: { ClientId: 'shared-client', ClientSecret: 'never-copied', ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH'], CallbackURLs: ['https://app.example.com'] } };
        case 'CreateUserPoolClientCommand':
          return { UserPoolClient: { ClientId: 'own-client' } };
        default:
          return {};
      }
    },
  };
  const ssm: Sender = {
    send: async (c) => {
      const cmd = c as Cmd;
      ssmCalls.push(cmd);
      if (nameOf(cmd) === 'GetParameterCommand') {
        if (!opts.parameter) throw notFound('ParameterNotFound');
        return { Parameter: { Value: JSON.stringify(opts.parameter) } };
      }
      return {};
    },
  };
  return { cognito, ssm, cognitoCalls, ssmCalls, names: () => cognitoCalls.map(nameOf) };
}

describe('#1785 tenant pool', () => {
  it('is off unless POOL_PER_TENANT is true', () => {
    expect(poolPerTenant(undefined)).toBe(false);
    expect(poolPerTenant('false')).toBe(false);
    expect(poolPerTenant(' TRUE ')).toBe(true);
  });

  it('copies the shared pool with MFA off at create, custom and required attributes only, and the tenant tag', () => {
    const input = createPoolInput(
      {
        MfaConfiguration: 'OPTIONAL',
        DeletionProtection: 'ACTIVE',
        SchemaAttributes: [{ Name: 'sub', Required: true }, { Name: 'email', Required: true }, { Name: 'phone_number' }, { Name: 'custom:tenantId' }],
        UserPoolTags: { app: 'edforge', TenantId: 'shared', TenantName: 'shared', 'aws:cloudformation:stack-name': 'x' },
      },
      TENANT,
    );
    expect(input.PoolName).toBe('edforge-tenant-tenant-a');
    expect(input.MfaConfiguration).toBe('OFF');
    expect(input.DeletionProtection).toBe('ACTIVE');
    expect(input.Schema?.map((a) => a.Name)).toEqual(['email', 'tenantId']);
    expect(input.UserPoolTags).toEqual({ app: 'edforge', [TENANT_POOL_TAG]: TENANT });
  });

  it('never asks for a client secret', () => {
    const input = createClientInput({ ClientSecret: 'x', ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH'] }, 'own-pool');
    expect(input.GenerateSecret).toBe(false);
    expect(input).not.toHaveProperty('ClientSecret');
    expect(input.ExplicitAuthFlows).toEqual(['ALLOW_USER_SRP_AUTH']);
  });

  it('creates the pool, copies MFA, creates the client and publishes it with its tenant', async () => {
    const f = fakes();
    const pool = await ensureTenantPool(f.cognito, f.ssm, TENANT, TEMPLATE);
    expect(pool).toEqual({ userPoolId: 'own-pool', appClientId: 'own-client', created: true });
    expect(f.names()).toEqual([
      'ListUserPoolsCommand',
      'DescribeUserPoolCommand',
      'CreateUserPoolCommand',
      'GetUserPoolMfaConfigCommand',
      'SetUserPoolMfaConfigCommand',
      'ListUserPoolClientsCommand',
      'DescribeUserPoolClientCommand',
      'CreateUserPoolClientCommand',
    ]);
    const created = f.cognitoCalls.find((c) => nameOf(c) === 'CreateUserPoolCommand')!.input;
    expect(created.Schema.map((a: { Name: string }) => a.Name)).toEqual(['email', 'tenantId', 'edforgeUserId']);
    const mfa = f.cognitoCalls.find((c) => nameOf(c) === 'SetUserPoolMfaConfigCommand')!.input;
    expect(mfa).toMatchObject({ UserPoolId: 'own-pool', MfaConfiguration: 'OPTIONAL', SoftwareTokenMfaConfiguration: { Enabled: true } });
    const put = f.ssmCalls.find((c) => nameOf(c) === 'PutParameterCommand')!.input;
    expect(put.Name).toBe('/edforge/tenant-idp/pool-tenant-a');
    expect(JSON.parse(put.Value)).toEqual({ userPoolId: 'own-pool', appClientId: 'own-client', tenantId: TENANT });
  });

  it('converges on a retry that stopped before the parameter was written', async () => {
    const f = fakes({ existingPool: true, existingClient: true });
    const pool = await ensureTenantPool(f.cognito, f.ssm, TENANT, TEMPLATE);
    expect(pool).toEqual({ userPoolId: 'own-pool', appClientId: 'own-client', created: false });
    expect(f.names()).not.toContain('CreateUserPoolCommand');
    expect(f.names()).not.toContain('CreateUserPoolClientCommand');
    expect(f.ssmCalls.map(nameOf)).toContain('PutParameterCommand');
  });

  it('returns a published pool without touching Cognito', async () => {
    const f = fakes({ parameter: { userPoolId: 'own-pool', appClientId: 'own-client', tenantId: TENANT } });
    expect(await ensureTenantPool(f.cognito, f.ssm, TENANT, TEMPLATE)).toEqual({ userPoolId: 'own-pool', appClientId: 'own-client', created: false });
    expect(f.cognitoCalls).toHaveLength(0);
  });

  it('refuses a parameter that names another tenant', async () => {
    const f = fakes({ parameter: { userPoolId: 'own-pool', appClientId: 'own-client', tenantId: 'tenant-b' } });
    await expect(ensureTenantPool(f.cognito, f.ssm, TENANT, TEMPLATE)).rejects.toThrow('names another tenant');
    expect(await tenantPoolOf(f.ssm, TENANT)).toBeUndefined();
  });

  it('removes the parameter before deleting the pool', async () => {
    const f = fakes();
    expect(await removeTenantPool(f.cognito, f.ssm, TENANT, { userPoolId: 'own-pool', appClientId: 'own-client' })).toBe('deleted');
    expect(f.ssmCalls.map(nameOf)).toEqual(['DeleteParameterCommand']);
    expect(f.names()).toEqual(['DescribeUserPoolCommand', 'DeleteUserPoolCommand']);
    expect(tenantPoolParameterName(TENANT)).toBe(f.ssmCalls[0].input.Name);
  });

  it('keeps a protected pool and never deletes a pool tagged for another tenant', async () => {
    const protectedPool = fakes({ protection: 'ACTIVE' });
    expect(await removeTenantPool(protectedPool.cognito, protectedPool.ssm, TENANT, { userPoolId: 'own-pool', appClientId: 'c' })).toBe('protected');
    expect(protectedPool.names()).not.toContain('DeleteUserPoolCommand');

    const foreign = fakes({ tag: 'tenant-b' });
    await expect(removeTenantPool(foreign.cognito, foreign.ssm, TENANT, { userPoolId: 'own-pool', appClientId: 'c' })).rejects.toThrow('not tagged');
    expect(foreign.names()).not.toContain('DeleteUserPoolCommand');
  });
});
