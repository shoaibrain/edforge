/**
 * CORE-5.B16 (GP-11) — guardian and student emails never reach a log line in
 * clear: provisioning and the identity client log the domain only.
 */
import { Logger } from '@nestjs/common';
import { maskEmail } from '@app/logger';
import { StudentsService } from './students.service';
import { IdentityClientService } from '../common/services/identity-client.service';

const EMAIL = 'pat.rai@example.test';
const ctx = { tenantId: 't1', userId: 'admin-1', jwtToken: 'jwt', role: 'TenantAdmin' as const, username: 'a' };
const flush = () => new Promise((r) => setImmediate(r));

function logged(): string {
  const spies = (['log', 'warn', 'error', 'debug'] as const).map((l) => Logger.prototype[l] as unknown as jest.Mock);
  return spies.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c)).join('\n');
}

describe('guardian email logging (CORE-5.B16)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('maskEmail keeps the domain only', () => {
    expect(maskEmail(EMAIL)).toBe('***@example.test');
    expect(maskEmail('no-at-sign')).toBe('***');
    expect(maskEmail(undefined)).toBe('[none]');
  });

  it('inline provisioning logs the guardian and student emails masked, success or failure', async () => {
    const identity = {
      createParentAccount: jest.fn().mockRejectedValueOnce(new Error('Bad Gateway')).mockResolvedValueOnce({ userId: 'u2' }),
      createStudentAccount: jest.fn().mockRejectedValue(new Error('Bad Gateway')),
    };
    const svc = new (StudentsService as any)({}, {}, identity, {}, {}, {}, {});
    svc.linkGuardianToUser = jest.fn().mockResolvedValue(undefined);
    const g = (id: string, email: string) => ({ guardianId: id, firstName: 'Pat', lastName: 'Rai', email, portalIntent: true, hasPortalAccess: false });
    await svc.provisionPortalAccounts('s1', 'school-1', [g('g1', EMAIL), g('g2', 'other.parent@example.test')], 'Asha', 'Rai', 'asha.rai@example.test', ctx);
    await flush();
    const out = logged();
    expect(out).toContain('***@example.test');
    for (const clear of [EMAIL, 'other.parent@example.test', 'asha.rai@example.test', 'Pat Rai']) expect(out).not.toContain(clear);
  });

  it('the identity client logs a failed account creation without the email', async () => {
    const http = { post: jest.fn().mockRejectedValue(Object.assign(new Error('Internal'), { response: { status: 500 } })) };
    const client = new IdentityClientService(http as never);
    await expect(client.createParentAccount({ email: EMAIL, firstName: 'P', lastName: 'R', schoolId: 'x', studentId: 's1' }, ctx as never)).rejects.toThrow();
    await expect(client.createStudentAccount({ email: EMAIL, firstName: 'P', lastName: 'R', schoolId: 'x', studentId: 's1' }, ctx as never)).rejects.toThrow();
    expect(logged()).not.toContain(EMAIL);
    expect(logged()).toContain('***@example.test');
  });
});
