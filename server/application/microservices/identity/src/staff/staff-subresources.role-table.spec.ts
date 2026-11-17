/**
 * CORE-2.B07 (SEC-13, POL-03 recommended default): staff HR sub-resources
 * under flag `staffReadScope`, per route, through the real StaffReadGuard and
 * StaffRecordScopeGuard over identity's real role rows.
 */
import { ExecutionContext } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { StaffController } from './staff.controller';
import { CredentialsController, ExpiringCredentialsController } from '../credentials/credentials.controller';
import { LeaveController } from '../leave/leave.controller';
import { StaffTrainingsController } from '../staff-trainings/staff-trainings.controller';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';

const STAFF_ID = '33333333-3333-4333-8333-333333333333';
const noop = async () => undefined;
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { staffReadScope: mode } });
};

function harness() {
  const ref: { table?: any } = {};
  const h = createAccessHarness({
    service: 'identity',
    includeClassGuards: true,
    guards: new Map<any, any>([
      [StaffReadGuard, () => ({ canActivate: (ctx: ExecutionContext) => new StaffReadGuard(ref.table).canActivate(ctx) })],
      [
        StaffRecordScopeGuard,
        () => ({ canActivate: (ctx: ExecutionContext) => new StaffRecordScopeGuard(ref.table, new StaffReadScopeService(ref.table)).canActivate(ctx) }),
      ],
    ]),
  });
  ref.table = h.table;
  h.table.rows.set(`${TENANT}|STAFF#${STAFF_ID}`, {
    tenantId: TENANT,
    entityKey: `STAFF#${STAFF_ID}`,
    staffId: STAFF_ID,
    userId: 'target-user',
    email: 'target@example.test',
    primarySchoolId: SCHOOL,
    schoolAssignments: [],
  });
  return h;
}

const p = { staffId: STAFF_ID };
const ROUTES = [
  ['GET /staff/:staffId/employment-history', StaffController, StaffController.prototype.getEmploymentHistory, p],
  ['GET /staff/:staffId/credentials', CredentialsController, CredentialsController.prototype.listCredentials, p],
  ['GET /staff/:staffId/credentials/:credentialId', CredentialsController, CredentialsController.prototype.getCredential, { ...p, credentialId: 'c' }],
  ['GET /staff/:staffId/leave', LeaveController, LeaveController.prototype.listLeaveRequests, p],
  ['GET /staff/:staffId/leave/:leaveId', LeaveController, LeaveController.prototype.getLeaveRequest, { ...p, leaveId: 'l' }],
  ['GET /staff/:staffId/trainings', StaffTrainingsController, StaffTrainingsController.prototype.listTrainings, p],
  ['GET /staff/:staffId/trainings/:trainingId', StaffTrainingsController, StaffTrainingsController.prototype.getTraining, { ...p, trainingId: 't' }],
  ['GET /credentials/expiring', ExpiringCredentialsController, ExpiringCredentialsController.prototype.getExpiringCredentials, {}],
] as const;

const NON_STAFF = new Set<Persona>(['Parent', 'Student', 'NoRole', 'InactiveRole', 'ExpiredRole']);
const LEADERS = new Set<Persona>(['TenantAdmin', 'Principal', 'VicePrincipal']);
const TODAY = Object.fromEntries(PERSONAS.map((x) => [x, NON_STAFF.has(x) ? 403 : 'allow']));
const ENFORCED = Object.fromEntries(PERSONAS.map((x) => [x, LEADERS.has(x) ? 'allow' : 403]));

let write: jest.SpyInstance;
beforeEach(() => {
  write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
});
afterEach(() => {
  write.mockRestore();
  withFlag(undefined);
});

describe('staff HR sub-resources role table (CORE-2.B07)', () => {
  it.each(ROUTES)('%s — off and warn keep today\'s rule (any staff role)', async (_n, controller, handler, params) => {
    for (const mode of [undefined, 'off', 'warn']) {
      withFlag(mode);
      expect(await roleTable(harness(), { controller, handler, params: params as Record<string, string> }, noop)).toEqual(TODAY);
    }
  });

  it.each(ROUTES)('%s — enforce: TenantAdmin and the school\'s Principal/VicePrincipal only', async (_n, controller, handler, params) => {
    withFlag('enforce');
    expect(await roleTable(harness(), { controller, handler, params: params as Record<string, string> }, noop)).toEqual(ENFORCED);
  });

  it('enforce: the staff member reads their own leave', async () => {
    withFlag('enforce');
    const h = harness();
    const teacher = await h.persona('Teacher');
    h.table.rows.get(`${TENANT}|STAFF#${STAFF_ID}`)!.userId = teacher.userId;
    const res = await h.call(teacher, { controller: LeaveController, handler: LeaveController.prototype.listLeaveRequests, params: p }, noop);
    expect(res).toEqual({ allowed: true });
  });

  it('enforce: a refusal carries STAFF_RECORD_RESTRICTED', async () => {
    withFlag('enforce');
    const h = harness();
    const res = await h.call(await h.persona('Teacher'), { controller: LeaveController, handler: LeaveController.prototype.listLeaveRequests, params: p }, noop);
    expect(res).toEqual({ allowed: false, status: 403, code: 'STAFF_RECORD_RESTRICTED' });
  });
});
