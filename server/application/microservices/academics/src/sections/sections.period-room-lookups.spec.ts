/**
 * #2573 — a class period or room that identity does not know is refused, on
 * create and on update, and a lookup that fails for another reason is reported
 * as a failure, not as "not found".
 */

import { describe, it, expect, jest } from '@jest/globals';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { SectionsService } from './sections.service';

const context = { userId: 'u1', tenantId: 't1', jwtToken: 'jwt' } as any;

const createDto = { schoolId: 'school-1', courseId: 'course-1', sectionNumber: 'A', maxEnrollment: 30 };

const storedSection = {
  sectionId: 'section-1',
  schoolId: 'school-1',
  courseId: 'course-1',
  sectionNumber: 'A',
  classPeriodId: 'period-old',
  locationId: 'room-old',
  currentEnrollment: 0,
  maxEnrollment: 30,
  isActive: true,
  version: 1,
};

function setup() {
  const db = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    getItem: jest.fn<any>(async (_client: unknown, _tenant: string, key: string) =>
      key.includes('SECTION') ? storedSection : { courseId: 'course-1', courseCode: 'M1', courseName: 'Maths', isActive: true }),
    queryGSI: jest.fn<any>().mockResolvedValue({ items: [], hasMore: false }),
    putItem: jest.fn<any>().mockResolvedValue(undefined),
    updateItem: jest.fn<any>().mockResolvedValue({ ...storedSection, version: 2 }),
  };
  const events = {
    publishSectionCreated: jest.fn<any>().mockResolvedValue(undefined),
    publishSectionUpdated: jest.fn<any>().mockResolvedValue(undefined),
  };
  const identity = { getTenantTimezone: jest.fn<any>().mockResolvedValue(null),
    validateSchoolExists: jest.fn<any>().mockResolvedValue(true),
    listBellSchedules: jest.fn<any>().mockResolvedValue([]),
    getSchoolConfiguration: jest.fn<any>().mockResolvedValue(null),
    getClassPeriod: jest.fn<any>().mockResolvedValue({ classPeriodName: 'First' }),
    getLocation: jest.fn<any>().mockResolvedValue({ roomNumber: '12' }),
  };
  const rules = {
    schoolDays: jest.fn<any>().mockResolvedValue([1, 2, 3]),
    periodDetails: jest.fn<any>().mockResolvedValue({ names: new Map(), periods: [] }),
    assertSave: jest.fn<any>().mockResolvedValue(undefined),
  };
  const service = new SectionsService(db as any, events as any, identity as any, {} as any, rules as any);
  return { service, db, events, identity };
}

const lookups = [
  { what: 'class period', method: 'getClassPeriod', field: 'classPeriodId', code: 'CLASS_PERIOD_NOT_FOUND' },
  { what: 'room', method: 'getLocation', field: 'locationId', code: 'LOCATION_NOT_FOUND' },
] as const;

describe.each(lookups)('#2573 — a section naming a $what', ({ method, field, code }) => {
  const create = (s: ReturnType<typeof setup>) =>
    s.service.createSection({ ...createDto, [field]: 'other-id' } as any, context);
  const update = (s: ReturnType<typeof setup>) =>
    s.service.updateSection('section-1', 'school-1', { [field]: 'other-id' } as any, context);

  it('create: an id identity does not know is a 404 and nothing is written', async () => {
    const s = setup();
    s.identity[method].mockResolvedValue(null);

    const error = await create(s).catch((e) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.getResponse()).toMatchObject({ code });
    expect(s.db.putItem).not.toHaveBeenCalled();
    expect(s.events.publishSectionCreated).not.toHaveBeenCalled();
    expect(s.identity[method]).toHaveBeenCalledWith('school-1', 'other-id', context);
  });

  it('update: an id identity does not know is a 404 and nothing is written', async () => {
    const s = setup();
    s.identity[method].mockResolvedValue(null);

    const error = await update(s).catch((e) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.getResponse()).toMatchObject({ code });
    expect(s.db.updateItem).not.toHaveBeenCalled();
    expect(s.events.publishSectionUpdated).not.toHaveBeenCalled();
    expect(s.identity[method]).toHaveBeenCalledWith('school-1', 'other-id', context);
  });

  it('create: a failed lookup passes through and nothing is written', async () => {
    const s = setup();
    const outage = new ServiceUnavailableException('Identity service is unreachable.');
    s.identity[method].mockRejectedValue(outage);

    await expect(create(s)).rejects.toBe(outage);
    expect(s.db.putItem).not.toHaveBeenCalled();
  });

  it('update: a failed lookup passes through and nothing is written', async () => {
    const s = setup();
    const outage = new ServiceUnavailableException('Identity service is unreachable.');
    s.identity[method].mockRejectedValue(outage);

    await expect(update(s)).rejects.toBe(outage);
    expect(s.db.updateItem).not.toHaveBeenCalled();
  });
});

