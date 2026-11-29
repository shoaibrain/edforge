/**
 * #1589 — opt-in fee structures and student fee assignments on DynamoDB Local.
 *
 * Real fee-structure, assignment, resolver, invoice, agreement, jobs and
 * bulk-worker services; only the identity edge is stubbed. The table has the
 * finance key schema and GSI1/GSI2 only, as deployed: no new index.
 *
 * Covers: assign / assign again / end with audit rows; the lists by fee
 * (base-table prefix) and by student (GSI2); bulk generate (sync and worker)
 * billing an opt-in fee only to assigned students; an active agreement still
 * suppressing an assigned opt-in fee; and unassign excluding the fee from a
 * later billing date while an earlier one still bills it.
 *
 * Run: npm run test:integration -- finance-fee-assignments
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import type { CreateBillingAgreementDto, Invoice } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../microservices/finance/src/common/services/dynamodb-client.service';
import { InvoicesService } from '../../microservices/finance/src/invoices/invoices.service';
import { FeeStructuresService } from '../../microservices/finance/src/fee-structures/fee-structures.service';
import { StudentAccountsService } from '../../microservices/finance/src/student-accounts/student-accounts.service';
import { SequenceService } from '../../microservices/finance/src/common/services/sequence.service';
import { FinanceAuditService } from '../../microservices/finance/src/common/services/finance-audit.service';
import { AgreementsService } from '../../microservices/finance/src/agreements/agreements.service';
import { AgreementResolverService } from '../../microservices/finance/src/agreements/agreement-resolver.service';
import { FinanceJobsService } from '../../microservices/finance/src/bulk-ops/finance-jobs.service';
import { BulkInvoiceGenerateWorker } from '../../microservices/finance/src/bulk-ops/workers/bulk-invoice-generate.worker';
import { PerSchoolLock } from '../../microservices/finance/src/bulk-ops/util/per-school-lock';
import { FeeAssignmentsService } from '../../microservices/finance/src/fee-assignments/fee-assignments.service';
import { FeeAssignmentResolver } from '../../microservices/finance/src/fee-assignments/fee-assignment.resolver';
import { EntityKeyBuilder } from '../../microservices/finance/src/common/entities/base.entity';
import { financeEventsStub, financeIdentityStub } from './finance-stubs';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `edforge-finance-fee-assignments-${Date.now()}`;
const TENANT = 'tenant-fee-assignments';
const YEAR_ID = 'year-2083';
const YEAR = '2083';

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const TODAY = isoDay(0);
const TERM_FROM = isoDay(-60);
const TERM_TO = isoDay(240);

const studentSchool = new Map<string, string>();

const ctxFor = (schoolId: string) =>
  ({ tenantId: TENANT, userId: 'operator-1', email: 'op@example.test', role: 'TenantAdmin', jwtToken: 't', schoolId }) as any;

describe('#1589 opt-in fees and student fee assignments on DynamoDB Local', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let fees: FeeStructuresService;
  let invoices: InvoicesService;
  let agreements: AgreementsService;
  let assignments: FeeAssignmentsService;
  let jobs: FinanceJobsService;
  let worker: BulkInvoiceGenerateWorker;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    try {
      await raw.send(new ListTablesCommand({ Limit: 1 }));
    } catch (error) {
      throw new Error(`Local DynamoDB is not reachable at ${ENDPOINT}: ${(error as Error).message}`);
    }
    const gsi = (n: number) => ({
      IndexName: `GSI${n}`,
      KeySchema: [
        { AttributeName: `gsi${n}pk`, KeyType: 'HASH' as const },
        { AttributeName: `gsi${n}sk`, KeyType: 'RANGE' as const },
      ],
      Projection: { ProjectionType: 'ALL' as const },
    });
    await raw.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'tenantId', KeyType: 'HASH' },
          { AttributeName: 'entityKey', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: [
          { AttributeName: 'tenantId', AttributeType: 'S' },
          { AttributeName: 'entityKey', AttributeType: 'S' },
          ...[1, 2].flatMap((n) => [
            { AttributeName: `gsi${n}pk`, AttributeType: 'S' as const },
            { AttributeName: `gsi${n}sk`, AttributeType: 'S' as const },
          ]),
        ],
        GlobalSecondaryIndexes: [gsi(1), gsi(2)],
      }),
    );
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(doc);

    const identity = financeIdentityStub({
      getStudentInfo: jest.fn(async (id: string, context: { schoolId?: string }) => {
        const schoolId = studentSchool.get(id);
        if (!schoolId || (context?.schoolId && context.schoolId !== schoolId)) return null;
        return { studentId: id, schoolId, firstName: 'Opt', lastName: 'Student', gradeLevel: '5' };
      }),
      getStudentGradesBySchool: jest.fn(async (schoolId: string) =>
        new Map([...studentSchool].filter(([, s]) => s === schoolId).map(([id]) => [id, '5'])),
      ),
      getSchoolName: jest.fn().mockResolvedValue('Test School'),
      validateSchoolExists: jest.fn().mockResolvedValue(true),
      getSchoolDetails: jest.fn().mockResolvedValue(null),
      getStudentFamily: jest.fn().mockResolvedValue({ family: null }),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: YEAR_ID, name: YEAR, startDate: '2026-04-14', endDate: '2027-04-13' }]),
    });
    const events = financeEventsStub();
    const logo = { optimize: jest.fn(async (u: any) => u) } as any;
    const settings = { getCurrency: jest.fn().mockResolvedValue('NPR'), getSettings: jest.fn().mockResolvedValue(null) } as any;
    const audit = new FinanceAuditService(ddb);
    const sequence = new SequenceService();
    const resolver = new FeeAssignmentResolver(ddb);
    fees = new FeeStructuresService(ddb, events, identity);
    const accounts = new StudentAccountsService(ddb, identity);
    invoices = new InvoicesService(
      ddb, events, identity, settings, sequence, fees, accounts, logo,
      new AgreementResolverService(ddb), undefined, audit, resolver,
    );
    agreements = new AgreementsService(ddb, events, identity, fees);
    assignments = new FeeAssignmentsService(ddb, identity, resolver);
    jobs = new FinanceJobsService(ddb, audit);
    worker = new BulkInvoiceGenerateWorker(jobs, invoices, sequence, identity, fees, settings, ddb, new PerSchoolLock());
  });

  afterAll(async () => {
    try { await raw?.send(new DeleteTableCommand({ TableName: TABLE })); } catch { /* best effort */ }
    raw?.destroy();
    jest.restoreAllMocks();
  });

  async function scenario() {
    const school = randomUUID();
    const [assigned, other, unassigned] = [randomUUID(), randomUUID(), randomUUID()];
    for (const s of [assigned, other, unassigned]) studentSchool.set(s, school);
    const ctx = ctxFor(school);
    const fee = (name: string, feeType: string, amount: number, frequency: string, extra: Record<string, unknown> = {}) =>
      fees.create(
        school,
        { name, feeType, amount, currency: 'NPR', frequency, gradeLevels: [], academicYear: YEAR, academicYearId: YEAR_ID, effectiveFrom: TERM_FROM, ...extra } as any,
        ctx,
      );
    const tuition = (await fee('Tuition', 'tuition', 18000, 'annual')).id;
    const bus = (await fee('Bus Route A', 'transport', 900, 'monthly', { assignmentMode: 'opt_in' })).id;
    const bill = (studentId: string, feeIds: string[], period: string, issuedDate = TODAY) =>
      invoices.generate(
        school,
        { studentId, feeStructureIds: feeIds, academicYear: YEAR, billingPeriod: period, dueDate: isoDay(30), issuedDate } as any,
        ctx,
      );
    return { school, assigned, other, unassigned, ctx, tuition, bus, bill };
  }

  async function rowsWithPrefix(prefix: string): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    let key: Record<string, any> | undefined;
    do {
      const res = await doc.send(new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': TENANT, ':p': prefix },
        ExclusiveStartKey: key,
        ConsistentRead: true,
      }));
      out.push(...(res.Items ?? []));
      key = res.LastEvaluatedKey;
    } while (key);
    return out;
  }

  const studentInvoices = async (school: string, studentId: string) =>
    (await rowsWithPrefix(`INVOICE#${school}#`)).filter((i) => i.entityType === 'INVOICE' && i.studentId === studentId);

  const feeLines = (inv: { lineItems: any[] }) =>
    inv.lineItems.filter((li) => li.feeStructureId && !li.agreementId).map((li) => li.feeStructureId).sort();
  const codeOf = (e: any) => e?.response?.code ?? e?.getResponse?.()?.code;

  it('a fee created without assignmentMode stores grade; opt_in is stored and returned', async () => {
    const s = await scenario();
    expect((await fees.get(s.school, s.tuition, s.ctx)).assignmentMode).toBe('grade');
    expect((await fees.get(s.school, s.bus, s.ctx)).assignmentMode).toBe('opt_in');
  });

  it('assign, assign again (no change), end: rows, versions and one audit row per real change', async () => {
    const s = await scenario();

    const first = await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned, s.other], effectiveFrom: TERM_FROM } as any, s.ctx);
    const again = await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned, s.other], effectiveFrom: TERM_FROM } as any, s.ctx);
    const ended = await assignments.end(s.school, s.bus, s.other, s.ctx);

    expect(first).toMatchObject({ changed: [s.assigned, s.other], unchanged: [], failed: [] });
    expect(again).toMatchObject({ changed: [], unchanged: [s.assigned, s.other], failed: [] });
    expect(ended).toMatchObject({ studentId: s.other, status: 'ended', version: 2 });

    const stored = (await doc.send(new GetCommand({
      TableName: TABLE,
      Key: { tenantId: TENANT, entityKey: EntityKeyBuilder.feeAssignment(s.school, s.bus, s.other) },
      ConsistentRead: true,
    }))).Item!;
    expect(stored).toMatchObject({ status: 'ended', isActive: true, version: 2, gsi2pk: `TENANT#${TENANT}#STUDENT#${s.other}` });

    const audits = await rowsWithPrefix(`AUDIT#FIN#FEE_ASSIGNMENT#${s.bus}#`);
    expect(audits.map((a) => [a.action, a.studentId]).sort()).toEqual([
      ['fee_assignment.assigned', s.assigned],
      ['fee_assignment.assigned', s.other],
      ['fee_assignment.ended', s.other],
    ].sort());

    await expect(assignments.end(s.school, s.bus, s.unassigned, s.ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'FEE_ASSIGNMENT_NOT_FOUND' }),
    });
  });

  it('lists a fee\'s students (base-table prefix) and a student\'s fees (GSI2), by status', async () => {
    const s = await scenario();
    await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned, s.other], effectiveFrom: TERM_FROM } as any, s.ctx);
    await assignments.bulk(s.school, s.bus, { action: 'end', studentIds: [s.other], effectiveTo: TODAY } as any, s.ctx);

    const ids = (r: { items: Array<{ studentId: string }> }) => r.items.map((i) => i.studentId).sort();
    expect(ids(await assignments.listForFee(s.school, s.bus, 'active', s.ctx))).toEqual([s.assigned]);
    expect(ids(await assignments.listForFee(s.school, s.bus, 'all', s.ctx))).toEqual([s.assigned, s.other].sort());
    expect((await assignments.listForStudent(s.school, s.assigned, 'active', s.ctx)).items).toEqual([
      expect.objectContaining({ feeStructureId: s.bus, status: 'active', effectiveFrom: TERM_FROM }),
    ]);
    expect((await assignments.listForStudent(s.school, s.other, 'active', s.ctx)).items).toEqual([]);
    expect((await assignments.listForStudent(s.school, s.other, 'ended', s.ctx)).items).toHaveLength(1);
  });

  it('refuses assignments to a grade fee and to a student of another school', async () => {
    const s = await scenario();
    const stranger = randomUUID();
    studentSchool.set(stranger, randomUUID());

    await expect(
      assignments.bulk(s.school, s.tuition, { action: 'assign', studentIds: [s.assigned], effectiveFrom: TERM_FROM } as any, s.ctx),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'FEE_NOT_OPT_IN' }) });
    const res = await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [stranger], effectiveFrom: TERM_FROM } as any, s.ctx);
    expect(res.failed).toEqual([{ studentId: stranger, code: 'STUDENT_NOT_IN_SCHOOL' }]);
  });

  it('single generate bills the opt-in fee to an assigned student and refuses it for an unassigned one', async () => {
    const s = await scenario();
    await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned], effectiveFrom: TERM_FROM } as any, s.ctx);

    const inv = await s.bill(s.assigned, [s.tuition, s.bus], 'Baisakh');
    expect(feeLines(inv)).toEqual([s.tuition, s.bus].sort());

    const refused = await s.bill(s.unassigned, [s.tuition, s.bus], 'Baisakh').catch((e) => e);
    expect(codeOf(refused)).toBe('FEE_NOT_ASSIGNED');
    expect(await studentInvoices(s.school, s.unassigned)).toHaveLength(0);
  });

  it('bulk generate (sync) bills the opt-in fee only to assigned students; grade fees to everyone', async () => {
    const s = await scenario();
    await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned], effectiveFrom: TERM_FROM } as any, s.ctx);

    const res = await invoices.generateBulk(
      s.school,
      { selectionMode: 'students', studentIds: [s.assigned, s.unassigned], feeStructureIds: [s.tuition, s.bus], academicYear: YEAR, billingPeriod: 'Baisakh', dueDate: isoDay(30) } as any,
      s.ctx,
    );

    expect(res).toMatchObject({ generated: 2, errors: [] });
    expect((await studentInvoices(s.school, s.assigned)).map(feeLines)).toEqual([[s.tuition, s.bus].sort()]);
    expect((await studentInvoices(s.school, s.unassigned)).map(feeLines)).toEqual([[s.tuition]]);
  });

  it('the bulk worker skips a student with no assignment to an opt-in-only run as no_applicable_fees', async () => {
    const s = await scenario();
    await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned], effectiveFrom: TERM_FROM } as any, s.ctx);

    const job = await jobs.create(
      { schoolId: s.school, operatorId: 'operator-1', jobType: 'bulk_invoice_generate', requested: 2 },
      s.ctx,
    );
    await worker.run(
      job.jobId,
      {
        schoolId: s.school,
        selectionMode: 'students',
        studentIds: [s.assigned, s.unassigned],
        resolvedStudentIds: [s.assigned, s.unassigned],
        feeStructureIds: [s.bus],
        academicYear: YEAR,
        billingPeriod: 'Baisakh',
        dueDate: isoDay(30),
      } as any,
      s.ctx,
    );
    const done = await jobs.get(job.jobId, s.ctx);
    const result = await jobs.getGenerateResult(done as any, s.ctx);

    expect(done).toMatchObject({ status: 'succeeded' });
    expect(JSON.stringify(result)).toContain('no_applicable_fees');
    expect((await studentInvoices(s.school, s.assigned)).map(feeLines)).toEqual([[s.bus]]);
    expect(await studentInvoices(s.school, s.unassigned)).toHaveLength(0);
  });

  it('an active agreement covering transport still suppresses the assigned opt-in bus fee', async () => {
    const s = await scenario();
    await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned, s.other], effectiveFrom: TERM_FROM } as any, s.ctx);
    const draft = await agreements.create(
      s.school,
      {
        title: 'Family agreement',
        payer: { name: 'Payer' },
        studentIds: [s.assigned, s.other],
        agreementType: 'fixed_total',
        terms: {
          agreementType: 'fixed_total',
          totalAmount: 1000,
          allocation: [
            { studentId: s.assigned, amount: 600 },
            { studentId: s.other, amount: 400 },
          ],
        },
        coveredFeeTypes: ['transport'],
        billingFrequency: 'monthly',
        currency: 'NPR',
        effectiveFrom: TERM_FROM,
        effectiveTo: TERM_TO,
      } as CreateBillingAgreementDto,
      s.ctx,
    );
    await agreements.activate(s.school, draft.id, { version: draft.version } as any, s.ctx);

    const inv: Invoice = await s.bill(s.assigned, [s.tuition, s.bus], 'Baisakh');

    const agreementLine = inv.lineItems.find((li: any) => li.agreementId) as any;
    expect(agreementLine?.suppressedFeeStructureIds).toEqual([s.bus]);
    expect(feeLines(inv)).toEqual([s.tuition]);

    // The opt-in rule runs before agreement pricing: an unassigned student is
    // refused for the fee, not priced by the agreement.
    const refused = await s.bill(s.unassigned, [s.bus], 'Baisakh').catch((e) => e);
    expect(codeOf(refused)).toBe('FEE_NOT_ASSIGNED');
  });

  it('after unassign, a later billing date excludes the fee and an earlier date still bills it', async () => {
    const s = await scenario();
    await assignments.bulk(s.school, s.bus, { action: 'assign', studentIds: [s.assigned], effectiveFrom: TERM_FROM } as any, s.ctx);
    const endDay = isoDay(-10);
    await assignments.bulk(s.school, s.bus, { action: 'end', studentIds: [s.assigned], effectiveTo: endDay } as any, s.ctx);

    const later = await s.bill(s.assigned, [s.bus], 'Jestha', TODAY).catch((e) => e);
    expect(codeOf(later)).toBe('FEE_NOT_ASSIGNED');

    const earlier = await s.bill(s.assigned, [s.bus], 'Baisakh', isoDay(-20));
    expect(feeLines(earlier)).toEqual([s.bus]);

    // A bulk run dates by the school's today: the ended student is not billed.
    const res = await invoices.generateBulk(
      s.school,
      { selectionMode: 'students', studentIds: [s.assigned], feeStructureIds: [s.bus], academicYear: YEAR, billingPeriod: 'Asar', dueDate: isoDay(30) } as any,
      s.ctx,
    );
    expect(res.skippedStudents).toEqual([{ studentId: s.assigned, reason: 'no_applicable_fees' }]);
  });
});
