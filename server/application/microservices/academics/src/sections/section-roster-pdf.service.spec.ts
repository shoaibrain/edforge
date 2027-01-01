import { SectionRosterPdfService, orderRows } from './section-roster-pdf.service';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as RequestContext;
const section = { sectionId: 's1', schoolId: 'school-1', courseId: 'c1', courseName: 'Science 6', sectionNumber: 'A', academicYearId: 'y1', primaryTeacherName: 'Sita Rai', isActive: true };
const members = [
  { studentId: 'b', studentName: 'Bina Gurung', studentNumber: 'S-10', currentGradeLevel: '6' },
  { studentId: 'a', studentName: 'Asha Rai', studentNumber: 'S-9', currentGradeLevel: '6' },
  { studentId: 'c', studentNumber: 'S-11', currentGradeLevel: '5' },
];

function setup(identity: Record<string, jest.Mock> = {}) {
  const db = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(section) };
  const scope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isSectionInScope: jest.fn().mockReturnValue(true) };
  const enrollment = { activeMembers: jest.fn().mockResolvedValue(members) };
  const idc = {
    getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School', addressLines: ['Ward 4'] } }),
    getCurrentTemplate: jest.fn().mockResolvedValue({ templateConfig: { ...defaultsLike(), dateFormat: 'dual' } }),
    getSchool: jest.fn().mockResolvedValue({ name: 'Sample' }),
    getTenantTimezone: jest.fn().mockResolvedValue(null),
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y1', name: '2083' }]),
    ...identity,
  };
  return { idc, scope, enrollment, service: new SectionRosterPdfService(db as never, idc as never, scope as never, enrollment as never) };
}

function defaultsLike() {
  return {
    pageSize: 'A4', orientation: 'portrait', margins: { top: 15, right: 15, bottom: 15, left: 15 },
    header: { showLogo: true, showSchoolName: true, showSchoolAddress: true, showContact: true }, footer: { showPageNumbers: true },
    numberFormat: 'south-asian', currencyDisplay: 'symbol', labelLanguages: ['en'],
  };
}

const isPdf = (b: Buffer) => b.subarray(0, 5).toString() === '%PDF-';

describe('class list PDF (ACAD-3.B05)', () => {
  it('orders by name, student number (numerically) or grade', () => {
    const rows = members.map((m) => ({ name: m.studentName ?? m.studentNumber, studentNumber: m.studentNumber, grade: m.currentGradeLevel }));
    expect(orderRows(rows, 'name').map((r) => r.name)).toEqual(['Asha Rai', 'Bina Gurung', 'S-11']);
    expect(orderRows(rows, 'studentId').map((r) => r.studentNumber)).toEqual(['S-9', 'S-10', 'S-11']);
    expect(orderRows(rows, 'grade').map((r) => r.grade)).toEqual(['5', '6', '6']);
  });

  it('renders the classroom on the letterhead with a dated file name', async () => {
    const { service, idc } = setup();
    const out = await service.render('s1', { schoolId: 'school-1', order: 'name', include: ['studentId', 'grade'], printedOn: '2026-11-20' }, ctx);
    expect(isPdf(out.buffer)).toBe(true);
    expect(out.fileName).toBe('Science-6-A_class-list_2026-11-20.pdf');
    expect(idc.getCurrentTemplate).toHaveBeenCalledWith('school-1', 'INVOICE', ctx);
  }, 30_000);

  it('prints only the chosen students, and still prints when branding and the template cannot be read', async () => {
    const { service, enrollment } = setup({
      getBranding: jest.fn().mockRejectedValue(new Error('down')),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('403')),
    });
    const out = await service.render('s1', { schoolId: 'school-1', order: 'name', students: ['a'] }, ctx);
    expect(isPdf(out.buffer)).toBe(true);
    expect(enrollment.activeMembers).toHaveBeenCalledWith({}, ctx, 'school-1', 's1');
  }, 30_000);

  it('refuses a classroom outside the caller\'s scope', async () => {
    const { service, scope } = setup();
    scope.isSectionInScope.mockReturnValue(false);
    await expect(service.render('s1', { schoolId: 'school-1', order: 'name' }, ctx)).rejects.toMatchObject({ response: { code: 'SECTION_OUT_OF_SCOPE' } });
  });
});

describe('the class list is dated with the school\'s day', () => {
  afterEach(() => jest.useRealTimers());

  it('is the 16th in Nepal while UTC still says the 15th', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const { service } = setup({ getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') });
    const out = await service.render('s1', { schoolId: 'school-1', order: 'name' }, ctx);
    expect(out.fileName).toBe('Science-6-A_class-list_2026-12-16.pdf');
  }, 30_000);
});
