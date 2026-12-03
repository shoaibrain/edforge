/**
 * NET-1 (#752) — the Classrooms tab's figures for every open classroom from
 * four school-wide reads.
 */
import { BadRequestException } from '@nestjs/common';
import { SectionsSummaryService, dayState } from './sections-summary.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const section = (sectionId: string) => ({ entityType: 'SECTION', sectionId, isActive: true });
const enroll = (sectionId: string, studentId: string) => ({ sectionId, studentId, isActive: true });
const attend = (sectionId: string, studentId: string, status: string, over: Record<string, unknown> = {}) => ({ sectionId, studentId, status, ...over });
const grade = (sectionId: string, studentId: string, over: Record<string, unknown> = {}) => ({ sectionId, studentId, termId: 'term-1', isFinal: false, ...over });

function make(data: { sections?: any[]; enrollments?: any[]; records?: any[]; grades?: any[] }, scope: any = { type: 'school', schoolId: 's' }) {
  const queryGSI = jest.fn(async (_c: unknown, index: string, pk: string, sk: string) => {
    if (sk === 'SECTION#') return { items: data.sections ?? [], hasMore: false };
    if (sk === 'SEC_ENROLL#') return { items: data.enrollments ?? [], hasMore: false };
    if (sk === 'SEC_ATTEND#') return { items: data.records ?? [], hasMore: false, index, pk };
    if (sk === 'GRADE#') return { items: data.grades ?? [], hasMore: false };
    return { items: [], hasMore: false };
  });
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (sc: any, id: string) => sc.type === 'school' || sc.sectionIds.includes(id),
    isStudentInScope: (sc: any, id: string) => sc.type === 'school' || sc.studentIds.includes(id),
  };
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const svc = new SectionsSummaryService({ getClient: jest.fn().mockResolvedValue({}), queryGSI } as any, dataScope as any, identity as any);
  return { svc, queryGSI, identity };
}

describe('SectionsSummaryService (NET-1)', () => {
  const data = {
    sections: [section('a'), section('b'), section('empty')],
    enrollments: [enroll('a', 's1'), enroll('a', 's2'), enroll('a', 's3'), enroll('b', 's4')],
    records: [
      attend('a', 's1', 'present'), attend('a', 's2', 'absent'), attend('a', 'left', 'present'),
      attend('b', 's4', 'late'), attend('b', 's4', 'late'),
    ],
    grades: [
      grade('a', 's1', { numericGrade: 80, isFinal: true, isPassing: true }),
      grade('a', 's2', { numericGrade: 31, isPassing: false }),
      grade('a', 'left', { numericGrade: 99 }),
    ],
  };

  it('counts each classroom\'s roster, the day\'s records of roster students, and the term\'s grades', async () => {
    const { svc, queryGSI } = make(data);
    const out = await svc.summary({ schoolId: 's', termId: 'term-1', date: '2026-12-04' }, ctx);
    expect(out).toMatchObject({ schoolId: 's', date: '2026-12-04', termId: 'term-1' });
    expect(out.items).toEqual([
      {
        sectionId: 'a', studentCount: 3,
        attendance: { recordedCount: 2, byStatus: { present: 1, absent: 1 }, state: 'in_progress' },
        gradebook: { gradedStudentCount: 2, finalizedCount: 1, passingCount: 1, averagePercentage: 55.5 },
      },
      {
        sectionId: 'b', studentCount: 1,
        attendance: { recordedCount: 1, byStatus: { late: 1 }, state: 'complete' },
        gradebook: { gradedStudentCount: 0, finalizedCount: 0, passingCount: 0, averagePercentage: null },
      },
      {
        sectionId: 'empty', studentCount: 0,
        attendance: { recordedCount: 0, byStatus: {}, state: 'empty' },
        gradebook: { gradedStudentCount: 0, finalizedCount: 0, passingCount: 0, averagePercentage: null },
      },
    ]);
    expect(queryGSI).toHaveBeenCalledTimes(4);
    const day = queryGSI.mock.calls.find((c) => c[3] === 'SEC_ATTEND#')!;
    expect([day[1], day[2]]).toEqual(['GSI3', 'TENANT#t#SCHOOL#s#DATE#2026-12-04']);
    const grades = queryGSI.mock.calls.find((c) => c[3] === 'GRADE#')!;
    expect(grades[6]).toEqual({ ':term': 'term-1' });
  });

  it('without a term reads no grades and leaves gradebook null; the day defaults to the tenant\'s today', async () => {
    const { svc, queryGSI, identity } = make(data);
    const out = await svc.summary({ schoolId: 's' }, ctx);
    expect(identity.getTenantTimezone).toHaveBeenCalled();
    expect(out.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(out.items.every((i) => i.gradebook === null)).toBe(true);
    expect(queryGSI.mock.calls.some((c) => c[3] === 'GRADE#')).toBe(false);
  });

  it('narrows classrooms to the year asked for', async () => {
    const { svc, queryGSI } = make(data);
    await svc.summary({ schoolId: 's', academicYearId: 'ay-1', date: '2026-12-04' }, ctx);
    const sections = queryGSI.mock.calls.find((c) => c[3] === 'SECTION#')!;
    expect(sections[5]).toContain('academicYearId = :year');
    expect(sections[6]).toMatchObject({ ':year': 'ay-1' });
  });

  it('a teacher sees only their classrooms and their students', async () => {
    const { svc } = make(data, { type: 'section', schoolId: 's', sectionIds: ['a'], studentIds: ['s1'] });
    const out = await svc.summary({ schoolId: 's', date: '2026-12-04' }, ctx);
    expect(out.items.map((i) => i.sectionId)).toEqual(['a']);
    expect(out.items[0].attendance).toMatchObject({ recordedCount: 1, byStatus: { present: 1 } });
  });

  it('refuses a missing school and a malformed date', async () => {
    const { svc } = make(data);
    await expect(svc.summary({ schoolId: '' } as any, ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.summary({ schoolId: 's', date: '04-12-2026' }, ctx)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('dayState', () => {
    expect([dayState(0, 0), dayState(3, 0), dayState(3, 1), dayState(3, 3)]).toEqual(['empty', 'not_started', 'in_progress', 'complete']);
  });
});
