/**
 * #2574 — `POST /schools/:id/calendar-dates` checks the date's bell schedule as
 * update does, and stores the schedule's own name.
 */
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CreateCalendarDateDto } from '@aibrains/shared-types';
import { CalendarDateService } from './calendar-date.service';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const YEAR = 'year-1';
const BELL = '11111111-1111-4111-8111-111111111111';
const ctx: RequestContext = { tenantId: 't', userId: 'u', email: 'a@b.c', globalRole: 'TenantAdmin', jwtToken: 'j' };

const dto = (extra: Partial<CreateCalendarDateDto> = {}): CreateCalendarDateDto => ({
  date: '2026-12-14',
  calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
  isInstructionalDay: true,
  isWeekend: false,
  ...extra,
} as CreateCalendarDateDto);

function build(bell: () => Promise<Record<string, unknown> | null>) {
  const getItem = jest.fn(async (_c: unknown, _t: string, _key: string) => bell());
  const putItem = jest.fn().mockResolvedValue(undefined);
  const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem, putItem };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  const getAcademicYear = jest.fn().mockResolvedValue({ yearId: YEAR });
  const svc = new CalendarDateService(ddb as never, { getAcademicYear } as never, {} as never, {} as never, audit as never);
  return { svc, getItem, putItem, audit };
}

const active = async () => ({ bellScheduleId: BELL, bellScheduleName: 'Exam Day', isActive: true });

describe('CalendarDateService.createCalendarDate — bell schedule (#2574)', () => {
  it.each([
    ['unknown', async () => null],
    ['inactive', async () => ({ bellScheduleId: BELL, bellScheduleName: 'Old', isActive: false })],
  ])('refuses an %s schedule and writes nothing', async (_label, bell) => {
    const { svc, putItem, audit } = build(bell);
    const err = await svc.createCalendarDate(SCHOOL, YEAR, dto({ bellScheduleId: BELL }), ctx).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_SCHEDULE_NOT_FOUND' });
    expect(putItem).not.toHaveBeenCalled();
    expect(audit.emit).not.toHaveBeenCalled();
  });

  it('stores the schedule\'s own name, not the one sent', async () => {
    const { svc, putItem, getItem } = build(active);
    const res = await svc.createCalendarDate(SCHOOL, YEAR, dto({ bellScheduleId: BELL, bellScheduleName: 'Wrong name' }), ctx);
    expect(putItem.mock.calls[0][1]).toMatchObject({ bellScheduleId: BELL, bellScheduleName: 'Exam Day' });
    expect(res.bellScheduleName).toBe('Exam Day');
    // read under the request's tenant and school
    expect(getItem.mock.calls[0][1]).toBe('t');
    expect(getItem.mock.calls[0][2]).toContain(`SCHOOL#${SCHOOL}#`);
    expect(getItem.mock.calls[0][2]).toContain(BELL);
  });

  it('creates a date with no bell schedule without reading one, and stores no name', async () => {
    const { svc, putItem, getItem } = build(active);
    await svc.createCalendarDate(SCHOOL, YEAR, dto({ bellScheduleName: 'Name without an id' }), ctx);
    expect(getItem).not.toHaveBeenCalled();
    expect(putItem.mock.calls[0][1].bellScheduleId).toBeUndefined();
    expect(putItem.mock.calls[0][1].bellScheduleName).toBeUndefined();
  });

  it('passes a failed lookup through instead of reporting "not found"', async () => {
    const outage = new ServiceUnavailableException('store unavailable');
    const { svc, putItem } = build(async () => { throw outage; });
    await expect(svc.createCalendarDate(SCHOOL, YEAR, dto({ bellScheduleId: BELL }), ctx)).rejects.toBe(outage);
    expect(putItem).not.toHaveBeenCalled();
  });
});
