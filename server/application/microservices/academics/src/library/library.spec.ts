/**
 * #1936 (C5.1–C5.3) — library rules and the service's writes against a mocked table.
 */
import { addDaysIso, lateFine, LibraryKeys, normaliseBarcode, normaliseIsbn } from './library-rules';
import { createLibraryTitleSchema, issueLibraryLoanSchema, librarySettingsSchema, returnLibraryLoanSchema } from '@aibrains/shared-types';
import { LibraryService, failedAt } from './library.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const TITLE = 'bbbbbbbb-0000-4000-8000-000000000001';
const COPY = 'cccccccc-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const LOAN = 'eeeeeeee-0000-4000-8000-000000000001';
const STAFF = 'ffffffff-0000-4000-8000-0000000000aa';
const INVOICE = 'ffffffff-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'librarian-1', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const cancelled = (index: number) => Object.assign(new Error('cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
});
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

describe('rules', () => {
  it('a late fine counts days after the due date beyond grace, capped when a cap is set', () => {
    const s = { graceDays: 2, finePerDayNpr: 5, maxFineNpr: 0 };
    expect(lateFine('2026-12-10', '2026-12-10', s)).toEqual({ daysLate: 0, chargeableDays: 0, amountNpr: 0 });
    expect(lateFine('2026-12-10', '2026-12-12', s)).toEqual({ daysLate: 2, chargeableDays: 0, amountNpr: 0 });
    expect(lateFine('2026-12-10', '2026-12-15', s)).toEqual({ daysLate: 5, chargeableDays: 3, amountNpr: 15 });
    expect(lateFine('2026-12-10', '2026-12-05', s).amountNpr).toBe(0);
    expect(lateFine('2026-11-01', '2027-01-01', { ...s, maxFineNpr: 100 }).amountNpr).toBe(100);
    expect(lateFine('2026-12-30', '2027-01-02', { graceDays: 0, finePerDayNpr: 1, maxFineNpr: 0 }).daysLate).toBe(3);
  });

  it('dates, barcodes and ISBNs', () => {
    expect(addDaysIso('2026-12-25', 14)).toBe('2027-01-08');
    expect(normaliseBarcode(' lib-0042 ')).toBe('LIB-0042');
    expect(() => normaliseBarcode('a b')).toThrow();
    expect(() => normaliseBarcode('')).toThrow();
    expect(normaliseIsbn('978-0-306-40615-7')).toBe('9780306406157');
    expect(normaliseIsbn('0-306-40615-2')).toBe('0306406152');
    expect(normaliseIsbn('9780306406158')).toBeNull();
    expect(normaliseIsbn('080442957X')).toBe('080442957X');
  });

  it('the overdue key range ends before today: a loan due today is not overdue', () => {
    const prefix = LibraryKeys.duePrefix(SCHOOL);
    expect(LibraryKeys.due(SCHOOL, '2026-12-15', LOAN) > prefix).toBe(true);
    expect(LibraryKeys.due(SCHOOL, '2026-12-16', LOAN).startsWith(`${prefix}2026-12-16#`)).toBe(true);
  });

  it('bodies are strict and bounded', () => {
    expect(createLibraryTitleSchema.safeParse({ schoolId: SCHOOL, title: 'Muna Madan' }).success).toBe(true);
    expect(createLibraryTitleSchema.safeParse({ schoolId: SCHOOL, title: 'x', price: 5 }).success).toBe(false);
    expect(issueLibraryLoanSchema.safeParse({ schoolId: SCHOOL, barcode: 'B1', borrowerType: 'parent', borrowerId: STUDENT }).success).toBe(false);
    expect(librarySettingsSchema.safeParse({ loanDays: 0, graceDays: 0, finePerDayNpr: 0, maxOpenLoans: 1, maxFineNpr: 0 }).success).toBe(false);
    expect(librarySettingsSchema.safeParse({ loanDays: 14, graceDays: 1, finePerDayNpr: 2.5, maxOpenLoans: 3, maxFineNpr: 0 }).success).toBe(false);
  });

  it('failedAt reads the cancelled item', () => {
    expect(failedAt(cancelled(1), 1)).toBe(true);
    expect(failedAt(cancelled(1), 0)).toBe(false);
    expect(failedAt(new Error('x'), 0)).toBe(false);
  });
});

