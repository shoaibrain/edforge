/**
 * #1489 — an agreement change from a later date: the current version keeps
 * pricing bills dated before the change, the new one prices from it.
 */

import { localIsoDate } from '@app/common-utils';
import { AgreementsService } from './agreements.service';
import { AgreementResolverService } from './agreement-resolver.service';
import { BillingAgreementEntity } from '../common/entities/billing-agreement.entity';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';
import { addDays } from '../common/utils/school-days';

const TENANT = '11111111-1111-1111-1111-111111111111';
const SCHOOL = '22222222-2222-2222-2222-222222222222';
const STUDENT_A = '44444444-4444-4444-4444-444444444444';
const STUDENT_B = '55555555-5555-5555-5555-555555555555';

const ctx = { tenantId: TENANT, userId: 'user-1', email: 'a@example.com', role: 'TenantAdmin', jwtToken: 'jwt' } as any;

const TODAY = localIsoDate('Asia/Kathmandu');
const FROM = addDays(TODAY, -30);
const TO = addDays(TODAY, 200);
const CHANGE = addDays(TODAY, 10);

function agreement(overrides: Partial<BillingAgreementEntity> = {}): BillingAgreementEntity {
  const agreementId = overrides.agreementId ?? 'ag-1';
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.agreement(SCHOOL, agreementId),
    entityType: 'AGREEMENT',
    agreementId,
    schoolId: SCHOOL,
    title: 'Adhikari family deal',
    payer: { name: 'Ram Adhikari' },
    studentIds: [STUDENT_A, STUDENT_B],
    agreementType: 'per_student',
    terms: {
      agreementType: 'per_student',
      lines: [
        { studentId: STUDENT_A, feeType: 'hostel', amount: 5000 },
        { studentId: STUDENT_B, feeType: 'hostel', amount: 5000 },
      ],
    },
    coveredFeeTypes: ['hostel'],
    billingFrequency: 'monthly',
    currency: 'NPR',
    effectiveFrom: FROM,
    effectiveTo: TO,
    status: 'active',
    isActive: true,
    statusHistory: [],
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL),
    gsi1sk: `AGREEMENT#active#${FROM}`,
    createdAt: '2026-07-01T00:00:00.000Z',
    createdBy: 'user-0',
    updatedAt: '2026-07-01T00:00:00.000Z',
    updatedBy: 'user-0',
    version: 2,
    ...overrides,
  } as BillingAgreementEntity;
}

function makeService(stored: BillingAgreementEntity | Record<string, BillingAgreementEntity>, invoices: any[] = []) {
  const rows: Record<string, BillingAgreementEntity> = 'agreementId' in stored
    ? { [stored.agreementId as string]: stored as BillingAgreementEntity }
    : stored as Record<string, BillingAgreementEntity>;
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => Object.values(rows).find((r) => r.entityKey === key) ?? null),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({
      items: sk === 'INVOICE' ? invoices : [],
      hasMore: false,
    })),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    batchGetItems: jest.fn().mockResolvedValue([]),
  } as any;
  const events = { publishAgreementVersioned: jest.fn().mockResolvedValue(undefined), publishAgreementCancelled: jest.fn().mockResolvedValue(undefined) } as any;
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    validateSchoolExists: jest.fn().mockResolvedValue(true),
    getStudentInfo: jest.fn().mockResolvedValue({ studentId: STUDENT_A, firstName: 'Sita', lastName: 'Adhikari', gradeLevel: '5' }),
  } as any;
  const feeStructures = { getByIds: jest.fn().mockResolvedValue([]), list: jest.fn().mockResolvedValue({ items: [], hasMore: false }) } as any;
  return { svc: new AgreementsService(ddb, events, identity, feeStructures), ddb };
}