describe('#2573 — ids that pass', () => {
  it('create stores the period name and room number', async () => {
    const s = setup();

    await s.service.createSection({ ...createDto, classPeriodId: 'period-1', locationId: 'room-1' } as any, context);

    expect(s.db.putItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      classPeriodId: 'period-1', periodName: 'First', locationId: 'room-1', locationRoomNumber: '12',
    }));
  });

  it('update does not check ids that did not change', async () => {
    const s = setup();
    s.identity.getClassPeriod.mockResolvedValue(null);
    s.identity.getLocation.mockResolvedValue(null);

    await s.service.updateSection('section-1', 'school-1',
      { classPeriodId: 'period-old', locationId: 'room-old', sectionName: 'Blue' } as any, context);

    expect(s.identity.getClassPeriod).not.toHaveBeenCalled();
    expect(s.identity.getLocation).not.toHaveBeenCalled();
    expect(s.db.updateItem).toHaveBeenCalledTimes(1);
  });
});

describe('#2573 — class periods named inside meetings', () => {
  const meetings = (...ids: string[]) => ids.map((classPeriodId, i) => ({ dayOfWeek: i + 1, classPeriodId }));
  const knowsAllBut = (s: ReturnType<typeof setup>, gone: string) =>
    s.identity.getClassPeriod.mockImplementation(async (_school: string, id: string) => (id === gone ? null : { classPeriodName: 'First' }));

  const create = (s: ReturnType<typeof setup>, ids: string[]) =>
    s.service.createSection({ ...createDto, meetings: meetings(...ids) } as any, context);
  const update = (s: ReturnType<typeof setup>, ids: string[]) =>
    s.service.updateSection('section-1', 'school-1', { meetings: meetings(...ids) } as any, context);

  it('create: one unknown meeting period is a 404 and nothing is written', async () => {
    const s = setup();
    knowsAllBut(s, 'period-gone');

    const error = await create(s, ['period-1', 'period-gone']).catch((e) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.getResponse()).toMatchObject({ code: 'CLASS_PERIOD_NOT_FOUND' });
    expect(s.db.putItem).not.toHaveBeenCalled();
    expect(s.events.publishSectionCreated).not.toHaveBeenCalled();
  });

  it('update: one unknown meeting period is a 404 and nothing is written', async () => {
    const s = setup();
    knowsAllBut(s, 'period-gone');

    const error = await update(s, ['period-old', 'period-gone']).catch((e) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.getResponse()).toMatchObject({ code: 'CLASS_PERIOD_NOT_FOUND' });
    expect(s.db.updateItem).not.toHaveBeenCalled();
    expect(s.events.publishSectionUpdated).not.toHaveBeenCalled();
  });

  it('create: a failed lookup passes through and nothing is written', async () => {
    const s = setup();
    const outage = new ServiceUnavailableException('Identity service is unreachable.');
    s.identity.getClassPeriod.mockRejectedValue(outage);

    await expect(create(s, ['period-1'])).rejects.toBe(outage);
    expect(s.db.putItem).not.toHaveBeenCalled();
  });

  it('update: a failed lookup passes through and nothing is written', async () => {
    const s = setup();
    const outage = new ServiceUnavailableException('Identity service is unreachable.');
    s.identity.getClassPeriod.mockRejectedValue(outage);

    await expect(update(s, ['period-1'])).rejects.toBe(outage);
    expect(s.db.updateItem).not.toHaveBeenCalled();
  });

  it('create: each period is looked up once, the top-level one included', async () => {
    const s = setup();

    await s.service.createSection(
      { ...createDto, classPeriodId: 'period-1', meetings: meetings('period-1', 'period-2', 'period-2') } as any, context);

    expect(s.identity.getClassPeriod.mock.calls.map((c) => c[1]).sort()).toEqual(['period-1', 'period-2']);
    expect(s.db.putItem).toHaveBeenCalledTimes(1);
  });

  it('update: periods the section already has are not looked up again', async () => {
    const s = setup();
    s.identity.getClassPeriod.mockResolvedValue(null);
    s.db.getItem.mockImplementation(async (_client: unknown, _tenant: string, key: string) =>
      key.includes('SECTION')
        ? { ...storedSection, meetings: meetings('period-old', 'period-kept') }
        : { courseId: 'course-1', courseCode: 'M1', courseName: 'Maths', isActive: true });

    await update(s, ['period-kept', 'period-old']);

    expect(s.identity.getClassPeriod).not.toHaveBeenCalled();
    expect(s.db.updateItem).toHaveBeenCalledTimes(1);
  });
});
