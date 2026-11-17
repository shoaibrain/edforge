/**
 * CORE-2.B05 (SEC-13, POL-03 recommended default): GET /staff/:staffId under
 * flag `staffReadScope`. Real StaffReadGuard and StaffReadScopeService over
 * identity's real role rows; StaffService is stubbed to return one full record.
 */
import { ExecutionContext } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { StaffController } from './staff.controller';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { IdentityClientService as AcademicsIdentityClient } from '../../../academics/src/common/services/identity-client.service';

const STAFF_ID = '33333333-3333-4333-8333-333333333333';
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { staffReadScope: mode } });
};

function fullRecord(userId = 'target-user') {
  return {
    staffId: STAFF_ID,
    staffUniqueId: 'EMP-1',
    tenantId: TENANT,
    userId,
    firstName: 'Asha',
    lastSurname: 'Rai',
    birthDate: '1985-05-05',
    phone: '9800000000',
    email: 'asha@example.test',
    primarySchoolId: SCHOOL,
    schoolAssignments: [],
    role: 'teacher',
    employmentType: 'full_time',
    employmentStatus: 'active',
    hireDate: '2020-01-01',
    status: 'active',
    createdAt: 't',
    updatedAt: 't',
  };
}

function setup(record = fullRecord()) {
  const ref: { table?: unknown } = {};
  const h = createAccessHarness({
    service: 'identity',
    includeClassGuards: true,
    guards: new Map([[StaffReadGuard, () => ({ canActivate: (ctx: ExecutionContext) => new StaffReadGuard(ref.table as never).canActivate(ctx) })]]),
  });
  ref.table = h.table;
  const staffService = { getStaff: jest.fn().mockResolvedValue(record) };
  const controller = new StaffController(staffService as never, {} as never, {} as never, new StaffReadScopeService(h.table as never));
  return { h, controller };
}

const req = { headers: { authorization: 'Bearer user-jwt' } };
const route = { controller: StaffController, handler: StaffController.prototype.getStaff, params: { staffId: STAFF_ID } };
const NON_STAFF: Persona[] = ['Parent', 'Student', 'NoRole', 'InactiveRole', 'ExpiredRole'];

let write: jest.SpyInstance;
beforeEach(() => {
  write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
});
afterEach(() => {
  write.mockRestore();
  withFlag(undefined);
});

async function views(mode: string | undefined) {
  withFlag(mode);
  const { h, controller } = setup();
  const seen: Partial<Record<Persona, string>> = {};
  const out = await roleTable(h, route, async (tenant) => {
    const persona = PERSONAS.find((p) => tenant.userId === `persona-${p.toLowerCase()}`)!;
    const got = (await controller.getStaff(STAFF_ID, tenant as never, req as never)) as Record<string, unknown>;
    seen[persona] = got.projection === 'directory' ? 'directory' : got.birthDate ? 'full' : 'unknown';
  });
  return { out, seen };
}

describe('GET /staff/:staffId role table (CORE-2.B05)', () => {
  it.each([undefined, 'off', 'warn'])('flag %s: every staff role gets the full record; non-staff 403 (today)', async (mode) => {
    const { out, seen } = await views(mode);
    for (const p of PERSONAS) expect(out[p]).toBe(NON_STAFF.includes(p) ? 403 : 'allow');
    expect(Object.values(seen).every((v) => v === 'full')).toBe(true);
  });

  it('enforce: full for TenantAdmin and the school\'s Principal/VP; directory for other staff; 403 for non-staff', async () => {
    const { out, seen } = await views('enforce');
    for (const p of PERSONAS) expect(out[p]).toBe(NON_STAFF.includes(p) ? 403 : 'allow');
    expect(seen).toEqual({
      TenantAdmin: 'full',
      Principal: 'full',
      VicePrincipal: 'full',
      Teacher: 'directory',
      Accountant: 'directory',
      Staff: 'directory',
      Counselor: 'directory',
      Nurse: 'directory',
      OtherSchoolRole: 'directory',
    });
  });

  it('enforce: the person reads their own full record (by user id)', async () => {
    withFlag('enforce');
    const { h } = setup();
    const teacher = await h.persona('Teacher');
    const { controller } = setup(fullRecord(teacher.userId));
    const got = (await controller.getStaff(STAFF_ID, teacher as never, req as never)) as Record<string, unknown>;
    expect(got.birthDate).toBe('1985-05-05');
  });

  it('enforce: a record matched by the caller\'s own email is self too (the academics Teacher by-email fallback)', async () => {
    withFlag('enforce');
    const { h, controller } = setup(fullRecord('someone-else'));
    const teacher = { ...(await h.persona('Teacher')), email: 'ASHA@example.test' };
    const got = (await controller.getStaff(STAFF_ID, teacher as never, req as never)) as Record<string, unknown>;
    expect(got.projection).toBeUndefined();
  });

  it('warn records StaffRecordProjected without projecting', async () => {
    withFlag('warn');
    const lines: string[] = [];
    write.mockImplementation(((l: string) => {
      lines.push(String(l));
      return true;
    }) as never);
    const { h, controller } = setup();
    const got = (await controller.getStaff(STAFF_ID, (await h.persona('Teacher')) as never, req as never)) as Record<string, unknown>;
    expect(got.birthDate).toBe('1985-05-05');
    expect(lines.some((l) => l.includes('"StaffRecordProjected":1') && l.includes('"Mode":"warn"'))).toBe(true);
  });
});

describe('section create/update teacher lookup keeps working under enforce (CORE-2.B04 caller)', () => {
  it.each(['Staff', 'VicePrincipal'] as const)('%s: academics getStaff still returns the teacher\'s name', async (persona) => {
    withFlag('enforce');
    const { h, controller } = setup();
    const user = await h.persona(persona);
    const http = {
      async get(url: string) {
        const m = url.match(/\/staff\/([^/]+)$/);
        if (!m) throw new Error(`unrouted GET ${url}`);
        return { data: await controller.getStaff(m[1], user as never, req as never) };
      },
    };
    const academics = new AcademicsIdentityClient(http as never);
    const teacher = await academics.getStaff(STAFF_ID, { tenantId: TENANT, userId: user.userId, jwtToken: 'user-jwt' } as never);
    expect(`${teacher.firstName} ${teacher.lastSurname}`).toBe('Asha Rai');
    expect(await academics.validateStaffExists(STAFF_ID, { tenantId: TENANT, userId: user.userId, jwtToken: 'user-jwt' } as never)).toBe(true);
  });
});
