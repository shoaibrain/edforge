/**
 * CORE-10.B03 — identity's IAM failure metrics that no other spec covers: a
 * role read refused for being out of scope, and the outbox sweep's overdue
 * time. DelegationDenied, LifecycleEffectFailed and GuardianProvisionRefused
 * are asserted next to their refusal tests.
 */
import { ForbiddenException } from '@nestjs/common';
import { captureEmf, type EmfCapture } from '../../../../test/emf-capture';
import { RolesController } from '../roles/roles.controller';
import { IdentityOutbox } from './services/identity-outbox';

describe('identity IAM failure metrics (CORE-10.B03)', () => {
  let emf: EmfCapture;
  beforeEach(() => { emf = captureEmf(); });
  afterEach(() => emf.restore());

  it('RoleReadOutOfScope: a caller who leads no school is refused another user\'s roles', async () => {
    const roles = { roleReadScope: jest.fn().mockResolvedValue({ all: false, leadSchools: new Set(), callerRole: 'Teacher' }), getUserRoles: jest.fn() };
    const controller = new RolesController(roles as never);
    const tenant = { userId: 'teacher-1', tenantId: 't1', email: '', globalRole: 'TenantUser', jwtToken: 'j' };
    await expect(controller.getUserRoles('someone', tenant as never, { headers: {} } as never)).rejects.toBeInstanceOf(ForbiddenException);
    expect(emf.of('RoleReadOutOfScope')).toEqual([expect.objectContaining({ Service: 'identity', callerRole: 'Teacher' })]);
    expect(roles.getUserRoles).not.toHaveBeenCalled();
  });

  it('OutboxOverdueSeconds: every sweep reports how overdue its oldest due item is', async () => {
    const now = new Date('2026-11-17T01:00:00.000Z');
    const ddb = {
      getTableName: () => 'edforge-identity-basic',
      getSystemClient: () => ({ send: jest.fn().mockResolvedValue({ Items: [] }) }),
    };
    await new IdentityOutbox(ddb as never).sweep({}, now);
    expect(emf.of('OutboxOverdueSeconds')).toEqual([expect.objectContaining({ Service: 'identity', OutboxOverdueSeconds: 0 })]);
  });
});
