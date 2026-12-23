/**
 * #2038 — adding and editing staff, and recording and deciding leave: the
 * tenant admin, or a Principal at the school concerned, through the real
 * StaffWriteScopeGuard over identity's real role rows.
 */
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT } from '../../../../test/access-harness';
import { StaffController, SchoolStaffController } from './staff.controller';
import { LeaveController } from '../leave/leave.controller';
import { STAFF_SELF_WRITE_REQ, StaffWriteScopeGuard } from '../common/guards/staff-write-scope.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';
import { tenantFlagKey } from '@app/common-utils';

const STAFF_ID = '33333333-3333-4333-8333-333333333333';
const LEAVE_ID = '44444444-4444-4444-8444-444444444444';
const noop = async () => undefined;
const setFlags = (identity: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity }); };

beforeEach(() => setFlags({}));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

function harness(staffSchool = SCHOOL, leaveSchool = staffSchool) {
  const ref: { table?: any } = {};
  const h = createAccessHarness({
    service: 'identity',
    includeClassGuards: true,
    guards: new Map<any, any>([
      [StaffWriteScopeGuard, () => ({ canActivate: (ctx: ExecutionContext) => new StaffWriteScopeGuard(new Reflector(), ref.table, new StaffReadScopeService(ref.table)).canActivate(ctx) })],
      [StaffReadGuard, () => ({ canActivate: (ctx: ExecutionContext) => new StaffReadGuard(ref.table).canActivate(ctx) })],
      [StaffRecordScopeGuard, () => ({ canActivate: (ctx: ExecutionContext) => new StaffRecordScopeGuard(ref.table, new StaffReadScopeService(ref.table)).canActivate(ctx) })],
    ]),
  });
  ref.table = h.table;
  h.table.rows.set(`${TENANT}|STAFF#${STAFF_ID}`, {
    tenantId: TENANT, entityKey: `STAFF#${STAFF_ID}`, staffId: STAFF_ID, userId: 'target-user', email: 'target@example.test', primarySchoolId: staffSchool, schoolAssignments: [],
  });
  h.table.rows.set(`${TENANT}|STAFF#${STAFF_ID}#LEAVE#${LEAVE_ID}`, {
    tenantId: TENANT, entityKey: `STAFF#${STAFF_ID}#LEAVE#${LEAVE_ID}`, staffId: STAFF_ID, leaveId: LEAVE_ID, schoolId: leaveSchool,
  });
  return h;
}

const p = { staffId: STAFF_ID };
const l = { ...p, leaveId: LEAVE_ID };
const ROUTES = [
  ['POST /staff', StaffController, StaffController.prototype.createStaff, {}, { primarySchoolId: SCHOOL }],
  ['POST /schools/:schoolId/staff', SchoolStaffController, SchoolStaffController.prototype.createStaff, { schoolId: SCHOOL }, {}],
  ['PATCH /staff/:staffId', StaffController, StaffController.prototype.updateStaff, p, {}],
  ['POST /staff/:staffId/leave', LeaveController, LeaveController.prototype.createLeaveRequest, p, {}],
  ['PATCH /staff/:staffId/leave/:leaveId/approve', LeaveController, LeaveController.prototype.approveLeaveRequest, l, {}],
  ['PATCH /staff/:staffId/leave/:leaveId/reject', LeaveController, LeaveController.prototype.rejectLeaveRequest, l, {}],
  ['PATCH /staff/:staffId/leave/:leaveId/cancel', LeaveController, LeaveController.prototype.cancelLeaveRequest, l, {}],
] as const;

const ENFORCED = Object.fromEntries(PERSONAS.map((x) => [x, x === 'TenantAdmin' || x === 'Principal' ? 'allow' : 403]));
const route = (r: (typeof ROUTES)[number], body: Record<string, unknown> = r[4]) => ({ controller: r[1], handler: r[2], params: r[3] as Record<string, string>, body });

