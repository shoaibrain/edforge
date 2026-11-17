/**
 * CORE-6.B07 (LC-04) — `PATCH /staff/:staffId` does not change lifecycle or
 * identity fields: a changed one is 400 STAFF_FIELD_NOT_EDITABLE naming the
 * endpoint that owns it; one sent with its current value is ignored; every
 * other field still updates. The update body goes through the shared schema
 * first, so these fields reach the guard as the client sent them.
 */
import { BadRequestException } from '@nestjs/common';
import { updateStaffSchema } from '@aibrains/shared-types';
import { LOCKED_STAFF_FIELDS, StaffService } from './staff.service';

const T = 'tenant-1';
const STAFF = 'staff-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const stored = {
  tenantId: T, entityKey: `STAFF#${STAFF}`, staffId: STAFF, firstName: 'Asha', lastSurname: 'Rai', email: 'asha@example.test', role: 'teacher',
  hireDate: '2020-04-01', employmentStatus: 'active', status: 'active', userId: '11111111-1111-4111-8111-111111111111', primarySchoolId: 'school-1', version: 3,
};

function build() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ ...stored }),
    updateItem: jest.fn(async (..._args: unknown[]) => ({ ...stored })),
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

  it('the shared update schema passes these fields through, so the guard sees them', () => {
    const parsed = updateStaffSchema.parse({ employmentStatus: 'terminated', role: 'principal', email: 'x@example.test', hireDate: '2021-01-01' });
    expect(parsed).toMatchObject({ employmentStatus: 'terminated', role: 'principal', email: 'x@example.test', hireDate: '2021-01-01' });
  });
});