const newTerms = {
  agreementType: 'per_student',
  terms: {
    agreementType: 'per_student',
    lines: [
      { studentId: STUDENT_A, feeType: 'hostel', amount: 2000 },
      { studentId: STUDENT_B, feeType: 'hostel', amount: 5000 },
    ],
  },
};

const billed = (issuedDate: string, status = 'issued') => ({
  invoiceId: `inv-${issuedDate}`, invoiceNumber: `INV-${issuedDate}`, schoolId: SCHOOL, studentId: STUDENT_A,
  agreementChainId: 'ag-1', status, issuedDate, isActive: true, lineItems: [], grandTotal: 5000,
});

describe('AgreementsService — change from a later date (#1489)', () => {
  it('keeps the current version pricing until the day before and starts the new one on the date', async () => {
    const { svc, ddb } = makeService(agreement(), [billed(addDays(TODAY, -5))]);

    const result = await svc.update(SCHOOL, 'ag-1', { version: 2, effectiveFrom: CHANGE, reason: 'Left the hostel', ...newTerms } as any, ctx);

    const items = ddb.transactWrite.mock.calls[0][1];
    const [created, old] = [items[0].Put.Item, items[1].Put.Item];
    expect(created).toMatchObject({ effectiveFrom: CHANGE, status: 'active', predecessorId: 'ag-1', predecessorPricesUntil: addDays(CHANGE, -1) });
    expect(old).toMatchObject({ agreementId: 'ag-1', status: 'superseded', pricesUntil: addDays(CHANGE, -1), effectiveFrom: FROM });
    expect(items.filter((i: any) => i.Delete && String(i.Delete.Key.entityKey).startsWith('AGREEMENT_MEMBER#'))).toHaveLength(0);
    const oldPointers = items.filter((i: any) => i.Put?.Item?.entityType === 'AGREEMENT_MEMBER' && i.Put.Item.agreementId === 'ag-1');
    expect(oldPointers).toHaveLength(2);
    for (const p of oldPointers) expect(p.Put.Item).toMatchObject({ status: 'active', effectiveTo: addDays(CHANGE, -1) });
    const audit = items[items.length - 1].Put.Item;
    expect(audit.action).toBe('versioned');
    expect(audit.reason).toContain('Left the hostel');
    expect(audit.reason).toContain(CHANGE);
    expect(result).toMatchObject({ effectiveFrom: CHANGE, predecessorId: 'ag-1' });
  });

  it('starts from a date with nothing billed after it', async () => {
    const { svc, ddb } = makeService(agreement());
    await svc.update(SCHOOL, 'ag-1', { version: 2, effectiveFrom: addDays(TODAY, -3), reason: 'From Poush', ...newTerms } as any, ctx);
    expect(ddb.transactWrite.mock.calls[0][1][1].Put.Item.pricesUntil).toBe(addDays(TODAY, -4));
  });

  it('refuses a date on or before the last bill the chain priced', async () => {
    const last = addDays(TODAY, 12);
    const { svc, ddb } = makeService(agreement(), [billed(addDays(TODAY, -20)), billed(last, 'draft'), billed(addDays(TODAY, 15), 'cancelled')]);
    await expect(svc.update(SCHOOL, 'ag-1', { version: 2, effectiveFrom: CHANGE, reason: 'r', ...newTerms } as any, ctx))
      .rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'CHANGE_BEFORE_LAST_BILL', lastBilledOn: last }) });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('needs a reason', async () => {
    const { svc } = makeService(agreement());
    await expect(svc.update(SCHOOL, 'ag-1', { version: 2, effectiveFrom: CHANGE, ...newTerms } as any, ctx))
      .rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'AGREEMENT_CHANGE_REASON_REQUIRED' }) });
  });

  it('refuses a change that starts after the agreement ends', async () => {
    const { svc } = makeService(agreement());
    await expect(svc.update(SCHOOL, 'ag-1', { version: 2, effectiveFrom: addDays(TO, 1), effectiveTo: addDays(TO, 30), reason: 'r', ...newTerms } as any, ctx))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'AGREEMENT_DATE_OUT_OF_RANGE' }) });
  });

  it('a change with no later start still replaces the terms at once', async () => {
    const { svc, ddb } = makeService(agreement());
    await svc.update(SCHOOL, 'ag-1', { version: 2, ...newTerms } as any, ctx);
    const items = ddb.transactWrite.mock.calls[0][1];
    expect(items[1].Put.Item.pricesUntil).toBeUndefined();
    expect(items[0].Put.Item.predecessorId).toBeUndefined();
  });

  it('a later version cannot start inside the window the earlier one still prices', async () => {
    const next = agreement({ agreementId: 'ag-2', versionParentId: 'ag-1', effectiveFrom: CHANGE, version: 3, predecessorId: 'ag-1', predecessorPricesUntil: addDays(CHANGE, -1) });
    const { svc } = makeService(next);
    await expect(svc.update(SCHOOL, 'ag-2', { version: 3, effectiveFrom: TODAY, ...newTerms } as any, ctx))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'AGREEMENT_DATE_ORDER' }) });
  });

  it('cancelling the new version before its start stops the old one from today', async () => {
    const old = agreement({ status: 'superseded', pricesUntil: addDays(CHANGE, -1) });
    const next = agreement({ agreementId: 'ag-2', versionParentId: 'ag-1', effectiveFrom: CHANGE, version: 3, predecessorId: 'ag-1', predecessorPricesUntil: addDays(CHANGE, -1) });
    const { svc, ddb } = makeService({ 'ag-1': old, 'ag-2': next });

    await svc.cancel(SCHOOL, 'ag-2', { version: 3, reason: 'Entered by mistake' } as any, ctx);

    const items = ddb.transactWrite.mock.calls[0][1];
    const cut = items.find((i: any) => i.Update && i.Update.Key.entityKey === EntityKeyBuilder.agreement(SCHOOL, 'ag-1'));
    expect(cut.Update.ExpressionAttributeValues).toMatchObject({ ':cut': addDays(TODAY, -1), ':was': addDays(CHANGE, -1) });
    const freed = items.filter((i: any) => i.Put?.Item?.entityType === 'AGREEMENT_MEMBER' && i.Put.Item.agreementId === 'ag-1');
    expect(freed).toHaveLength(2);
    for (const p of freed) expect(p.Put.Item.status).toBe('superseded');
  });
});