describe('staff and leave writes role table (#2038)', () => {
  it.each(ROUTES)('%s — TenantAdmin and the school\'s Principal; not the Vice Principal', async (...r) => {
    expect(await roleTable(harness(), route(r as any), noop)).toEqual(ENFORCED);
  });

  it.each(ROUTES)('%s — a Principal of another school is refused', async (...r) => {
    const h = harness();
    const other = await h.user('other-principal', [[OTHER_SCHOOL, 'Principal']]);
    expect(await h.call(other, route(r as any), noop)).toEqual({ allowed: false, status: 403, code: 'STAFF_WRITE_FORBIDDEN' });
  });

  it('a new staff member at another school is refused; so is linking a login', async () => {
    const h = harness();
    const principal = await h.persona('Principal');
    expect(await h.call(principal, route(ROUTES[0], { primarySchoolId: OTHER_SCHOOL }), noop)).toMatchObject({ allowed: false, code: 'STAFF_WRITE_FORBIDDEN' });
    expect(await h.call(principal, route(ROUTES[0], { primarySchoolId: SCHOOL, userId: 'someone' }), noop)).toMatchObject({ allowed: false, code: 'STAFF_LOGIN_ADMIN_ONLY' });
    expect(await h.call(principal, route(ROUTES[2], { userId: 'someone' }), noop)).toMatchObject({ allowed: false, code: 'STAFF_LOGIN_ADMIN_ONLY' });
    expect(await h.call(h.tenantAdmin(), route(ROUTES[0], { primarySchoolId: OTHER_SCHOOL, userId: 'someone' }), noop)).toEqual({ allowed: true });
  });

  it('a leave is decided by the principal of the leave\'s school', async () => {
    const h = harness(OTHER_SCHOOL, SCHOOL);
    const principal = await h.persona('Principal');
    expect(await h.call(principal, route(ROUTES[4]), noop)).toEqual({ allowed: true });
    expect(await h.call(principal, route(ROUTES[3]), noop)).toMatchObject({ allowed: false, code: 'STAFF_WRITE_FORBIDDEN' });
  });

  it('a principal does not approve or turn down their own leave, but may record or cancel it', async () => {
    const h = harness();
    const principal = await h.persona('Principal');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = principal.userId;
    expect(await h.call(principal, route(ROUTES[4]), noop)).toMatchObject({ allowed: false, code: 'LEAVE_SELF_DECISION' });
    expect(await h.call(principal, route(ROUTES[5]), noop)).toMatchObject({ allowed: false, code: 'LEAVE_SELF_DECISION' });
    expect(await h.call(principal, route(ROUTES[3]), noop)).toEqual({ allowed: true });
    expect(await h.call(principal, route(ROUTES[6]), noop)).toEqual({ allowed: true });
  });

  it('principal and vice principal records stay with the tenant admin; their leave does not', async () => {
    const h = harness();
    const principal = await h.persona('Principal');
    const LEAD = 'STAFF_LEADERSHIP_ADMIN_ONLY';
    for (const role of ['principal', 'vice_principal']) {
      expect(await h.call(principal, route(ROUTES[0], { primarySchoolId: SCHOOL, role }), noop)).toMatchObject({ allowed: false, code: LEAD });
      expect(await h.call(principal, route(ROUTES[1], { role }), noop)).toMatchObject({ allowed: false, code: LEAD });
      expect(await h.call(principal, route(ROUTES[2], { role }), noop)).toMatchObject({ allowed: false, code: LEAD });
      expect(await h.call(h.tenantAdmin(), route(ROUTES[0], { primarySchoolId: SCHOOL, role }), noop)).toEqual({ allowed: true });
    }
    expect(await h.call(principal, route(ROUTES[0], { primarySchoolId: SCHOOL, role: 'teacher' }), noop)).toEqual({ allowed: true });

    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.role = 'vice_principal';
    expect(await h.call(principal, route(ROUTES[2], { phone: '9800000000' }), noop)).toMatchObject({ allowed: false, code: LEAD });
    expect(await h.call(h.tenantAdmin(), route(ROUTES[2], { phone: '9800000000' }), noop)).toEqual({ allowed: true });
    expect(await h.call(principal, route(ROUTES[4]), noop)).toEqual({ allowed: true });
  });
});

const NON_LEADERS = ['VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse'] as const;

describe('own leave while acadStaffSelfLeave is off (#2374): as before', () => {
  const [, , , create, , , cancel] = ROUTES;

  it.each([['unset', {}], ['off', { acadStaffSelfLeave: 'off' }], ['warn', { acadStaffSelfLeave: 'warn' }], ['on for another tenant', { [tenantFlagKey('acadStaffSelfLeave', 'another-tenant')]: 'on' }]])(
    'flag %s — a non-leader does not ask for or withdraw their own leave',
    async (_name, flags) => {
      setFlags(flags as Record<string, string>);
      for (const persona of NON_LEADERS) {
        const h = harness();
        const me = await h.persona(persona);
        h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = me.userId;
        h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}#LEAVE#${LEAVE_ID}`)!.status = 'pending';
        expect(await h.call(me, route(create), noop)).toEqual({ allowed: false, status: 403, code: 'STAFF_WRITE_FORBIDDEN' });
        expect(await h.call(me, route(cancel), noop)).toEqual({ allowed: false, status: 403, code: 'STAFF_WRITE_FORBIDDEN' });
      }
    },
  );

  it('the tenant admin and the school\'s principal still record and cancel it', async () => {
    const h = harness();
    const principal = await h.persona('Principal');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = principal.userId;
    expect(await h.call(principal, route(create), noop)).toEqual({ allowed: true });
    expect(await h.call(principal, route(cancel), noop)).toEqual({ allowed: true });
    expect(await h.call(h.tenantAdmin(), route(create), noop)).toEqual({ allowed: true });
    expect(await h.call(h.tenantAdmin(), route(cancel), noop)).toEqual({ allowed: true });
  });
});

