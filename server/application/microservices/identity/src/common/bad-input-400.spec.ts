import 'reflect-metadata';
import { ArgumentsHost, BadRequestException, Logger } from '@nestjs/common';
import { GlobalExceptionFilter } from '@app/exceptions';
import { TenantsController } from '../tenants/tenants.controller';
import { StaffController } from '../staff/staff.controller';
import { CalendarBlockController } from '../calendar-blocks/calendar-block.controller';
import { CalendarDateController } from '../schools/calendar-date.controller';
import { CalendarDateService } from '../schools/calendar-date.service';
import { AuditedWriteService } from './services/audited-write.service';
import type { TenantContext } from '@app/auth';
import type { RequestContext, GlobalRole } from './entities/base.entity';

const TENANT_ID = 'tenant-bad-input';
const SCHOOL_ID = '0b7f9c1e-1111-4222-8333-944444444444';
const AY_ID = 'ay-2083';
const tenant = { tenantId: TENANT_ID, userId: 'admin-1', globalRole: 'TenantAdmin', jwtToken: 'jwt' } as unknown as TenantContext;
const req = { headers: {}, user: { tenantId: TENANT_ID, userId: 'admin-1' } } as any;

function statusOf(error: unknown): number {
  const status = jest.fn().mockReturnValue({ json: jest.fn() });
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({ url: '/x', method: 'GET', headers: {} }),
    }),
  } as unknown as ArgumentsHost;
  new GlobalExceptionFilter().catch(error, host);
  return status.mock.calls[0][0];
}

async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the handler to throw');
}

describe('identity handlers answer 400 on missing or malformed input', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([undefined, '', '   ', ['a', 'b']])('GET /tenants/lookup with subdomain %p', async (subdomain) => {
    const service = { lookupBySubdomain: jest.fn() };
    const controller = new TenantsController(service as any);
    const error = await rejection(() => controller.lookupBySubdomain(subdomain));
    expect(error).toBeInstanceOf(BadRequestException);
    expect(statusOf(error)).toBe(400);
    expect(service.lookupBySubdomain).not.toHaveBeenCalled();
  });

  it.each([undefined, '', ['a@x.edu', 'b@x.edu']])('GET /staff/by-email with email %p', async (email) => {
    const staffService = { getStaffByEmail: jest.fn() };
    const controller = new (StaffController as any)(staffService) as StaffController;
    const error = await rejection(() => controller.getStaffByEmail(email, tenant, req));
    expect(error).toBeInstanceOf(BadRequestException);
    expect(statusOf(error)).toBe(400);
    expect(staffService.getStaffByEmail).not.toHaveBeenCalled();
  });

  it('GET /calendar-blocks with no schoolId', async () => {
    const service = { listBlocks: jest.fn() };
    const controller = new CalendarBlockController(service as any);
    const error = await rejection(() => controller.list({}, tenant, req));
    expect(statusOf(error)).toBe(400);
    expect(service.listBlocks).not.toHaveBeenCalled();
  });

  it.each([
    ['no body', undefined],
    ['no dates', { academicYearId: AY_ID }],
    ['dates not an array', { academicYearId: AY_ID, dates: 'x' }],
    ['empty dates', { academicYearId: AY_ID, dates: [] }],
    ['a date missing its fields', { academicYearId: AY_ID, dates: [{ foo: 1 }] }],
    ['no academic year', { dates: [{ date: '2026-05-11', calendarEvents: [], isInstructionalDay: true }] }],
  ])('POST /schools/{id}/calendar-dates/bulk with %s', async (_label, body) => {
    const service = { bulkCreateCalendarDates: jest.fn() };
    const controller = new CalendarDateController(service as any);
    const error = await rejection(() => controller.bulkCreateCalendarDates(SCHOOL_ID, body, tenant, req));
    expect(statusOf(error)).toBe(400);
    expect(service.bulkCreateCalendarDates).not.toHaveBeenCalled();
  });
});

describe('bulk calendar-date create builds every row on the server', () => {
  const ctx: RequestContext = {
    tenantId: TENANT_ID,
    userId: 'admin-1',
    email: 'admin@example.edu',
    globalRole: 'TenantAdmin' as GlobalRole,
    jwtToken: 'jwt',
  };

  function ddbMock() {
    return {
      getClient: jest.fn().mockResolvedValue({ send: jest.fn().mockResolvedValue({}) }),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      batchWriteItems: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('test-identity-table'),
    };
  }

  it('keeps only date fields from the body and sets keys, school and year itself', async () => {
    const ddb = ddbMock();
    const academicYears = { getAcademicYear: jest.fn().mockResolvedValue({ yearId: AY_ID }) };
    const service = new CalendarDateService(ddb as any, academicYears as any, {} as any, {} as any, new AuditedWriteService(ddb as any));

    const controller = new CalendarDateController(service);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await controller.bulkCreateCalendarDates(SCHOOL_ID, {
      academicYearId: AY_ID,
      dates: [{
        date: '2026-05-11',
        calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
        isInstructionalDay: true,
        tenantId: 'someone-else',
        entityKey: 'USER#x',
        entityType: 'USER',
        schoolId: 'other-school',
      }],
    }, tenant, req);

    expect(academicYears.getAcademicYear).toHaveBeenCalledWith(SCHOOL_ID, AY_ID, expect.anything());
    const [, puts] = ddb.batchWriteItems.mock.calls[0];
    expect(puts).toHaveLength(1);
    const item = puts[0].PutRequest.Item;
    expect(item.tenantId).toBe(TENANT_ID);
    expect(item.schoolId).toBe(SCHOOL_ID);
    expect(item.academicYearId).toBe(AY_ID);
    expect(item.entityType).toBe('CALENDARDATE');
    expect(item.entityKey).toContain('2026-05-11');
    expect(item.entityKey).not.toContain('USER');
    expect(item.createdBy).toBe('admin-1');
  });

  it('refuses a year the school does not have before writing anything', async () => {
    const ddb = ddbMock();
    const academicYears = { getAcademicYear: jest.fn().mockRejectedValue(new BadRequestException('no such year')) };
    const service = new CalendarDateService(ddb as any, academicYears as any, {} as any, {} as any, new AuditedWriteService(ddb as any));

    await expect(service.bulkCreateCalendarDates(SCHOOL_ID, 'missing', [
      { date: '2026-05-11', calendarEvents: [], isInstructionalDay: true } as any,
    ], ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(ddb.batchWriteItems).not.toHaveBeenCalled();
  });
});
