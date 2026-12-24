import { EntityKeyBuilder } from '../common/entities/base.entity';
import { AbsenceRegister } from './absence-register';

const T = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const DATE = '2026-12-21';
const ctx = { tenantId: T, userId: 'office-1', jwtToken: 'j' } as never;
const REGISTER = 'sec-register';
const MATHS = 'sec-maths';
const section = (sectionId: string, extra: Record<string, unknown> = {}) => ({ sectionId, courseId: `course-${sectionId}`, schoolId: SCHOOL, status: 'active', isActive: true, ...extra });
const member = (studentId: string, sectionId: string) => ({ tenantId: T, schoolId: SCHOOL, studentId, sectionId, beginDate: '2026-04-01', isActive: true });

function register(opts: { members: Record<string, any[]>; sections: any[]; marks: Array<[string, string]>; mode?: string; fail?: boolean }) {
  const ddb: any = {
    queryGSI: jest.fn(async (_c: unknown, _i: string, studentId: string) => {
      if (opts.fail) throw new Error('down');
      return { items: opts.members[studentId] ?? [] };
    }),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.flatMap(({ entityKey }) => {
      const s = opts.sections.find((x) => entityKey === EntityKeyBuilder.section(SCHOOL, x.sectionId));
      if (s) return [s];
      const m = opts.marks.find(([sec, st]) => entityKey === EntityKeyBuilder.sectionAttendance(DATE, sec, st));
      return m ? [{ sectionId: m[0], studentId: m[1], status: 'absent' }] : [];
    })),
  };
  return new AbsenceRegister(ddb, { schoolWeek: async () => [0, 1, 2, 3, 4, 5], mode: async () => opts.mode as never });
}

describe('AbsenceRegister (#2373)', () => {
  it('under daily_presence only the register classroom must have recorded the student', async () => {
    const r = register({
      members: { s1: [member('s1', REGISTER), member('s1', MATHS)], s2: [member('s2', REGISTER)] },
      sections: [section(REGISTER, { keepsDailyRegister: true }), section(MATHS)],
      marks: [[REGISTER, 's1']],
      mode: 'daily_presence',
    });
    expect([...await r.finalFor({} as never, SCHOOL, DATE, ['s1', 's2'], ctx)]).toEqual(['s1']);
  });

  it('under per_section_granular, or when the mode cannot be read, every meeting classroom must have recorded the student', async () => {
    for (const mode of ['per_section_granular', undefined]) {
      const r = register({
        members: { s1: [member('s1', REGISTER), member('s1', MATHS)] },
        sections: [section(REGISTER, { keepsDailyRegister: true }), section(MATHS)],
        marks: [[REGISTER, 's1']],
        mode,
      });
      expect([...await r.finalFor({} as never, SCHOOL, DATE, ['s1'], ctx)]).toEqual([]);
    }
  });

  it('a student no classroom owes a mark that day stands on the school-day record; another tenant\'s rows are ignored', async () => {
    const r = register({ members: { s1: [{ ...member('s1', MATHS), tenantId: 'other' }] }, sections: [section(MATHS)], marks: [], mode: 'per_section_granular' });
    expect([...await r.finalFor({} as never, SCHOOL, DATE, ['s1'], ctx)]).toEqual(['s1']);
  });

  it('a failed read refuses with 503 rather than send', async () => {
    const r = register({ members: {}, sections: [], marks: [], fail: true });
    await expect(r.finalFor({} as never, SCHOOL, DATE, ['s1'], ctx)).rejects.toMatchObject({ response: { code: 'ABSENCE_REGISTER_UNAVAILABLE' } });
    expect(await r.finalFor({} as never, SCHOOL, DATE, [], ctx)).toEqual(new Set());
  });
});
