import { runWithLogContext } from '@app/logger';
import { buildRequestContext } from './base.entity';
import { createLedgerAuditEntity } from './finance-ledger-audit.entity';

const input = {
  action: 'payment.voided' as const,
  subjectType: 'PAYMENT' as const,
  subjectId: 'pay-1',
  schoolId: 'school-1',
  amount: 900,
};

describe('ledger audit row: who and which request', () => {
  it('records the school role the change was made under, keeping the global role', () => {
    const row = createLedgerAuditEntity('t-1', input, { userId: 'u-1', role: 'TenantUser', schoolRole: 'Accountant' });
    expect(row).toMatchObject({ actorId: 'u-1', actorRole: 'TenantUser', actorSchoolRole: 'Accountant' });
  });

  it("stamps the request's correlation id, from the context or else from the log context", () => {
    const fromContext = createLedgerAuditEntity('t-1', input, { userId: 'u-1', role: 'TenantUser', correlationId: 'corr-1' });
    expect(fromContext.correlationId).toBe('corr-1');

    const fromLogContext = runWithLogContext({ correlationId: 'corr-2' }, () =>
      createLedgerAuditEntity('t-1', input, { userId: 'u-1', role: 'TenantUser' }),
    );
    expect(fromLogContext.correlationId).toBe('corr-2');

    const none = createLedgerAuditEntity('t-1', input, { userId: 'u-1', role: 'TenantUser' });
    expect(none.correlationId).toBeUndefined();
    expect(none.actorSchoolRole).toBeUndefined();
  });

  it('buildRequestContext carries the guard-resolved school role and the correlation id', () => {
    const ctx = buildRequestContext(
      { userId: 'u-1', tenantId: 't-1', email: 'a@b.c', globalRole: 'TenantUser' },
      { headers: { authorization: 'Bearer x' }, correlationId: 'corr-3', financeSchoolRole: 'Principal' },
      'school-1',
    );
    expect(ctx).toMatchObject({ role: 'TenantUser', schoolRole: 'Principal', correlationId: 'corr-3' });
  });
});