describe('LibraryService', () => {
  const copyRow = (status: string, loanId?: string) => ({ tenantId: 't', entityKey: LibraryKeys.copy(SCHOOL, TITLE, COPY), entityType: 'LIBRARY_COPY', schoolId: SCHOOL, titleId: TITLE, copyId: COPY, barcode: 'B1', status, ...(loanId && { loanId }), version: 3 });
  const titleRow = { tenantId: 't', entityKey: LibraryKeys.title(SCHOOL, TITLE), entityType: 'LIBRARY_TITLE', schoolId: SCHOOL, titleId: TITLE, title: 'Muna Madan', authors: ['Laxmi Prasad Devkota'], subjects: [], copiesTotal: 1, version: 1 };
  const holdsRow = (n: number) => ({ [LibraryKeys.holds(SCHOOL, STUDENT)]: { openLoans: n } });
  const loanRow = (dueOn: string, terms?: object) => ({ ...(terms && { terms }), tenantId: 't', entityKey: LibraryKeys.loan(SCHOOL, LOAN), entityType: 'LIBRARY_LOAN', schoolId: SCHOOL, loanId: LOAN, titleId: TITLE, copyId: COPY, barcode: 'B1', title: 'Muna Madan', borrowerType: 'student', borrowerId: STUDENT, issuedOn: '2026-12-01', dueOn, status: 'open', version: 1 });

  function build(rows: Record<string, unknown>, opts: { inScope?: boolean; commitError?: Error; queryItems?: unknown[]; timeZone?: string | null; scope?: any; staff?: boolean; invoice?: any } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
      query: jest.fn().mockResolvedValue({ items: opts.queryItems ?? [], hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'school', schoolId: SCHOOL, role: 'Staff' }), checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope ?? true) };
    const audit: any = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return 'committed'; }) };
    const identity: any = {
      getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone === undefined ? 'Asia/Kathmandu' : opts.timeZone),
      getStaffIfExists: jest.fn().mockResolvedValue(opts.staff === false ? null : { staffId: STAFF }),
    };
    const finance: any = { invoice: jest.fn().mockResolvedValue(opts.invoice ?? null) };
    return { service: new LibraryService(ddb, scope, audit, identity, finance), ddb, scope, audit, identity, finance };
  }
  const settingsRow = { [LibraryKeys.settings(SCHOOL)]: { loanDays: 7, graceDays: 1, finePerDayNpr: 5, maxOpenLoans: 2, maxFineNpr: 0 } };
  const barcodeRow = { [LibraryKeys.barcode(SCHOOL, 'B1')]: { titleId: TITLE, copyId: COPY } };

  it('a librarian is held to students of this school, like everyone else', async () => {
    flags({ acadLibrary: 'on' });
    const { service, scope } = build({}, { inScope: false, scope: { type: 'section', schoolId: SCHOOL, sectionIds: [], studentIds: [], role: 'Librarian' } });
    const body = { schoolId: SCHOOL, barcode: 'B1', borrowerType: 'student', borrowerId: STUDENT } as never;
    expect(await code(service.issue(body, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(scope.checkStudentInScope).toHaveBeenCalledWith({ type: 'school', schoolId: SCHOOL, role: 'Librarian' }, STUDENT, ctx);
  });
  const at = (iso: string) => { jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }); };

  describe('barcode lookup', () => {
    const rows = { ...barcodeRow, [LibraryKeys.copy(SCHOOL, TITLE, COPY)]: copyRow('on_loan', LOAN), [LibraryKeys.title(SCHOOL, TITLE)]: titleRow, [LibraryKeys.loan(SCHOOL, LOAN)]: loanRow('2026-12-08') };
    const lookup = (scope?: any) => {
      flags({ acadLibrary: 'on' });
      return build(rows, { scope }).service.lookupBarcode(SCHOOL, 'B1', ctx);
    };

    it('school scope', async () => {
      expect((await lookup()).loan?.borrowerId).toBe(STUDENT);
    });

    it('section scope with the borrower', async () => {
      expect((await lookup({ type: 'section', schoolId: SCHOOL, studentIds: [STUDENT], role: 'Teacher' })).loan?.borrowerId).toBe(STUDENT);
    });

    it('section scope without the borrower', async () => {
      const found = await lookup({ type: 'section', schoolId: SCHOOL, studentIds: [], role: 'Teacher' });
      expect(found.loan).toBeUndefined();
      expect(found.copy.status).toBe('on_loan');
      expect(JSON.stringify(found)).not.toContain(STUDENT);
    });
  });

  it('everything is refused while acadLibrary is off', async () => {
    flags({});
    const { service, ddb } = build({});
    expect(await code(service.settings(SCHOOL, ctx))).toBe('LIBRARY_DISABLED');
    expect(await code(service.issue({ schoolId: SCHOOL, barcode: 'B1', borrowerType: 'student', borrowerId: STUDENT }, ctx))).toBe('LIBRARY_DISABLED');
    expect(ddb.getClient).not.toHaveBeenCalled();
  });

  it('settings default until saved', async () => {
    flags({ acadLibrary: 'on' });
    expect(await build({}).service.settings(SCHOOL, ctx)).toEqual({ loanDays: 14, graceDays: 0, finePerDayNpr: 0, maxOpenLoans: 3, maxFineNpr: 0 });
  });

  it('a title keeps a checked ISBN; a bad one is refused', async () => {
    flags({ acadLibrary: 'on' });
    const { service, audit } = build({});
    const t = await service.createTitle({ schoolId: SCHOOL, title: 'Muna Madan', authors: [], subjects: [], isbn: '978-0-306-40615-7' }, ctx);
    expect(t.isbn).toBe('9780306406157');
    expect(audit.commit.mock.calls[0][2][0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(await code(service.createTitle({ schoolId: SCHOOL, title: 'x', authors: [], subjects: [], isbn: '123' }, ctx))).toBe('LIBRARY_ISBN_INVALID');
  });

  it('a copy claims its barcode at the school; a taken barcode is a conflict', async () => {
    flags({ acadLibrary: 'on' });
    const { service, audit } = build({ [titleRow.entityKey]: titleRow });
    const copy = await service.addCopy(TITLE, { schoolId: SCHOOL, barcode: ' b1 ' }, ctx);
    expect(copy.barcode).toBe('B1');
    const items = audit.commit.mock.calls[0][2];
    expect(items[0].Put.Item.entityKey).toBe(LibraryKeys.barcode(SCHOOL, 'B1'));
    expect(items[2].Update.UpdateExpression).toBe('ADD copiesTotal :one');
    const taken = build({ [titleRow.entityKey]: titleRow }, { commitError: cancelled(0) });
    expect(await code(taken.service.addCopy(TITLE, { schoolId: SCHOOL, barcode: 'B1' }, ctx))).toBe('LIBRARY_BARCODE_TAKEN');
  });

  it('issue: due on the school\'s today plus loan days, copy and borrower limit guarded in one write', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T20:00:00Z'); // already 17 Dec in Kathmandu
    const { service, audit } = build({ ...settingsRow, ...barcodeRow, [copyRow('available').entityKey]: copyRow('available'), [titleRow.entityKey]: titleRow });
    const loan = await service.issue({ schoolId: SCHOOL, barcode: 'b1', borrowerType: 'student', borrowerId: STUDENT }, ctx);
    expect(loan).toMatchObject({ issuedOn: '2026-12-17', dueOn: '2026-12-24', status: 'open', title: 'Muna Madan', terms: { graceDays: 1, finePerDayNpr: 5, maxFineNpr: 0 } });
    const items = audit.commit.mock.calls[0][2];
    expect(items[0].Update.ConditionExpression).toBe('#s = :available AND #v = :v');
    expect(items[1].Update.ExpressionAttributeValues[':max']).toBe(2);
    expect(items[3].Put.Item.entityKey).toBe(LibraryKeys.due(SCHOOL, '2026-12-24', loan.loanId));
    expect(items[4].Put.Item.entityKey).toBe(LibraryKeys.borrower(SCHOOL, STUDENT, loan.loanId));
  });

  it('issue refusals: copy out, past due date, student out of scope, loan limit, race', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const base = { ...settingsRow, ...barcodeRow, [titleRow.entityKey]: titleRow };
    const body = { schoolId: SCHOOL, barcode: 'B1', borrowerType: 'student' as const, borrowerId: STUDENT };
    expect(await code(build({ ...base, [copyRow('on_loan', LOAN).entityKey]: copyRow('on_loan', LOAN) }).service.issue(body, ctx))).toBe('LIBRARY_COPY_NOT_AVAILABLE');
    expect(await code(build({ ...base, [copyRow('lost').entityKey]: copyRow('lost') }).service.issue(body, ctx))).toBe('LIBRARY_COPY_NOT_AVAILABLE');
    const ok = { ...base, [copyRow('available').entityKey]: copyRow('available') };
    expect(await code(build(ok).service.issue({ ...body, dueOn: '2026-12-15' }, ctx))).toBe('LIBRARY_DUE_IN_PAST');
    expect(await code(build(ok, { inScope: false }).service.issue(body, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(await code(build(ok, { commitError: cancelled(1) }).service.issue(body, ctx))).toBe('LIBRARY_LOAN_LIMIT');
    expect(await code(build(ok, { commitError: cancelled(0) }).service.issue(body, ctx))).toBe('LIBRARY_COPY_NOT_AVAILABLE');
    expect(await code(build(ok).service.issue({ ...body, barcode: 'NOPE' }, ctx))).toBe('LIBRARY_BARCODE_NOT_FOUND');
    const staff = build(ok);
    await staff.service.issue({ ...body, borrowerType: 'staff', borrowerId: STAFF }, ctx);
    expect(staff.scope.checkStudentInScope).not.toHaveBeenCalled();
    expect(staff.identity.getStaffIfExists).toHaveBeenCalledWith(STAFF, ctx);
    expect(await code(build(ok, { staff: false }).service.issue({ ...body, borrowerType: 'staff', borrowerId: STAFF }, ctx))).toBe('LIBRARY_BORROWER_NOT_FOUND');
    expect(await code(build(ok, { timeZone: null }).service.issue(body, ctx))).toBe('LIBRARY_TIMEZONE_UNAVAILABLE');
  });

  it('a late return closes the loan, frees the copy and records a pending fine with its invoice line', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const rows = { ...settingsRow, ...barcodeRow, ...holdsRow(1), [copyRow('on_loan', LOAN).entityKey]: copyRow('on_loan', LOAN), [LibraryKeys.loan(SCHOOL, LOAN)]: loanRow('2026-12-10') };
    const { service, audit } = build(rows);
    const { loan, fine } = await service.returnCopy(SCHOOL, 'B1', ctx);
    expect(loan).toMatchObject({ status: 'returned', returnedOn: '2026-12-16', daysLate: 6, fineNpr: 25 });
    expect(fine).toMatchObject({ status: 'pending', amountNpr: 25, lateFineNpr: 25, replacementNpr: 0, chargeableDays: 5, invoiceLine: { feeType: 'library', name: 'Library fine: Muna Madan', amount: 25 } });
    const items = audit.commit.mock.calls[0][2];
    expect(items.map((i: any) => Object.keys(i)[0])).toEqual(['Update', 'Put', 'Delete', 'Delete', 'Put', 'Update']);
    expect(items[2].Delete.Key.entityKey).toBe(LibraryKeys.due(SCHOOL, '2026-12-10', LOAN));
    expect(items[5].Update.UpdateExpression).toBe('ADD openLoans :minus');
  });

  it('an on-time return has no fine; a copy not on loan cannot be returned', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const rows = { ...settingsRow, ...barcodeRow, ...holdsRow(1), [copyRow('on_loan', LOAN).entityKey]: copyRow('on_loan', LOAN), [LibraryKeys.loan(SCHOOL, LOAN)]: loanRow('2026-12-16') };
    const { service, audit } = build(rows);
    const r = await service.returnCopy(SCHOOL, 'B1', ctx);
    expect(r.fine).toBeUndefined();
    expect(audit.commit.mock.calls[0][2]).toHaveLength(5);
    const shelf = build({ ...settingsRow, ...barcodeRow, [copyRow('available').entityKey]: copyRow('available') });
    expect(await code(shelf.service.returnCopy(SCHOOL, 'B1', ctx))).toBe('LIBRARY_COPY_NOT_ON_LOAN');
  });

  it('overdue lists open loans due before today with days overdue', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const marker = { loanId: LOAN, dueOn: '2026-12-13', barcode: 'B1', title: 'Muna Madan', borrowerType: 'student', borrowerId: STUDENT, issuedOn: '2026-12-01' };
    const { service, ddb } = build({}, { queryItems: [marker] });
    const r = await service.overdue(SCHOOL, ctx);
    expect(r.today).toBe('2026-12-16');
    expect(r.items[0]).toMatchObject({ loanId: LOAN, daysOverdue: 3 });
    expect(ddb.query.mock.calls[0].slice(2, 5)).toEqual([LibraryKeys.duePrefix(SCHOOL), 'dueOn < :today', { ':today': '2026-12-16' }]);
  });

  it('a pending fine is billed or waived once', async () => {
    flags({ acadLibrary: 'on' });
    const fine = { entityKey: LibraryKeys.fine(SCHOOL, LOAN), loanId: LOAN, status: 'pending', amountNpr: 25, borrowerType: 'student', borrowerId: STUDENT, version: 1 };
    const invoice = { id: INVOICE, studentId: STUDENT, status: 'issued', lineItems: [{ id: 'line-1', feeType: 'tuition', description: 'Tuition', total: 25 }, { id: 'line-2', feeType: 'library', description: 'Library fine: Muna Madan', total: 25 }] };
    const { service, audit } = build({ [fine.entityKey]: fine }, { invoice });
    const billed = await service.billFine(SCHOOL, LOAN, INVOICE, ctx);
    expect(billed).toMatchObject({ status: 'billed', invoiceId: INVOICE, invoiceLineId: 'line-2' });
    expect(audit.commit.mock.calls[0][3][0].action).toBe('library.fine_billed');
    expect(audit.commit.mock.calls[0][2][1].Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(entityKey)', Item: { entityKey: LibraryKeys.invoiceLine(SCHOOL, INVOICE, 'line-2') } });
    const bill = (o: object, f: object = fine) => code(build({ [fine.entityKey]: f }, o).service.billFine(SCHOOL, LOAN, INVOICE, ctx));
    expect(await bill({ invoice: null })).toBe('LIBRARY_INVOICE_NOT_FOUND');
    expect(await bill({ invoice: { ...invoice, studentId: 'other' } })).toBe('LIBRARY_INVOICE_NOT_FOUND');
    expect(await bill({ invoice: { ...invoice, status: 'cancelled' } })).toBe('LIBRARY_INVOICE_CLOSED');
    expect(await bill({ invoice: { ...invoice, lineItems: [{ id: 'l', feeType: 'library', description: 'x', total: 20 }] } })).toBe('LIBRARY_INVOICE_LINE_MISSING');
    expect(await bill({ invoice, commitError: cancelled(1) })).toBe('LIBRARY_INVOICE_LINE_USED');
    expect(await bill({ invoice }, { ...fine, borrowerType: 'staff' })).toBe('LIBRARY_FINE_NOT_INVOICEABLE');
    expect(await bill({ invoice }, { ...fine, status: 'waived' })).toBe('LIBRARY_FINE_SETTLED');
    expect(await code(build({ [fine.entityKey]: fine }, { commitError: cancelled(0) }).service.waiveFine(SCHOOL, LOAN, 'Hardship', ctx))).toBe('LIBRARY_FINE_SETTLED');
    expect(await code(build({}).service.waiveFine(SCHOOL, LOAN, 'x', ctx))).toBe('LIBRARY_FINE_NOT_FOUND');
  });

  it('a fine uses the terms the loan was issued under, not today\'s settings', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const rows = { ...settingsRow, ...barcodeRow, ...holdsRow(1), [copyRow('on_loan', LOAN).entityKey]: copyRow('on_loan', LOAN), [LibraryKeys.loan(SCHOOL, LOAN)]: loanRow('2026-12-10', { graceDays: 0, finePerDayNpr: 2, maxFineNpr: 0 }) };
    expect((await build(rows).service.returnCopy(SCHOOL, 'B1', ctx)).fine).toMatchObject({ amountNpr: 12, chargeableDays: 6 });
  });

  it('a lost copy closes the loan, marks the copy lost and charges late fine plus replacement', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const rows = { ...settingsRow, ...barcodeRow, ...holdsRow(1), [copyRow('on_loan', LOAN).entityKey]: copyRow('on_loan', LOAN), [LibraryKeys.loan(SCHOOL, LOAN)]: loanRow('2026-12-10') };
    const { service, audit } = build(rows);
    const { loan, fine } = await service.returnCopy(SCHOOL, 'B1', ctx, { replacementNpr: 400 });
    expect(loan.status).toBe('lost');
    expect(fine).toMatchObject({ lateFineNpr: 25, replacementNpr: 400, amountNpr: 425, invoiceLine: { name: 'Library book lost: Muna Madan', amount: 425 } });
    expect(audit.commit.mock.calls[0][2][0].Update.ExpressionAttributeValues[':next']).toBe('lost');
    expect(audit.commit.mock.calls[0][3][0].action).toBe('library.loan_lost');
    expect(returnLibraryLoanSchema.safeParse({ schoolId: SCHOOL, barcode: 'B1', replacementNpr: 5 }).success).toBe(false);
    expect(returnLibraryLoanSchema.safeParse({ schoolId: SCHOOL, barcode: 'B1', lost: true, replacementNpr: 5 }).success).toBe(true);
  });

  it('a missing or zero loan counter never blocks a return; a counter race maps to a retry', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const rows = { ...settingsRow, ...barcodeRow, [copyRow('on_loan', LOAN).entityKey]: copyRow('on_loan', LOAN), [LibraryKeys.loan(SCHOOL, LOAN)]: loanRow('2026-12-16') };
    const { service, audit } = build(rows);
    await service.returnCopy(SCHOOL, 'B1', ctx);
    expect(audit.commit.mock.calls[0][2].some((i: any) => i.Update?.UpdateExpression === 'ADD openLoans :minus')).toBe(false);
    expect(await code(build({ ...rows, ...holdsRow(1) }, { commitError: cancelled(4) }).service.returnCopy(SCHOOL, 'B1', ctx))).toBe('LIBRARY_LOAN_CHANGED');
  });

  it('a teacher lists only their own students\' loans and fines; no staff borrowers', async () => {
    flags({ acadLibrary: 'on' });
    at('2026-12-16T06:00:00Z');
    const mine = { loanId: LOAN, dueOn: '2026-12-13', barcode: 'B1', title: 'T', borrowerType: 'student', borrowerId: STUDENT, issuedOn: '2026-12-01' };
    const items = [mine, { ...mine, loanId: 'x', borrowerId: 'other-student' }, { ...mine, loanId: 'y', borrowerType: 'staff', borrowerId: STAFF }];
    const teacher = { type: 'section', schoolId: SCHOOL, role: 'Teacher', studentIds: [STUDENT] };
    expect((await build({}, { queryItems: items, scope: teacher }).service.overdue(SCHOOL, ctx)).items.map((i) => i.loanId)).toEqual([LOAN]);
    expect((await build({}, { queryItems: items, scope: teacher }).service.fines(SCHOOL, undefined, ctx)).items).toHaveLength(1);
    expect((await build({}, { queryItems: items }).service.overdue(SCHOOL, ctx)).items).toHaveLength(3);
  });

  it('a copy on loan cannot be marked lost or withdrawn', async () => {
    flags({ acadLibrary: 'on' });
    const { service } = build({ [copyRow('on_loan', LOAN).entityKey]: copyRow('on_loan', LOAN) });
    expect(await code(service.setCopyStatus(TITLE, COPY, { schoolId: SCHOOL, status: 'lost', reason: 'Missing' }, ctx))).toBe('LIBRARY_COPY_ON_LOAN');
    const shelf = build({ [copyRow('available').entityKey]: copyRow('available') });
    expect((await shelf.service.setCopyStatus(TITLE, COPY, { schoolId: SCHOOL, status: 'lost', reason: 'Missing' }, ctx)).status).toBe('lost');
  });
});
