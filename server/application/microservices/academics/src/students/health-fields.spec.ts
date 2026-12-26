/**
 * Sensitive record fields reach only the roles the access policy names, on every
 * read and write reply, and the reply says what was left out. A writer who
 * cannot see a field cannot change it, whatever the page sends.
 */
import { StudentsService } from './students.service';
import { runWithRoleContext } from '../common/role-context';
import { RECORD_FIELDS, healthChanged, withoutFields } from './health-fields';

const T = '11111111-1111-1111-1111-111111111111';
const MEDICAL = { allergies: ['peanut'], notes: 'stored note' };
const DISABILITIES = [{ descriptor: 'uri://ed-fi.org/DisabilityDescriptor#Deafness' }];
const stored = () => ({
  studentId: 's1', entityKey: 'STUDENT#s1', entityType: 'STUDENT', tenantId: T, primarySchoolId: 'school', version: 1,
  firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2015-04-02', currentGradeLevel: '3', status: 'active',
  medicalInfo: MEDICAL, disabilities: DISABILITIES, accommodations: ['front-seat'], specialPrograms: ['program-x'], notes: 'office-note',
  ethnicityDescriptor: 'uri://ethnicity', primaryLanguage: 'Maithili', portalUserId: 'the-student',
  guardians: [{ guardianId: 'g1', firstName: 'Kamala', lastName: 'Rai', relationship: 'mother', userId: 'the-parent', isPrimary: true }],
}) as any;

function build(role: string | undefined, over: { userId?: string; contextRole?: string; type?: string; recordReaderRole?: string; readOnlyGrant?: boolean } = {}) {
  const row = stored();
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async () => row),
    queryGSI: jest.fn(async (_c: unknown, index: string) => ({ items: index === 'GSI1' ? [row] : [], hasMore: false })),
    updateItem: jest.fn(async () => row),
  };
  const scope = { type: over.type ?? 'school', schoolId: 'school', role, studentIds: ['s1'], ...(over.recordReaderRole && { recordReaderRole: over.recordReaderRole }), ...(over.readOnlyGrant && { readOnlyGrant: true }) };
  const dataScope: any = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    isStudentInScope: jest.fn().mockReturnValue(true),
    checkStudentInScope: jest.fn().mockResolvedValue(true),
  };
  const enrollments: any = { getStudentEnrollmentHistory: jest.fn().mockResolvedValue([]) };
  const svc = new (StudentsService as any)(ddb, { publishStudentUpdated: jest.fn().mockResolvedValue(undefined) }, { getAcademicYears: jest.fn() }, {}, dataScope, enrollments, {}, { emit: jest.fn().mockResolvedValue(undefined) }, {}) as StudentsService;
  const ctx = { tenantId: T, userId: over.userId ?? 'reader', jwtToken: 'j', role: over.contextRole ?? 'TenantUser' } as any;
  return { svc, ctx, ddb };
}

/** Every reply that carries a student record. */
async function replies(b: ReturnType<typeof build>) {
  const { svc, ctx } = b;
  return {
    single: await svc.getStudent('s1', ctx, 'school'),
    profile: await svc.getStudentProfile('s1', ctx, 'school'),
    list: (await svc.listStudents('school', ctx)).items[0],
    duplicate: (await svc.checkDuplicate('Asha', 'Rai', '2015-04-02', 'school', ctx)).matches[0],
    update: await svc.updateStudent('s1', { preferredName: 'Ash' } as any, ctx),
    descriptors: await svc.updateStudentDescriptors('s1', { isTransferred: true } as any, ctx),
  } as Record<string, any>;
}

const VALUES = { medicalInfo: /peanut|stored note/, disabilities: /Deafness/, accommodations: /front-seat/, specialPrograms: /program-x/, notes: /office-note/ };

/** Every reply carries exactly `readable` of the sensitive fields, and names the others as withheld. */
const expectFields = (all: Record<string, any>, readable: string[]) => {
  for (const [name, reply] of Object.entries(all)) {
    const json = JSON.stringify({ ...reply, withheldFields: undefined });
    for (const field of RECORD_FIELDS) {
      // A teacher's list rows leave accommodations to the record (POL-13).
      if (name === 'list' && field !== 'medicalInfo' && !readable.includes(field)) expect([name, field, VALUES[field].test(json)]).toEqual([name, field, false]);
      else if (name !== 'list') expect([name, field, VALUES[field].test(json)]).toEqual([name, field, readable.includes(field)]);
    }
    if (name !== 'list') expect([name, RECORD_FIELDS.filter((f) => reply.withheldFields.includes(f))]).toEqual([name, RECORD_FIELDS.filter((f) => !readable.includes(f))]);
  }
};

const ALL = [...RECORD_FIELDS];
const MATRIX: Array<[string, string[]]> = [
  ['Principal', ALL],
  ['Nurse', ['medicalInfo', 'disabilities', 'accommodations', 'specialPrograms']],
  ['Counselor', ['disabilities', 'accommodations', 'specialPrograms']],
  ['VicePrincipal', ['accommodations']],
  ['Teacher', ['accommodations']],
  ['Accountant', []],
  ['Staff', []],
  ['TransportCrew', []],
];

