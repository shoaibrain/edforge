/** #2364: credit notes can be a sibling discount or charged in error, and a school names each reason in its own words. */
import { ConflictException } from '@nestjs/common';
import { createCreditNoteSchema, setCreditNoteReasonLabelsSchema } from '@aibrains/shared-types';
import { CreditNotesService } from './credit-notes.service';
import { CreditNoteReasonsService } from './credit-note-reasons.service';
import { FinanceErrors } from '../common/errors/finance-errors';

const S = 'school-1';
const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'p-1', jwtToken: 'jwt', role: 'TenantAdmin', email: 'e' } as any;
const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finCreditNoteReasons@tenant:${T}`]: 'on' } }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const body = (type: string) => ({ studentId: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01', amount: 100, type, description: 'x', effectiveDate: '2026-11-01' });

describe('credit note reasons (#2364)', () => {
  it.each(['sibling_discount', 'charged_in_error'])('the create schema accepts %s', (type) => {
    expect(createCreditNoteSchema.safeParse(body(type)).success).toBe(true);
  });

  function creditNotes() {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue({ accountId: 'acc-1', studentId: 'student-1' }),
      putItemWithAudit: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('t'),
    };
    const identity = {
      getStudentInfo: jest.fn(async (studentId: string, c: { schoolId?: string }) => ({ studentId, schoolId: c.schoolId })),
      getSchoolRoles: jest.fn().mockResolvedValue(['Principal']),
      getTenantCurrency: jest.fn().mockResolvedValue('USD'),
    };
    return { service: new CreditNotesService(ddb as any, {} as any, identity as any, {} as any), ddb };
  }
  const dto = (type: string) => ({ studentId: 'student-1', amount: 250, type, description: 'Second child' }) as any;

  it.each(['sibling_discount', 'charged_in_error'])('a %s note is refused while the switch is off, and nothing is written', async (type) => {
    const { service, ddb } = creditNotes();
    await expect(service.create(S, dto(type), ctx)).rejects.toMatchObject({ response: { code: FinanceErrors.FEATURE_DISABLED } });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('with the switch on, a sibling discount note is issued with its reason', async () => {
    flagOn();
    const { service, ddb } = creditNotes();
    await expect(service.create(S, dto('sibling_discount'), ctx)).resolves.toMatchObject({ type: 'sibling_discount' });
    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
  });

  it('the older reasons work with the switch off', async () => {
    const { service } = creditNotes();
    await expect(service.create(S, dto('scholarship'), ctx)).resolves.toMatchObject({ type: 'scholarship' });
  });
});

describe('CreditNoteReasonsService (#2364)', () => {
  function reasons(stored: Record<string, unknown> | null = null) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(stored),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
    };
    return { service: new CreditNoteReasonsService(ddb as any), ddb };
  }

  it('lists every reason a note can be issued for, unlabelled until the school names it', async () => {
    const { items } = await reasons().service.list(S, ctx);
    expect(items).toEqual([
      { code: 'scholarship', label: null },
      { code: 'grant', label: null },
      { code: 'fee_waiver', label: null },
      { code: 'sibling_discount', label: null },
      { code: 'charged_in_error', label: null },
    ]);
  });

  it("shows the school's own words for the reasons it named", async () => {
    const { items } = await reasons({ labels: { sibling_discount: 'Second child' } }).service.list(S, ctx);
    expect(items.find((r) => r.code === 'sibling_discount')).toEqual({ code: 'sibling_discount', label: 'Second child' });
  });

  it('saving names keeps the others, and an empty name goes back to none', async () => {
    const { service, ddb } = reasons({ labels: { grant: 'Bursary', sibling_discount: 'Second child' }, version: 3 });
    const { items } = await service.set(S, { labels: { sibling_discount: null, charged_in_error: 'Billed by mistake' } }, ctx);
    expect(items.filter((r) => r.label)).toEqual([
      { code: 'grant', label: 'Bursary' },
      { code: 'charged_in_error', label: 'Billed by mistake' },
    ]);
    expect(ddb.updateItem).toHaveBeenCalledWith(
      {},
      T,
      `CREDIT_NOTE_REASONS#${S}`,
      expect.any(String),
      expect.objectContaining({ ':labels': { grant: 'Bursary', charged_in_error: 'Billed by mistake' }, ':by': 'p-1', ':read': 3, ':next': 4 }),
      'version = :read',
    );
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it("a school's first save creates the row only if nobody created it first", async () => {
    const { service, ddb } = reasons();
    await service.set(S, { labels: { grant: 'Bursary' } }, ctx);
    expect(ddb.putItem).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ entityKey: `CREDIT_NOTE_REASONS#${S}`, labels: { grant: 'Bursary' }, version: 1 }),
      'attribute_not_exists(entityKey)',
    );
  });

  it('a save that lost a race to another save answers 409', async () => {
    const changed = reasons({ labels: {}, version: 2 });
    changed.ddb.updateItem.mockRejectedValue(new ConflictException('Record was modified by another request. Please retry.'));
    await expect(changed.service.set(S, { labels: { grant: 'Bursary' } }, ctx)).rejects.toBeInstanceOf(ConflictException);

    const created = reasons();
    created.ddb.putItem.mockRejectedValue(Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' }));
    await expect(created.service.set(S, { labels: { grant: 'Bursary' } }, ctx)).rejects.toMatchObject({ status: 409 });
  });

  it('a name is for a reason that exists, and is kept short', () => {
    expect(setCreditNoteReasonLabelsSchema.safeParse({ labels: { refund: 'x' } }).success).toBe(false);
    expect(setCreditNoteReasonLabelsSchema.safeParse({ labels: { grant: 'x'.repeat(61) } }).success).toBe(false);
    expect(setCreditNoteReasonLabelsSchema.safeParse({ labels: { grant: '  Bursary ' } })).toMatchObject({ success: true, data: { labels: { grant: 'Bursary' } } });
  });
});
