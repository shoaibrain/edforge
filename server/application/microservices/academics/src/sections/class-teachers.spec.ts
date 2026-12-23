/** #2376: `GET /academics/sections/class-teachers`. */
import { ForbiddenException } from '@nestjs/common';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { classTeachers } from './class-teachers';
import { SectionsController } from './sections.controller';
import { SectionsService } from './sections.service';
// By path: the published package does not carry this schema yet.
import { classTeachersResponseSchema } from '../../../../../../packages/shared-types/src/schemas/academics/class-teachers.schema';

const DATE = '2026-12-04';
const ofRecord = (staffId: string) => [{ staffId, classroomPosition: 'TeacherOfRecord' as const }];
const room = (sectionId: string, over: Record<string, unknown> = {}) =>
  ({ entityType: 'SECTION', sectionId, courseId: 'sci', courseName: 'Science', sectionNumber: 'A', gradeLevel: '7', isActive: true, ...over }) as any;
const run = (sections: any[], grades: [string, string[]][] = []) => classTeachers(sections, new Map(grades), DATE);

describe('classTeachers', () => {
  it('takes the register classroom\'s teacher, not the subject teachers', () => {
    expect(run([
      room('sci', { staff: ofRecord('t1') }),
      room('home', { courseId: 'hr', courseName: 'Homeroom', sectionName: 'Grade 7 A', keepsDailyRegister: true, staff: ofRecord('t2') }),
    ])).toEqual([{ staffId: 't2', sections: [{ sectionId: 'home', sectionName: 'Grade 7 A', gradeLevel: '7', sectionLetter: 'A' }] }]);
  });

  it('without a register classroom, names the sole teacher of the class once, and nobody when teachers differ', () => {
    expect(run([
      room('m', { courseName: 'Maths', primaryTeacherId: 't1' }),
      room('s', { primaryTeacherId: 't1' }),
      room('b1', { sectionNumber: 'B', primaryTeacherId: 't1' }),
      room('b2', { sectionNumber: 'B', courseName: 'Maths', primaryTeacherId: 't2' }),
    ])).toEqual([{ staffId: 't1', sections: [{ sectionId: 'm', sectionName: 'Maths A', gradeLevel: '7', sectionLetter: 'A' }] }]);
  });

  it('reads the grade from the course, and from the identifier for a course of several grades', () => {
    const [item] = run(
      [
        room('one', { courseId: 'c7', gradeLevel: undefined, sectionNumber: '7A', primaryTeacherId: 't1' }),
        room('two', { courseId: 'c910', gradeLevel: undefined, sectionNumber: '10 A', primaryTeacherId: 't1' }),
      ],
      [['c7', ['7']], ['c910', ['9', '10']]],
    );
    expect(item.sections.map((s) => [s.sectionId, s.gradeLevel, s.sectionLetter])).toEqual([['one', '7', 'A'], ['two', '10', 'A']]);
  });

  it('counts only the teacher of record on the date, not assistants or ended assignments', () => {
    expect(run([
      room('r', {
        keepsDailyRegister: true,
        staff: [{ staffId: 'new', classroomPosition: 'TeacherOfRecord', beginDate: '2026-12-10' }, { staffId: 'aide', classroomPosition: 'AssistantTeacher' }],
        staffHistory: [{ staffId: 'old', classroomPosition: 'TeacherOfRecord', endDate: '2026-12-09' }],
      }),
    ]).map((i) => i.staffId)).toEqual(['old']);
  });
});

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;

const YEARS: Record<string, { startDate: string; endDate: string }> = {
  y1: { startDate: '2024-04-01', endDate: '2025-03-31' },
  next: { startDate: '2090-04-01', endDate: '2091-03-31' },
  undated: { startDate: '', endDate: '' },
};

function make(rows: any[], currentYear: string | null = 'y2') {
  const queryGSI = jest.fn(async (..._args: any[]) => ({ items: rows.filter((r) => r.academicYearId === _args[6][':year'] && r.isActive) }));
  const dynamo = { getClient: jest.fn().mockResolvedValue({}), queryGSI, batchGetItems: jest.fn().mockResolvedValue([]) };
  const identity = {
    getCurrentAcademicYear: jest.fn().mockResolvedValue(currentYear ? { yearId: currentYear } : null),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getAcademicYear: jest.fn(async (_schoolId: string, yearId: string) => YEARS[yearId] ?? null),
  };
  const service = new SectionsService(dynamo as any, {} as any, identity as any, {} as any, {} as any);
  return { service, queryGSI, identity };
}

