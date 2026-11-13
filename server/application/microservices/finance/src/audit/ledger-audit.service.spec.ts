import { LedgerAuditService } from './ledger-audit.service';
import { createLedgerAuditEntity } from '../common/entities/finance-ledger-audit.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const PAYMENT = '11111111-2222-4333-8444-555555555555';
const ctx = { tenantId: TENANT, userId: 'op-1', role: 'Accountant', jwtToken: 'jwt', email: 'e' } as any;

function build(items: unknown[] = [], extra: Record<string, unknown> = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items, hasMore: false, ...extra }),
    queryGSI: jest.fn().mockResolvedValue({ items, hasMore: false, ...extra }),
  };
  return { ddb, service: new LedgerAuditService(ddb as any) };
}

const row = createLedgerAuditEntity(
  TENANT,
  {
    action: 'payment.voided',
    subjectType: 'PAYMENT',
    subjectId: PAYMENT,
    schoolId: SCHOOL,
    studentId: 'student-1',
    reason: 'Wrong student',
    amount: 1500,
    refs: { invoiceIds: ['inv-1'] },
    before: { status: 'completed' },
    after: { status: 'cancelled' },
  },
  ctx,
  '2026-11-13T10:00:00.000Z',
);

describe('LedgerAuditService.list (FIN-4.7)', () => {
  it("reads one subject's rows by their key prefix, oldest first, kept to the school", async () => {
    const { ddb, service } = build([row]);

    const page = await service.list(SCHOOL, { entityType: 'PAYMENT', entityId: PAYMENT, limit: 20 }, ctx);

    expect(ddb.query).toHaveBeenCalledWith(
      {},
      TENANT,
      `AUDIT#FIN#PAYMENT#${PAYMENT}#`,
      'schoolId = :schoolId',
      { ':schoolId': SCHOOL },
      undefined,
      20,
      undefined,
    );
    expect(ddb.queryGSI).not.toHaveBeenCalled();
    expect(page).toEqual({
      items: [
        {
          id: row.auditId,
          action: 'payment.voided',
          subjectType: 'PAYMENT',
          subjectId: PAYMENT,
          schoolId: SCHOOL,
          studentId: 'student-1',
          actorId: 'op-1',
          actorRole: 'Accountant',
          reason: 'Wrong student',
          amount: 1500,
          refs: { invoiceIds: ['inv-1'] },
          before: { status: 'completed' },
          after: { status: 'cancelled' },
          occurredAt: '2026-11-13T10:00:00.000Z',
        },
      ],
      hasMore: false,
    });
  });

  it('without a subject, reads the school feed from GSI1, newest first, by the audit prefix only', async () => {
    const { ddb, service } = build([]);

    await service.list(SCHOOL, {}, ctx);

    expect(ddb.queryGSI).toHaveBeenCalledWith(
      {},
      'GSI1',
      `TENANT#${TENANT}#SCHOOL#${SCHOOL}`,
      'FINANCE_AUDIT#',
      'begins_with',
      undefined,
      undefined,
      undefined,
      50,
      false,
      undefined,
    );
  });

  it('passes the cursor through and hands back the next one', async () => {
    const start = { tenantId: TENANT, entityKey: `AUDIT#FIN#PAYMENT#${PAYMENT}#t#a` };
    const cursor = Buffer.from(JSON.stringify(start)).toString('base64');
    const { ddb, service } = build([row], { hasMore: true, lastEvaluatedKey: 'next' });

    const page = await service.list(SCHOOL, { entityType: 'PAYMENT', entityId: PAYMENT, cursor }, ctx);

    expect(ddb.query.mock.calls[0][7]).toEqual(start);
    expect(page).toMatchObject({ hasMore: true, lastEvaluatedKey: 'next' });
  });

  it('never returns the storage keys', async () => {
    const { service } = build([row]);
    const page = await service.list(SCHOOL, { entityType: 'PAYMENT', entityId: PAYMENT }, ctx);
    for (const key of ['tenantId', 'entityKey', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk', 'version']) {
      expect(page.items[0]).not.toHaveProperty(key);
    }
  });

  describe('a cursor from another list is refused with 400 INVALID_CURSOR', () => {
    const enc = (key: unknown) => Buffer.from(JSON.stringify(key)).toString('base64');
    const refused = { response: { code: 'INVALID_CURSOR' } };

    it("another subject's cursor on a subject history", async () => {
      const { ddb, service } = build();
      const cursor = enc({ tenantId: TENANT, entityKey: 'AUDIT#FIN#PAYMENT#other-payment#t#a' });
      await expect(service.list(SCHOOL, { entityType: 'PAYMENT', entityId: PAYMENT, cursor }, ctx)).rejects.toMatchObject(refused);
      expect(ddb.query).not.toHaveBeenCalled();
    });

    it("another school's feed cursor on this school's feed", async () => {
      const { ddb, service } = build();
      const cursor = enc({ tenantId: TENANT, entityKey: 'k', gsi1pk: `TENANT#${TENANT}#SCHOOL#other-school`, gsi1sk: 'FINANCE_AUDIT#t' });
      await expect(service.list(SCHOOL, { cursor } as any, ctx)).rejects.toMatchObject(refused);
      expect(ddb.queryGSI).not.toHaveBeenCalled();
    });

    it("another tenant's cursor, or one that is not a cursor at all", async () => {
      const { service } = build();
      const otherTenant = enc({ tenantId: 'tenant-2', entityKey: `AUDIT#FIN#PAYMENT#${PAYMENT}#t#a` });
      await expect(service.list(SCHOOL, { entityType: 'PAYMENT', entityId: PAYMENT, cursor: otherTenant }, ctx)).rejects.toMatchObject(refused);
      await expect(service.list(SCHOOL, { cursor: 'not-base64-json' } as any, ctx)).rejects.toMatchObject(refused);
    });

    it('a cursor DynamoDB still rejects becomes 400, not 500', async () => {
      const { ddb, service } = build();
      const err = Object.assign(new Error('The provided starting key does not match the range key predicate'), { name: 'ValidationException' });
      ddb.queryGSI.mockRejectedValueOnce(err);
      const cursor = enc({ tenantId: TENANT, entityKey: 'k', gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`, gsi1sk: 'FINANCE_AUDIT#t' });
      await expect(service.list(SCHOOL, { cursor } as any, ctx)).rejects.toMatchObject(refused);
    });
  });
});
