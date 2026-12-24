/**
 * Flag `acadStudentEntrySource`: staff student reads say how the year's
 * enrollment began, so a roster import is not mistaken for an admission.
 */
import { StudentsService } from './students.service';

const T = '11111111-1111-1111-1111-111111111111';
const student = (id: string) => ({
  studentId: id, firstName: 'Asha', lastName: 'Rai', currentGradeLevel: '3', status: 'active',
  entityType: 'STUDENT', tenantId: T, primarySchoolId: 'school',
}) as any;
const roster = [student('s1'), student('s2'), student('s3')];
const enrollments = [{ studentId: 's1', entrySource: 'import' }, { studentId: 's2', entrySource: 'admission' }, { studentId: 's3' }];

function build(scope: any) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({
      items: sk.startsWith('ENROLLMENT#year-1#') ? enrollments : roster,
      hasMore: false,
    })),
    getItem: jest.fn(async () => roster[0]),
  };
  const identity: any = { getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'year-1', isCurrent: true }]) };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(scope), isStudentInScope: () => true };
  const svc = new (StudentsService as any)(ddb, {}, identity, {}, dataScope, {}, {}, {}, {}) as StudentsService;
  const ctx = { tenantId: T, userId: 'reader', jwtToken: 'j', role: 'User' } as any;
  return { list: () => svc.listStudents('school', ctx), get: () => svc.getStudent('s1', ctx, 'school') };
}

describe('entrySource on the student reads (acadStudentEntrySource)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentEntrySource: 'on' } }); };
  const staff = { type: 'school', role: 'Principal' };

  it('off by default: no read carries the field', async () => {
    const r = build(staff);
    expect(JSON.stringify(await r.list())).not.toContain('entrySource');
    expect(await r.get()).not.toHaveProperty('entrySource');
  });

  it('on: the list and the single read carry it, and leave it out when not recorded', async () => {
    on();
    const r = build(staff);
    const items = (await r.list()).items as any[];
    expect(items.map((i) => i.entrySource)).toEqual(['import', 'admission', undefined]);
    expect(items[2]).not.toHaveProperty('entrySource');
    await expect(r.get()).resolves.toMatchObject({ entrySource: 'import' });
  });

  it('a family reader never receives it', async () => {
    on();
    const r = build({ type: 'student', role: 'Parent', studentIds: ['s1'] });
    expect(JSON.stringify(await r.list())).not.toContain('entrySource');
    expect(await r.get()).not.toHaveProperty('entrySource');
  });
});
