/**
 * `CreditNotesService` — apply is disabled; everything else is untouched.
 *
 * Apply used to lower `invoice.amountDue` and write nothing else: no ledger
 * entry, no account update, no version or non-negativity condition. And every
 * payment recomputes `amountDue = grandTotal − amountPaid`, so the next
 * payment on a credited invoice erased the credit and re-billed the family
 * what was waived. It is refused outright until the `amountCredited` model
 * lands (docs/finance/billing-collection-sprint-plan.md, S0.2 + parking lot).
 *
 * The refusal must be total — no read, no write — and surgical: create, list,
 * get and cancel keep working. Both halves are pinned here, because a disable
 * that also broke cancel would leave an operator unable to withdraw a credit
 * note issued in error.
 */

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CreditNotesService } from './credit-notes.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import type { CreditNoteEntity } from '../common/entities/credit-note.entity';

const SCHOOL = 'school-1';
const STUDENT = 'student-1';
const NOTE_ID = 'cn-1';

const ctx = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  email: 'ops@example.test',
} as any;

function note(over: Partial<CreditNoteEntity> = {}): CreditNoteEntity {
  return {
    tenantId: 'tenant-1',
    entityKey: `CREDIT_NOTE#${SCHOOL}#${NOTE_ID}`,
    entityType: 'CREDIT_NOTE',
    creditNoteId: NOTE_ID,
    studentAccountId: 'acc-1',
    studentId: STUDENT,
    schoolId: SCHOOL,
    amount: 1000,
    remainingAmount: 1000,
    currency: 'NPR',
    type: 'scholarship',
    description: 'Merit scholarship',
    appliedToInvoices: [],
    status: 'active',
    effectiveDate: '2026-11-01',
    approvedBy: 'user-1',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    createdBy: 'user-1',
    updatedBy: 'user-1',
    version: 1,
    ...over,
  } as CreditNoteEntity;
}

function build() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(),
    putItemWithAudit: jest.fn().mockResolvedValue(undefined),
    updateItemWithAudit: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    getTableName: jest.fn().mockReturnValue('edforge-finance-basic'),
  };
  // Academics places the student at whatever school is asked about, unless a test says otherwise.
  const identity = {
    getStudentInfo: jest.fn(async (studentId: string, c: { schoolId?: string }) => ({ studentId, schoolId: c.schoolId })),
  };
  const service = new CreditNotesService(ddb as any, {} as any, identity as any);
  jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  return { service, ddb, identity };
}

describe("CreditNotesService.create — another school's student (F-19, FIN-1.14)", () => {
  const dto = { studentId: 'student-1', amount: 500, currency: 'NPR', type: 'adjustment', description: 'Fee correction' } as any;
  const ctx = { tenantId: 'tenant-1', userId: 'u-1', email: 'a@b.c', role: 'TenantAdmin', jwtToken: 'jwt' } as any;
  const account = { accountId: 'acc-1', studentId: 'student-1' };

  it('refuses a student academics places at another school, even with an account here', async () => {
    const { service, ddb, identity } = build();
    ddb.getItem.mockResolvedValue(account);
    identity.getStudentInfo.mockResolvedValue({ studentId: 'student-1', schoolId: 'school-y' });

    await expect(service.create('school-x', dto, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }),
    });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(identity.getStudentInfo).toHaveBeenCalledWith('student-1', expect.objectContaining({ schoolId: 'school-x' }), { strict: true });
  });

  it('refuses a student academics cannot confirm (lookup failed or not found), writing nothing', async () => {
    const { service, ddb, identity } = build();
    ddb.getItem.mockResolvedValue(account);
    identity.getStudentInfo.mockResolvedValue(null);

    await expect(service.create('school-x', dto, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }),
    });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('creates the credit note for a student of this school', async () => {
    const { service, ddb, identity } = build();
    ddb.getItem.mockResolvedValue(account);
    identity.getStudentInfo.mockResolvedValue({ studentId: 'student-1', schoolId: 'school-x' });

    await service.create('school-x', dto, ctx);

    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    const [, note, audit] = ddb.putItemWithAudit.mock.calls[0];
    expect(audit.Put.Item).toMatchObject({
      action: 'credit_note.created',
      subjectType: 'CREDIT_NOTE',
      subjectId: note.creditNoteId,
      studentId: 'student-1',
      amount: note.amount,
    });
  });
});

