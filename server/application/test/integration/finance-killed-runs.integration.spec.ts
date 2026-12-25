/**
 * A money write whose process is killed before any one of its database writes,
 * and then run again, ends where an uninterrupted run ends.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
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
import { BulkInvoiceGenerateWorker } from '../../microservices/finance/src/bulk-ops/workers/bulk-invoice-generate.worker';
import { DdbSchoolLock } from '../../microservices/finance/src/bulk-ops/util/ddb-school-lock';
import { FinanceJobsService } from '../../microservices/finance/src/bulk-ops/finance-jobs.service';
import { FinanceAuditService } from '../../microservices/finance/src/common/services/finance-audit.service';
import { DiscountRulesService } from '../../microservices/finance/src/discount-rules/discount-rules.service';
import { InstalmentPlansService } from '../../microservices/finance/src/instalment-plans/instalment-plans.service';
import { MoneyRequestsService } from '../../microservices/finance/src/money-requests/money-requests.service';
const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-killed-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-1111111110d4';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-2222222220d4';
const YEAR_ID = 'eeeeeeee-5555-4555-8555-5555555550d4';
const admin = { tenantId: TENANT, userId: 'admin-1', email: 'admin@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId: SCHOOL } as any;
const WRITES = new Set(['PutCommand', 'UpdateCommand', 'DeleteCommand', 'TransactWriteCommand', 'BatchWriteCommand']);
const day = (n: number) => {
  const d = new Date(`${localIsoDate(STUB_TIME_ZONE)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('money writes killed part way and run again (DynamoDB Local)', () => {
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
  let admissionId: string;
  let n = 0;
  let jobs: FinanceJobsService;
  let generateWorker: (lockClockAheadMs?: number) => BulkInvoiceGenerateWorker;
  let requests: MoneyRequestsService;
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
    admissionId = (await fees.create(SCHOOL, {
      name: 'Admission', feeType: 'admission', amount: 2_000, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], autoApplyOnEnrollment: true,
    } as any, admin)).id;
    feeId = (await fees.create(SCHOOL, {
      name: 'Tuition', feeType: 'tuition', amount: 10_000, frequency: 'one_time', academicYear: '2083', academicYearId: YEAR_ID,
      currency: 'NPR', taxRate: 0, taxType: 'none', gradeLevels: [], enrollmentTypes: [],
    } as any, admin)).id;
    const audit = new FinanceAuditService(ddb);
    jobs = new FinanceJobsService(ddb, audit);
    generateWorker = (lockClockAheadMs = 0) => new BulkInvoiceGenerateWorker(
      jobs, invoices, sequence, identity, fees, settings, ddb,
      new DdbSchoolLock(ddb, { now: () => Date.now() + lockClockAheadMs, waitMs: 0 }),
    );
    const plans = new InstalmentPlansService(ddb, identity, audit);
    requests = new MoneyRequestsService(ddb, identity, credits, invoices, payments, plans, new DiscountRulesService(ddb, events, identity));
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
  const uuid = () => randomUUID();

  /** Runs `act`, killing the process at its k-th database write: that write and every call after it fail. */
  const killedAt = async (k: number, act: () => Promise<unknown>) => {
    const real = doc.send.bind(doc) as (...args: any[]) => Promise<any>;
    let writes = 0;
    let dead = false;
    const spy = jest.spyOn(doc, 'send').mockImplementation((async (command: any, ...rest: any[]) => {
      if (!dead && WRITES.has(command.constructor.name) && ++writes === k) dead = true;
      if (dead) throw new Error('the process was killed');
      return real(command, ...rest);
    }) as any);
    try {
      await act().catch(() => undefined);
    } finally {
      spy.mockRestore();
    }
    return dead;
  };

  /**
   * For every write `act` makes: kill it there, run it again, check. The last
   * turn is not killed, so it checks a finished run sent a second time.
   * Returns the number of writes.
   */
  const atEveryWrite = async <C,>(setup: () => Promise<C>, act: (c: any) => Promise<unknown>, check: (c: C) => Promise<void>) => {
    for (let k = 1; k <= 40; k++) {
      const c = await setup();
      const died = await killedAt(k, () => act(c));
      const again = await act(c).then(() => 'ok', (e: Error) => e.message);
      try {
        await check(c);
      } catch (err) {
        throw new Error(`killed at write ${k}; the second run said: ${again}\n${(err as Error).message}`);
      }
      if (!died) return k - 1;
    }
    throw new Error('more than 40 writes');
  };

  const paymentsOf = async (studentId: string) =>
    ((await payments.listBySchool(SCHOOL, admin, {})).items as any[]).filter((p) => p.studentId === studentId);
  const owes = async (studentId: string, amount: number) => {
    expect((await account(studentId)).balance).toBe(amount);
    await books(studentId);
  };
  const paid = async (amount = 10_000) => {
    const b = await billed();
    return { ...b, payment: await cash(b.invoiceId, amount) };
  };
  const oneBillEach = async (ids: string[]) => {
    for (const s of ids) expect(await billsOf(s)).toHaveLength(1);
  };

  describe('billing', () => {
    it('one bill', async () => {
      const writes = await atEveryWrite(
        async () => newStudent(),
        (s) => invoices.generate(SCHOOL, { studentId: s, feeStructureIds: [feeId], academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: 'Term 1', dueDate: day(10) } as any, admin),
        (s) => oneBillEach([s]),
      );
      expect(writes).toBeGreaterThan(0);
    });

    it('a bulk run', async () => {
      const writes = await atEveryWrite(
        async () => [newStudent(), newStudent()],
        (ids) => run(ids, 'Term 1'),
        oneBillEach,
      );
      expect(writes).toBeGreaterThan(1);
    });

    it('issuing', async () => {
      const writes = await atEveryWrite(
        async () => {
          const ids = [newStudent(), newStudent()];
          return { ids, invoiceIds: (await run(ids, 'Term 1')).invoiceIds };
        },
        (c) => invoices.bulkIssue(SCHOOL, c.invoiceIds, admin),
        async (c) => {
          for (const s of c.ids) await owes(s, 10_000);
        },
      );
      expect(writes).toBeGreaterThan(1);
    });

    it('a background bulk run, then submitted again', async () => {
      const writes = await atEveryWrite(
        async () => ({ ids: [newStudent(), newStudent()], sent: 0 }),
        async (c) => {
          const jobId = ((await jobs.create({ schoolId: SCHOOL, operatorId: admin.userId, jobType: 'bulk_invoice_generate', requested: c.ids.length } as any, admin)) as any).jobId;
          // The second submission comes after the dead job's school lock has run out.
          await generateWorker(c.sent++ * 17 * 60_000).run(jobId, {
            schoolId: SCHOOL, resolvedStudentIds: c.ids, selectionMode: 'students', studentIds: c.ids, feeStructureIds: [feeId],
            academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: 'Term 1', dueDate: day(10),
          } as any, { ...admin });
          const job = await jobs.get(jobId, admin);
          if (job?.status !== 'succeeded') throw new Error(`job ${job?.status}: ${JSON.stringify(job)}`);
        },
        (c) => oneBillEach(c.ids),
      );
      expect(writes).toBeGreaterThan(5);
    }, 60_000);

    it('an enrolment delivered again', async () => {
      const writes = await atEveryWrite(
        async () => newStudent(),
        (s) => enrolments.handleEnrollment({
          tenantId: TENANT, schoolId: SCHOOL, studentId: s, gradeLevel: '5', academicYearId: YEAR_ID, enrollmentId: `made-up-${s}`,
          enrollmentType: 'new_admission', entrySource: 'admission', enrollmentDate: '2026-04-20',
        } as any, admin),
        async (s) => {
          await oneBillEach([s]);
          await books(s);
        },
      );
      expect(writes).toBeGreaterThan(0);
    });

    it('cancelling a bill', async () => {
      await atEveryWrite(
        billed,
        (b) => invoices.update(SCHOOL, b.invoiceId, { status: 'cancelled', reason: 'Made-up' } as any, admin),
        async (b) => {
          expect((await billsOf(b.studentId))[0].status).toBe('cancelled');
          await owes(b.studentId, 0);
        },
      );
    });

    it('bringing in an old balance', async () => {
      const writes = await atEveryWrite(
        async () => newStudent(),
        (s) => accounts.importOpeningBalances(SCHOOL, { asOf: day(-1), rows: [{ row: 1, studentId: s, amount: 5_000 }] } as any, admin),
        async (s) => {
          expect((await account(s)).openingBalance).toBe(5_000);
          await owes(s, 5_000);
        },
      );
      expect(writes).toBeGreaterThan(0);
    });
  });

  describe('money taken', () => {
    const oneReceipt = async (studentId: string) => {
      const rows = await paymentsOf(studentId);
      expect(rows).toHaveLength(1);
      expect(rows[0].receiptNumber).toBeTruthy();
      await owes(studentId, 6_000);
    };

    it('cash', async () => {
      const writes = await atEveryWrite(
        async () => ({ ...(await billed()), key: uuid() }),
        (c) => cash(c.invoiceId, 4_000, c.key),
        (c) => oneReceipt(c.studentId),
      );
      expect(writes).toBeGreaterThan(0);
    });

    it('cash over two bills', async () => {
      await atEveryWrite(
        async () => {
          const b = await billed();
          const second = await invoices.generate(SCHOOL, {
            studentId: b.studentId, feeStructureIds: [admissionId], academicYear: '2083', academicYearId: YEAR_ID, billingPeriod: 'Term 1', dueDate: day(10),
          } as any, admin) as any;
          await invoices.bulkIssue(SCHOOL, [second.id], admin);
          return { ...b, secondId: second.id as string, key: uuid() };
        },
        (c) => payments.recordManualPayment(SCHOOL, {
          amount: 11_000, gateway: 'cash', idempotencyKey: c.key,
          applications: [{ invoiceId: c.invoiceId, amount: 10_000 }, { invoiceId: c.secondId, amount: 1_000 }],
        } as any, admin),
        async (c) => {
          expect(await paymentsOf(c.studentId)).toHaveLength(1);
          await owes(c.studentId, 1_000);
        },
      );
    });

    const cheque = (c: { invoiceId: string; key: string }) => payments.recordManualPayment(SCHOOL, {
      invoiceId: c.invoiceId, amount: 4_000, gateway: 'cheque', idempotencyKey: c.key, chequeNumber: '000123', bankName: 'Sample Bank', chequeDate: day(0),
    } as any, admin);

    it('a cheque', async () => {
      await atEveryWrite(async () => ({ ...(await billed()), key: uuid() }), cheque, (c) => oneReceipt(c.studentId));
    });

    const chequeTaken = async () => {
      const b = { ...(await billed()), key: uuid() };
      return { ...b, payment: await cheque(b) };
    };

    it('a cheque cleared', async () => {
      await atEveryWrite(
        chequeTaken,
        (c) => payments.setChequeClearance(SCHOOL, c.payment.id, { outcome: 'cleared' } as any, admin),
        async (c) => {
          expect((await paymentsOf(c.studentId))[0].clearance).toBe('cleared');
          await owes(c.studentId, 6_000);
        },
      );
    });

    it('a cheque bounced', async () => {
      await atEveryWrite(
        chequeTaken,
        (c) => payments.setChequeClearance(SCHOOL, c.payment.id, { outcome: 'bounced', reason: 'Made-up' } as any, admin),
        async (c) => {
          expect((await paymentsOf(c.studentId))[0].clearance).toBe('bounced');
          await owes(c.studentId, 10_000);
        },
      );
    });
  });

  describe('money reversed', () => {
    it('a void', async () => {
      const writes = await atEveryWrite(
        () => paid(4_000),
        (p) => payments.voidPayment(SCHOOL, p.payment.id, 'Made-up void', admin),
        (p) => owes(p.studentId, 10_000),
      );
      expect(writes).toBeGreaterThan(0);
    });

    const refundedOnce = (amount: number) => async (p: { studentId: string; payment: { id: string } }) => {
      const row = (await paymentsOf(p.studentId))[0];
      expect((row.refunds ?? []).map((r: any) => r.amount)).toEqual([amount]);
      await books(p.studentId);
    };

    it('a refund', async () => {
      const writes = await atEveryWrite(
        async () => ({ ...(await paid()), key: uuid() }),
        (p) => payments.refund(SCHOOL, p.payment.id, { amount: 3_000, reason: 'Made-up', mode: 'return_money', idempotencyKey: p.key } as any, admin),
        refundedOnce(3_000),
      );
      expect(writes).toBeGreaterThan(0);
    });

    it('completing a refund request', async () => {
      const writes = await atEveryWrite(
        async () => {
          const p = await paid();
          const request = await refunds.create(SCHOOL, { paymentId: p.payment.id, invoiceId: p.invoiceId, amount: 3_000, reason: 'Made-up' } as any, admin);
          await refunds.approve(SCHOOL, request.id, admin);
          await refunds.process(SCHOOL, request.id, admin);
          return { ...p, requestId: request.id };
        },
        (p) => refunds.complete(SCHOOL, p.requestId, admin),
        async (p) => {
          await refundedOnce(3_000)(p);
          const mine = (await refunds.list(SCHOOL, admin, {})).items.find((r: any) => r.id === p.requestId) as any;
          expect(mine.status).toBe('completed');
        },
      );
      expect(writes).toBeGreaterThan(0);
    });

    it('a credit applied', async () => {
      const writes = await atEveryWrite(
        async () => {
          const b = await billed();
          const note = await credits.create(SCHOOL, { studentId: b.studentId, amount: 1_000, type: 'scholarship', description: 'Made-up credit', effectiveDate: day(0) } as any, admin);
          return { ...b, noteId: note.id, key: uuid() };
        },
        (c) => credits.apply(SCHOOL, c.noteId, { invoiceId: c.invoiceId, amount: 1_000, idempotencyKey: c.key } as any, admin),
        (c) => owes(c.studentId, 9_000),
      );
      expect(writes).toBeGreaterThan(0);
    });
  });

  describe('a principal approves a request', () => {
    /** A request is only for a payment whose day has passed. */
    const passDay = (paymentId: string) => doc.send(new UpdateCommand({
      TableName: TABLE, Key: { tenantId: TENANT, entityKey: `PAYMENT#${SCHOOL}#${paymentId}` },
      UpdateExpression: 'SET paidAt = :then, createdAt = :then', ExpressionAttributeValues: { ':then': '2026-04-20T06:00:00.000Z' },
      ConditionExpression: 'attribute_exists(entityKey)',
    }));
    /** A killed approval stays `approving`; ten minutes later it can be approved again. */
    const age = async (requestId: string) => {
      const key = { tenantId: TENANT, entityKey: `MONEY_REQUEST#${SCHOOL}#${requestId}` };
      const row = (await doc.send(new GetCommand({ TableName: TABLE, Key: key }))).Item;
      if (row?.status === 'approving') {
        await doc.send(new UpdateCommand({ TableName: TABLE, Key: key, UpdateExpression: 'SET updatedAt = :then', ExpressionAttributeValues: { ':then': '2000-01-01T00:00:00.000Z' } }));
      }
      return row;
    };
    const approve = async (c: { requestId: string }) => {
      await age(c.requestId);
      return requests.approve(SCHOOL, c.requestId, undefined, { ...admin });
    };
    const approved = async (requestId: string) => expect((await requests.get(SCHOOL, requestId, admin)).status).toBe('approved');

    it('to void a payment', async () => {
      const writes = await atEveryWrite(
        async () => {
          const p = await paid(4_000);
          await passDay(p.payment.id);
          const r = await requests.create(SCHOOL, { kind: 'payment_void', paymentId: p.payment.id, reason: 'Made-up' } as any, admin);
          return { ...p, requestId: r.id };
        },
        approve,
        async (c) => {
          await approved(c.requestId);
          await owes(c.studentId, 10_000);
        },
      );
      expect(writes).toBeGreaterThan(2);
    });

    it('to cancel a bill', async () => {
      await atEveryWrite(
        async () => {
          const b = await billed();
          const r = await requests.create(SCHOOL, { kind: 'invoice_void', invoiceId: b.invoiceId, reason: 'Made-up' } as any, admin);
          return { ...b, requestId: r.id };
        },
        approve,
        async (c) => {
          await approved(c.requestId);
          await owes(c.studentId, 0);
        },
      );
    });

    it('to bounce a cheque', async () => {
      await atEveryWrite(
        async () => {
          const b = await billed();
          const p = await payments.recordManualPayment(SCHOOL, {
            invoiceId: b.invoiceId, amount: 4_000, gateway: 'cheque', chequeNumber: '000123', bankName: 'Sample Bank', chequeDate: day(0),
          } as any, admin);
          await passDay(p.id);
          const r = await requests.create(SCHOOL, { kind: 'cheque_bounce', paymentId: p.id, reason: 'Made-up' } as any, admin);
          return { ...b, requestId: r.id };
        },
        approve,
        async (c) => {
          await approved(c.requestId);
          await owes(c.studentId, 10_000);
        },
      );
    });

    it('to give a credit', async () => {
      const writes = await atEveryWrite(
        async () => {
          const b = await billed();
          const r = await requests.create(SCHOOL, {
            kind: 'credit_note', reason: 'Made-up',
            creditNote: { studentId: b.studentId, amount: 1_000, type: 'scholarship', description: 'Made-up credit', effectiveDate: day(0) },
          } as any, admin);
          return { ...b, requestId: r.id };
        },
        approve,
        async (c) => {
          await approved(c.requestId);
          const mine = (await credits.list(SCHOOL, admin, {})).items.filter((x: any) => x.studentId === c.studentId);
          expect(mine).toHaveLength(1);
        },
      );
      expect(writes).toBeGreaterThan(2);
    });
  });
});
