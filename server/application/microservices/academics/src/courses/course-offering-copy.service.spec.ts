import { describe, expect, it, jest, beforeEach } from '@jest/globals';

const mockFlag = jest.fn<any>();
jest.mock('@app/common-utils', () => ({
  ...(jest.requireActual('@app/common-utils') as object),
  academicFlag: (...args: unknown[]) => mockFlag(...args),
}));

import { createAccessHarness, roleTable, SCHOOL, type Persona } from '../../../../test/access-harness';
import { CourseOfferingController } from './course-offering.controller';
import { CourseOfferingCopyService } from './course-offering-copy.service';
import { copyCourseOfferingsSchema } from './course-offering-copy.dto';
// By path: the published package does not carry these schemas yet.
import {
  courseOfferingCopyRequestSchema,
  courseOfferingCopyResponseSchema,
} from '../../../../../../packages/shared-types/src/schemas/academics/course-offering-copy.schema';

const FROM = 'aaaaaaaa-1111-4000-8000-000000000001';
const TO = 'aaaaaaaa-1111-4000-8000-000000000002';
const TO_OTHER = 'aaaaaaaa-1111-4000-8000-000000000003';
const context = { userId: 'u1', tenantId: 't1', jwtToken: 'jwt' } as any;

const course = (courseId: string, extra: Record<string, unknown> = {}) => ({
  courseId, courseCode: `${courseId}-CODE`, courseName: `${courseId} name`, gradeLevels: ['6'], isActive: true, ...extra,
});
const offering = (courseId: string, academicSessionId: string, extra: Record<string, unknown> = {}) => ({
  courseOfferingId: `${courseId}-${academicSessionId.slice(-1)}`, courseId, academicSessionId, entityType: 'COURSE_OFFERING', ...extra,
});

function setup(offerings: any[], courses: any[]) {
  const rows = [...offerings];
  const db = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    queryGSI: jest.fn<any>().mockImplementation(async () => ({ items: [...rows], hasMore: false })),
    getItem: jest.fn<any>().mockImplementation(async (_c: unknown, _t: string, key: string) =>
      courses.find((c) => key.endsWith(`#${c.courseId}`)) ?? null),
    putItem: jest.fn<any>().mockImplementation(async (_c: unknown, item: any) => { rows.push(item); }),
  };
  const identity = {
    getAcademicSession: jest.fn<any>().mockImplementation(async (_s: string, id: string) =>
      ([FROM, TO, TO_OTHER].includes(id) ? { academicSessionId: id, sessionName: 'Session', academicYearId: id === TO ? 'y2' : 'y1' } : null)),
  };
  return { service: new CourseOfferingCopyService(db as any, identity as any), db, rows };
}

const dto = (extra: Record<string, unknown> = {}) =>
  ({ schoolId: SCHOOL, fromSessionId: FROM, toSessionId: TO, gradeLevel: '6', dryRun: false, ...extra }) as any;

