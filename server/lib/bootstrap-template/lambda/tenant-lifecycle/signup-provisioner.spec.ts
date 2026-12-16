import { buildCreateTenantBody, provisionVerifiedSignup, type SignupDeps, type SignupRow } from './signup-provisioner';
import { lifecycleFailureDetail, provisionSuccessDetail } from './sbt-lifecycle';

const verified: SignupRow = {
  status: 'approved',
  verifiedAt: '2026-12-16T10:00:00Z',
  approvedAt: '2026-12-16T10:00:01Z',
  schoolName: 'Test School',
  contactEmail: 'Admin@Example.Test',
  country: 'npl',
  archetype: 'PABSON',
};

function deps(row: SignupRow | undefined, existing?: string): SignupDeps & { calls: Record<string, jest.Mock> } {
  const calls = {
    getSignup: jest.fn().mockResolvedValue(row),
    findTenantForSignup: jest.fn().mockResolvedValue(existing),
    createTenant: jest.fn().mockResolvedValue({ status: 'created' }),
    emitRefusal: jest.fn().mockResolvedValue(undefined),
    alertOperator: jest.fn().mockResolvedValue(undefined),
  };
  return { ...calls, calls };
}

describe('signup provisioner', () => {
  it('creates the tenant from the row, not from the event', async () => {
    const d = deps(verified);
    expect(await provisionVerifiedSignup(d, { signupId: 's1', schoolName: 'Forged', email: 'x@y.test' } as never)).toBe('created');
    expect(d.calls.createTenant).toHaveBeenCalledWith({
      signupId: 's1',
      tenantName: 'Test School',
      tier: 'BASIC',
      email: 'admin@example.test',
      country: 'NPL',
      archetype: 'PABSON',
      tenantTag: 'production',
      useFederation: 'false',
    });
  });

  it.each([
    ['no row', undefined],
    ['failed', { ...verified, status: 'failed' }],
    ['rejected', { ...verified, status: 'rejected' }],
    ['expired', { ...verified, status: 'expired' }],
    ['approved without verifiedAt', { ...verified, verifiedAt: undefined }],
    ['approved without approvedAt', { ...verified, approvedAt: undefined }],
  ])('creates nothing and reports a refusal when the sign-up is %s', async (_n, row) => {
    const d = deps(row as SignupRow | undefined);
    expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('refused');
    expect(d.calls.createTenant).not.toHaveBeenCalled();
    expect(d.calls.emitRefusal).toHaveBeenCalledWith({ signupId: 's1', reason: expect.any(String) });
  });

  it.each(['pending_verify', 'pending_approval'])('retries instead of refusing when the row still says %s (a late read)', async (status) => {
    const d = deps({ ...verified, status, verifiedAt: undefined });
    await expect(provisionVerifiedSignup(d, { signupId: 's1' })).rejects.toThrow(/retrying/);
    expect(d.calls.createTenant).not.toHaveBeenCalled();
    expect(d.calls.emitRefusal).not.toHaveBeenCalled();
  });

  it('treats a re-delivered event for an already provisioned sign-up as done, without creating anything', async () => {
    const d = deps({ ...verified, status: 'provisioned' });
    expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('exists');
    expect(d.calls.createTenant).not.toHaveBeenCalled();
    expect(d.calls.emitRefusal).not.toHaveBeenCalled();
  });

  it('refuses a verified sign-up with no contact email, school name or country', async () => {
    for (const patch of [{ contactEmail: '' }, { schoolName: ' ' }, { country: undefined }]) {
      const d = deps({ ...verified, ...patch });
      expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('refused');
      expect(d.calls.createTenant).not.toHaveBeenCalled();
    }
  });

  it('is idempotent: a tenant already carrying this sign-up id is done, and nothing is registered again', async () => {
    const d = deps(verified, 'tenant-1');
    expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('exists');
    expect(d.calls.findTenantForSignup).toHaveBeenCalledWith('s1');
    expect(d.calls.createTenant).not.toHaveBeenCalled();
    expect(d.calls.emitRefusal).not.toHaveBeenCalled();
  });

  it('a tenant found for the sign-up wins even when the row has already dropped its contact e-mail', async () => {
    const d = deps({ ...verified, contactEmail: undefined }, 'tenant-1');
    expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('exists');
    expect(d.calls.emitRefusal).not.toHaveBeenCalled();
  });

  it('looks for an existing tenant before it registers one', async () => {
    const d = deps(verified);
    await provisionVerifiedSignup(d, { signupId: 's1' });
    expect(d.calls.findTenantForSignup.mock.invocationCallOrder[0]).toBeLessThan(d.calls.createTenant.mock.invocationCallOrder[0]);
  });

  it('retries when the lookup fails, and registers nothing', async () => {
    const d = deps(verified);
    d.calls.findTenantForSignup.mockRejectedValue(new Error('GET /tenants answered 503'));
    await expect(provisionVerifiedSignup(d, { signupId: 's1' })).rejects.toThrow('503');
    expect(d.calls.createTenant).not.toHaveBeenCalled();
    expect(d.calls.emitRefusal).not.toHaveBeenCalled();
  });

  it('rethrows transient errors so EventBridge retries, without emitting a refusal', async () => {
    const d = deps(verified);
    d.calls.createTenant.mockRejectedValue(new Error('503 from control plane'));
    await expect(provisionVerifiedSignup(d, { signupId: 's1' })).rejects.toThrow('503');
    expect(d.calls.emitRefusal).not.toHaveBeenCalled();
  });

  it('rejects an event with no sign-up id', async () => {
    await expect(provisionVerifiedSignup(deps(verified), {})).rejects.toThrow(/signupId/);
  });

  it('always forces BASIC and an unknown archetype becomes GENERIC', () => {
    expect(buildCreateTenantBody('s1', { ...verified, archetype: 'NAIS_US' })).toMatchObject({ tier: 'BASIC', archetype: 'GENERIC' });
  });
});

describe('lifecycle events carry the sign-up id', () => {
  it('success detail has signupId next to tenantId', () => {
    const d = provisionSuccessDetail({
      signupId: 's1', tenantRegistrationId: 'r1', tenantId: 't1', tenantName: 'N', email: 'a@b.test', tier: 'BASIC', country: 'NPL',
      archetype: 'GENERIC', tenantTag: 'production', alertTopicArn: 'arn', tenantConfig: { userPoolId: 'p', appClientId: 'c', apiGatewayUrl: 'u' },
    });
    expect(d).toMatchObject({ tenantId: 't1', signupId: 's1' });
  });

  it('failure detail carries tenantId and signupId, and stays unchanged without them', () => {
    expect(lifecycleFailureDetail('r1', 'Failed', 'why', { tenantId: 't1', signupId: 's1' })).toEqual({
      tenantRegistrationId: 'r1', tenantId: 't1', signupId: 's1', jobOutput: { tenantStatus: 'Failed', reason: 'why' },
    });
    expect(lifecycleFailureDetail('r1', 'Failed', 'why')).toEqual({ tenantRegistrationId: 'r1', jobOutput: { tenantStatus: 'Failed', reason: 'why' } });
  });
});
