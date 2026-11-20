/**
 * CoursesController — the course rule endpoints (validate, code availability,
 * impact). Handlers are thin: each builds the request context and delegates to
 * CourseRulesService, so these specs pin the delegation and the route order.
 */
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { PATH_METADATA } from '@nestjs/common/constants';
import { CoursesController } from './courses.controller';

const tenant = { userId: 'u1', tenantId: 't1', email: 'e', globalRole: 'TenantAdmin', username: 'admin' } as any;
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const SCHOOL = '11111111-1111-1111-1111-111111111111';
const COURSE = '22222222-2222-2222-2222-222222222222';

function makeController() {
  const courses = { getCourseEntity: jest.fn<any>() };
  const rules = { evaluate: jest.fn<any>(), codeAvailability: jest.fn<any>(), impact: jest.fn<any>(), usage: jest.fn<any>() };
  const controller = new CoursesController(courses as any, rules as any);
  return { controller, courses, rules };
}

describe('CoursesController course rule endpoints', () => {
  let h: ReturnType<typeof makeController>;
  beforeEach(() => {
    h = makeController();
  });

  it('validates a create draft with warnings, against the body’s school', async () => {
    h.rules.evaluate.mockResolvedValue({ errors: [], warnings: [] });
    const course = { courseName: 'Algebra I' };

    await expect(h.controller.validateCourse({ mode: 'create', schoolId: SCHOOL, course }, tenant, req)).resolves.toEqual({
      errors: [],
      warnings: [],
    });
    expect(h.rules.evaluate).toHaveBeenCalledWith(
      { mode: 'create', schoolId: SCHOOL, draft: course, includeWarnings: true },
      expect.objectContaining({ tenantId: 't1', jwtToken: 'jwt' }),
    );
    expect(h.courses.getCourseEntity).not.toHaveBeenCalled();
  });

  it('validates an update against the stored course', async () => {
    const existing = { courseId: COURSE, courseCode: 'A1' };
    h.courses.getCourseEntity.mockResolvedValue(existing);
    h.rules.evaluate.mockResolvedValue({ errors: [], warnings: [] });
    const course = { gradeLevels: ['9'] };

    await h.controller.validateCourse({ mode: 'update', schoolId: SCHOOL, courseId: COURSE, course }, tenant, req);

    expect(h.courses.getCourseEntity).toHaveBeenCalledWith(COURSE, SCHOOL, expect.objectContaining({ tenantId: 't1' }));
    expect(h.rules.evaluate).toHaveBeenCalledWith(
      { mode: 'update', schoolId: SCHOOL, draft: course, existing, includeWarnings: true },
      expect.anything(),
    );
  });

  it.each([
    ['create', { mode: 'create', schoolId: SCHOOL, course: {} }],
    ['update', { mode: 'update', schoolId: SCHOOL, courseId: COURSE, course: {} }],
  ])('refuses a %s whose query school is not the body school, before reading anything', async (_mode, body) => {
    const other = { ...req, query: { schoolId: COURSE } };

    await expect(h.controller.validateCourse(body as any, tenant, other)).rejects.toMatchObject({
      status: 400,
      response: { code: 'SCHOOL_MISMATCH' },
    });
    expect(h.courses.getCourseEntity).not.toHaveBeenCalled();
    expect(h.rules.evaluate).not.toHaveBeenCalled();
  });

  it('delegates code availability and impact', async () => {
    h.rules.codeAvailability.mockResolvedValue({ available: true });
    h.rules.impact.mockResolvedValue({ activeSectionCount: 0, activeSectionsByGrade: [], examCount: 0, timetableSlots: 0 });

    await h.controller.getCodeAvailability({ schoolId: SCHOOL, code: 'NCF-OCS-G68' }, tenant, req);
    await h.controller.getCourseImpact(COURSE, SCHOOL, tenant, req);

    expect(h.rules.codeAvailability).toHaveBeenCalledWith(SCHOOL, 'NCF-OCS-G68', expect.objectContaining({ tenantId: 't1' }));
    expect(h.rules.impact).toHaveBeenCalledWith(COURSE, SCHOOL, expect.objectContaining({ tenantId: 't1' }));
  });

  it('delegates usage for the school and year', async () => {
    h.rules.usage.mockResolvedValue({ academicYearId: COURSE, items: [] });
    await h.controller.getCourseUsage({ schoolId: SCHOOL, academicYearId: COURSE }, tenant, req);
    expect(h.rules.usage).toHaveBeenCalledWith(SCHOOL, COURSE, expect.objectContaining({ tenantId: 't1' }));
  });

  it('declares the static routes before GET :id, so they are not read as a course id', () => {
    const proto = CoursesController.prototype as any;
    const order = Object.getOwnPropertyNames(proto);
    expect(Reflect.getMetadata(PATH_METADATA, proto.getCodeAvailability)).toBe('code-availability');
    expect(Reflect.getMetadata(PATH_METADATA, proto.validateCourse)).toBe('validate');
    expect(Reflect.getMetadata(PATH_METADATA, proto.getCourseImpact)).toBe(':id/impact');
    expect(order.indexOf('getCodeAvailability')).toBeLessThan(order.indexOf('getCourse'));
    expect(Reflect.getMetadata(PATH_METADATA, proto.getCourseUsage)).toBe('usage');
    expect(order.indexOf('getCourseUsage')).toBeLessThan(order.indexOf('getCourse'));
  });
});
