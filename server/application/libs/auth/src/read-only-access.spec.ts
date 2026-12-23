import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { accessLockKey, readOnlyAllows, ReadOnlyAccessGate, type AccessLockStore } from './read-only-access';

function bearer(userId: string, tenantId = 't1'): string {
  const seg = Buffer.from(JSON.stringify({ sub: userId, 'custom:tenantId': tenantId })).toString('base64');
  return `h.${seg}.s`;
}

const store = (locked: boolean | Error): AccessLockStore & { calls: number } => ({
  calls: 0,
  async isReadOnly() {
    this.calls += 1;
    if (locked instanceof Error) throw locked;
    return locked;
  },
});

function gate(s: AccessLockStore, lines: string[] = [], now = () => 1_000) {
  return new ReadOnlyAccessGate(s, { name: 'test', service: 'academics', now, writeLine: (l) => lines.push(l) });
}

describe('readOnlyAllows', () => {
  it.each([
    '/messages/conversations',
    '/academics/messages/conversations/c1/messages',
    '/messages/conversations/supervised',
    '/academics/approvals/inbox',
    '/finance/schools/s1/approvals',
    '/schools/s1/approvals',
    '/academics/schools/s1/health-records/st1',
    '/academics/schools/s1/sick-bay',
    '/academics/schools/s1/incidents',
    '/academics/schools/s1/counselor-notes',
    '/academics/schools/s1/watch-list',
  ])('hides a read a review account never makes: GET %s', (p) => {
    expect(readOnlyAllows('GET', p)).toBe(false);
  });

  it.each(['/messages/inbox', '/finance/schools/s1/invoices', '/academics/schools/s1/students', '/staff/s1/leave'])('keeps every other principal read open: GET %s', (p) => {
    expect(readOnlyAllows('GET', p)).toBe(true);
  });

  it.each(['GET', 'HEAD', 'OPTIONS', 'get'])('lets %s through', (m) => {
    expect(readOnlyAllows(m, '/finance/schools/s1/invoices')).toBe(true);
  });

  it.each([
    ['POST', '/finance/schools/s1/payments'],
    ['POST', '/finance/schools/s1/payments/manual'],
    ['POST', '/finance/schools/s1/refunds/r1/approve'],
    ['PATCH', '/academics/students/st1'],
    ['PUT', '/schools/s1/pdf-templates/receipt'],
    ['DELETE', '/users/u2/roles/s1'],
    ['POST', '/users/u1/review-access'],
    ['POST', '/data-exports'],
    ['POST', '/academics/exam-setup/preview'],
    ['POST', '/internal/enrollment-completed'],
    ['POST', '/auth/me'],
  ])('refuses %s %s', (m, p) => {
    expect(readOnlyAllows(m, p)).toBe(false);
  });

  it.each([
    ['POST', '/auth/logout'],
    ['POST', '/auth/refresh'],
    ['DELETE', '/sessions/abc'],
    ['POST', '/users/u1/security/sessions/revoke-all'],
    ['POST', '/users/u1/roles/permissions/check'],
    ['POST', '/identity/users/u1/roles/permissions/check/'],
  ])('keeps sign-in upkeep and the permission check open: %s %s', (m, p) => {
    expect(readOnlyAllows(m, p)).toBe(true);
  });
});

