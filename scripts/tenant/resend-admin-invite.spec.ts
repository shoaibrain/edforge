import { parseArgs, resendInvite, type Deps, type FoundUser } from './resend-admin-invite';

const args = parseArgs(['--tenant', 't-1', '--email', 'Admin@Example.com', '--by', 'op', '--execute']);

const admin = (over: Partial<FoundUser> = {}, attrs: Record<string, string> = {}): FoundUser => ({
  UserStatus: 'FORCE_CHANGE_PASSWORD',
  Enabled: true,
  UserAttributes: Object.entries({ sub: 'u-1', 'custom:tenantId': 't-1', 'custom:userRole': 'TenantAdmin', ...attrs }).map(([Name, Value]) => ({ Name, Value })),
  ...over,
});

function deps(user: FoundUser) {
  const order: string[] = [];
  const d = {
    getUser: jest.fn().mockResolvedValue(user),
    writeAudit: jest.fn(async () => void order.push('audit')),
    resend: jest.fn(async () => void order.push('send')),
  } satisfies Deps;
  return { d, order };
}

describe('resend-admin-invite', () => {
  it('records the request, then sends', async () => {
    const { d, order } = deps(admin());
    await expect(resendInvite(args, d)).resolves.toBe('sent');
    expect(order).toEqual(['audit', 'send']);
    expect(d.resend).toHaveBeenCalledWith('admin@example.com');
    expect(d.writeAudit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-1', action: 'ADMIN_INVITE_REISSUED', actor: { userId: 'operator:op', kind: 'system' } }));
    expect(JSON.stringify((d.writeAudit.mock.calls[0] as unknown[])[0])).not.toContain('@');
  });

  it('a dry run changes nothing', async () => {
    const { d } = deps(admin());
    await expect(resendInvite({ ...args, execute: false }, d)).resolves.toBe('would-send');
    expect(d.writeAudit).not.toHaveBeenCalled();
    expect(d.resend).not.toHaveBeenCalled();
  });

  it.each([
    ['another tenant', admin({}, { 'custom:tenantId': 't-2' })],
    ['not a tenant admin', admin({}, { 'custom:userRole': 'TenantUser' })],
    ['disabled', admin({ Enabled: false })],
    ['already signed in', admin({ UserStatus: 'CONFIRMED' })],
  ])('refuses %s and sends nothing', async (_why, user) => {
    const { d } = deps(user);
    await expect(resendInvite(args, d)).rejects.toThrow('refused');
    expect(d.writeAudit).not.toHaveBeenCalled();
    expect(d.resend).not.toHaveBeenCalled();
  });

  it('sends nothing when the record cannot be written', async () => {
    const { d } = deps(admin());
    d.writeAudit.mockRejectedValue(new Error('throttled'));
    await expect(resendInvite(args, d)).rejects.toThrow('throttled');
    expect(d.resend).not.toHaveBeenCalled();
  });
});
