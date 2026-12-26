import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { CalendarEventDetailService } from './calendar-event-detail.service';
import { CALENDAR_ADD_KINDS, type AddCalendarEventDto } from './calendar-event-detail';
import { CalendarDateKeyBuilder, createCalendarDateEntity } from '../common/entities/calendar-date.entity';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { filterCalendarEventsForFamily } from '../common/utils/calendar-audience';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const DATE = '2027-02-11';
const ctx = (userId: string): RequestContext => ({ tenantId: TENANT, userId, email: `${userId}@example.edu`, globalRole: 'TenantUser', jwtToken: 'jwt' } as RequestContext);

const quiz: AddCalendarEventDto = { kind: 'academic', title: 'Lab day', date: DATE, isAllDay: true, audience: 'staff', sectionId: 'mine' };
const screening: AddCalendarEventDto = { kind: 'health', title: 'Vision screening', date: DATE, isAllDay: true, audience: 'staff' };

function setup(roles: string[] = ['Teacher'], led: unknown = [{ sectionId: 'mine', name: 'Science 8 A' }], staffUserId = 'u') {
  const items = new Map<string, any>();
  items.set(EntityKeyBuilder.roleAssignment('u', SCHOOL), { entityType: 'ROLE_ASSIGNMENT', role: roles[0], roles, isActive: true });
  const dayKey = CalendarDateKeyBuilder.calendarDate(SCHOOL, DATE);
  items.set(dayKey, createCalendarDateEntity(TENANT, SCHOOL, {
    date: DATE, academicYearId: 'ay-1', calendarEvents: [], isInstructionalDay: true, isHoliday: false,
    isWeekend: false, dayOfWeek: 'thursday', createdAt: 't', createdBy: 'u', updatedAt: 't', updatedBy: 'u', version: 1,
  }));
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (items.has(key) ? structuredClone(items.get(key)) : null)),
    putItem: jest.fn(async (_c: unknown, item: any) => { items.set(item.entityKey, item); }),
    deleteItem: jest.fn(),
    query: jest.fn(async () => ({ items: [], hasMore: false })),
    queryGSI: jest.fn(async () => ({ items: [{ entityType: 'STAFF', staffId: 'st-1', userId: staffUserId, email: 'u@example.edu' }] })),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, expr: string, values: any) => {
      const row = items.get(key);
      row.calendarEvents = expr.startsWith('SET calendarEvents') ? [...row.calendarEvents, ...values[':added']] : [];
      return structuredClone(row);
    }),
  };
  const reader = { openSectionsLedBy: jest.fn().mockResolvedValue(led) };
  const service = new CalendarEventDetailService(
    ddb as never, { emit: jest.fn() } as never,
    { ensureDayRow: jest.fn(async () => structuredClone(items.get(dayKey))) } as never, reader as never,
  );
  const add = (dto: AddCalendarEventDto) => service.addEvent(SCHOOL, dto, ctx('u'));
  return { add, service, items, ddb, reader, day: () => items.get(dayKey) };
}

const switches = (...on: string[]) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: Object.fromEntries(on.map((f) => [f, 'on'])) }); };

