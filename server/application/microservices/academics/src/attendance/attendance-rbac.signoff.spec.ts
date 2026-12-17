/**
 * ATT-S5.05 (#1688) — the row-scope half of the attendance security signoff,
 * behind the route gates in attendance-rbac.role-table.spec.ts:
 *   - only a school-scoped caller may resolve a directly recorded day, and a
 *     refused resolution reads and writes nothing;
 *   - presence locks never show a caller a student outside their scope, and a
 *     caller refused at the school reads nothing.
 */
import { ForbiddenException } from '@nestjs/common';
import { AttendanceService } from './attendance.service';
import { DataScopeService } from '../common/services/data-scope.service';

const SCHOOL = '33333333-3333-3333-3333-333333333333';
const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;
const filterByStudentScope = (scope: any, items: any[]) => DataScopeService.prototype.filterByStudentScope.call({ logger: { debug: () => undefined } }, scope, items);

function build(scope: unknown | Error, marks: unknown[] = []) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    queryGSI: jest.fn().mockResolvedValue({ items: marks }),
    transactWrite: jest.fn(),
    getTableName: () => 'tbl',
  };
  const dataScope: any = {
    resolveScope: scope instanceof Error ? jest.fn().mockRejectedValue(scope) : jest.fn().mockResolvedValue(scope),
    filterByStudentScope: jest.fn(filterByStudentScope),
  };
  const audit: any = { commit: jest.fn() };
  const service = new AttendanceService(ddb, {} as any, {} as any, dataScope, undefined, undefined, audit);
  return { service, ddb, audit };
}

const resolution = { schoolId: SCHOOL, resolution: 'use_sections', expectedVersion: 1 } as any;

describe('attendance RBAC signoff (#1688)', () => {
  describe('school-day resolution authority', () => {
    it.each([
      ['a section-scoped teacher', { type: 'section', schoolId: SCHOOL, sectionIds: ['sec'], studentIds: ['st'] }],
      ['a parent or student', { type: 'student', schoolId: SCHOOL, studentIds: ['st'] }],
    ])('%s is refused before anything is read or written', async (_who, scope) => {
      const h = build(scope);
      await expect(h.service.resolveSchoolDay('2026-12-01', 'st', resolution, ctx))
        .rejects.toMatchObject({ response: { code: 'ATTENDANCE_RESOLUTION_FORBIDDEN' } });
      expect(h.ddb.getClient).not.toHaveBeenCalled();
      expect(h.ddb.getItem).not.toHaveBeenCalled();
      expect(h.audit.commit).not.toHaveBeenCalled();
      expect(h.ddb.transactWrite).not.toHaveBeenCalled();
    });

    it('#1661: a resolution that must seed from the marks refuses when the policy read fails, and writes nothing', async () => {
      const h = build({ type: 'school', schoolId: SCHOOL }, [{ studentId: 'st', sectionId: 'sec', status: 'present', schoolId: SCHOOL }]);
      h.ddb.getItem.mockImplementation(async (_c: unknown, _t: unknown, key: string) => (key.startsWith('SCH_ATTEND#') ? { status: 'absent', derivedFrom: 'direct', version: 1 } : null));
      const resolver = { resolveEffectivePolicy: jest.fn().mockRejectedValue(new Error('identity timeout')) };
      const service = new AttendanceService(h.ddb, {} as any, {} as any, (h.service as any).dataScopeService, resolver as any, undefined, h.audit);
      await expect(service.resolveSchoolDay('2026-12-01', 'st', resolution, ctx)).rejects.toMatchObject({ response: { code: 'ATTENDANCE_POLICY_UNAVAILABLE' } });
      expect(resolver.resolveEffectivePolicy).toHaveBeenCalledWith(SCHOOL, ctx, { strict: true });
      expect(h.audit.commit).not.toHaveBeenCalled();
    });

    it('a caller with no access to the school is refused by the scope itself, with no reads', async () => {
      const h = build(new ForbiddenException('no access'));
      await expect(h.service.resolveSchoolDay('2026-12-01', 'st', resolution, ctx)).rejects.toBeInstanceOf(ForbiddenException);
      expect(h.ddb.getClient).not.toHaveBeenCalled();
      expect(h.audit.commit).not.toHaveBeenCalled();
    });
  });

  describe('presence-lock scoping', () => {
    const marks = [
      { studentId: 's1', sectionId: 'secA', status: 'present', courseName: 'Math' },
      { studentId: 's2', sectionId: 'secB', status: 'present', courseName: 'Science' },
      { studentId: 's3', sectionId: 'secB', status: 'late', courseName: 'Science' },
    ];

    it('a parent sees only their own child, with no other student, section or name', async () => {
      const res = await build({ type: 'student', schoolId: SCHOOL, studentIds: ['s2'] }, marks).service.getPresenceLocks(SCHOOL, '2026-12-01', ctx);
      expect(res.locks).toEqual([{ studentId: 's2', lockedBySectionId: 'secB', lockedBySectionName: 'Science', status: 'present' }]);
    });

    it('a staff member with no students in scope sees no locks', async () => {
      const res = await build({ type: 'section', schoolId: SCHOOL, sectionIds: [], studentIds: [] }, marks).service.getPresenceLocks(SCHOOL, '2026-12-01', ctx);
      expect(res.locks).toEqual([]);
    });

    it('a caller refused at the school reads nothing', async () => {
      const h = build(new ForbiddenException('no access'), marks);
      await expect(h.service.getPresenceLocks(SCHOOL, '2026-12-01', ctx)).rejects.toBeInstanceOf(ForbiddenException);
      expect(h.ddb.queryGSI).not.toHaveBeenCalled();
    });

    it('reads the tenant from the token only', async () => {
      const h = build({ type: 'school', schoolId: SCHOOL }, marks);
      await h.service.getPresenceLocks(SCHOOL, '2026-12-01', ctx);
      expect(h.ddb.getClient).toHaveBeenCalledWith('t1', 'jwt');
      expect(h.ddb.queryGSI.mock.calls[0][2]).toContain('t1');
    });
  });
});
