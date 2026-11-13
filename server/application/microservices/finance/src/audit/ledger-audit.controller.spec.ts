/**
 * FIN-4.7 — the ledger audit trail is for finance staff at the school in the
 * URL, or TenantAdmin. Guards run against identity's real role logic
 * (test/finance-access-harness.ts).
 */
import { ledgerAuditQuerySchema } from '@aibrains/shared-types';
import { accessHarness, OTHER_SCHOOL, SCHOOL, type Principal } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { LedgerAuditController } from './ledger-audit.controller';

const ENTITY = '11111111-2222-4333-8444-555555555555';

function setup() {
  const h = accessHarness(new Map([[FinanceStaffGuard as any, (_r: any, identity: any) => new FinanceStaffGuard(identity)]]));
  const service = { list: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
  const controller = new LedgerAuditController(service as any);
  const query = { entityType: 'PAYMENT' as const, entityId: ENTITY };
  const read = (user: Principal, schoolId = SCHOOL) =>
    h.call(
      user,
      { controller: LedgerAuditController, handler: LedgerAuditController.prototype.list, params: { schoolId } },
      (tenant, req) => controller.list(schoolId, query as any, tenant, req),
    );
  return { h, service, read, query };
}

describe('FIN-4.7 GET /finance/schools/:schoolId/audit', () => {
  it.each([['Parent'], ['Student'], ['Staff'], ['Teacher'], ['Teacher', 'Parent']] as const)(
    '%s at the school is refused',
    async (...roles) => {
      const { h, service, read } = setup();
      expect(await read(await h.user('u-1', [...roles]))).toMatchObject({ allowed: false, status: 403 });
      expect(service.list).not.toHaveBeenCalled();
    },
  );

  it.each(['Accountant', 'Principal', 'VicePrincipal'] as const)('a %s reads their own school', async (role) => {
    const { h, service, read, query } = setup();
    expect(await read(await h.user('u-1', [role]))).toEqual({ allowed: true });
    expect(service.list).toHaveBeenCalledWith(SCHOOL, query, expect.objectContaining({ schoolId: SCHOOL }));
  });

  it("an Accountant at another school cannot read this school's trail", async () => {
    const { h, service, read } = setup();
    expect(await read(await h.user('u-1', [[OTHER_SCHOOL, 'Accountant']]))).toMatchObject({ allowed: false, status: 403 });
    expect(service.list).not.toHaveBeenCalled();
  });

  it('TenantAdmin reads any school', async () => {
    const { h, read } = setup();
    expect(await read(h.tenantAdmin(), OTHER_SCHOOL)).toEqual({ allowed: true });
  });
});

describe('FIN-4.7 audit query validation', () => {
  it.each([
    [{ entityType: 'PAYMENT', entityId: ENTITY }],
    [{}],
    [{ entityType: 'INVOICE', entityId: ENTITY, limit: '25', cursor: 'abc' }],
  ])('accepts %j', (q) => {
    expect(ledgerAuditQuerySchema.safeParse(q).success).toBe(true);
  });

  it.each([
    [{ entityId: ENTITY }],
    [{ entityType: 'PAYMENT' }],
    [{ entityType: 'LEDGER_ENTRY', entityId: ENTITY }],
    [{ entityType: 'PAYMENT', entityId: 'not-a-uuid' }],
    [{ limit: '0' }],
    [{ limit: '101' }],
  ])('refuses %j', (q) => {
    expect(ledgerAuditQuerySchema.safeParse(q).success).toBe(false);
  });

  it('coerces limit from the query string', () => {
    expect(ledgerAuditQuerySchema.parse({ limit: '25' })).toEqual({ limit: 25 });
  });
});