describe('copy course offerings to another session (#2382)', () => {
  beforeEach(() => {
    mockFlag.mockReset();
    mockFlag.mockResolvedValue('enforce');
  });

  it('dry run lists what would be created and writes nothing', async () => {
    const h = setup([offering('math', FROM)], [course('math')]);
    const res = await h.service.copy(dto({ dryRun: true }), context);
    expect(res.created).toEqual([expect.objectContaining({ courseId: 'math', courseCode: 'math-CODE' })]);
    expect(res.created[0].courseOfferingId).toBeUndefined();
    expect(h.db.putItem).not.toHaveBeenCalled();
  });

  it('creates an offering in the target session, with no course, section or teacher write', async () => {
    const h = setup(
      [offering('math', FROM, { localCourseTitle: 'Maths' }), offering('art', FROM)],
      [course('math'), course('art', { gradeLevels: ['7'] })],
    );
    const res = await h.service.copy(dto(), context);
    expect(res.created.map((c) => c.courseId)).toEqual(['math']);
    expect(res.skipped).toEqual([]);
    expect(h.db.putItem).toHaveBeenCalledTimes(1);
    const [, item, condition] = h.db.putItem.mock.calls[0] as any[];
    expect(item).toMatchObject({
      entityType: 'COURSE_OFFERING', courseId: 'math', academicSessionId: TO, localCourseTitle: 'Maths',
      courseOfferingId: res.created[0].courseOfferingId,
    });
    expect(Object.keys(item).filter((k) => /teacher|staff/i.test(k))).toEqual([]);
    expect(condition).toBe('attribute_not_exists(entityKey)');
  });

  it('a second run creates nothing', async () => {
    const h = setup([offering('math', FROM)], [course('math')]);
    await h.service.copy(dto(), context);
    const again = await h.service.copy(dto(), context);
    expect(again.created).toEqual([]);
    expect(again.skipped).toEqual([expect.objectContaining({ courseCode: 'math-CODE', reason: 'ALREADY_OFFERED' })]);
    expect(h.db.putItem).toHaveBeenCalledTimes(1);
  });

  it('a concurrent copy that wrote first is reported as skipped', async () => {
    const h = setup([offering('math', FROM)], [course('math')]);
    h.db.putItem.mockRejectedValueOnce(Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }));
    const res = await h.service.copy(dto(), context);
    expect(res.created).toEqual([]);
    expect(res.skipped[0].reason).toBe('ALREADY_OFFERED');
  });

  it('rethrows any other write error instead of reporting it as already offered', async () => {
    const h = setup([offering('math', FROM)], [course('math')]);
    const throttled = Object.assign(new Error('slow down'), { name: 'ProvisionedThroughputExceededException' });
    h.db.putItem.mockRejectedValueOnce(throttled);
    await expect(h.service.copy(dto(), context)).rejects.toBe(throttled);
  });

  it('derives the same offering id for the same target session and course', async () => {
    const first = setup([offering('math', FROM)], [course('math')]);
    const second = setup([offering('math', FROM, { courseOfferingId: 'another-source' })], [course('math')]);
    await first.service.copy(dto(), context);
    await second.service.copy(dto(), { ...context, userId: 'u2' });
    const id = (h: typeof first) => (h.db.putItem.mock.calls[0][1] as any).courseOfferingId;
    expect(id(first)).toEqual(expect.any(String));
    expect(id(second)).toBe(id(first));
  });

  it('creates a second offering, under its own id, when copied into another session', async () => {
    const h = setup([offering('math', FROM)], [course('math')]);
    h.db.putItem.mockImplementation(async (_c: unknown, item: any) => {
      if (h.rows.some((r) => r.entityKey === item.entityKey)) {
        throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
      }
      h.rows.push(item);
    });
    const first = await h.service.copy(dto(), context);
    const second = await h.service.copy(dto({ toSessionId: TO_OTHER }), context);
    expect(second.skipped).toEqual([]);
    expect(second.created).toEqual([expect.objectContaining({ courseId: 'math' })]);
    expect(second.created[0].courseOfferingId).not.toBe(first.created[0].courseOfferingId);
  });

  it('skips courses that are gone, inactive, archived or tied to another year', async () => {
    const h = setup(
      ['gone', 'off', 'old', 'year'].map((id) => offering(id, FROM)),
      [course('off', { isActive: false }), course('old', { archived: true }), course('year', { academicYearId: 'y1' })],
    );
    const res = await h.service.copy(dto(), context);
    expect(res.skipped.map((s) => s.reason)).toEqual(['COURSE_NOT_FOUND', 'COURSE_INACTIVE', 'COURSE_ARCHIVED', 'COURSE_OTHER_YEAR']);
    expect(h.db.putItem).not.toHaveBeenCalled();
  });

  it('a source session with nothing gives an empty result', async () => {
    const h = setup([], []);
    await expect(h.service.copy(dto(), context)).resolves.toMatchObject({ created: [], skipped: [] });
    expect(h.db.putItem).not.toHaveBeenCalled();
  });

  it('refuses an unknown session and writes nothing', async () => {
    const h = setup([offering('math', FROM)], [course('math')]);
    await expect(h.service.copy(dto({ toSessionId: 'nope' }), context)).rejects.toMatchObject({
      response: { code: 'ACADEMIC_SESSION_NOT_FOUND' },
    });
    expect(h.db.putItem).not.toHaveBeenCalled();
  });

  it('is not found while the flag is off', async () => {
    mockFlag.mockResolvedValue('off');
    const h = setup([offering('math', FROM)], [course('math')]);
    await expect(h.service.copy(dto(), context)).rejects.toMatchObject({ response: { code: 'ROLLOVER_OFFERINGS_OFF' } });
    expect(h.db.queryGSI).not.toHaveBeenCalled();
  });

  it('defaults to a dry run and refuses unknown fields or one session twice', () => {
    const base = { schoolId: SCHOOL, fromSessionId: FROM, toSessionId: TO, gradeLevel: '6' };
    expect(copyCourseOfferingsSchema.parse(base).dryRun).toBe(true);
    expect(copyCourseOfferingsSchema.safeParse({ ...base, teacherId: 'x' }).success).toBe(false);
    expect(copyCourseOfferingsSchema.safeParse({ ...base, toSessionId: FROM }).success).toBe(false);
  });

  it('takes and answers the shared contract', async () => {
    const base = { schoolId: SCHOOL, fromSessionId: FROM, toSessionId: TO, gradeLevel: '6' };
    for (const body of [base, { ...base, dryRun: false }, { ...base, toSessionId: FROM }, { ...base, teacherId: 'x' }]) {
      const shared = courseOfferingCopyRequestSchema.safeParse(body);
      const service = copyCourseOfferingsSchema.safeParse(body);
      expect(shared.success).toBe(service.success);
      if (shared.success && service.success) expect(shared.data).toStrictEqual(service.data);
    }

    const h = setup(
      [offering('math', FROM, { localCourseTitle: 'Maths' }), offering('gone', FROM)],
      [course('math')],
    );
    for (const dryRun of [true, false, false]) {
      const out = await h.service.copy(dto({ dryRun }), context);
      expect(courseOfferingCopyResponseSchema.parse(out)).toEqual(out);
    }
  });

  const route = {
    controller: CourseOfferingController,
    handler: CourseOfferingController.prototype.copyCourseOfferings,
    body: { schoolId: SCHOOL },
  };

  function harnessWith(overrides: Partial<Record<Persona, 'allow' | 'deny'>>) {
    const h = createAccessHarness({ service: 'academics' });
    const persona = h.persona.bind(h);
    h.persona = async (p) => {
      const user = await persona(p);
      const effect = overrides[p];
      if (effect) {
        const row = [...h.table.rows.values()].find((r) => r.userId === user.userId && r.schoolId === SCHOOL)!;
        row.permissionOverrides = [{ resource: 'course-copy', action: 'create', effect }];
      }
      return user;
    };
    return h;
  }

  it('needs course-copy:create: TenantAdmin, and Principal and VicePrincipal when they hold it', async () => {
    const h = harnessWith({ Principal: 'allow', VicePrincipal: 'allow' });
    expect(await roleTable(h, route, async () => undefined)).toEqual({
      TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 403,
      Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
      NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
    });
  });

  it('refuses a Principal denied course-copy:create, whatever courses grants they hold', async () => {
    const h = harnessWith({ Principal: 'deny' });
    expect(await roleTable(h, route, async () => undefined, ['Principal'])).toEqual({ Principal: 403 });
  });
});
