import { ConflictException } from '@nestjs/common';
import { InvoicesService, adHocLineId } from './invoices.service';

const TENANT_ID = 'tenant-uuid';
const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'student-uuid';

const ctx = {
  tenantId: TENANT_ID,
  userId: 'user-1',
  email: 'op@test.com',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

function openInvoice(invoiceId: string) {
  return {
    invoiceId,
    invoiceNumber: `INV-${invoiceId}`,
    schoolId: SCHOOL_ID,
    studentId: STUDENT_ID,
    status: 'issued',
    amountDue: 1000,
  };
}

function buildService(dynamoDBClient: any) {
  return new InvoicesService(
    dynamoDBClient,
    { publishInvoiceGenerated: jest.fn() } as any,
    { getStudentInfo: jest.fn(), getSchoolName: jest.fn() } as any,
    { getCurrency: jest.fn() } as any,
    { nextInvoiceNumber: jest.fn() } as any,
    { getByIds: jest.fn() } as any,
    { getOrCreate: jest.fn(), recordLedgerEntry: jest.fn() } as any,
    { optimize: jest.fn(async (u: string) => u) } as any,
    { getActiveAgreementForStudent: jest.fn() } as any,
  );
}


describe('the duplicate check reads only the billing school\'s invoices', () => {
  const OTHER = 'other-school-uuid';
  const line = { name: 'Lost library book', feeType: 'other' as any };
  const otherSchoolInvoice = {
    invoiceId: 'inv-other', invoiceNumber: 'OTH-0001', status: 'issued', schoolId: OTHER,
    billingPeriod: '2083-03', lineItems: [{ feeStructureId: adHocLineId(line.feeType, line.name), name: line.name, feeType: line.feeType }],
  };
  const service = (items: any[]) => buildService({ getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items, hasMore: false }) });

  it('another school\'s invoice with the same custom line is not a duplicate in the bulk check', async () => {
    const dup = await service([otherSchoolInvoice]).findBulkDuplicate(
      SCHOOL_ID, STUDENT_ID, [], { billingPeriod: '2083-03', customLineItems: [line] }, ctx, new Map(),
    );
    expect(dup).toBeNull();
  });

  it('another school\'s invoice with the same custom line is not a duplicate on single generate', async () => {
    const dup = await service([otherSchoolInvoice]).findDuplicateInvoice(SCHOOL_ID, STUDENT_ID, [], '2083-03', ctx, [line]);
    expect(dup).toBeNull();
  });

  it('the school\'s own invoice with that line is still a duplicate', async () => {
    const own = { ...otherSchoolInvoice, invoiceId: 'inv-own', invoiceNumber: 'OWN-0001', schoolId: SCHOOL_ID };
    const dup = await service([otherSchoolInvoice, own]).findBulkDuplicate(
      SCHOOL_ID, STUDENT_ID, [], { billingPeriod: '2083-03', customLineItems: [line] }, ctx, new Map(),
    );
    expect(dup).toMatchObject({ invoiceId: 'inv-own' });
  });
});
