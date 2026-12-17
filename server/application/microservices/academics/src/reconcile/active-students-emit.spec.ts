jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  CognitoIdentityProviderClient: class {},
  ListGroupsCommand: class { constructor(public input: unknown) {} },
}));
jest.mock('@aws-sdk/client-cloudwatch', () => ({
  CloudWatchClient: class {},
  GetMetricDataCommand: class { constructor(public input: unknown) {} },
}));
jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: class {},
  PutEventsCommand: class { constructor(public input: unknown) {} },
}));

import { FAILED_TENANTS_METRIC, registeredTenantIds, runAcademicReconcile } from './reconcile-handler';

/**
 * #1958 — the nightly active-student count rides the existing reconcile run,
 * behind ACTIVE_STUDENT_COUNT_ENABLED (off by default: no emitter is passed).
 */
describe('runAcademicReconcile — active-student count event (#1958)', () => {
  const T1 = '11111111-1111-4111-8111-111111111111';
  const T2 = '22222222-2222-4222-8222-222222222222';
  const at = new Date('2026-11-20T20:00:00.000Z');
  const enrol = (studentId: string, status: string, entryDate: string, extra: Record<string, unknown> = {}) => ({
    entityKey: `ENROLLMENT#s#y#${studentId}`, entityType: 'ENROLLMENT', schoolId: 's', studentId, status, entryDate, enrollmentDate: entryDate, ...extra,
  });

  function deps(failing: string[] = []) {
    const lines: string[] = [];
    const doc = {
      send: jest.fn(async (cmd: any) => {
        const p = cmd.params ?? cmd.input;
        if (p.Key?.entityKey === 'METADATA') return { Item: { entityType: 'TENANT' } };
        if (p.ExpressionAttributeValues[':p'] === 'ENROLLMENT#') {
          return { Items: [enrol('a', 'enrolled', '2026-04-14'), enrol('b', 'withdrawn', '2026-04-14'), enrol('c', 'enrolled', '2026-04-14'), enrol('a', 'enrolled', '2027-04-14')] };
        }
        if (p.ExpressionAttributeValues[':p'] === 'STUDENT#') return { Items: [{ entityKey: 'STUDENT#c', entityType: 'STUDENT', studentId: 'c', isTestRecord: true }] };
        return { Items: [] };
      }),
    };
    const emit = jest.fn(async (tenantId: string) => {
      if (failing.includes(tenantId)) throw new Error('PutEvents failed');
    });
    return {
      lines, emit,
      d: {
        doc,
        cognito: { send: jest.fn().mockResolvedValue({ Groups: [{ GroupName: T1 }, { GroupName: T2 }] }) },
        cloudwatch: { send: jest.fn().mockResolvedValue({ MetricDataResults: [] }) },
        env: { TABLE_NAME: 'a', IDENTITY_TABLE_NAME: 'i', USER_POOL_ID: 'p' },
        now: () => at,
        writeLine: (l: string) => lines.push(l),
      } as any,
    };
  }

  it('emits each tenant\'s distinct active count (readmit and test records handled) with the count date', async () => {
    const { d, emit } = deps();
    await runAcademicReconcile({ ...d, emitActiveStudents: emit });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(T1, 1, '2026-11-20');
    expect(emit).toHaveBeenCalledWith(T2, 1, '2026-11-20');
  });

  it('#1785: a tenant with its own pool (no group in the shared pool) is counted once', async () => {
    const T3 = '33333333-3333-4333-8333-333333333333';
    const { d, emit } = deps();
    const run = await runAcademicReconcile({ ...d, emitActiveStudents: emit, tenantsWithOwnPool: async () => [T3, T2] });
    expect(run.tenants).toBe(3);
    expect(emit.mock.calls.map((c) => c[0]).sort()).toEqual([T1, T2, T3]);
  });

  it('#1785: the registry lists tenant pools only; no read grant yet means none', async () => {
    const T3 = '33333333-3333-4333-8333-333333333333';
    const ssm = { send: jest.fn().mockResolvedValue({ Parameters: [
      { Value: JSON.stringify({ userPoolId: 'shared', appClientId: 'c' }) },
      { Value: JSON.stringify({ userPoolId: 'own', appClientId: 'c', tenantId: T3 }) },
      { Value: 'not json' },
    ] }) };
    expect(await registeredTenantIds(ssm)).toEqual([T3]);
    const denied = { send: jest.fn().mockRejectedValue(Object.assign(new Error('no'), { name: 'AccessDeniedException' })) };
    await expect(registeredTenantIds(denied)).rejects.toThrow('no');
    const broken = { send: jest.fn().mockRejectedValue(Object.assign(new Error('slow down'), { name: 'ThrottlingException' })) };
    await expect(registeredTenantIds(broken)).rejects.toThrow('slow down');
  });

  it('does nothing and reads nothing extra when the flag is off (no emitter)', async () => {
    const { d, emit } = deps();
    const run = await runAcademicReconcile(d);
    expect(emit).not.toHaveBeenCalled();
    expect(run.failedTenants).toBe(0);
  });

  it('a failed emit counts that tenant as failed (the existing alarm sees it) and the run goes on', async () => {
    const { d, emit, lines } = deps([T1]);
    const run = await runAcademicReconcile({ ...d, emitActiveStudents: emit });
    expect(run).toMatchObject({ tenants: 2, failedTenants: 1 });
    expect(emit).toHaveBeenCalledWith(T2, 1, '2026-11-20');
    expect(lines.map((l) => JSON.parse(l)).some((e) => e[FAILED_TENANTS_METRIC] === 1)).toBe(true);
    expect(lines.join()).not.toContain(T1);
  });
});
