/**
 * #1628 R4B-1: section scope and the section-staff write grant agree on who
 * teaches a classroom on a date (one rule, `teachesOnDate`).
 */
import { describe, expect, it, jest } from '@jest/globals';
import { teachesOnDate, teachingRoleOnDate } from './section-staff';
import { DataScopeService } from '../common/services/data-scope.service';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';

const TODAY = new Date().toISOString().slice(0, 10);
const shift = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const sections: Record<string, any> = {
  primary: { sectionId: 'primary', schoolId: 'sch', entityType: 'SECTION', isActive: true, staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] },
  co: { sectionId: 'co', schoolId: 'sch', entityType: 'SECTION', isActive: true, staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }, { staffId: 'me', classroomPosition: 'AssistantTeacher' }] },
  support: { sectionId: 'support', schoolId: 'sch', entityType: 'SECTION', isActive: true, staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }, { staffId: 'me', classroomPosition: 'SupportTeacher' }] },
  legacy: { sectionId: 'legacy', schoolId: 'sch', entityType: 'SECTION', isActive: true, primaryTeacherId: 'x', coTeacherIds: ['me'] },
  removedYesterday: {
    sectionId: 'removedYesterday', schoolId: 'sch', entityType: 'SECTION', isActive: true,
    staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }],
    staffHistory: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord', beginDate: shift(-30), endDate: shift(-1) }],
  },
  endsToday: {
    sectionId: 'endsToday', schoolId: 'sch', entityType: 'SECTION', isActive: true,
    staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }],
    staffHistory: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord', beginDate: shift(-30), endDate: TODAY }],
  },
  startsTomorrow: { sectionId: 'startsTomorrow', schoolId: 'sch', entityType: 'SECTION', isActive: true, staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord', beginDate: shift(1) }] },
  notMine: { sectionId: 'notMine', schoolId: 'sch', entityType: 'SECTION', isActive: true, staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }] },
};

describe('teachingRoleOnDate', () => {
  it('names the position the staff member holds on the date', () => {
    expect(teachingRoleOnDate(sections.primary, 'me', TODAY)).toBe('primary');
    expect(teachingRoleOnDate(sections.co, 'me', TODAY)).toBe('co');
    expect(teachingRoleOnDate(sections.legacy, 'me', TODAY)).toBe('co');
    expect(teachingRoleOnDate(sections.support, 'me', TODAY)).toBe('staff');
    expect(teachingRoleOnDate(sections.removedYesterday, 'me', TODAY)).toBeNull();
    expect(teachingRoleOnDate(sections.removedYesterday, 'me', shift(-2))).toBe('primary');
    expect(teachingRoleOnDate(sections.startsTomorrow, 'me', TODAY)).toBeNull();
    expect(teachingRoleOnDate(sections.notMine, 'me', TODAY)).toBeNull();
  });
});

describe('section scope and the section-staff write grant use the same rule', () => {
  const identityClient: any = {
    getUserRole: jest.fn(async () => ({ role: 'Teacher', roles: ['Teacher'], staffId: 'me' })),
    getOwnStaffId: jest.fn(async () => ({ staffId: 'me' })),
  };
  const dynamo: any = {
    getClient: jest.fn(async () => ({})),
    queryGSI: jest.fn(async (_c: unknown, _i: unknown, _pk: unknown, sk: string) =>
      sk === 'SECTION#' ? { items: Object.values(sections), hasMore: false } : { items: [], hasMore: false }),
    getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) => sections[key.split('#').pop()!]),
  };
  const ctx: any = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantUser' };

  it('every fixture gets the same answer from both', async () => {
    const scope = await new DataScopeService(identityClient, dynamo).resolveScope('u', 'sch', ctx);
    const scoped = new Set(scope.type === 'section' ? scope.sectionIds : []);
    const authority = new SectionStaffAuthorityService(identityClient, dynamo);
    for (const id of Object.keys(sections)) {
      const onStaff = await (authority as any).onStaff(ctx, { schoolId: 'sch', sectionId: id, route: 'r' }, TODAY);
      expect([id, scoped.has(id)]).toEqual([id, onStaff]);
      expect([id, scoped.has(id)]).toEqual([id, teachesOnDate(sections[id], 'me', TODAY)]);
    }
    expect([...scoped].sort()).toEqual(['co', 'endsToday', 'legacy', 'primary', 'support']);
  });
});