describe('sensitive student fields by role', () => {
  it.each(MATRIX)('%s', async (role, readable) => {
    expectFields(await replies(build(role)), readable);
  });

  it('a role that did not resolve reads none', async () => {
    expectFields(await replies(build(undefined)), []);
  });

  it('the tenant admin reads all', async () => {
    expectFields(await replies(build('TenantAdmin', { contextRole: 'TenantAdmin' })), ALL);
  });

  it('a nurse acting in a more senior role still reads the medical record, but not while acting as a parent', async () => {
    expect((await build('Counselor', { recordReaderRole: 'Nurse' }).svc.getStudent('s1', build('Counselor').ctx, 'school') as any).medicalInfo).toEqual(MEDICAL);
    const b = build('Parent', { recordReaderRole: 'Nurse' });
    await runWithRoleContext('Parent', async () => expectFields(await replies(b), []));
  });

  it('a view-only review grant reads none', async () => {
    expectFields(await replies(build('Principal', { readOnlyGrant: true })), []);
  });

  it.each(['the-parent', 'the-student'])('family (%s) reads health and support, not the school\'s own notes', async (userId) => {
    const { svc, ctx } = build('Parent', { userId, type: 'student' });
    const reply: any = await svc.getStudent('s1', ctx, 'school');
    expect(reply).toMatchObject({ medicalInfo: MEDICAL, disabilities: DISABILITIES, accommodations: ['front-seat'] });
    expect(reply.withheldFields).toEqual(['specialPrograms', 'notes', 'povertyStatus']);
    expect(reply).not.toHaveProperty('notes');
  });

  it('a principal is told nothing was withheld', async () => {
    const { svc, ctx } = build('Principal');
    expect(((await svc.getStudentProfile('s1', ctx, 'school')) as any).withheldFields).toEqual([]);
  });
});

describe('a writer cannot change what they cannot see', () => {
  const written = (b: ReturnType<typeof build>) => JSON.stringify(b.ddb.updateItem.mock.calls.map((c: unknown[]) => c[4]));

  it.each(['VicePrincipal', 'Staff'])('%s: an old page that sends the whole set back empty changes none of it', async (role) => {
    const b = build(role);
    await b.svc.updateStudentDescriptors('s1', { disabilities: [] } as any, b.ctx);
    expect(b.ddb.updateItem).not.toHaveBeenCalled();
    await b.svc.updateStudent('s1', { preferredName: 'Ash', medicalInfo: { allergies: [] }, specialPrograms: [], notes: '' } as any, b.ctx);
    expect(written(b)).toContain('Ash');
    expect(written(b)).not.toMatch(/medicalInfo|specialPrograms|office-note|:notes/);
  });

  it('a staff writer who cannot see demographics does not clear them', async () => {
    const b = build('Staff');
    await b.svc.updateStudentDescriptors('s1', { ethnicityDescriptor: '', isTransferred: true } as any, b.ctx);
    await b.svc.updateStudent('s1', { primaryLanguage: '' } as any, b.ctx);
    expect(written(b)).not.toMatch(/ethnicity|primaryLanguage/);
  });

  it.each(['VicePrincipal', 'Staff'])('%s: the reply names what was sent and not saved, with no values', async (role) => {
    const b = build(role);
    const update: any = await b.svc.updateStudent('s1', { preferredName: 'Ash', medicalInfo: { allergies: ['egg'] }, primaryLanguage: 'Bhojpuri' } as any, b.ctx);
    expect(update.notSavedFields).toEqual(expect.arrayContaining(['medicalInfo']));
    expect(update.notSavedFields).toContain(role === 'Staff' ? 'demographics' : 'medicalInfo');
    const descriptors: any = await b.svc.updateStudentDescriptors('s1', { disabilities: [] } as any, b.ctx);
    expect(descriptors.notSavedFields).toEqual(['disabilities']);
    expect(JSON.stringify([update.notSavedFields, descriptors.notSavedFields])).not.toMatch(/egg|Bhojpuri|Deafness/);
  });

  it('a write that was all saved names nothing', async () => {
    const b = build('Nurse');
    const reply: any = await b.svc.updateStudent('s1', { preferredName: 'Ash', medicalInfo: { allergies: ['egg'] } } as any, b.ctx);
    expect(reply).not.toHaveProperty('notSavedFields');
  });

  it('a reader can clear what they see', async () => {
    const b = build('Nurse');
    await b.svc.updateStudentDescriptors('s1', { disabilities: [] } as any, b.ctx);
    expect(b.ddb.updateItem.mock.calls[0][4][':disabilities']).toEqual([]);
  });

  it('a medical edit that leaves a part out keeps that part', async () => {
    const b = build('Nurse');
    await b.svc.updateStudent('s1', { medicalInfo: { allergies: ['egg'] } } as any, b.ctx);
    expect(b.ddb.updateItem.mock.calls[0][4][':medicalInfo']).toEqual({ allergies: ['egg'], notes: 'stored note' });
  });
});