describe('CreditNotesService.apply — disabled', () => {
  const dto = { invoiceId: 'inv-1', amount: 500 } as any;

  it('refuses with CREDIT_NOTE_APPLY_DISABLED', async () => {
    const { service } = build();

    const err = await service.apply(SCHOOL, NOTE_ID, dto, ctx).catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: FinanceErrors.CREDIT_NOTE_APPLY_DISABLED });
  });

  it('touches nothing — no client, no read, no write', async () => {
    const { service, ddb } = build();

    await expect(service.apply(SCHOOL, NOTE_ID, dto, ctx)).rejects.toThrow();

    // The refusal must come before any IO. A read would be harmless, but a
    // guard placed after the read invites someone to "just add the write back".
    expect(ddb.getClient).not.toHaveBeenCalled();
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('refuses identically whether or not the credit note exists', async () => {
    // Refusing before the lookup means a caller cannot use apply to probe for
    // note ids, and there is no 404-vs-400 behaviour to keep consistent.
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue(null);

    const err = await service.apply(SCHOOL, 'no-such-note', dto, ctx).catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err).not.toBeInstanceOf(NotFoundException);
  });

  it('tells the operator what still works', async () => {
    const { service } = build();

    const err = await service.apply(SCHOOL, NOTE_ID, dto, ctx).catch((e) => e);

    expect(err.getResponse().message).toMatch(/created, viewed and cancelled/);
  });

  it('logs the attempt, so reliance on a switched-off capability is visible', async () => {
    const { service } = build();
    const warn = (service as any).logger.warn as jest.Mock;

    await service.apply(SCHOOL, NOTE_ID, dto, ctx).catch(() => undefined);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`creditNote=${NOTE_ID}`));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('invoice=inv-1'));
  });
});

describe('CreditNotesService — the rest is untouched', () => {
  it('create still writes the credit note, against an existing billing account', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue({ accountId: 'acc-1', schoolId: SCHOOL, studentId: STUDENT, balance: 0 });

    const created = await service.create(
      SCHOOL,
      {
        studentId: STUDENT,
        amount: 1000,
        currency: 'NPR',
        type: 'scholarship',
        description: 'Merit scholarship',
        effectiveDate: '2026-11-01',
      } as any,
      ctx,
    );

    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    expect(created).toMatchObject({ amount: 1000, remainingAmount: 1000, status: 'active' });
  });

  it("records the billing account's id, not its storage key", async () => {
    // BillingAccount carries `accountId`; reading a `studentAccountId` that
    // does not exist fell back to the entity key BILLING_ACCOUNT#<school>#<student>.
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue({ accountId: 'acc-1', schoolId: SCHOOL, studentId: STUDENT, balance: 0 });

    const created = await service.create(
      SCHOOL,
      { studentId: STUDENT, amount: 1000, type: 'scholarship', description: 'x', effectiveDate: '2026-11-01' } as any,
      ctx,
    );

    expect(created.studentAccountId).toBe('acc-1');
    expect(ddb.putItemWithAudit.mock.calls[0][1]).toMatchObject({ studentAccountId: 'acc-1' });
  });

  it('create still refuses a student with no billing account', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue(null);

    await expect(
      service.create(SCHOOL, { studentId: STUDENT, amount: 1, type: 'grant', description: 'x', effectiveDate: '2026-11-01' } as any, ctx),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('list still reads the school partition', async () => {
    const { service, ddb } = build();
    ddb.queryGSI.mockResolvedValue({ items: [note()], hasMore: false });

    const res = await service.list(SCHOOL, ctx);

    expect(res.items).toHaveLength(1);
    expect(ddb.queryGSI.mock.calls[0][1]).toBe('GSI1');
  });

  it('get still returns the note, and 404s when missing', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValueOnce(note()).mockResolvedValueOnce(null);

    await expect(service.get(SCHOOL, NOTE_ID, ctx)).resolves.toMatchObject({ id: NOTE_ID });
    await expect(service.get(SCHOOL, NOTE_ID, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cancel still withdraws an active note — the way to undo one issued in error', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue(note());

    await service.cancel(SCHOOL, NOTE_ID, ctx);

    expect(ddb.updateItemWithAudit).toHaveBeenCalledTimes(1);
    expect(ddb.updateItemWithAudit.mock.calls[0][4]).toMatchObject({ ':status': 'cancelled' });
    expect(ddb.updateItemWithAudit.mock.calls[0][7].Put.Item).toMatchObject({
      action: 'credit_note.cancelled',
      subjectId: NOTE_ID,
      before: { status: 'active' },
      after: { status: 'cancelled' },
    });
  });

  it('cancel still refuses a note that is not active', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue(note({ status: 'cancelled' }));

    await expect(service.cancel(SCHOOL, NOTE_ID, ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });
});
