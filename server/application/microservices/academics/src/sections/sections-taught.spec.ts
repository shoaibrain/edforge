/** #1628 R4B-1: `GET /academics/sections?teacher=me&date=` — the classrooms the caller teaches on a date. */
import { SectionsService } from './sections.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
const base = { entityType: 'SECTION', isActive: true, schoolId: 's', courseId: 'c', academicYearId: 'y' };
const sections = [
  { ...base, sectionId: '11111111-1111-4111-8111-111111111111', staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] },
  { ...base, sectionId: '22222222-2222-4222-8222-222222222222', staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }, { staffId: 'me', classroomPosition: 'AssistantTeacher' }] },
  {
    ...base, sectionId: '33333333-3333-4333-8333-333333333333',
    staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }],
    staffHistory: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord', beginDate: '2026-09-01', endDate: '2026-12-07' }],
  },
  { ...base, sectionId: '44444444-4444-4444-8444-444444444444', status: 'closed', staff: [{ staffId: 'me', classroomPosition: 'TeacherOfRecord' }] },
  { ...base, sectionId: '55555555-5555-4555-8555-555555555555', staff: [{ staffId: 'x', classroomPosition: 'TeacherOfRecord' }] },
];

function make(staffId?: string, scope: any = { type: 'school' }) {
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items: sections, hasMore: false }),
  };
  const identity = {
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId, failed: false }),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isSectionInScope: (sc: any, id: string) => sc.type === 'school' || sc.sectionIds.includes(id),
  };
  return new SectionsService(dynamo as any, {} as any, identity as any, dataScope as any, {} as any);
}

describe('listTaughtSections (R4B-1)', () => {
  it('a principal who teaches two classrooms gets both, with their role', async () => {
    const out = await make('me').listTaughtSections('s', '2026-12-08', ctx);
    expect(out.items.map((s: any) => [s.sectionId.slice(0, 1), s.teachingRole])).toEqual([['1', 'primary'], ['2', 'co']]);
    expect(out).toMatchObject({ hasMore: false, total: 2 });
  });

  it('a teacher removed yesterday does not get the classroom today, but did yesterday', async () => {
    const svc = make('me');
    expect((await svc.listTaughtSections('s', '2026-12-08', ctx)).items.map((s: any) => s.sectionId[0])).not.toContain('3');
    expect((await svc.listTaughtSections('s', '2026-12-07', ctx)).items.map((s: any) => s.sectionId[0])).toContain('3');
  });

  it('an admin who teaches none gets []', async () => {
    const out = await make(undefined).listTaughtSections('s', '2026-12-08', ctx);
    expect(out.items).toEqual([]);
  });

  it('stays inside the caller\'s scope', async () => {
    const out = await make('me', { type: 'section', sectionIds: ['22222222-2222-4222-8222-222222222222'] }).listTaughtSections('s', '2026-12-08', ctx);
    expect(out.items.map((s: any) => s.sectionId[0])).toEqual(['2']);
  });
});