describe('staff ask for and withdraw their own leave (#2374, acadStaffSelfLeave on)', () => {
  beforeEach(() => setFlags({ acadStaffSelfLeave: 'on' }));
  const LIST = { controller: LeaveController, handler: LeaveController.prototype.listLeaveRequests, params: p, body: {} };
  const [, , , create, approve, reject, cancel] = ROUTES;
  const setLeaveStatus = (h: ReturnType<typeof harness>, status: string) => {
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}#LEAVE#${LEAVE_ID}`)!.status = status;
  };

  it('switched on for this tenant alone, with the global value off', async () => {
    setFlags({ acadStaffSelfLeave: 'off', [tenantFlagKey('acadStaffSelfLeave', TENANT)]: 'on' });
    const h = harness();
    const me = await h.persona('Teacher');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = me.userId;
    setLeaveStatus(h, 'pending');
    expect(await h.call(me, route(create), noop)).toEqual({ allowed: true });
    expect(await h.call(me, route(cancel), noop)).toEqual({ allowed: true });
  });

  it.each(NON_LEADERS)('%s lists, asks for and withdraws (while pending) their own leave', async (persona) => {
    const h = harness();
    const me = await h.persona(persona);
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = me.userId;
    setLeaveStatus(h, 'pending');
    expect(await h.call(me, LIST, noop)).toEqual({ allowed: true });
    expect(await h.call(me, route(create), noop)).toEqual({ allowed: true });
    expect(await h.call(me, route(cancel), noop)).toEqual({ allowed: true });
  });

  it.each(NON_LEADERS)('%s does not decide their own leave', async (persona) => {
    const h = harness();
    const me = await h.persona(persona);
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = me.userId;
    setLeaveStatus(h, 'pending');
    expect(await h.call(me, route(approve), noop)).toMatchObject({ allowed: false, status: 403 });
    expect(await h.call(me, route(reject), noop)).toMatchObject({ allowed: false, status: 403 });
  });

  it.each(['approved', 'rejected', 'cancelled'])('a teacher does not withdraw their own %s leave', async (status) => {
    const h = harness();
    const me = await h.persona('Teacher');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = me.userId;
    setLeaveStatus(h, status);
    expect(await h.call(me, route(cancel), noop)).toEqual({ allowed: false, status: 403, code: 'LEAVE_SELF_DECIDED' });
  });

  it('a teacher does not read, ask for or withdraw a colleague\'s leave', async () => {
    const h = harness();
    const me = await h.persona('Teacher');
    setLeaveStatus(h, 'pending');
    expect(await h.call(me, LIST, noop)).toMatchObject({ allowed: false, code: 'STAFF_RECORD_RESTRICTED' });
    expect(await h.call(me, route(create), noop)).toMatchObject({ allowed: false, code: 'STAFF_WRITE_FORBIDDEN' });
    expect(await h.call(me, route(cancel), noop)).toMatchObject({ allowed: false, code: 'STAFF_WRITE_FORBIDDEN' });
  });

  it('own leave is matched by the linked login, not by sign-in email', async () => {
    const h = harness();
    const me = await h.persona('Teacher');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.email = me.email;
    expect(await h.call(me, route(create), noop)).toMatchObject({ allowed: false, code: 'STAFF_WRITE_FORBIDDEN' });
  });

  it('a teacher cannot link a login through their own leave request', async () => {
    const h = harness();
    const me = await h.persona('Teacher');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = me.userId;
    expect(await h.call(me, route(create, { userId: 'someone' }), noop)).toMatchObject({ allowed: false, code: 'STAFF_LOGIN_ADMIN_ONLY' });
  });

  it('an unknown staff id is still refused to someone who leads no school', async () => {
    const h = harness();
    const me = await h.persona('Teacher');
    const unknown = { ...route(create), params: { staffId: '55555555-5555-4555-8555-555555555555' } };
    expect(await h.call(me, unknown, noop)).toMatchObject({ allowed: false, code: 'STAFF_WRITE_FORBIDDEN' });
  });

  it('marks a self withdraw on the request so the write stays conditional; a principal or the tenant admin is not marked', async () => {
    const h = harness();
    const me = await h.persona('Teacher');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = me.userId;
    setLeaveStatus(h, 'pending');
    const seen: unknown[] = [];
    const capture = async (_t: unknown, req: any) => { seen.push(req[STAFF_SELF_WRITE_REQ]); };
    expect(await h.call(me, route(cancel), capture)).toEqual({ allowed: true });
    expect(await h.call(await h.persona('Principal'), route(cancel), capture)).toEqual({ allowed: true });
    expect(await h.call(h.tenantAdmin(), route(cancel), capture)).toEqual({ allowed: true });
    expect(seen).toEqual([true, undefined, undefined]);
  });

  it('a principal still cancels their own approved leave, and the tenant admin any leave', async () => {
    const h = harness();
    const principal = await h.persona('Principal');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = principal.userId;
    setLeaveStatus(h, 'approved');
    expect(await h.call(principal, route(cancel), noop)).toEqual({ allowed: true });
    expect(await h.call(h.tenantAdmin(), route(cancel), noop)).toEqual({ allowed: true });
  });
});
