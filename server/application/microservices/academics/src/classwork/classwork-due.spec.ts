import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ClassworkDueService } from './classwork-due.service';
import type { RequestContext } from '../common/entities';

const SCHOOL = 'school-1';
const ctx = (role: string): RequestContext => ({ tenantId: 't', userId: 'u', role, jwtToken: 'j', email: 'x@example.com' } as RequestContext);
const work = (sectionId: string, itemId: string, extra: Record<string, unknown> = {}) => ({
  entityType: 'CLASSWORK', sectionId, itemId, title: `Work ${itemId}`, status: 'published', dueDate: '2026-12-10', ...extra,
});
const rows: Record<string, unknown[]> = {
  s1: [
    work('s1', 'a'), work('s1', 'draft', { status: 'draft' }), work('s1', 'later', { status: 'scheduled' }),
    work('s1', 'undated', { dueDate: undefined }), work('s1', 'far', { dueDate: '2027-03-01' }),
  ],
  s2: [work('s2', 'b', { dueDate: '2026-12-02' })],
  s3: [work('s3', 'other-class')],
};

function setup(scope: Record<string, unknown>, guardians: unknown[] = [{ userId: 'u' }]) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ guardians }),
    queryGSI: jest.fn(async (_c, _i, _pk, sk: string) => ({ items: rows[sk.split('#')[1]] ?? [] })),
  };
  const childTeachers = {
    sectionsOn: jest.fn(async (studentId: string) => (studentId === 'kid-1'
      ? [{ sectionId: 's1', courseName: 'Science' }, { sectionId: 's2', courseName: 'English' }]
      : [])),
  };
  const service = new ClassworkDueService(
    db as never, { resolveScope: jest.fn().mockResolvedValue(scope) } as never,
    { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') } as never, childTeachers as never,
  );
  // The sign-in's global role is never Parent or Student: the school role comes from the scope.
  const due = (_role: string, from = '2026-12-01', to = '2026-12-31') => service.due(SCHOOL, from, to, ctx('TenantUser'));
  return { due, db, childTeachers };
}
const parent = { type: 'student', role: 'Parent', studentIds: ['kid-1'] };
const student = { type: 'student', role: 'Student', studentIds: ['kid-1'] };

describe('ClassworkDueService (#2679)', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadFamilyDueWork: 'on' } }); });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it("gives a guardian the children's published work due in the range, by date, naming the child", async () => {
    const { due } = setup(parent);
    expect((await due('Parent')).items).toEqual([
      { dueDate: '2026-12-02', classworkItemId: 'b', sectionId: 's2', title: 'Work b', className: 'English', studentId: 'kid-1' },
      { dueDate: '2026-12-10', classworkItemId: 'a', sectionId: 's1', title: 'Work a', className: 'Science', studentId: 'kid-1' },
    ]);
  });

  it('gives a student their own, without a student id', async () => {
    const { due, db } = setup(student, []);
    const { items } = await due('Student');
    expect(items.map((i) => i.classworkItemId)).toEqual(['b', 'a']);
    expect(items[0]).not.toHaveProperty('studentId');
    expect(db.getItem).not.toHaveBeenCalled();
  });

  it.each([
    ['marked contact-restricted', [{ userId: 'u', contactRestricted: true }]],
    ['no longer listed on the child', []],
  ])('gives nothing to a guardian %s', async (_name, guardians) => {
    const { due, childTeachers } = setup(parent, guardians);
    expect((await due('Parent')).items).toEqual([]);
    expect(childTeachers.sectionsOn).not.toHaveBeenCalled();
  });

  it.each(['Teacher', 'Principal', 'TenantAdmin'])('is not for %s', async (role) => {
    const { due } = setup({ type: role === 'Teacher' ? 'section' : 'school', role });
    await expect(due(role)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each([['2026-12-01', '2027-01-12'], ['2026-12-05', '2026-12-01'], ['2026-02-30', '2026-03-05'], ['', '2026-12-01']])(
    'refuses the range %s to %s', async (from, to) => {
      await expect(setup(parent).due('Parent', from, to)).rejects.toBeInstanceOf(BadRequestException);
    });

  it('takes 42 days', async () => {
    await expect(setup(parent).due('Parent', '2026-12-01', '2027-01-11')).resolves.toBeDefined();
  });

  it('is off unless the school switch is on', async () => {
    delete process.env.CORE_FLAGS_JSON;
    await expect(setup(parent).due('Parent')).rejects.toBeInstanceOf(NotFoundException);
  });
});
