import { InvoicesService } from './invoices.service';
import { InvoiceEntity } from '../common/entities/invoice.entity';

/**
 * Staff `GET /invoices?studentId=…` combined with other filters.
 *
 * The studentId branch of `list()` read the student's GSI2 partition with no
 * FilterExpression at all, so on 2026-11-12 `?status=draft&studentId=X`
 * returned all 45 of the student's invoices across 7 statuses while
 * `?status=draft` alone filtered correctly. The fake below evaluates the
 * composed FilterExpression against real rows, so a dropped filter shows up
 * as wrong rows rather than as a missing string.
 */

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const SCHOOL_ID = '22222222-2222-2222-2222-222222222222';
const STUDENT = 'student-a';
const OTHER = 'student-b';

const ctx = {
  tenantId: TENANT_ID,
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

const STATUSES = [
  'draft', 'issued', 'partially_paid', 'paid', 'overdue', 'cancelled', 'void',
] as const;

function entity(
  i: number,
  over: Partial<Record<'studentId' | 'status' | 'academicYear' | 'gradeLevel' | 'dueDate', string>>
    & { agreement?: boolean } = {},
): InvoiceEntity {
  const seq = String(i).padStart(4, '0');
  const studentId = over.studentId ?? STUDENT;
  return {
    tenantId: TENANT_ID,
    entityKey: `INVOICE#${SCHOOL_ID}#inv-${seq}`,
    invoiceId: `inv-${seq}`,
    invoiceNumber: `INV-420-2609-${seq}`,
    schoolId: SCHOOL_ID,
    studentId,
    status: over.status ?? 'issued',
    academicYear: over.academicYear ?? '2083-academic-year',
    gradeLevel: over.gradeLevel ?? '5',
    dueDate: over.dueDate ?? '2099-01-01',
    createdAt: `2026-09-06T00:00:${seq.slice(-2)}.000Z`,
    lineItems: [],
    gsi2pk: `TENANT#${TENANT_ID}#STUDENT#${studentId}`,
    gsi2sk: `INVOICE#2026-09-${seq.slice(-2)}`,
    ...(over.agreement ? { agreementId: 'agr-1' } : {}),
  } as unknown as InvoiceEntity;
}

/** Evaluates exactly the clauses the list paths compose. */
function matches(
  row: Record<string, any>,
  expression: string | undefined,
  values: Record<string, any> = {},
): boolean {
  if (!expression) return true;
  // Split on top-level ANDs only; the overdue clause nests one in parens.
  const clauses: string[] = [];
  let depth = 0;
  let current = '';
  for (const token of expression.split(/( AND |\(|\))/).filter(Boolean)) {
    if (token === '(') depth++;
    if (token === ')') depth--;
    if (token === ' AND ' && depth === 0) {
      clauses.push(current);
      current = '';
    } else {
      current += token;
    }
  }
  clauses.push(current);
  return clauses.every(clause => {
    switch (clause) {
      case '#status = :status':
        return row.status === values[':status'];
      case '(#status = :status OR (#status = :partiallyPaid AND dueDate < :today))':
        return row.status === values[':status']
          || (row.status === values[':partiallyPaid'] && row.dueDate < values[':today']);
      case 'schoolId = :schoolId':
        return row.schoolId === values[':schoolId'];
      case 'academicYear = :academicYear':
        return row.academicYear === values[':academicYear'];
      case 'gradeLevel = :gradeLevel':
        return row.gradeLevel === values[':gradeLevel'];
      case 'begins_with(invoiceNumber, :invoiceNumber)':
        return String(row.invoiceNumber).startsWith(values[':invoiceNumber']);
      case 'attribute_exists(agreementId)':
        return !!row.agreementId;
      case 'attribute_not_exists(agreementId)':
        return !row.agreementId;
      default:
        throw new Error(`fake queryGSI cannot evaluate clause: ${clause}`);
    }
  });
}

function buildService(rows: InvoiceEntity[]) {
  const queryGSI = jest.fn(async (
    _client: unknown, indexName: string, pkValue: string, _sk: string, _op: string,
    expression: string | undefined, values: Record<string, any> | undefined,
    _names: unknown, limit: number,
  ) => {
    const slot = indexName.toLowerCase().replace(/^gsi/, '');
    const partition = rows.filter(r => (r as any)[`gsi${slot}pk`] === pkValue);
    const read = partition.slice(0, limit);
    return {
      items: read.filter(r => matches(r as any, expression, values)),
      lastEvaluatedKey: undefined,
      hasMore: false,
    };
  });
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    queryGSI,
  };
  const service = new InvoicesService(
    dynamoDBClient,
    {} as any,
    { getSchoolName: jest.fn().mockResolvedValue('Test School') } as any,
    {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  return { service, queryGSI };
}

// The production shape: 45 invoices for one student across 7 statuses,
// plus another student's draft that must never leak in.
const ledger: InvoiceEntity[] = [
  ...Array.from({ length: 45 }, (_, i) => entity(i, {
    status: STATUSES[i % STATUSES.length],
    academicYear: i < 30 ? '2083-academic-year' : '2082-academic-year',
    gradeLevel: i < 30 ? '5' : '4',
    agreement: i % 5 === 0,
  })),
  entity(900, { studentId: OTHER, status: 'draft' }),
];

describe('InvoicesService.list — studentId honours every other filter', () => {
  it('status + studentId returns only that student\'s rows in that status', async () => {
    const { service } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, { studentId: STUDENT, status: 'draft' });

    expect(result.items.length).toBe(7);
    expect(result.items.every(i => i.status === 'draft')).toBe(true);
    expect(result.items.every(i => i.studentId === STUDENT)).toBe(true);
  });

  it.each(STATUSES)('status=%s + studentId never returns another status', async status => {
    const { service } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, { studentId: STUDENT, status });

    expect(result.items.length).toBeGreaterThan(0);
    expect(new Set(result.items.map(i => i.status))).toEqual(new Set([status]));
  });

  it('status=overdue + studentId includes past-due partially_paid rows', async () => {
    const rows = [
      entity(1, { status: 'overdue' }),
      entity(2, { status: 'partially_paid', dueDate: '2020-01-01' }),
      entity(3, { status: 'partially_paid', dueDate: '2099-01-01' }),
      entity(4, { status: 'paid', dueDate: '2020-01-01' }),
    ];
    const { service } = buildService(rows);
    const result = await service.list(SCHOOL_ID, ctx, { studentId: STUDENT, status: 'overdue' });

    expect(result.items.map(i => i.id).sort()).toEqual(['inv-0001', 'inv-0002']);
  });

  it('academicYear + studentId narrows to that year', async () => {
    const { service } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, {
      studentId: STUDENT,
      academicYear: '2082-academic-year',
    });

    expect(result.items.length).toBe(15);
    expect(result.items.every(i => i.academicYear === '2082-academic-year')).toBe(true);
  });

  it('gradeLevel + studentId narrows to that grade', async () => {
    const { service } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, { studentId: STUDENT, gradeLevel: '4' });

    expect(result.items.length).toBe(15);
    expect(result.items.every(i => i.gradeLevel === '4')).toBe(true);
  });

  it('billingSource + studentId narrows to agreement-priced rows', async () => {
    const { service } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, {
      studentId: STUDENT,
      billingSource: 'agreement',
    });

    expect(result.items.length).toBe(9);
  });

  it('invoiceNumber + studentId searches the student partition, not GSI3', async () => {
    const { service, queryGSI } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, {
      studentId: STUDENT,
      invoiceNumber: 'INV-420-2609-0007',
    });

    expect(result.items.map(i => i.invoiceNumber)).toEqual(['INV-420-2609-0007']);
    expect(queryGSI.mock.calls.every(c => c[1] === 'GSI2')).toBe(true);
  });

  it('every filter at once composes with AND', async () => {
    const { service } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, {
      studentId: STUDENT,
      status: 'draft',
      academicYear: '2083-academic-year',
      gradeLevel: '5',
      billingSource: 'standard',
    });

    // Drafts are i ≡ 0 (mod 7); i < 30 keeps 0,7,14,21,28; standard drops 0.
    expect(result.items.map(i => i.id).sort()).toEqual([
      'inv-0007', 'inv-0014', 'inv-0021', 'inv-0028',
    ]);
  });

  it("studentId alone returns the student's whole partition at this school", async () => {
    const { service, queryGSI } = buildService(ledger);
    const result = await service.list(SCHOOL_ID, ctx, { studentId: STUDENT });

    expect(result.items.length).toBe(45);
    expect(queryGSI.mock.calls[0][5]).toBe('schoolId = :schoolId');
  });
});

describe('InvoicesService.listForStudents — gradeLevel', () => {
  it('narrows each student partition to the grade', async () => {
    const { service } = buildService(ledger);
    const result = await service.listForStudents(SCHOOL_ID, [STUDENT, OTHER], ctx, {
      gradeLevel: '4',
      status: 'paid',
    });

    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every(i => i.gradeLevel === '4' && i.status === 'paid')).toBe(true);
  });
});
