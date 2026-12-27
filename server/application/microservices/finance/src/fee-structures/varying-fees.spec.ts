/**
 * A fee with no set price: billed only at a typed amount, on its own bill,
 * once per label, and never automatically.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BadRequestException, Logger } from '@nestjs/common';
import { bulkGenerateInvoiceSchema, generateInvoiceSchema } from '@aibrains/shared-types';
import { billedOnce, priceVaryingFees } from '../common/utils/varying-fees';
import { InvoicesService, findPeriodDuplicate } from '../invoices/invoices.service';
import { parseFeeAmountsQuery } from '../invoices/invoices.controller';
import { amountsFor } from '../common/utils/varying-fees';
import { feeRuleFromCatalog } from '../invoices/billed-twice';
import { computeStandard } from '../agreements/agreement-reports';
import { createFeeStructureEntity } from '../common/entities/fee-structure.entity';
import { feeStructureEntityToDto } from '../common/mappers/fee-structure.mapper';
import { FeeStructuresService } from './fee-structures.service';

const T = 'tenant-a';
const context = { tenantId: T, jwtToken: 'jwt', userId: 'user-a', schoolId: 'school-a' } as any;
const trip = { feeStructureId: 'trip', name: 'Field trips', frequency: 'one_time', amount: 0, amountVaries: true };
const tuition = { feeStructureId: 'tuition', name: 'Tuition', frequency: 'monthly', amount: 500 };
const typed = { feeAmounts: [{ feeStructureId: 'trip', amount: 350.5 }], billingPeriod: 'Museum trip' };

const savedFlags = process.env.CORE_FLAGS_JSON;
const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finVaryingFees@tenant:${T}`]: 'on' } }); };
const flagOff = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); };

beforeEach(() => { jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined); });
afterEach(() => {
  jest.restoreAllMocks();
  if (savedFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFlags;
});

describe('pricing a bill', () => {
  it('takes the typed amount, and doing it twice changes nothing', () => {
    const [priced] = priceVaryingFees([trip], typed, true);
    expect(priced.amount).toBe(350.5);
    expect(priceVaryingFees([priced], typed, true)).toEqual([priced]);
    expect(priceVaryingFees([tuition], {}, false)).toEqual([tuition]);
  });

  it.each([
    ['no amount', [trip], { billingPeriod: 'Museum trip' }, true, 'Enter the amount'],
    ['the switch off', [trip], typed, false, 'switched off'],
    ['a set-price fee beside it', [trip, tuition], typed, true, 'its own bill'],
    ['no label', [trip], { ...typed, billingPeriod: '  ' }, true, 'Name what'],
    ['the enrolment label', [trip], { ...typed, billingPeriod: 'Enrollment' }, true, 'Name what'],
    ['an amount for a set-price fee', [tuition], { feeAmounts: [{ feeStructureId: 'tuition', amount: 1 }] }, true, 'only for a fee with no set price'],
  ])('refuses %s', (_case, fees, request, on, message) => {
    expect(() => priceVaryingFees(fees, request, on)).toThrow(BadRequestException);
    expect(() => priceVaryingFees(fees, request, on)).toThrow(message);
  });

  it('accepts only positive two-decimal amounts, one per fee, on a single and a bulk bill', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const single = { studentId: uuid, academicYear: '2026-27', feeStructureIds: [uuid] };
    const bulk = { studentIds: [uuid], academicYear: '2026-27', feeStructureIds: [uuid] };
    for (const [schema, base] of [[generateInvoiceSchema, single], [bulkGenerateInvoiceSchema, bulk]] as const) {
      expect(schema.safeParse({ ...base, feeAmounts: [{ feeStructureId: uuid, amount: 10 }] }).success).toBe(true);
      for (const feeAmounts of [[{ feeStructureId: uuid, amount: 0 }], [{ feeStructureId: uuid, amount: 1.234 }], [{ feeStructureId: uuid, amount: 1 }, { feeStructureId: uuid, amount: 2 }]]) {
        expect(schema.safeParse({ ...base, feeAmounts }).success).toBe(false);
      }
    }
  });

  it('refuses the bulk request before a job is queued', async () => {
    const service = Object.create(InvoicesService.prototype) as any;
    service.feeStructuresService = { getByIds: jest.fn(async () => [trip]) };
    service.assertBillable = jest.fn(async () => undefined);
    flagOn();
    await expect(service.assertBulkRequestBillable('school-a', { feeStructureIds: ['trip'], billingPeriod: 'Museum trip' }, context))
      .rejects.toThrow('Enter the amount');
    await expect(service.assertBulkRequestBillable('school-a', { feeStructureIds: ['trip'], ...typed }, context)).resolves.toBeUndefined();
    flagOff();
    await expect(service.assertBulkRequestBillable('school-a', { feeStructureIds: ['trip'], ...typed }, context)).rejects.toThrow('switched off');
  });
});

describe('billing it again', () => {
  const bill = { status: 'issued', billingPeriod: 'Museum trip', lineItems: [{ feeStructureId: 'trip' }] };

  it('is not a once-a-year fee', () => {
    expect(billedOnce(trip)).toBe(false);
    expect(billedOnce({ frequency: 'one_time' })).toBe(true);
    expect(billedOnce({ frequency: 'annual' })).toBe(true);
  });

  it('is refused under the same label and allowed under another', () => {
    expect(findPeriodDuplicate([bill], ['trip'], 'museum  trip')).toBe(bill);
    expect(findPeriodDuplicate([bill], ['trip'], 'Zoo trip')).toBeUndefined();
  });

  it('is not listed as billed twice just for appearing on two bills', () => {
    const rule = feeRuleFromCatalog([{ ...trip, isActive: true } as any, { feeStructureId: 'admission', name: 'Admission', frequency: 'one_time', isActive: true } as any]);
    expect([...rule.onceFees]).toEqual(['admission']);
  });
});

describe('automatic billing and forecasts', () => {
  it('leaves it out of agreement forecasts', () => {
    const fee = { ...trip, feeType: 'miscellaneous', isActive: true, effectiveFrom: '2026-01-01', gradeLevels: [] } as any;
    const standard = computeStandard({
      studentIds: ['s'], coveredFeeTypes: ['miscellaneous'], effectiveFrom: '2026-08-01', effectiveTo: '2027-05-31',
      fees: [fee], families: new Map(), students: new Map(), calendarSystem: 'gregorian',
    });
    expect(standard.students[0].lines).toEqual([]);
  });

  it('is never applied on enrolment', async () => {
    const service = new FeeStructuresService(
      { getClient: jest.fn(async () => ({})), queryGSI: jest.fn(async () => ({ items: [{ ...trip, gradeLevels: [] }, { ...tuition, gradeLevels: [] }], hasMore: false })) } as any,
      {} as any, {} as any,
    );
    await expect(service.getEnrollmentFees('school-a', '1', context)).resolves.toEqual([{ ...tuition, gradeLevels: [] }]);
  });
});

describe('setting it up', () => {
  const base = { name: 'Field trips', academicYear: '2026-27', academicYearId: 'y', feeType: 'miscellaneous' as const, amount: 0, currency: 'USD', frequency: 'one_time' as const, effectiveFrom: '2026-08-01' };
  const shape = (dto: object) => (new FeeStructuresService({} as any, {} as any, {} as any) as any).assertPriceShape({ ...base, ...dto }, context);

  it('saves and reads back with no amount', () => {
    const entity = createFeeStructureEntity(T, 'school-a', { ...base, amountVaries: true }, 'u');
    expect(feeStructureEntityToDto(entity)).toMatchObject({ amount: 0, amountVaries: true });
    expect(feeStructureEntityToDto(createFeeStructureEntity(T, 'school-a', { ...base, amount: 5 }, 'u'))).not.toHaveProperty('amountVaries');
  });

  it('needs the switch, no amount, and no schedule or automatic billing', async () => {
    flagOff();
    await expect(shape({ amountVaries: true })).rejects.toThrow('switched off');
    await expect(shape({ amount: 0 })).rejects.toThrow('above zero');
    await expect(shape({ amount: 10 })).resolves.toBeUndefined();
    flagOn();
    await expect(shape({ amountVaries: true })).resolves.toBeUndefined();
    for (const bad of [{ amount: 10 }, { frequency: 'monthly' }, { autoApplyOnEnrollment: true }, { proRateOnMidTermEntry: true }]) {
      await expect(shape({ amountVaries: true, ...bad })).rejects.toThrow(BadRequestException);
    }
  });
});

describe('a bulk run, through to the priced bill', () => {
  const FEE = '33333333-3333-4333-8333-333333333333';
  const OTHER = '44444444-4444-4444-8444-444444444444';
  const STUDENT = '11111111-1111-4111-8111-111111111111';
  const fee = { feeStructureId: FEE, name: 'Field trips', feeType: 'miscellaneous', frequency: 'one_time', amount: 0, amountVaries: true, quantity: 1, gradeLevels: [], taxRate: 0, taxType: 'none', version: 1 };
  const dto = {
    selectionMode: 'students' as const, studentIds: [STUDENT], feeStructureIds: [FEE], academicYear: '2026-27',
    billingPeriod: 'Museum trip', dueDate: '2026-10-07', feeAmounts: [{ feeStructureId: FEE, amount: 350.5 }],
  };

  function billing() {
    const student = { studentId: STUDENT, firstName: 'Test', lastName: 'Student', gradeLevel: '2' };
    return new InvoicesService(
      {
        getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => null), putItem: jest.fn(async () => undefined),
        query: jest.fn(async () => ({ items: [], hasMore: false })), queryGSI: jest.fn(async () => ({ items: [], hasMore: false })),
        transactWrite: jest.fn(async () => undefined), getTableName: jest.fn(() => 'tbl'),
      } as any,
      { publishInvoiceGenerated: jest.fn(async () => undefined), publishInvoiceIssued: jest.fn(async () => undefined) } as any,
      {
        getAcademicYears: jest.fn(async () => []), getStudentInfo: jest.fn(async () => student),
        getSchoolName: jest.fn(async () => 'Test School'), getStudentIdsByGrade: jest.fn(async () => []),
        getStudentGradesBySchool: jest.fn(async () => new Map([[STUDENT, '2']])),
        getStudentDirectoryBySchool: jest.fn(async () => new Map([[STUDENT, student]])),
      } as any,
      { getCurrency: jest.fn(async () => 'USD'), getCalendarSystem: jest.fn(async () => 'gregorian') } as any,
      { nextInvoiceNumber: jest.fn(async () => 'INV-2026-0001') } as any,
      { getFeeFamilies: jest.fn(async () => new Map()), getByIds: jest.fn(async () => [fee]) } as any,
      { getOrCreate: jest.fn(async () => ({ accountId: 'acct', studentId: STUDENT })), list: jest.fn(async () => ({ items: [], hasMore: false })) } as any,
      { optimize: jest.fn(async (u: any) => u) } as any,
    );
  }

  beforeEach(() => { flagOn(); jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); });

  it('run in the request: bills the typed amount', async () => {
    const service = billing();
    const generate = jest.spyOn(service, 'generate');
    const result = await service.generateBulk('school-a', dto, context);
    expect(result).toMatchObject({ generated: 1, errors: [] });
    const invoice: any = await generate.mock.results[0].value;
    expect(invoice.lineItems).toEqual([expect.objectContaining({ feeStructureId: FEE, amount: 350.5 })]);
  });

  it('background worker: the request it builds bills the typed amount', async () => {
    const invoice: any = await billing().generateForBulkWorker(
      'school-a',
      { studentId: STUDENT, feeStructureIds: [FEE], feeAmounts: amountsFor(dto.feeAmounts, [FEE]), academicYear: '2026-27', billingPeriod: 'Museum trip', dueDate: dto.dueDate, preAllocatedInvoiceNumber: 'INV-2026-0002', cachedSchoolName: 'Test School', cachedCurrency: 'USD' } as any,
      context,
    );
    expect(invoice.lineItems).toEqual([expect.objectContaining({ feeStructureId: FEE, amount: 350.5 })]);
  });

  it('preview: prices each student at the typed amount', async () => {
    const preview: any = await billing().bulkPreview('school-a', { ...dto, detail: 'lines' }, context);
    expect(preview.students[0]).toMatchObject({ total: 350.5 });
  });

  it('gives each student only the amounts for the fees they are billed', () => {
    expect(amountsFor([{ feeStructureId: FEE, amount: 1 }, { feeStructureId: OTHER, amount: 2 }], [FEE])).toEqual([{ feeStructureId: FEE, amount: 1 }]);
    expect(amountsFor(dto.feeAmounts, [OTHER])).toBeUndefined();
    expect(amountsFor(undefined, [FEE])).toBeUndefined();
  });

  it('reads the preview amounts from the address, refusing anything else', () => {
    expect(parseFeeAmountsQuery(JSON.stringify(dto.feeAmounts))).toEqual(dto.feeAmounts);
    expect(parseFeeAmountsQuery(undefined)).toBeUndefined();
    for (const bad of ['not json', '{}', `[{"feeStructureId":"${FEE}","amount":0}]`]) {
      expect(() => parseFeeAmountsQuery(bad)).toThrow(BadRequestException);
    }
  });
});
