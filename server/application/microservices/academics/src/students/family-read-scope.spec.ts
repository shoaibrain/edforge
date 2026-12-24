import { describe, expect, it, jest } from '@jest/globals';
import 'reflect-metadata';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { DataScopeService } from '../common/services/data-scope.service';
import { PromotionBatchController } from '../promotion/promotion-batch.controller';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { StudentTimelineService } from './student-timeline.service';

const SCHOOL = 'school-1';
const ctx = (role = 'StandardUser') => ({ tenantId: 't', userId: 'user-me', email: 'me@example.test', role, jwtToken: 'jwt', username: 'user-me' }) as never;

const me = { studentId: 'me', entityType: 'STUDENT', primarySchoolId: SCHOOL, portalUserId: 'user-me' };
const other = { studentId: 'other', entityType: 'STUDENT', primarySchoolId: SCHOOL, portalUserId: 'user-other' };
const section = { entityType: 'SECTION', sectionId: 'sec-1', primaryTeacherId: 'staff-mine', isActive: true };
const row = { enrollmentId: 'e1', studentId: 'other', schoolId: SCHOOL, academicYearId: 'ay1', sectionId: 'sec-1', isActive: true };

/** A parent's children come from the guardian links; a student's own record from the school's students. */
function ddb(linked: string[]) {
  return {
    getClient: jest.fn(async () => ({})),
    query: jest.fn(async () => ({ items: linked.map((studentId) => ({ studentId, schoolId: SCHOOL })), hasMore: false })),
    queryGSI: jest.fn(async (...args: unknown[]) => ({ items: args[3] === 'STUDENT#' ? [me, other] : args[3] === 'SECTION#' ? [section] : [row], hasMore: false })),
    getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => [me, other].map((s) => (linked.includes(s.studentId) ? { ...s, guardians: [{ userId: 'user-me' }] } : s)).find((s) => key.endsWith(s.studentId)) ?? null),
  };
}

const identity = (role: string, staffId?: string) => ({
  getUserRole: jest.fn(async () => ({ role, staffId })),
  getAcademicYears: jest.fn(async () => []),
  getCurrentAcademicYear: jest.fn(async () => ({ yearId: 'ay1' })),
});

function reads(role: string, linked: string[] = [], { staffId }: { staffId?: string } = {}) {
  const d = ddb(linked);
  const scope = new DataScopeService(identity(role, staffId) as never, d as never);
  const sections = Object.create(SectionEnrollmentService.prototype);
  Object.assign(sections, { dynamoDBClient: d, dataScopeService: scope, identityClient: identity(role), logger: { debug() {}, warn() {}, log() {} } });
  const timeline = new StudentTimelineService(d as never, identity(role) as never, scope);
  return {
    d,
    timeline: (studentId: string) => timeline.getTimeline({ studentId, schoolId: SCHOOL }, ctx()),
    sections: (studentId: string) => sections.getStudentSections(studentId, 'ay1', ctx(), SCHOOL) as Promise<unknown[]>,
  };
}

describe('per-student reads by a family account', () => {
  it.each([
    ['Student', []],
    ['Parent', ['me']],
  ])('%s is refused another student before anything is read', async (role, linked) => {
    const r = reads(role, linked);
    await expect(r.timeline('other')).rejects.toMatchObject({ status: 404 });
    await expect(r.sections('other')).rejects.toMatchObject({ status: 404 });
    expect(r.d.queryGSI.mock.calls.some((c) => c[1] === 'GSI2')).toBe(false);
  });

  it.each([
    ['Student', 'me', []],
    ['Parent', 'other', ['other']],
    ['Principal', 'other', []],
  ])('%s still reads %s', async (role, studentId, linked) => {
    const r = reads(role, linked);
    await expect(r.timeline(studentId)).resolves.toMatchObject({ total: 1 });
    await expect(r.sections(studentId)).resolves.toHaveLength(1);
  });
});

describe('per-student reads by a teacher', () => {
  it.each([
    ['a teacher reads a student of their class', 'other', 'staff-mine', true],
    ['a teacher of another class does not', 'other', 'staff-else', false],
    ['a teacher reads nobody outside their class lists', 'me', 'staff-mine', false],
  ])('%s', async (_name, studentId, staffId, allowed) => {
    const r = reads('Teacher', [], { staffId });
    for (const read of [r.timeline(studentId), r.sections(studentId)]) {
      if (allowed) await expect(read).resolves.toBeDefined();
      else await expect(read).rejects.toMatchObject({ status: 404 });
    }
  });
});

describe('promotion preview', () => {
  it('is for school staff only', async () => {
    const guards: unknown[] = Reflect.getMetadata('__guards__', PromotionBatchController.prototype.evaluate);
    expect(guards).toContain(AcademicAggregatesStaffOnlyGuard);
    const ask = (role: string) => new AcademicAggregatesStaffOnlyGuard(identity(role) as never).canActivate({
      switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: 't', userId: 'u', globalRole: 'StandardUser' }, params: { schoolId: SCHOOL }, query: {}, headers: {} }) }),
    } as never);
    await expect(ask('Student')).rejects.toMatchObject({ status: 403 });
    await expect(ask('Parent')).rejects.toMatchObject({ status: 403 });
    await expect(ask('Principal')).resolves.toBe(true);
  });
});