describe('ReadOnlyAccessGate', () => {
  it('refuses a locked account a hidden read with READ_ONLY_HIDDEN and audits it as refused', async () => {
    const lines: string[] = [];
    const g = gate(store(true), lines);
    const err = await g.check(bearer('u1'), 'GET', '/messages/conversations', '/messages/conversations').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({ code: 'READ_ONLY_HIDDEN' });
    expect(JSON.parse(lines[0].replace(/^AUDIT /, '')).audit).toMatchObject({ action: 'REVIEW_READ_REFUSED', route: '/messages/conversations' });
  });

  it('an unlocked principal still opens those reads', async () => {
    await expect(gate(store(false)).check(bearer('u1'), 'GET', '/academics/approvals/inbox')).resolves.toBeUndefined();
  });

  it('fails closed for a hidden read when the lock cannot be read', async () => {
    await expect(gate(store(new Error('down'))).check(bearer('u1'), 'GET', '/messages/conversations')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('passes an unlocked account, reads and writes alike, and writes no audit line', async () => {
    const lines: string[] = [];
    const g = gate(store(false), lines);
    await g.check(bearer('u1'), 'POST', '/finance/schools/s1/payments');
    await g.check(bearer('u1'), 'GET', '/finance/schools/s1/invoices');
    expect(lines).toEqual([]);
  });

  it('refuses every write of a locked account with READ_ONLY_ACCESS and audits it', async () => {
    const lines: string[] = [];
    const g = gate(store(true), lines);
    await expect(g.check(bearer('u1'), 'POST', '/finance/schools/s1/payments', '/finance/schools/:schoolId/payments'))
      .rejects.toMatchObject({ response: { code: 'READ_ONLY_ACCESS' } });
    await expect(g.check(bearer('u1'), 'DELETE', '/academics/students/st1')).rejects.toBeInstanceOf(ForbiddenException);
    const audit = JSON.parse(lines[0].replace(/^AUDIT /, '')).audit;
    expect(audit).toMatchObject({ action: 'REVIEW_WRITE_REFUSED', actor: 'u1', tenantId: 't1', method: 'POST', route: '/finance/schools/:schoolId/payments', service: 'academics' });
  });

  it('lets a locked account read and audits each read by route template only', async () => {
    const lines: string[] = [];
    const g = gate(store(true), lines);
    await g.check(bearer('u1'), 'GET', '/finance/schools/s1/invoices?status=open', '/finance/schools/:schoolId/invoices');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"action":"REVIEW_READ"');
    expect(lines[0]).toContain('/finance/schools/:schoolId/invoices');
    expect(lines[0]).not.toContain('s1');
    expect(lines[0]).not.toContain('status=open');
  });

  it('caches the lock per user for the window, then reads it again', async () => {
    let t = 1_000;
    const s = store(true);
    const g = gate(s, [], () => t);
    await g.check(bearer('u1'), 'GET', '/a');
    await g.check(bearer('u1'), 'GET', '/b');
    expect(s.calls).toBe(1);
    await g.check(bearer('u2'), 'GET', '/a');
    expect(s.calls).toBe(2);
    t += 61_000;
    await g.check(bearer('u1'), 'GET', '/a');
    expect(s.calls).toBe(3);
  });

  it('fails closed for writes when the lock cannot be read, and does not cache the failure', async () => {
    const s = store(new Error('throttled'));
    const g = gate(s);
    await expect(g.check(bearer('u1'), 'POST', '/finance/schools/s1/payments')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(g.check(bearer('u1'), 'POST', '/finance/schools/s1/payments')).rejects.toMatchObject({ response: { code: 'READ_ONLY_CHECK_UNAVAILABLE' } });
    expect(s.calls).toBe(2);
  });

  it('lets a read through when the lock cannot be read', async () => {
    await expect(gate(store(new Error('throttled'))).check(bearer('u1'), 'GET', '/a')).resolves.toBeUndefined();
  });

  it('passes a request with no bearer or an undecodable one (the auth guard refuses it)', async () => {
    const s = store(true);
    await gate(s).check('', 'POST', '/a');
    await gate(s).check('not-a-jwt', 'POST', '/a');
    expect(s.calls).toBe(0);
  });
});

describe('accessLockKey', () => {
  it('sits under the user prefix', () => {
    expect(accessLockKey('u1')).toBe('USER#u1#ACCESS_LOCK');
  });
});

describe('ReadOnlyAccessGate.isLocked (hiding sensitive tags inside an allowed read)', () => {
  it('reads the lock once and reuses it, and is false for an unlocked account or a token without claims', async () => {
    const s = store(true);
    const g = gate(s);
    expect(await g.isLocked(bearer('u1'))).toBe(true);
    expect(await g.isLocked(bearer('u1'))).toBe(true);
    expect(s.calls).toBe(1);
    expect(await gate(store(false)).isLocked(bearer('u2'))).toBe(false);
    expect(await gate(store(true)).isLocked('')).toBe(false);
  });

  it('an unreadable lock reads as locked and is not cached', async () => {
    const s = store(new Error('down'));
    const g = gate(s);
    expect(await g.isLocked(bearer('u1'))).toBe(true);
    expect(await g.isLocked(bearer('u1'))).toBe(true);
    expect(s.calls).toBe(2);
  });
});
