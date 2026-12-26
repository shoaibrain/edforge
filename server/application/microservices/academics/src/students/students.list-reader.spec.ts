/**
 * `GET /academics/students` rows follow the single record's reader rules, and
 * carry no emergency contacts or family names for anyone.
 */
import { StudentsService } from './students.service';

const T = '11111111-1111-1111-1111-111111111111';
const record = {
  studentId: 's1', studentNumber: 'SN-1', entityType: 'STUDENT', tenantId: T, primarySchoolId: 'school',
  firstName: 'Asha', lastName: 'Rai', currentGradeLevel: '3', status: 'active', dateOfBirth: '2015-01-01', gender: 'female',
  ethnicity: 'x', primaryLanguage: 'x', homeLanguage: 'x', countryOfBirth: 'x', belowPovertyLine: true,
  ethnicityDescriptor: 'x', languageDescriptor: 'x', motherTongueDescriptor: 'x',
  scholarshipCategory: 'x', scholarshipAmountNpr: 100,
  email: 'a@example.com', phone: '5550000001', address: { city: 'x' }, mailingAddress: { city: 'y' },
  fatherName: 'F F', motherName: 'M M',
  emergencyContacts: [{ name: 'E E', relationship: 'aunt', phone: '5550000002' }],
  userId: 'reader',
} as any;

const DEMOGRAPHICS = [
  'ethnicity', 'ethnicityDescriptor', 'primaryLanguage', 'homeLanguage', 'languageDescriptor',
  'motherTongueDescriptor', 'countryOfBirth', 'belowPovertyLine',
];
const NEVER_ON_A_ROW = ['emergencyContacts', 'fatherName', 'motherName'];
const SCHOLARSHIP = ['scholarshipCategory', 'scholarshipAmountNpr'];

function list(scope: any, contextRole = 'User', options: any = {}, filters: any = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items: [record], hasMore: false }),
    getItem: jest.fn(async () => record),
  };
  const dataScope: any = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    resolveLinkedScope: jest.fn().mockResolvedValue(scope),
  };
  const svc = new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {}) as StudentsService;
  const ctx = { tenantId: T, userId: 'reader', jwtToken: 'j', role: contextRole } as any;
  return svc.listStudents('school', ctx, 50, undefined, filters, options);
}

const present = (row: any, fields: string[]) => fields.filter((f) => row[f] !== undefined);

/** Every way the service builds a page. */
const PAGES: Array<[string, any, any]> = [
  ['plain page', {}, {}],
  ['sorted page', {}, { sort: 'name' }],
  ['filtered page', {}, { status: 'active' }],
];

describe.each(PAGES)('list rows, %s', (_name, options, filters) => {
  const row = async (role: string, contextRole = 'User', type = 'school') =>
    (await list({ type, role, studentIds: ['s1'] }, contextRole, options, filters)).items[0] as any;

  it.each(['TenantAdmin', 'Principal', 'VicePrincipal', 'Counselor'])('%s: demographics and contact, no emergency contacts or family names', async (role) => {
    const r = await row(role);
    expect(present(r, DEMOGRAPHICS)).toEqual(DEMOGRAPHICS);
    expect(r.contactInfo.phone).toBe('5550000001');
    expect(present(r, NEVER_ON_A_ROW)).toEqual([]);
  });

  it.each(['Staff', 'Accountant', 'Nurse'])('%s: contact and scholarship, no demographics, emergency contacts or family names', async (role) => {
    const r = await row(role);
    expect(present(r, DEMOGRAPHICS)).toEqual([]);
    expect(present(r, SCHOLARSHIP)).toEqual(SCHOLARSHIP);
    expect(r.contactInfo.phone).toBe('5550000001');
    expect(present(r, NEVER_ON_A_ROW)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('5550000002');
  });

  it('Teacher: home address only, no demographics, scholarship, emergency contacts or family names', async () => {
    const r = await row('Teacher', 'User', 'section');
    expect(present(r, [...DEMOGRAPHICS, ...SCHOLARSHIP, ...NEVER_ON_A_ROW])).toEqual([]);
    expect(r.contactInfo).toEqual({ address: { city: 'x' } });
    expect(r).toMatchObject({ studentId: 's1', dateOfBirth: '2015-01-01', gender: 'female' });
  });

  it('a tenant admin keeps the full row whatever the school role', async () => {
    const r = await row('Teacher', 'TenantAdmin');
    expect(present(r, DEMOGRAPHICS)).toEqual(DEMOGRAPHICS);
    expect(r.contactInfo.phone).toBe('5550000001');
    expect(present(r, NEVER_ON_A_ROW)).toEqual([]);
  });
});

describe('list rows, a family reader', () => {
  it('carries no emergency contacts or family names, and keeps what the family record shows', async () => {
    const r = (await list({ type: 'student', role: 'Parent', studentIds: ['s1'] })).items[0] as any;
    expect(present(r, NEVER_ON_A_ROW)).toEqual([]);
    expect(r.ethnicity).toBe('x');
    expect(r.contactInfo.phone).toBe('5550000001');
  });
});