describe('SectionsService.listClassTeachers', () => {
  const flags = (academics: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics }); };
  beforeEach(() => flags({ acadClassTeacherRead: 'on' }));
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  const rows = [
    room('now', { academicYearId: 'y2', primaryTeacherId: 't1' }),
    room('now-b', { academicYearId: 'y2', sectionNumber: 'B', primaryTeacherId: 't2' }),
    room('closed', { academicYearId: 'y2', sectionNumber: 'C', status: 'closed', primaryTeacherId: 't1' }),
    room('deleted', { academicYearId: 'y2', sectionNumber: 'D', isActive: false, primaryTeacherId: 't1' }),
    room('last-year', { academicYearId: 'y1', sectionNumber: 'E', primaryTeacherId: 't1' }),
  ];

  it('is a 404 that reads nothing until the flag is on for the tenant', async () => {
    const { service, queryGSI, identity } = make(rows);
    for (const off of [{}, { acadClassTeacherRead: 'warn' }, { acadClassTeacherRead: 'on', 'acadClassTeacherRead@tenant:t': 'off' }]) {
      flags(off as Record<string, string>);
      await expect(service.listClassTeachers('s', ctx)).rejects.toMatchObject({ status: 404, response: { code: 'CLASS_TEACHER_READ_DISABLED' } });
    }
    expect(queryGSI).not.toHaveBeenCalled();
    expect(identity.getCurrentAcademicYear).not.toHaveBeenCalled();
    flags({ 'acadClassTeacherRead@tenant:t': 'on' });
    await expect(service.listClassTeachers('s', ctx)).resolves.toMatchObject({ academicYearId: 'y2' });
  });

  it('reads the current year and leaves out closed and deleted classrooms', async () => {
    const { service, queryGSI } = make(rows);
    const out = await service.listClassTeachers('s', ctx);
    expect(out.academicYearId).toBe('y2');
    expect(out.items.map((i) => [i.staffId, i.sections.map((s) => s.sectionId)])).toEqual([['t1', ['now']], ['t2', ['now-b']]]);
    expect(queryGSI.mock.calls[0][5]).toContain('isActive = :live');
  });

  it('answers in the shared contract, with and without a current year', async () => {
    for (const out of [await make(rows).service.listClassTeachers('s', ctx), await make(rows, null).service.listClassTeachers('s', ctx)]) {
      expect(classTeachersResponseSchema.parse(out)).toStrictEqual(out);
    }
  });

  it('narrows to one person, leaving out others who have a class that year', async () => {
    const { service } = make(rows);
    const out = await service.listClassTeachers('s', ctx, { staffId: 't1', academicYearId: 'y2' });
    expect(out.items.map((i) => [i.staffId, i.sections.map((s) => s.sectionId)])).toEqual([['t1', ['now']]]);
  });

  it('queries only the requested school', async () => {
    const { service, queryGSI } = make(rows);
    await service.listClassTeachers('school-b', ctx);
    expect(queryGSI.mock.calls.map((c) => [c[1], c[2]])).toEqual([['GSI1', GSIKeyBuilder.schoolScope('t', 'school-b')]]);
  });

  const tenure = (staffId: string, beginDate: string, endDate?: string) =>
    ({ staffId, classroomPosition: 'TeacherOfRecord' as const, beginDate, ...(endDate && { endDate }) });

  // A mid-year change and a later one after the year ended, so the start day,
  // the last day and today each name someone different.
  it.each([
    ['a past year on its last day', 'y1', 2024, 'second'],
    ['a future year on its first day', 'next', 2090, 'first'],
    ['the current year, when named, as of today', 'y2', 2024, 'after'],
  ])('reads %s', async (_label, academicYearId, y, expected) => {
    const { service } = make([room('r', {
      academicYearId,
      staff: [tenure('after', `${y + 1}-04-01`)],
      staffHistory: [tenure('first', `${y}-04-01`, `${y}-08-31`), tenure('second', `${y}-09-01`, `${y + 1}-03-31`)],
    })]);
    const out = await service.listClassTeachers('s', ctx, { academicYearId });
    expect(out.items.map((i) => i.staffId)).toEqual([expected]);
  });

  it.each(['undated', 'unknown'])('refuses another year with no dates (%s)', async (yearId) => {
    const { service, queryGSI } = make(rows);
    await expect(service.listClassTeachers('s', ctx, { academicYearId: yearId }))
      .rejects.toMatchObject({ status: 400, response: { code: 'ACADEMIC_YEAR_DATES_MISSING' } });
    expect(queryGSI).not.toHaveBeenCalled();
  });

  it('is empty when the school has no current year', async () => {
    const { service, queryGSI } = make(rows, null);
    await expect(service.listClassTeachers('s', ctx)).resolves.toEqual({ academicYearId: null, items: [] });
    expect(queryGSI).not.toHaveBeenCalled();
  });
});

describe('class-teachers role access', () => {
  const allowed = (role: string | null, globalRole = 'TenantUser') => {
    const guard = new AcademicAggregatesStaffOnlyGuard({ getUserRole: jest.fn().mockResolvedValue(role ? { role } : null) } as any);
    const req = { user: { userId: 'u', tenantId: 't', globalRole }, query: { schoolId: 's' }, headers: {} };
    return guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as any);
  };

  it('is guarded by the staff-only guard alone', () => {
    expect(Reflect.getMetadata('__guards__', SectionsController.prototype.getClassTeachers)).toEqual([AcademicAggregatesStaffOnlyGuard]);
  });

  it.each(['Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse'])('lets %s read', async (role) => {
    await expect(allowed(role)).resolves.toBe(true);
  });

  it.each(['Parent', 'Student', null])('refuses %s', async (role) => {
    await expect(allowed(role)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
