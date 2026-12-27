/**
 * The months a school bills its monthly fees: what is refused, what is left
 * off an enrolment bill, and nothing at all while `finBilledMonths` is off.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { bsToGregorian, saveBillingMonthsSchema } from '@aibrains/shared-types';
import { BillingMonthsService } from './billing-months.service';
import { CounterMethodsEditorGuard } from '../payment-gateways/counter-methods-editor.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { assertMonthlyFeesBilled, labelledMonth, monthNumberOf } from '../common/utils/billed-months';
import { readBilledMonths } from '../common/services/billed-months';
import { schoolMonthsTouched } from '../agreements/agreement-reports';
import { InvoicesService } from '../invoices/invoices.service';
import { RecurringBillingService } from '../common/services/recurring-billing.service';
import { EnrollmentBillingService } from '../webhooks/enrollment-billing.service';
import type { BillingMonthsEntity } from '../common/entities/billing-months.entity';

const T = 'tenant-a';
const S = 'school-a';
const context = { tenantId: T, jwtToken: 'jwt', userId: 'user-a', schoolId: S } as any;
const KEY = `BILLING_MONTHS#${S}`;
const AUG_TO_MAY = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12];

const savedFlags = process.env.CORE_FLAGS_JSON;
const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finBilledMonths@tenant:${T}`]: 'on' } }); };
const flagOff = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); };

const row = (months: number[], calendarSystem: 'gregorian' | 'bikram_sambat' = 'gregorian'): BillingMonthsEntity => ({
  tenantId: T, entityKey: KEY, entityType: 'BILLING_MONTHS', schoolId: S, calendarSystem, months,
  createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'user-a', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'user-a', version: 2,
});

function ddb(initial: BillingMonthsEntity | null) {
  let current = initial;
  return {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === KEY ? current : null)),
    putItem: jest.fn(async (_c: unknown, item: BillingMonthsEntity) => { current = item; }),
    updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, values: Record<string, any>) => {
      current = { ...current!, months: values[':months'], calendarSystem: values[':calendar'], version: current!.version + 1 };
      return current;
    }),
  } as any;
}

const settings = (calendar: 'gregorian' | 'bikram_sambat') => ({
  getCalendarSystem: jest.fn(async () => calendar),
  getSettings: jest.fn(async () => ({ regional: { defaultCalendarSystem: calendar } })),
}) as any;

beforeEach(() => { jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined); });
afterEach(() => {
  jest.restoreAllMocks();
  if (savedFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFlags;
});

describe('which month a period label names', () => {
  it('reads a month of the school calendar, with or without a year', () => {
    expect(labelledMonth('July 2027', 'gregorian')).toBe(7);
    expect(labelledMonth('aug', 'gregorian')).toBe(8);
    expect(labelledMonth('Shrawan 2083', 'bikram_sambat')).toBe(4);
    expect(labelledMonth('2083-03', 'bikram_sambat')).toBe(3);
  });

  it('gives nothing for a term, free text or a month of the other calendar', () => {
    for (const label of ['First Term', 'Q2', 'Museum trip', undefined]) expect(labelledMonth(label, 'gregorian')).toBeUndefined();
    expect(labelledMonth('Shrawan 2083', 'gregorian')).toBeUndefined();
    expect(labelledMonth('August 2026', 'bikram_sambat')).toBeUndefined();
  });

  it('numbers a date in the school calendar', () => {
    expect(monthNumberOf('2026-07-10', 'gregorian')).toBe(7);
    expect(monthNumberOf(bsToGregorian(2083, 4, 2), 'bikram_sambat')).toBe(4);
  });
});

describe('refusing a monthly fee in a month the school does not bill', () => {
  const billed = { calendarSystem: 'gregorian' as const, months: new Set(AUG_TO_MAY) };
  const tuition = { name: 'Tuition', frequency: 'monthly' };

  it('refuses the month and names the fee', () => {
    expect(() => assertMonthlyFeesBilled([tuition], 'June 2027', billed)).toThrow(BadRequestException);
    expect(() => assertMonthlyFeesBilled([tuition], 'June 2027', billed)).toThrow('Tuition');
  });

  it('lets through a billed month, other frequencies and a label with no month', () => {
    expect(() => assertMonthlyFeesBilled([tuition], 'August 2026', billed)).not.toThrow();
    for (const frequency of ['one_time', 'term', 'quarterly', 'annual']) {
      expect(() => assertMonthlyFeesBilled([{ name: 'Other', frequency }], 'June 2027', billed)).not.toThrow();
    }
    expect(() => assertMonthlyFeesBilled([tuition], 'First Term', billed)).not.toThrow();
  });
});

describe('reading the billed months', () => {
  it('is every month while the switch is off, without reading', async () => {
    flagOff();
    const db = ddb(row(AUG_TO_MAY));
    await expect(readBilledMonths(db, settings('gregorian'), S, context)).resolves.toBeUndefined();
    expect(db.getItem).not.toHaveBeenCalled();
  });

  it('applies a saved row, and ignores one saved for another calendar', async () => {
    flagOn();
    await expect(readBilledMonths(ddb(row(AUG_TO_MAY)), settings('gregorian'), S, context))
      .resolves.toEqual({ calendarSystem: 'gregorian', months: new Set(AUG_TO_MAY) });
    await expect(readBilledMonths(ddb(row(AUG_TO_MAY)), settings('bikram_sambat'), S, context)).resolves.toBeUndefined();
    await expect(readBilledMonths(ddb(null), settings('gregorian'), S, context)).resolves.toBeUndefined();
  });
});

describe('the setting', () => {
  it('answers all twelve months while the switch is off or nothing is saved', async () => {
    flagOff();
    const off = await new BillingMonthsService(ddb(row(AUG_TO_MAY)), settings('gregorian')).get(S, context);
    expect(off).toMatchObject({ switchOn: false, version: 2 });
    expect(off.months).toHaveLength(12);
    flagOn();
    const none = await new BillingMonthsService(ddb(null), settings('gregorian')).get(S, context);
    expect(none).toMatchObject({ switchOn: true, version: 0 });
    expect(none.months).toHaveLength(12);
  });

  it('saves sorted months under the school calendar and logs before and after', async () => {
    flagOn();
    const log = jest.spyOn(Logger.prototype, 'log');
    const service = new BillingMonthsService(ddb(row([1, 2])), settings('bikram_sambat'));
    await expect(service.save(S, { months: [5, 4], version: 2 }, context))
      .resolves.toMatchObject({ calendarSystem: 'bikram_sambat', months: [4, 5], version: 3 });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ before: [1, 2], after: [4, 5] }));
  });

  it('refuses a save over someone else’s change', async () => {
    flagOn();
    const service = new BillingMonthsService(ddb(row([1, 2])), settings('gregorian'));
    await expect(service.save(S, { months: [1], version: 1 }, context)).rejects.toThrow(ConflictException);
  });

  it('saves nothing when the school calendar cannot be read', async () => {
    flagOn();
    const db = ddb(null);
    const unread = { getSettings: jest.fn(async () => { throw new Error('unavailable'); }) } as any;
    await expect(new BillingMonthsService(db, unread).save(S, { months: [1] }, context)).rejects.toThrow('unavailable');
    expect(db.putItem).not.toHaveBeenCalled();
  });

  it('refuses an empty list, a month twice and a month outside the year', () => {
    for (const months of [[], [1, 1], [0], [13]]) expect(saveBillingMonthsSchema.safeParse({ months }).success).toBe(false);
  });

  it('cannot be saved while the switch is off, or by a Vice Principal', async () => {
    flagOff();
    const http = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user, params: { schoolId: S }, headers: {} }) }) }) as any;
    const user = { userId: 'user-a', tenantId: T, globalRole: 'TenantUser' };
    const Flag = FinanceFlagGuard('finBilledMonths') as any;
    await expect(Promise.resolve().then(() => new Flag().canActivate(http(user)))).rejects.toThrow();
    const identity = { getSchoolRoles: jest.fn(async () => ['VicePrincipal']) } as any;
    await expect(new CounterMethodsEditorGuard(identity).canActivate(http(user))).rejects.toThrow(ForbiddenException);
  });
});

describe('joining in a month the school does not bill', () => {
  const fees = [{ feeStructureId: 'm', frequency: 'monthly' }, { feeStructureId: 'o', frequency: 'one_time' }];
  const invoices = { billedMonths: jest.fn(async () => ({ calendarSystem: 'gregorian' as const, months: new Set(AUG_TO_MAY) })) };
  const service = new EnrollmentBillingService({} as any, invoices as any, {} as any, {} as any, {} as any, {} as any);
  const keep = (date: string) => (service as any).withoutUnbilledMonthly(fees, { schoolId: S, enrollmentDate: date }, context);

  it('leaves monthly fees off then, and keeps them in a billed month or with the switch off', async () => {
    flagOn();
    await expect(keep('2027-06-10')).resolves.toEqual([fees[1]]);
    await expect(keep('2026-09-10')).resolves.toEqual(fees);
    flagOff();
    await expect(keep('2027-06-10')).resolves.toEqual(fees);
  });
});

describe('agreement forecasts', () => {
  it('counts only billed months', () => {
    expect(schoolMonthsTouched('2026-08-01', '2027-07-31', 'gregorian')).toBe(12);
    expect(schoolMonthsTouched('2026-08-01', '2027-07-31', 'gregorian', new Set(AUG_TO_MAY))).toBe(10);
  });
});

describe('billing through the invoice service', () => {
  it('refuses a bulk request for a monthly fee in an unbilled month, only while the switch is on', async () => {
    const service = Object.create(InvoicesService.prototype) as any;
    service.feeStructuresService = { getByIds: jest.fn(async () => [{ name: 'Tuition', frequency: 'monthly' }]) };
    service.assertBillable = jest.fn(async () => undefined);
    service.dynamoDBClient = ddb(row(AUG_TO_MAY));
    service.tenantSettings = settings('gregorian');
    const request = { feeStructureIds: ['m'], billingPeriod: 'June 2027' };
    flagOn();
    await expect(service.assertBulkRequestBillable(S, request, context)).rejects.toThrow('does not bill monthly fees');
    flagOff();
    await expect(service.assertBulkRequestBillable(S, request, context)).resolves.toBeUndefined();
  });
});

describe('every billing path refuses the month', () => {
  const monthly = { feeStructureId: 'm', name: 'Tuition', frequency: 'monthly', gradeLevels: [], amount: 100 };
  const dto = { studentId: 'student-a', studentIds: ['student-a'], feeStructureIds: ['m'], academicYear: '2026-27', billingPeriod: 'June 2027' };

  function billing() {
    const service = Object.create(InvoicesService.prototype) as any;
    service.logger = new Logger('test');
    service.feeStructuresService = { getByIds: jest.fn(async () => [monthly]) };
    service.assertBillable = jest.fn(async () => undefined);
    service.resolveStudentIdsForBulkGenerate = jest.fn(async () => ['student-a']);
    service.dynamoDBClient = ddb(row(AUG_TO_MAY));
    service.tenantSettings = settings('gregorian');
    return service;
  }

  const paths: Array<[string, (service: any) => Promise<unknown>]> = [
    ['one bill', (s) => s.generate(S, dto, context)],
    ['one preview', (s) => s.previewInvoice(S, dto, context)],
    ['bulk preview', (s) => s.bulkPreview(S, dto, context)],
    ['bulk run', (s) => s.generateBulk(S, dto, context)],
    ['bulk worker', (s) => s.generateForBulkWorker(S, dto, context)],
  ];

  it.each(paths)('%s', async (_name, run) => {
    flagOn();
    await expect(run(billing())).rejects.toThrow('does not bill monthly fees');
  });
});

describe('the missing-bill warning', () => {
  async function pending(): Promise<number> {
    const fee = { tenantId: T, schoolId: S, feeStructureId: 'm', name: 'Tuition', frequency: 'monthly', amount: 100 };
    const client = {
      send: jest.fn(async (command: any) => {
        const input = command.params ?? command.input ?? command;
        if (input.Key) return { Item: row(AUG_TO_MAY) };
        return input.IndexName ? { Items: [] } : { Items: [fee] };
      }),
    };
    const service = new RecurringBillingService({ getSystemClient: () => client, getTableName: () => 'tbl' } as any, {} as any);
    return (await service.generateRecurringInvoices()).pending;
  }

  afterEach(() => { jest.useRealTimers(); });

  it('skips a monthly fee in a month the school does not bill', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.useFakeTimers().setSystemTime(new Date('2027-06-10T12:00:00Z'));
    flagOn();
    await expect(pending()).resolves.toBe(0);
    flagOff();
    await expect(pending()).resolves.toBe(1);
    jest.setSystemTime(new Date('2026-09-10T12:00:00Z'));
    flagOn();
    await expect(pending()).resolves.toBe(1);
  });
});
