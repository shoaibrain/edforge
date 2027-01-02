/**
 * CORE-6.B07 (LC-04) — `PATCH /staff/:staffId` does not change lifecycle or
 * identity fields: a changed one is 400 STAFF_FIELD_NOT_EDITABLE naming the
 * endpoint that owns it; one sent with its current value is ignored; every
 * other field still updates. The update body goes through the shared schema
 * first, so these fields reach the guard as the client sent them.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { employmentTypeSchema, updateStaffSchema } from '@aibrains/shared-types';
import { LOCKED_STAFF_FIELDS, StaffService } from './staff.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const stored = {
  tenantId: T, entityKey: `STAFF#${STAFF}`, staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai', email: 'asha@example.test', role: 'teacher',
  hireDate: '2020-04-01', employmentStatus: 'active', status: 'active', userId: '11111111-1111-4111-8111-111111111111', primarySchoolId: 'school-1', version: 3,
};

function build(row: Record<string, unknown> = stored, opts: { history?: boolean; staffByEmail?: unknown[]; usersByEmail?: unknown[] } = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ ...row }),
    updateItem: jest.fn(async (..._args: unknown[]) => ({ ...row })),
    firstMatch: jest.fn().mockResolvedValue(opts.history === false ? undefined : { id: 'hist-1' }),
    queryGSI: jest.fn(async (_c: unknown, index: string) => ({ items: index === 'GSI2' ? opts.staffByEmail ?? [] : opts.usersByEmail ?? [] })),
  };
  const analytics = { emitUserUpdated: jest.fn() };
  const svc = new StaffService(ddb as never, {} as never, {} as never, {} as never, {} as never, analytics as never);
  return { svc, ddb };
}

const changes: Array<[string, unknown]> = [
  ['employmentStatus', 'terminated'],
  ['terminationDate', '2026-11-17'],
  ['terminationReason', 'left'],
  ['status', 'inactive'],
  ['role', 'principal'],
  ['hireDate', '2021-01-01'],
  ['email', 'someone.else@example.test'],
  ['userId', '22222222-2222-4222-8222-222222222222'],
];

describe('PATCH /staff/:staffId locked fields (CORE-6.B07)', () => {
  it.each(changes)('a changed %s is 400 with the endpoint that owns it, and nothing is written', async (field, value) => {
    const { svc, ddb } = build();
    const err = await svc.updateStaff(STAFF, { [field]: value } as never, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_FIELD_NOT_EDITABLE', fields: [{ field, use: LOCKED_STAFF_FIELDS[field] }] });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('the lifecycle fields point at the employment-status endpoint', () => {
    for (const f of ['employmentStatus', 'terminationDate', 'terminationReason', 'status']) expect(LOCKED_STAFF_FIELDS[f]).toBe('PATCH /staff/:staffId/employment-status');
  });

  it('every changed locked field is named at once', async () => {
    const err = await build().svc.updateStaff(STAFF, { role: 'principal', email: 'x@example.test', firstName: 'A' } as never, ctx).catch((e) => e);
    expect(err.getResponse().fields.map((f: { field: string }) => f.field)).toEqual(['role', 'email']);
  });

  it('a whole record sent back unchanged is not refused, and only the edited fields are written', async () => {
    const { svc, ddb } = build();
    await svc.updateStaff(STAFF, { ...stored, firstName: 'Asmita' } as never, ctx);
    const [, , , expr, values] = ddb.updateItem.mock.calls[0] as [unknown, unknown, unknown, string, Record<string, unknown>];
    expect(expr).toContain('firstName = :firstName');
    expect(values[':firstName']).toBe('Asmita');
    for (const f of ['employmentStatus', 'status', 'terminationDate', 'role', 'email', 'hireDate', 'userId']) expect(expr).not.toContain(`${f} =`);
  });

  it('writes a changed preferred name and subjects taught', async () => {
    const { svc, ddb } = build();
    await svc.updateStaff(STAFF, { preferredName: 'Ashu', academicSubjects: ['science'] } as never, ctx);
    const [, , , expr, values] = ddb.updateItem.mock.calls[0] as [unknown, unknown, unknown, string, Record<string, unknown>];
    expect(expr).toContain('preferredName = :preferredName');
    expect(expr).toContain('academicSubjects = :academicSubjects');
    expect(values).toMatchObject({ ':preferredName': 'Ashu', ':academicSubjects': ['science'] });
  });

  it.each(employmentTypeSchema.options)('writes a changed employment type: %s', async (employmentType) => {
    const { svc, ddb } = build({ ...stored, employmentType: 'unset' });
    await svc.updateStaff(STAFF, updateStaffSchema.parse({ employmentType }) as never, ctx);
    const [, , , expr, values] = ddb.updateItem.mock.calls[0] as [unknown, unknown, unknown, string, Record<string, unknown>];
    expect(expr).toContain('employmentType = :employmentType');
    expect(values[':employmentType']).toBe(employmentType);
  });

  it('writes every field the update accepts that is not locked', async () => {
    const samples: Record<string, unknown> = {
      firstName: 'A', lastSurname: 'B', middleName: 'C', generationCodeSuffix: 'Jr.', maidenName: 'D', preferredName: 'E', birthDate: '1990-01-01',
      gender: 'female', hispanicLatinoEthnicity: true, employmentType: 'part_time', phone: '5550100', addresses: [{ city: 'F' }],
      telephones: [{ telephoneNumber: '5550101' }], departmentId: '33333333-3333-4333-8333-333333333333', title: 'G', academicSubjects: ['science'],
      highlyQualifiedTeacher: true, yearsOfPriorTeachingExperience: 1, yearsOfPriorProfessionalExperience: 2,
      emergencyContacts: [{ name: 'H', relationship: 'other', phone: '5550102' }], emisStaffId: '1234567890123456', nationality: 'NPL',
      maritalStatus: 'single', appointmentType: 'permanent', appointmentDate: '2020-04-01',
    };
    const notWritten = [...Object.keys(LOCKED_STAFF_FIELDS), 'expectedVersion'];
    expect(Object.keys(updateStaffSchema.shape).filter((f) => !notWritten.includes(f)).sort()).toEqual(Object.keys(samples).sort());
    const { svc, ddb } = build({ ...stored, isActive: true, name: 'Science' });
    await svc.updateStaff(STAFF, updateStaffSchema.parse(samples) as never, ctx);
    const [, , , expr] = ddb.updateItem.mock.calls[0] as unknown as [unknown, unknown, unknown, string];
    for (const field of Object.keys(samples)) expect(expr).toContain(`${field} = :${field}`);
  });

  it('an update that names no employment type is not given the create default', () => {
    expect(updateStaffSchema.parse({})).toEqual({});
  });

  it('the shared update schema passes these fields through, so the guard sees them', () => {
    const parsed = updateStaffSchema.parse({ employmentStatus: 'terminated', role: 'principal', email: 'x@example.test', hireDate: '2021-01-01' });
    expect(parsed).toMatchObject({ employmentStatus: 'terminated', role: 'principal', email: 'x@example.test', hireDate: '2021-01-01' });
  });
});

describe('PATCH /staff/:staffId — corrections a TenantAdmin can make (#1575 RR-3, hire date)', () => {
  const unlinked: Record<string, unknown> = { ...stored, userId: undefined };
  const written = (ddb: ReturnType<typeof build>['ddb']) =>
    ddb.updateItem.mock.calls[0] as unknown as [unknown, unknown, unknown, string, Record<string, unknown>, string | undefined];

  it('a staff member with no login takes a new email, normalised, with its lookup key and a no-login-since condition', async () => {
    const { svc, ddb } = build(unlinked);
    await svc.updateStaff(STAFF, { email: ' Asha.Rai@Example.TEST ' } as never, ctx);
    const [, , , expr, values, condition] = written(ddb);
    expect(expr).toContain('email = :email');
    expect(expr).toContain('gsi2pk = :gsi2pk');
    expect(values[':email']).toBe('asha.rai@example.test');
    expect(values[':gsi2pk']).toBe('EMAIL#asha.rai@example.test');
    expect(condition).toContain('attribute_not_exists(userId)');
  });

  it('the same email in another case is no change and is not written', async () => {
    const { svc, ddb } = build(unlinked);
    await svc.updateStaff(STAFF, { email: 'ASHA@example.test' } as never, ctx);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it.each([
    ['another staff record', { staffByEmail: [{ ...stored, staffId: 'staff-2', entityType: 'STAFF', tenantId: T }] }],
    ['an account', { usersByEmail: [{ userId: 'user-9' }] }],
  ])('an email held by %s is 409 EMAIL_IN_USE and nothing is written', async (_holder, opts) => {
    const { svc, ddb } = build(unlinked, opts);
    const err = await svc.updateStaff(STAFF, { email: 'taken@example.test' } as never, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'EMAIL_IN_USE' });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('the account lookup is scoped to this tenant', async () => {
    const { svc, ddb } = build(unlinked);
    await svc.updateStaff(STAFF, { email: 'new@example.test' } as never, ctx);
    expect(ddb.queryGSI).toHaveBeenCalledWith(expect.anything(), 'GSI1', 'EMAIL#new@example.test', `TENANT#${T}`, 'eq');
  });

  it('a login linked between the read and the write is 409 STAFF_CHANGED', async () => {
    const { svc, ddb } = build(unlinked);
    ddb.updateItem.mockRejectedValueOnce(Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' }));
    const err = await svc.updateStaff(STAFF, { email: 'new@example.test' } as never, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_CHANGED' });
  });

  it('a hire date is corrected while no employment-status change is recorded, conditioned on the status read', async () => {
    const { svc, ddb } = build(stored, { history: false });
    await svc.updateStaff(STAFF, { hireDate: '2020-05-01' } as never, ctx);
    const [, , , expr, values, condition] = written(ddb);
    expect(expr).toContain('hireDate = :hireDate');
    expect(values[':hireDate']).toBe('2020-05-01');
    expect(values[':readEmploymentStatus']).toBe('active');
    expect(condition).toContain('attribute_not_exists(terminationDate)');
    expect(condition).toContain('employmentStatus = :readEmploymentStatus');
  });

  it('a hire date stays locked once a termination is on the record', async () => {
    const { svc, ddb } = build({ ...stored, terminationDate: '2025-03-31' }, { history: false });
    const err = await svc.updateStaff(STAFF, { hireDate: '2020-05-01' } as never, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_FIELD_NOT_EDITABLE', fields: [{ field: 'hireDate' }] });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });
});

describe('PATCH /staff/:staffId with the version the page read', () => {
  it('refuses an old version, writing nothing', async () => {
    const { svc, ddb } = build();
    await expect(svc.updateStaff(STAFF, { firstName: 'Asmita', expectedVersion: 2 } as never, ctx))
      .rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('writes on the version read, conditioned on it', async () => {
    const { svc, ddb } = build();
    await svc.updateStaff(STAFF, { firstName: 'Asmita', expectedVersion: 3 } as never, ctx);
    const [, , , expr, values, condition] = ddb.updateItem.mock.calls[0] as unknown[];
    expect(expr).not.toContain('expectedVersion =');
    expect(condition).toBe('#version = :expectedVersion');
    expect(values).toMatchObject({ ':expectedVersion': 3 });
  });
});
