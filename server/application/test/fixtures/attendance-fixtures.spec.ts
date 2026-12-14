/** ATT-S0.04 (#1656): the fixture builder and its tenant guard. */
import { classifyAttendanceRecords, membersInWindow, resolveAttendanceMembership } from '@aibrains/shared-types';
import { assertFixtureTenant, assertNamespace, buildAttendanceFixtures, fixtureId } from './attendance-fixtures';

const days = ['2026-04-12', '2026-04-13', '2026-04-14', '2026-04-15', '2026-04-16', '2026-04-17', '2026-04-19', '2026-04-20', '2026-04-21'];
const input = { tenantId: 't-fx', schoolId: 'school-fx', academicYearId: 'ay-fx', namespace: 'att-qa', days };

describe('attendance fixtures (#1656)', () => {
  const a = buildAttendanceFixtures(input);

  it('is deterministic, so a second seed writes the same keys', () => {
    const b = buildAttendanceFixtures(input);
    expect(b.rows.map((r) => r.entityKey)).toEqual(a.rows.map((r) => r.entityKey));
    expect(new Set(a.rows.map((r) => r.entityKey)).size).toBe(a.rows.length);
    expect(buildAttendanceFixtures({ ...input, namespace: 'att-qb' }).rows.map((r) => r.entityKey)).not.toEqual(a.rows.map((r) => r.entityKey));
  });

  it('tags every row with its namespace', () => {
    expect(a.rows.every((r) => r.fixtureNamespace === 'att-qa' && r.tenantId === 't-fx')).toBe(true);
  });

  it('reaches the >100-per-date and >1,000-row read cases', () => {
    const daily = a.rows.filter((r) => r.entityType === 'SCHOOL_ATTENDANCE');
    expect(daily.length).toBeGreaterThan(1000);
    expect(daily.filter((r) => r.date === days[0]).length).toBeGreaterThan(100);
    const multi = a.rows.filter((r) => r.entityType === 'SECTION_ATTENDANCE' && r.date === days[0] && r.status === 'present');
    const perStudent = new Map<string, number>();
    for (const r of multi) perStudent.set(r.studentId as string, (perStudent.get(r.studentId as string) ?? 0) + 1);
    expect([...perStudent.values()].filter((n) => n > 1)).toHaveLength(5);
  });

  it('reproduces every membership category through the shared resolver', () => {
    const enrollments = a.rows.filter((r) => r.entityType === 'ENROLLMENT') as never[];
    const testIds = a.rows.filter((r) => r.entityType === 'STUDENT' && r.isTestRecord).map((r) => r.studentId as string);
    const m = resolveAttendanceMembership(enrollments, { testStudentIds: testIds });
    const sid = (key: string) => fixtureId('att-qa', 'student', key);
    expect(m.testStudentIds).toEqual(new Set([sid('f6-assoc-test'), sid('f6-canonical-test')]));
    expect(m.pendingStudentIds).toEqual(new Set([sid('f6-pending'), sid('f6-provisional')]));
    expect(m.undatedExitStudentIds).toEqual(new Set([sid('f6-undated-exit')]));
    const members = membersInWindow(m, { from: days[0], to: days[days.length - 1] }).map((x) => x.studentId);
    expect(members).toEqual(expect.arrayContaining([sid('f6-withdrawn'), sid('f6-suspended'), sid('f6-expelled'), sid('f6-transferred-in'), sid('f6-graduated')]));
    const c = classifyAttendanceRecords(a.rows.filter((r) => r.entityType === 'SCHOOL_ATTENDANCE') as never[], m);
    expect(c.orphan.some((r: any) => r.studentId === sid('orphan'))).toBe(true);
    expect(c.outOfSpan.some((r: any) => r.studentId === sid('f6-withdrawn'))).toBe(true);
    expect(c.outOfSpan.some((r: any) => r.studentId === sid('f6-transferred-in'))).toBe(true);
  });

  it('refuses any tenant not tagged as a test tenant, and a bad namespace', () => {
    expect(() => assertFixtureTenant(undefined)).toThrow(/no identity METADATA/);
    expect(() => assertFixtureTenant({})).toThrow(/no tenantTag/);
    expect(() => assertFixtureTenant({ tenantTag: 'production' })).toThrow(/not a test tenant/);
    expect(() => assertFixtureTenant({ tenantTag: 'pilot' })).toThrow(/not a test tenant/);
    expect(() => assertFixtureTenant({ tenantTag: 'internal-dev' })).not.toThrow();
    expect(() => assertNamespace(undefined)).toThrow();
    expect(() => assertNamespace('Prod Data')).toThrow();
    expect(assertNamespace('att-qa')).toBe('att-qa');
  });
});