describe('a role at a school the student has left', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it.each(['Principal', 'Nurse'])('%s there reads none of the fields', async (role) => {
    const b = build(role);
    b.ddb.queryGSI.mockResolvedValue({ items: [{ schoolId: 'old-school', studentId: 's1', enrollmentId: 'e1' }], hasMore: false });
    const reply: any = await b.svc.getStudent('s1', b.ctx, 'old-school');
    expectFields({ single: reply }, []);
  });
});

describe('healthChanged', () => {
  it('ignores key order and empty entries, and sees a real change', () => {
    expect(healthChanged({ allergies: ['Egg'], notes: '' }, { medications: [], allergies: ['Egg'] })).toBe(false);
    expect(healthChanged(undefined, {})).toBe(false);
    expect(healthChanged({ allergies: ['Egg'] }, { allergies: ['Egg', 'Soy'] })).toBe(true);
    expect(healthChanged({ notes: 'a' }, {})).toBe(true);
  });
});

describe('withoutFields', () => {
  it('drops the health change stamp with the medical information', () => {
    expect(withoutFields({ a: 1, medicalInfo: {}, healthDetailsUpdated: { at: 'x' } }, ['medicalInfo'])).toEqual({ a: 1 });
  });
});

describe('who last changed the health details', () => {
  const sets = (b: ReturnType<typeof build>) => JSON.stringify(b.ddb.updateItem.mock.calls.map((c: unknown[]) => c.slice(3, 5)));

  it('is saved when medical info or disabilities change', async () => {
    const medical = build('Nurse');
    await medical.svc.updateStudent('s1', { medicalInfo: { allergies: ['peanut', 'egg'], notes: 'stored note' } } as any, medical.ctx);
    const disabilities = build('Nurse');
    await disabilities.svc.updateStudentDescriptors('s1', { disabilities: [] } as any, disabilities.ctx);
    for (const b of [medical, disabilities]) expect(sets(b)).toContain('healthDetailsUpdatedAt');
  });

  it('is left alone by any other edit, and by health values sent back unchanged', async () => {
    const b = build('Nurse');
    await b.svc.updateStudent('s1', { preferredName: 'Ash', medicalInfo: MEDICAL } as any, b.ctx);
    await b.svc.updateStudentDescriptors('s1', { isTransferred: true, disabilities: DISABILITIES } as any, b.ctx);
    expect(sets(b)).not.toContain('healthDetails');
  });
});

describe('office staff', () => {
  function officeAdmit() {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 't',
      getItem: jest.fn().mockResolvedValue(undefined),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      putItem: jest.fn().mockResolvedValue(undefined),
      transactWrite: jest.fn().mockResolvedValue(undefined),
    };
    const events: any = { publishStudentCreated: jest.fn().mockResolvedValue(undefined), publishStudentUpdated: jest.fn().mockResolvedValue(undefined) };
    const identity: any = { getSchool: jest.fn().mockResolvedValue({ schoolCode: 'SCH' }), getTenantTimezone: jest.fn().mockResolvedValue('UTC') };
    const numbers: any = { generateStudentUniqueId: jest.fn().mockResolvedValue('SCH-2026-00001') };
    const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school', role: 'Staff' }) };
    const svc = new (StudentsService as any)(ddb, events, identity, numbers, dataScope, {}, {}, { emit: jest.fn().mockResolvedValue(undefined) }, {}) as StudentsService;
    return { svc, ddb, ctx: { tenantId: T, userId: 'office', jwtToken: 'j', role: 'TenantUser' } as any };
  }

  it('admits a student with the medical details the form asked for, and the reply does not echo them', async () => {
    const b = officeAdmit();
    const reply: any = await b.svc.createStudent({
      schoolId: 'school', firstName: 'Nima', lastName: 'Rai', dateOfBirth: '2016-01-05', gender: 'female', currentGradeLevel: '1',
      medicalInfo: { allergies: ['peanut'] },
    } as any, b.ctx);
    const saved = b.ddb.putItem.mock.calls[0]?.[1] ?? b.ddb.transactWrite.mock.calls[0][1][0].Put.Item;
    expect(saved.medicalInfo).toMatchObject({ allergies: ['peanut'] });
    expect(reply.firstName).toBe('Nima');
    expect(reply).not.toHaveProperty('medicalInfo');
    expect(reply.withheldFields).toContain('medicalInfo');
  });

  it('saves an address change and leaves the health record they cannot see as it was', async () => {
    const b = build('Staff');
    const reply: any = await b.svc.updateStudent('s1', { contactInfo: { address: { city: 'Pokhara', country: 'NPL' } } } as any, b.ctx);
    const [, , , expression, values] = b.ddb.updateItem.mock.calls[0];
    expect(expression).toContain('address = :address');
    expect(JSON.stringify(values)).toContain('Pokhara');
    expect(expression).not.toMatch(/medicalInfo|disabilities|accommodations|specialPrograms|notes|healthDetails/);
    expect(reply).not.toHaveProperty('medicalInfo');
  });
});