describe('AgreementResolverService — a version replaced from a later date (#1489)', () => {
  const old = agreement({ status: 'superseded', pricesUntil: addDays(CHANGE, -1) });
  const next = agreement({ agreementId: 'ag-2', versionParentId: 'ag-1', effectiveFrom: CHANGE, version: 3, predecessorId: 'ag-1', predecessorPricesUntil: addDays(CHANGE, -1) });

  function resolver(rows: BillingAgreementEntity[]) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({
        items: rows.map((r) => ({ entityType: 'AGREEMENT_MEMBER', schoolId: SCHOOL, agreementId: r.agreementId })),
      }),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.find((r) => r.entityKey === key) ?? null),
    } as any;
    return new AgreementResolverService(ddb);
  }

  it('bills before the change date at the old version and from it at the new one', async () => {
    const r = resolver([old, next]);
    expect((await r.getActiveAgreementForStudent(STUDENT_A, SCHOOL, addDays(CHANGE, -1), ctx))?.agreement.agreementId).toBe('ag-1');
    expect((await r.getActiveAgreementForStudent(STUDENT_A, SCHOOL, CHANGE, ctx))?.agreement.agreementId).toBe('ag-2');
  });

  it('a superseded version with no pricesUntil never prices', async () => {
    const r = resolver([agreement({ status: 'superseded' })]);
    expect(await r.getActiveAgreementForStudent(STUDENT_A, SCHOOL, TODAY, ctx)).toBeNull();
  });
});
