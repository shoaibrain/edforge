import { CLAIM_LEASE_MS, buildCreateTenantBody, isTestSignupEmail, provisionVerifiedSignup, type SignupDeps, type SignupRow } from './signup-provisioner';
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
    claimProvision: jest.fn().mockResolvedValue(true),
    releaseProvision: jest.fn().mockResolvedValue(undefined),
    newClaim: jest.fn().mockReturnValue('c1'),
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

  it('refuses a verified sign-up with no contact email or school name', async () => {
    for (const patch of [{ contactEmail: '' }, { schoolName: ' ' }]) {
      const d = deps({ ...verified, ...patch });
      expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('refused');
      expect(d.calls.createTenant).not.toHaveBeenCalled();
    }
  });

  it('provisions a sign-up that gave no country, and sends none', async () => {
    const d = deps({ ...verified, country: undefined, archetype: 'GENERIC' });
    expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('created');
    expect(d.calls.createTenant.mock.calls[0][0]).not.toHaveProperty('country');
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

  it('claims the row before it registers, with the lease, and keeps the claim once registered', async () => {
    const d = deps(verified);
    expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('created');
    expect(d.calls.claimProvision).toHaveBeenCalledWith('s1', 'c1', expect.any(Number), CLAIM_LEASE_MS);
    expect(d.calls.claimProvision.mock.invocationCallOrder[0]).toBeLessThan(d.calls.createTenant.mock.invocationCallOrder[0]);
    expect(d.calls.releaseProvision).not.toHaveBeenCalled();
  });

  it('a delivery that loses the claim registers nothing and retries', async () => {
    const d = deps(verified);
    d.calls.claimProvision.mockResolvedValue(false);
    await expect(provisionVerifiedSignup(d, { signupId: 's1' })).rejects.toThrow('another delivery');
    expect(d.calls.createTenant).not.toHaveBeenCalled();
    expect(d.calls.emitRefusal).not.toHaveBeenCalled();
  });

  it('looks again after claiming, so a tenant registered by the previous holder is found', async () => {
    const d = deps(verified);
    d.calls.findTenantForSignup.mockResolvedValueOnce(undefined).mockResolvedValueOnce('t-1');
    expect(await provisionVerifiedSignup(d, { signupId: 's1' })).toBe('exists');
    expect(d.calls.createTenant).not.toHaveBeenCalled();
  });

  it('releases its claim when registering fails, transiently or for good', async () => {
    const d = deps(verified);
    d.calls.createTenant.mockRejectedValueOnce(new Error('POST /tenant-registrations answered 503'));
    await expect(provisionVerifiedSignup(d, { signupId: 's1' })).rejects.toThrow('503');
    expect(d.calls.releaseProvision).toHaveBeenCalledWith('s1', 'c1');
    const p = deps({ ...verified, contactEmail: undefined });
    expect(await provisionVerifiedSignup(p, { signupId: 's1' })).toBe('refused');
    expect(p.calls.releaseProvision).toHaveBeenCalledWith('s1', 'c1');
  });

  it('never claims a row that is not approved', async () => {
    const d = deps({ ...verified, status: 'pending_approval' });
    await expect(provisionVerifiedSignup(d, { signupId: 's1' })).rejects.toThrow();
    expect(d.calls.claimProvision).not.toHaveBeenCalled();
  });

  it('rejects an event with no sign-up id', async () => {
    await expect(provisionVerifiedSignup(deps(verified), {})).rejects.toThrow(/signupId/);
  });

  it('tags production unless the verified e-mail is on the test-address list (#2396)', () => {
    expect(buildCreateTenantBody('s1', verified).tenantTag).toBe('production');
    expect(buildCreateTenantBody('s1', verified, []).tenantTag).toBe('production');
    expect(buildCreateTenantBody('s1', verified, ['admin@example.test']).tenantTag).toBe('internal-dev-rehearsal');
    expect(buildCreateTenantBody('s1', { ...verified, contactEmail: 'admin+run7@example.test' }, [' Admin@Example.Test ']).tenantTag).toBe('internal-dev-rehearsal');
  });

  it('matches only an exact listed address or its +suffix form', () => {
    const listed = ['final-run@example.test'];
    for (const email of ['final-run@example.test', 'final-run+2@example.test']) expect(isTestSignupEmail(email, listed)).toBe(true);
    for (const email of ['other@example.test', 'final-run@sub.example.test', 'final-run@example.tes', 'xfinal-run@example.test', 'final-run', '@example.test']) {
      expect(isTestSignupEmail(email, listed)).toBe(false);
    }
    for (const entry of ['example.test', '@example.test', 'a+b@example.test', 'a@b', '*@example.test']) expect(isTestSignupEmail('a@example.test', [entry])).toBe(false);
    // A malformed entry never matches, even the identical address: a +suffix entry would list one run, a dotless domain is no address.
    for (const entry of ['a+b@example.test', 'a@b', 'a b@example.test']) expect(isTestSignupEmail(entry, [entry])).toBe(false);
  });

  it('passes the deps list through to the registration', async () => {
    const d = deps(verified);
    (d as { testSignupEmails?: string[] }).testSignupEmails = ['admin@example.test'];
    await provisionVerifiedSignup(d, { signupId: 's1' });
    expect(d.calls.createTenant).toHaveBeenCalledWith(expect.objectContaining({ tenantTag: 'internal-dev-rehearsal' }));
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