describe('teachers and nurses adding events (#2682)', () => {
  beforeEach(() => switches('acadCalendarAddEvent', 'acadCalendarStaffAdd'));
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it.each([['Teacher', quiz], ['Nurse', screening]] as const)('refuses a %s while acadCalendarStaffAdd is off', async (role, dto) => {
    switches('acadCalendarAddEvent');
    const { add, ddb } = setup([role]);
    await expect(add(dto)).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_ADD_NOT_ALLOWED' } });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it("adds a teacher's class activity, naming the class, hidden from families", async () => {
    const { add, day, reader } = setup();
    await expect(add(quiz)).resolves.toMatchObject({ kind: 'academic', sectionId: 'mine', className: 'Science 8 A', audience: 'faculty', addedByMe: true });
    expect(reader.openSectionsLedBy).toHaveBeenCalledWith(TENANT, SCHOOL, 'st-1');
    expect(filterCalendarEventsForFamily(day().calendarEvents, { isParent: true, isStudent: true })).toEqual([]);
  });

  it('adds a teacher deadline and a nurse health event', async () => {
    await expect(setup().add({ ...quiz, kind: 'deadline' })).resolves.toMatchObject({ kind: 'deadline', sectionId: 'mine' });
    await expect(setup(['Nurse']).add(screening)).resolves.toMatchObject({ kind: 'health', audience: 'faculty' });
  });

  it.each([
    ['Teacher', { ...quiz, audience: 'whole_school' as const }, ForbiddenException],
    ['Nurse', { ...screening, audience: 'whole_school' as const }, ForbiddenException],
    ['Teacher', { ...quiz, sectionId: 'theirs' }, ForbiddenException],
    ['Teacher', { ...quiz, sectionId: undefined }, BadRequestException],
    ['Nurse', { ...screening, sectionId: 'mine' }, BadRequestException],
    ['Teacher', screening, ForbiddenException],
    ['Nurse', quiz, ForbiddenException],
    ['Teacher', { ...screening, kind: 'school' as const }, ForbiddenException],
    ['Nurse', { ...screening, kind: 'drill' as const }, ForbiddenException],
    ['Counselor', screening, ForbiddenException],
  ])('refuses %s: %o', async (role, dto, error) => {
    const { add, ddb } = setup([role]);
    await expect(add(dto)).rejects.toBeInstanceOf(error);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it("does not take another person's staff record for the caller's", async () => {
    await expect(setup(['Teacher'], undefined, 'someone-else').add(quiz)).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_NOT_YOUR_CLASS' } });
  });

  it('fails closed when the classes cannot be read', async () => {
    await expect(setup(['Teacher'], null).add(quiz)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it.each(CALENDAR_ADD_KINDS)('never refuses the tenant admin: %s', async (kind) => {
    const { service } = setup([]);
    const audience = kind === 'staff_meeting' ? 'staff' : 'whole_school';
    await expect(service.addEvent(SCHOOL, { kind, title: 'Any', date: DATE, isAllDay: true, audience }, { ...ctx('u'), globalRole: 'TenantAdmin' } as RequestContext))
      .resolves.toMatchObject({ kind });
  });

  it("does not let a teacher take off another person's event of their own kind", async () => {
    const { add, service, items } = setup();
    const { eventKey } = await add(quiz);
    [...items.values()].find((i) => i.entityType === 'CALENDAREVENTDETAIL').addedBy = 'another-teacher';
    await expect(service.removeEvent(SCHOOL, DATE, eventKey, ctx('u'))).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_NOT_YOURS' } });
  });

  it('gives an archived staff record no classes', async () => {
    const { add, ddb, reader } = setup();
    ddb.queryGSI.mockResolvedValue({ items: [{ entityType: 'STAFF', staffId: 'st-1', userId: 'u', email: 'u@example.edu', archivedAt: 't' } as never] });
    await expect(add(quiz)).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_NOT_YOUR_CLASS' } });
    expect(reader.openSectionsLedBy).not.toHaveBeenCalled();
  });

  it('keeps a leader as before: any audience, no class', async () => {
    await expect(setup(['Principal', 'Teacher']).add({ ...quiz, kind: 'deadline', sectionId: undefined, audience: 'whole_school' }))
      .resolves.toMatchObject({ audience: 'all' });
    await expect(setup(['Principal']).add(screening)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets a teacher take off their own class event, and nothing of another kind', async () => {
    const own = setup();
    const { eventKey } = await own.add(quiz);
    await expect(own.service.removeEvent(SCHOOL, DATE, eventKey, ctx('u'))).resolves.toBeUndefined();

    const old = setup();
    const added = await old.add(quiz);
    const detail = [...old.items.values()].find((i) => i.entityType === 'CALENDAREVENTDETAIL');
    detail.kind = 'school';
    await expect(old.service.removeEvent(SCHOOL, DATE, added.eventKey, ctx('u'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a second event of the same title on a day', async () => {
    const { add } = setup();
    await add(quiz);
    await expect(add(quiz)).rejects.toBeInstanceOf(ConflictException);
  });
});
