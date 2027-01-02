/** A money write sent twice, at once or after a half-finished run, moves money once. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';

jest.mock('../../microservices/finance/src/common/flags/finance-flags', () => {
  const real = jest.requireActual('../../microservices/finance/src/common/flags/finance-flags');
  const on = new Set(['finCheques', 'finPageReads']);
  return { ...real, financeFlagOn: async (key: string) => on.has(key), financeSwitchOn: async (key: string) => key === 'finChargeAdjustments' };
});

import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { CreditNotesService } from '../../microservices/finance/src/credit-notes/credit-notes.service';
import { DashboardService } from '../../microservices/finance/src/dashboard/dashboard.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { PaymentsService } from '../../microservices/finance/src/payments/payments.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { STUB_TIME_ZONE, financeEventsStub, financeIdentityStub } from './finance-stubs';

import { EnrollmentBillingService } from '../../microservices/finance/src/webhooks/enrollment-billing.service';
import { ProRateService } from '../../microservices/finance/src/common/services/pro-rate.service';
import { RefundsService } from '../../microservices/finance/src/refunds/refunds.service';
import { assertBooks } from './finance-books';
const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-doubled-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110c3';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220c3';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555550c3';
const admin = { tenantId: TENANT, userId: 'admin-1', email: 'admin@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;
const day = (n: number) => {
  const d = new Date(`${localIsoDate(STUB_TIME_ZONE)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('doubled, retried and half-finished money writes (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  let accounts: StudentAccountsService;
  let dashboard: DashboardService;
  let credits: CreditNotesService;
  let refunds: RefundsService;
  let enrolments: EnrollmentBillingService;
  let feeId: string;
  let n = 0;
  const students: string[] = [];

  beforeAll(async () => {
    process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true';
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    const gsi = (i: number) => ({
      IndexName: `GSI${i}`,
      KeySchema: [{ AttributeName: `gsi${i}pk`, KeyType: 'HASH' as const }, { AttributeName: `gsi${i}sk`, KeyType: 'RANGE' as const }],
      Projection: { ProjectionType: 'ALL' as const },
    });
    await raw.send(new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: ['tenantId', 'entityKey', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk'].map((a) => ({ AttributeName: a, AttributeType: 'S' as const })),
      GlobalSecondaryIndexes: [gsi(1), gsi(2)],
    }));
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);

    const info = (studentId: string) => ({ studentId, schoolId: SCHOOL, firstName: 'Made-up', lastName: 'Student', gradeLevel: '5' });
    const identity = financeIdentityStub({
      getStudentInfo: jest.fn(async (studentId: string) => info(studentId)),
      getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
      getStudentClassSections: jest.fn().mockResolvedValue(new Map()),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: '2083', startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true }]),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: unknown) => u) } as any;
    const settings = { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null), getCalendarSystem: jest.fn().mockResolvedValue('bikram_sambat') } as any;
    const fees = new FeeStructuresService(ddb, events, identity);
    accounts = new StudentAccountsService(ddb, identity);
    const sequence = new SequenceService();
    invoices = new InvoicesService(ddb, events, identity, settings, sequence, fees, accounts, logo);
    payments = new PaymentsService(
      ddb, events, sequence, invoices, accounts,
      { hasAdapter: jest.fn().mockReturnValue(false) } as any,
      { getEntity: jest.fn().mockResolvedValue(null) } as any,
      identity, logo,
    );
    credits = new CreditNotesService(ddb, events, identity, invoices);
    refunds = new RefundsService(ddb, payments, identity);
    dashboard = new DashboardService(ddb, identity, settings);
    enrolments = new EnrollmentBillingService(fees, invoices, accounts, new ProRateService(), events, identity);
    await fees.create(SCHOOL, {
      name: 'Admission', feeType: 'admission', amount: 2_000, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], autoApplyOnEnrollment: true,
    } as any, admin);
    feeId = (await fees.create(SCHOOL, {
      name: 'Tuition', feeType: 'tuition', amount: 10_000, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [],
    } as any, admin)).id;
  }, 60_000);

  afterAll(async () => {
    await raw?.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw?.destroy();
    delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    jest.restoreAllMocks();
  });

  const newStudent = () => {
    const id = `cccccccc-3333-4333-8333-${String(++n).padStart(12, '0')}`;
    students.push(id);
    return id;
  };
  const run = (studentIds: string[], period: string) => invoices.generateBulk(SCHOOL, {
    selectionMode: 'students', studentIds, feeStructureIds: [feeId],
    academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: period, dueDate: day(10), notes: period,
  } as any, admin);
  const billsOf = async (studentId: string) => (await invoices.list(SCHOOL, admin, { studentId } as any)).items as any[];
  const account = async (studentId: string) => (await accounts.list(SCHOOL, admin, { studentId } as any)).items[0] as any;
  const books = (studentId: string) => assertBooks({ doc, table: TABLE, tenantId: TENANT, schoolId: SCHOOL, studentId });
  /** A student with one issued bill of 10,000. */
  const billed = async () => {
    const studentId = newStudent();
    const r = await run([studentId], 'Term 1');
    await invoices.bulkIssue(SCHOOL, r.invoiceIds, admin);
    return { studentId, invoiceId: r.invoiceIds[0]! };
  };
  const cash = (invoiceId: string, amount: number, idempotencyKey?: string) =>
    payments.recordManualPayment(SCHOOL, { invoiceId, amount, gateway: 'cash', idempotencyKey } as any, admin);
  const settle = async <T,>(calls: Array<Promise<T>>) => {
    const all = await Promise.allSettled(calls);
    return {
      ok: all.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])),
      refused: all.flatMap((r) => (r.status === 'rejected' ? [r.reason] : [])),
    };
  };
  const together = <T,>(times: number, call: () => Promise<T>) => settle(Array.from({ length: times }, call));
  const uuid = () => randomUUID();

  describe('billing', () => {
    it('two runs at once make one bill per student', async () => {
      const ids = [newStudent(), newStudent(), newStudent()];
      await together(2, () => run(ids, 'Term 1'));
      for (const s of ids) expect(await billsOf(s)).toHaveLength(1);
    });

    it('a run repeated after it finished bills nobody again', async () => {
      const ids = [newStudent(), newStudent()];
      await run(ids, 'Term 1');
      await run(ids, 'Term 1');
      for (const s of ids) expect(await billsOf(s)).toHaveLength(1);
    });

    it('issuing the same bills twice at once charges once', async () => {
      const s = newStudent();
      const r = await run([s], 'Term 1');
      await together(2, () => invoices.bulkIssue(SCHOOL, r.invoiceIds, admin));
      expect((await account(s)).balance).toBe(10_000);
      await books(s);
    });

    it('one bill made twice at once through the single-bill call', async () => {
      const s = newStudent();
      const dto = { studentId: s, feeStructureIds: [feeId], academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: 'Term 1', dueDate: day(10) } as any;
      await together(2, () => invoices.generate(SCHOOL, dto, admin));
      expect(await billsOf(s)).toHaveLength(1);
    });

    it('a run that stops halfway is finished by running it again', async () => {
      const ids = [newStudent(), newStudent(), newStudent(), newStudent()];
      const real = ddb.transactWrite.bind(ddb);
      let writes = 0;
      const spy = jest.spyOn(ddb, 'transactWrite').mockImplementation(async (...args: any[]) => {
        if (++writes >= 3) throw new Error('the process stopped');
        return (real as any)(...args);
      });
      await run(ids, 'Term 1').catch(() => undefined);
      spy.mockRestore();
      const made = (await Promise.all(ids.map(billsOf))).map((b) => b.length);
      expect(made.reduce((a, b) => a + b, 0)).toBeLessThan(4);
      const again = await run(ids, 'Term 1');
      expect(again.errors).toEqual([]);
      for (const s of ids) expect(await billsOf(s)).toHaveLength(1);
      const all = (await Promise.all(ids.map(billsOf))).map((b) => b[0]!.id);
      await invoices.bulkIssue(SCHOOL, all, admin);
      for (const s of ids) await books(s);
    });
  });

  describe('runs that stop halfway', () => {
    /** Lets `good` transactions through, then fails every one after. */
    const stopAfter = (good: number) => {
      const real = ddb.transactWrite.bind(ddb);
      let writes = 0;
      return jest.spyOn(ddb, 'transactWrite').mockImplementation(async (...args: Parameters<typeof real>) => {
        if (++writes > good) throw new Error('the process stopped');
        return real(...args);
      });
    };

    it('issuing is finished by issuing again, and nobody is charged twice', async () => {
      const ids = [newStudent(), newStudent(), newStudent(), newStudent()];
      const made = await run(ids, 'Term 1');
      const spy = stopAfter(2);
      const first = await invoices.bulkIssue(SCHOOL, made.invoiceIds, admin);
      spy.mockRestore();
      expect(first.issued).toBeLessThan(4);
      for (const s of ids) await books(s);
      await invoices.bulkIssue(SCHOOL, made.invoiceIds, admin);
      for (const s of ids) {
        expect((await account(s)).balance).toBe(10_000);
        await books(s);
      }
    });
  });

  describe('enrolment', () => {
    const enrol = (studentId: string) => enrolments.handleEnrollment({
      tenantId: TENANT, schoolId: SCHOOL, studentId, gradeLevel: '5', academicYearId: YEAR_ID, enrollmentId: `made-up-${studentId}`,
      enrollmentType: 'new_admission', entrySource: 'admission', enrollmentDate: '2026-04-20',
    } as any, admin);

    it('the same enrolment delivered twice at once bills once', async () => {
      const s = newStudent();
      await together(2, () => enrol(s));
      await enrol(s);
      expect(await billsOf(s)).toHaveLength(1);
      await books(s);
    });
  });

  describe('payment', () => {
    it('five sends with one key take the money once', async () => {
      const b = await billed();
      const key = uuid();
      await together(5, () => cash(b.invoiceId, 4_000, key));
      await cash(b.invoiceId, 4_000, key);
      expect((await account(b.studentId)).balance).toBe(6_000);
      await books(b.studentId);
    });

    it('two full payments of one bill at once: one is taken', async () => {
      const b = await billed();
      // Two cashiers: the same cashier sending it twice is one payment sent again (below).
      const r = await settle([admin, { ...admin, userId: 'admin-2' }].map((who) =>
        payments.recordManualPayment(SCHOOL, { invoiceId: b.invoiceId, amount: 10_000, gateway: 'cash' } as any, who)));
      expect(r.ok).toHaveLength(1);
      expect((await account(b.studentId)).balance).toBe(0);
      await books(b.studentId);
    });

    it('a write that fails takes nothing, and the same key then works', async () => {
      const b = await billed();
      const key = uuid();
      const spy = jest.spyOn(ddb, 'transactWrite').mockRejectedValueOnce(new Error('the process stopped'));
      await expect(cash(b.invoiceId, 4_000, key)).rejects.toThrow();
      spy.mockRestore();
      await books(b.studentId);
      expect((await account(b.studentId)).balance).toBe(10_000);
      await cash(b.invoiceId, 4_000, key);
      expect((await account(b.studentId)).balance).toBe(6_000);
      await books(b.studentId);
    });

    it('a void sent twice at once reverses once', async () => {
      const b = await billed();
      const p = await cash(b.invoiceId, 4_000);
      const r = await together(2, () => payments.voidPayment(SCHOOL, p.id, 'Made-up void', admin));
      expect(r.ok).toHaveLength(1);
      expect((await account(b.studentId)).balance).toBe(10_000);
      await books(b.studentId);
    });
  });

  describe('a payment sent again with a new key, as the web does after a reopened form', () => {
    const send = (bill: { invoiceId: string }, over: Record<string, unknown> = {}, as = admin) =>
      payments.recordManualPayment(SCHOOL, {
        invoiceId: bill.invoiceId, amount: 4_000, gateway: 'cash', paidDate: day(0), idempotencyKey: uuid(), ...over,
      } as any, as);
    const paidOn = async (studentId: string) => (await billsOf(studentId))[0].amountPaid;
    const serial = (p: { receiptNumber?: string | null }) => Number(p.receiptNumber!.match(/\d+$/)![0]);

    it('returns the first payment, with its receipt number, and takes no second number', async () => {
      const bill = await billed();
      const first = await send(bill);
      const key = uuid();
      const again = await send(bill, { idempotencyKey: key });
      expect(again.id).toBe(first.id);
      expect(again.receiptNumber).toBe(first.receiptNumber);
      expect((await send(bill, { idempotencyKey: key })).id).toBe(first.id);
      expect(await paidOn(bill.studentId)).toBe(4_000);
      expect(serial(await send(await billed()))).toBe(serial(first) + 1);
      await books(bill.studentId);
    });

    it('answers a resent full payment with it, not with "already paid"', async () => {
      const bill = await billed();
      const first = await send(bill, { amount: 10_000 });
      expect((await send(bill, { amount: 10_000 })).id).toBe(first.id);
    });

    it('takes the money once when both arrive together', async () => {
      const bill = await billed();
      const { ok } = await together(2, () => send(bill));
      expect(new Set(ok.map((p) => p.id)).size).toBe(1);
      expect(await paidOn(bill.studentId)).toBe(4_000);
      await books(bill.studentId);
    });

    it('takes a payment that differs in anything', async () => {
      const bill = await billed();
      const base = { amount: 1_000 };
      await send(bill, base);
      await send(bill, { amount: 1_001 });
      await send(bill, { ...base, gateway: 'bank_transfer' });
      await send(bill, { ...base, paidDate: day(-1) });
      await send(bill, { ...base, referenceNumber: 'R-1' });
      await send(bill, { ...base, referenceNumber: 'R-2' });
      await send(bill, { ...base, notes: 'second instalment' });
      await send(bill, base, { ...admin, userId: 'admin-2' });
      expect(await paidOn(bill.studentId)).toBe(8_001);
      await books(bill.studentId);
    });

    it('takes the same payment again after five minutes', async () => {
      const bill = await billed();
      const first = await send(bill);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1_000);
      const second = await send(bill);
      clock.mockRestore();
      expect(second.id).not.toBe(first.id);
      expect(await paidOn(bill.studentId)).toBe(8_000);
    });

    it('replays a partially refunded payment with a fresh key without collecting again', async () => {
      const bill = await billed();
      const first = await send(bill);
      await payments.refund(SCHOOL, first.id, {
        amount: 1_000, reason: 'Returned cash', mode: 'return_money', idempotencyKey: uuid(),
      }, admin);

      const key = uuid();
      const again = await send(bill, { idempotencyKey: key });
      expect(again.id).toBe(first.id);
      expect(again.receiptNumber).toBe(first.receiptNumber);
      expect(again.status).toBe('partially_refunded');
      expect(again.invoiceAmountDue).toBe(7_000);
      expect((await send(bill, { idempotencyKey: key })).id).toBe(first.id);
      expect(await paidOn(bill.studentId)).toBe(3_000);
      expect((await account(bill.studentId)).balance).toBe(7_000);
      expect(serial(await send(await billed()))).toBe(serial(first) + 1);
      await books(bill.studentId);
    });

    it('takes a fresh payment once the first has been fully refunded', async () => {
      const bill = await billed();
      const first = await send(bill);
      await payments.refund(SCHOOL, first.id, {
        amount: 4_000, reason: 'Returned cash', mode: 'return_money', idempotencyKey: uuid(),
      }, admin);

      const replacement = await send(bill);
      expect(replacement.id).not.toBe(first.id);
      expect((await send(bill)).id).toBe(replacement.id);
      expect(await paidOn(bill.studentId)).toBe(4_000);
      await books(bill.studentId);
    });

    it('takes it again once the first is voided, then guards the new one', async () => {
      const bill = await billed();
      const first = await send(bill);
      await payments.voidPayment(SCHOOL, first.id, 'entered on the wrong bill', admin);
      const second = await send(bill);
      expect(second.id).not.toBe(first.id);
      expect((await send(bill)).id).toBe(second.id);
      expect(await paidOn(bill.studentId)).toBe(4_000);
      await books(bill.studentId);
    });

    it('covers one payment across several bills', async () => {
      const one = await billed();
      const two = await billed();
      const many = () => payments.recordManualPayment(SCHOOL, {
        amount: 3_000, gateway: 'cash', paidDate: day(0), idempotencyKey: uuid(),
        applications: [{ invoiceId: one.invoiceId, amount: 1_000 }, { invoiceId: two.invoiceId, amount: 2_000 }],
      } as any, admin);
      const { ok } = await together(2, many);
      expect(new Set(ok.map((p) => p.id)).size).toBe(1);
      expect((await many()).receiptNumber).toBe(ok[0]!.receiptNumber);
      expect(await paidOn(one.studentId)).toBe(1_000);
      expect(await paidOn(two.studentId)).toBe(2_000);
      await books(one.studentId);
      await books(two.studentId);
    });
  });

  describe('refund', () => {
    const paid = async (amount = 10_000) => {
      const b = await billed();
      return { ...b, payment: await cash(b.invoiceId, amount) };
    };
    const refundedOf = async (studentId: string, paymentId: string) => {
      const rows = (await payments.listBySchool(SCHOOL, admin, {})).items as any[];
      return (rows.find((p) => p.id === paymentId).refunds ?? []).reduce((a: number, r: any) => a + r.amount, 0);
    };
    const direct = (paymentId: string, amount: number, key?: string) =>
      payments.refund(SCHOOL, paymentId, { amount, reason: 'Made-up refund', mode: 'return_money', idempotencyKey: key } as any, admin);

    it('five sends with one key pay back once', async () => {
      const p = await paid();
      const key = uuid();
      await together(5, () => direct(p.payment.id, 3_000, key));
      await direct(p.payment.id, 3_000, key);
      expect(await refundedOf(p.studentId, p.payment.id)).toBe(3_000);
      await books(p.studentId);
    });

    it('two refunds at once never pay back more than was paid', async () => {
      const p = await paid();
      await settle([direct(p.payment.id, 7_000, uuid()), direct(p.payment.id, 7_000, uuid())]);
      expect(await refundedOf(p.studentId, p.payment.id)).toBe(7_000);
      await books(p.studentId);
    });

    it('a refund request sent twice with one key is one request', async () => {
      const p = await paid();
      const dto = { paymentId: p.payment.id, invoiceId: p.invoiceId, amount: 3_000, reason: 'Made-up', idempotencyKey: uuid() } as any;
      const r = await together(2, () => refunds.create(SCHOOL, dto, admin));
      expect(new Set(r.ok.map((x: any) => x.id)).size).toBe(1);
    });

    it('requests made at once never ask back more than was paid', async () => {
      const p = await paid();
      const ask = () => refunds.create(SCHOOL, { paymentId: p.payment.id, invoiceId: p.invoiceId, amount: 7_000, reason: 'Made-up', idempotencyKey: uuid() } as any, admin);
      const r = await together(2, ask);
      expect(r.ok).toHaveLength(1);
      expect(r.refused[0]).toMatchObject({ response: { code: 'CONCURRENT_UPDATE' } });
    });
  });

  describe('credit', () => {
    const note = async (studentId: string, amount = 1_000, idempotencyKey?: string) =>
      credits.create(SCHOOL, { idempotencyKey, studentId, amount, type: 'scholarship', description: 'Made-up credit', effectiveDate: day(0) } as any, admin);

    it('applying with one key twice at once credits once', async () => {
      const b = await billed();
      const c = await note(b.studentId);
      const dto = { invoiceId: b.invoiceId, amount: 1_000, idempotencyKey: uuid() } as any;
      await together(2, () => credits.apply(SCHOOL, c.id, dto, admin));
      expect((await account(b.studentId)).balance).toBe(9_000);
      await books(b.studentId);
    });

    it('two applications at once never use more than the note holds', async () => {
      const b = await billed();
      const c = await note(b.studentId);
      const r = await together(2, () => credits.apply(SCHOOL, c.id, { invoiceId: b.invoiceId, amount: 1_000, idempotencyKey: uuid() } as any, admin));
      expect(r.ok).toHaveLength(1);
      expect((await account(b.studentId)).balance).toBe(9_000);
      await books(b.studentId);
    });

    it('a credit note sent twice with one key makes one note', async () => {
      const b = await billed();
      const idempotencyKey = uuid();
      await together(2, () => note(b.studentId, 1_000, idempotencyKey));
      await note(b.studentId, 1_000, idempotencyKey);
      const mine = (await credits.list(SCHOOL, admin, {})).items.filter((c: any) => c.studentId === b.studentId);
      expect(mine).toHaveLength(1);
    });

    const notesOf = async (studentId: string) =>
      (await credits.list(SCHOOL, admin, {})).items.filter((c: any) => c.studentId === studentId && c.status !== 'cancelled');

    it('a credit note sent twice with no key, as the live web sends it, makes one note', async () => {
      const b = await billed();
      const sent = await together(2, () => note(b.studentId));
      expect(sent.refused).toEqual([]);
      const again = await note(b.studentId);
      expect([sent.ok[1]!.id, again.id]).toEqual([sent.ok[0]!.id, sent.ok[0]!.id]);
      expect(await notesOf(b.studentId)).toHaveLength(1);
    });

    it('notes with no key that differ in any field are separate notes', async () => {
      const b = await billed();
      await note(b.studentId);
      await note(b.studentId, 999);
      await credits.create(SCHOOL, { studentId: b.studentId, amount: 1_000, type: 'scholarship', description: 'Another made-up reason', effectiveDate: day(0) } as any, admin);
      expect(await notesOf(b.studentId)).toHaveLength(3);
    });

    it('the same note can be made again once it is cancelled, or after two minutes', async () => {
      const b = await billed();
      const first = await note(b.studentId);
      await credits.cancel(SCHOOL, first.id, admin);
      const second = await note(b.studentId);
      expect(second.id).not.toBe(first.id);
      const later = Date.now() + 2 * 60 * 1000 + 1;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        expect((await note(b.studentId)).id).not.toBe(second.id);
      } finally {
        clock.mockRestore();
      }
      expect(await notesOf(b.studentId)).toHaveLength(2);
    });
  });

  it('after all of it, the school adds up: accounts, bills and the overview', async () => {
    let owed = 0;
    for (const s of students) {
      const a = await account(s);
      if (!a) continue;
      await books(s);
      const due = (await billsOf(s)).filter((i) => ['issued', 'partially_paid', 'overdue'].includes(i.status)).reduce((x, i) => x + i.amountDue, 0);
      expect(a.balance).toBe(due);
      owed += a.balance;
    }
    const summary = (await dashboard.getSummary(SCHOOL, admin, { academicYear: '2083' } as any)) as any;
    expect(summary.outstanding).toBe(owed);
  });
});
