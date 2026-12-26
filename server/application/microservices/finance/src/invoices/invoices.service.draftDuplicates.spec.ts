/**
 * #2361 — the duplicate check over one run's drafts before Issue: the
 * run's drafts come from the grade index (GSI14), each student's other
 * invoices from the student index (GSI2), and the rule is billed-twice.ts.
 */
import { draftDuplicatesResponseSchema, type DraftDuplicatesResponse as SharedDraftDuplicatesResponse } from '@aibrains/shared-types';
import { InvoicesService } from './invoices.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function invoice(id: string, studentId: string, o: Partial<InvoiceEntity> = {}): InvoiceEntity {
  return {
    invoiceId: id, invoiceNumber: `N-${id}`, studentId, studentName: `Student ${studentId}`, schoolId: SCHOOL,
    academicYear: '2083', billingPeriod: 'Mangsir 2083', status: 'draft', gradeLevel: '4', issuedDate: '2026-11-20',
    createdAt: '2026-11-20T00:00:00Z', amountPaid: 0, grandTotal: 1500,
    lineItems: [{ feeStructureId: 'fs-tuition', total: 1500 }], ...o,
  } as InvoiceEntity;
}

const catalog = [
  { feeStructureId: 'fs-tuition', name: 'Tuition', feeType: 'tuition', frequency: 'monthly', isActive: true, academicYear: '2083' },
  { feeStructureId: 'fs-admission', name: 'Admission', feeType: 'admission', frequency: 'one_time', isActive: true, academicYear: '2083' },
] as unknown as FeeStructureEntity[];

function makeService(gradeRows: InvoiceEntity[], studentRows: Record<string, InvoiceEntity[]>, families: unknown = []) {
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (...args: unknown[]) => {
      const [, index, pk] = args as [unknown, string, string];
      if (index === 'GSI14') return { items: gradeRows };
      const studentId = pk.split('STUDENT#')[1];
      return { items: studentRows[studentId] ?? [] };
    }),
  };
  const identityClient = { listFamilies: jest.fn().mockResolvedValue(families) };
  const feeStructuresService = { listAllForYear: jest.fn().mockResolvedValue(catalog) };
  const service = new InvoicesService(
    dynamoDBClient as any, {} as any, identityClient as any, {} as any, {} as any, feeStructuresService as any, {} as any, {} as any,
  );
  return { service, dynamoDBClient, identityClient, feeStructuresService };
}

describe('InvoicesService.draftDuplicates — #2361', () => {
  it('reads the grade drafts, matches the run on its period key, and reports the pairs', async () => {
    const run = [invoice('run-a', 'a'), invoice('run-b', 'b', { billingPeriod: 'mangsir  2083' })];
    const otherPeriod = invoice('poush-a', 'a', { billingPeriod: 'Poush 2083' });
    const issuedA = invoice('issued-a', 'a', { status: 'issued', issuedDate: '2026-11-01' });
    const lastYear = invoice('old-b', 'b', { status: 'issued', academicYear: '2082' });
    const { service, dynamoDBClient, feeStructuresService } = makeService([...run, otherPeriod], {
      a: [issuedA, run[0], otherPeriod],
      b: [lastYear, run[1]],
    }, [{ id: 'fam-1', name: 'Family', memberStudentIds: ['a', 'b'] }]);

    const out = await service.draftDuplicates(SCHOOL, { gradeLevel: '4', billingPeriod: 'Mangsir 2083' }, ctx);

    const grade = dynamoDBClient.queryGSI.mock.calls[0];
    expect(grade[1]).toBe('GSI14');
    expect(grade[2]).toContain(`SCHOOL#${SCHOOL}`);
    expect(grade[5]).toBe('#status = :draft AND schoolId = :schoolId');
    expect(grade[7]).toEqual({ '#status': 'status' });
    expect(dynamoDBClient.queryGSI.mock.calls.filter((c) => c[1] === 'GSI2')).toHaveLength(2);
    expect(feeStructuresService.listAllForYear).toHaveBeenCalledWith(SCHOOL, '2083', ctx);
    expect(out).toMatchObject({
      schoolId: SCHOOL, gradeLevel: '4', billingPeriod: 'Mangsir 2083', draftCount: 2,
      studentCount: 1, familyCount: 1, familiesKnown: true, pairCount: 1, extraAmount: 1500, truncated: false,
    });
    expect(out.items[0]).toMatchObject({
      studentId: 'a', familyId: 'fam-1', feeStructureId: 'fs-tuition', feeName: 'Tuition', keepInvoiceId: 'issued-a',
      draftInvoices: [{ invoiceId: 'run-a', amount: 1500 }], clashingInvoices: [{ invoiceId: 'issued-a', status: 'issued' }],
    });
    const shared: SharedDraftDuplicatesResponse = out;
    expect(draftDuplicatesResponseSchema.parse(shared)).toEqual(out);
  });

  it('narrows to the academic year when asked, and says when families could not be read', async () => {
    const { service, dynamoDBClient } = makeService([invoice('r', 'a')], { a: [invoice('r', 'a')] }, null);
    const out = await service.draftDuplicates(SCHOOL, { gradeLevel: '4', billingPeriod: 'Mangsir 2083', academicYear: '2083' }, ctx);
    expect(dynamoDBClient.queryGSI.mock.calls[0][6]).toMatchObject({ ':academicYear': '2083' });
    expect(out).toMatchObject({ familiesKnown: false, pairCount: 0, items: [], extraAmount: 0 });
    expect(draftDuplicatesResponseSchema.parse(out)).toEqual(out);
  });

  it('an empty run reads nothing more', async () => {
    const { service, dynamoDBClient, identityClient } = makeService([], {});
    const out = await service.draftDuplicates(SCHOOL, { gradeLevel: '4', billingPeriod: 'Mangsir 2083' }, ctx);
    expect(out).toMatchObject({ draftCount: 0, pairCount: 0, truncated: false });
    expect(dynamoDBClient.queryGSI).toHaveBeenCalledTimes(1);
    expect(identityClient.listFamilies).not.toHaveBeenCalled();
  });
});

describe('draft duplicates across a renamed year', () => {
  it('reads the run\u2019s drafts under every name the year has had', async () => {
    const { service, dynamoDBClient } = makeService([invoice('run-a', 'a', { academicYear: 'Old name' })], {});
    jest.spyOn(service, 'yearLabels').mockResolvedValue(['2083', 'Old name']);

    await service.draftDuplicates(SCHOOL, { gradeLevel: '4', billingPeriod: 'Mangsir 2083', academicYear: '2083' }, ctx);

    expect(Object.values(dynamoDBClient.queryGSI.mock.calls[0][6] as object)).toContain('Old name');
  });

  it.each([
    ['an earlier label', { academicYear: 'Old name' }],
    ['the year id under a label nothing lists', { academicYear: 'Older still', academicYearId: '2083-id' }],
  ])('counts a bill already issued under %s', async (_how, stored) => {
    const draft = invoice('run-a', 'a', { academicYearId: '2083-id' });
    const issued = invoice('issued-a', 'a', { status: 'issued', issuedDate: '2026-11-01', ...stored });
    const { service } = makeService([draft], { a: [issued, draft] });
    jest.spyOn(service, 'yearLabels').mockResolvedValue(['2083', 'Old name']);

    const out = await service.draftDuplicates(SCHOOL, { gradeLevel: '4', billingPeriod: 'Mangsir 2083' }, ctx);

    expect(out.pairCount).toBe(1);
  });
});
