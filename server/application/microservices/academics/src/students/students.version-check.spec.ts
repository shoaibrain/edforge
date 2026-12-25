/**
 * CORE-13.B02 (DATA-08) — with `versionCheck` on, a student update is
 * conditioned on the version read (plain update and the guardian
 * transaction) and a concurrent edit is 409; off, unconditioned as before.
 */
import { ConflictException } from '@nestjs/common';
import { StudentsService } from './students.service';

const ctx = { tenantId: 'tenant-a', userId: 'admin', jwtToken: 'jwt', role: 'TenantAdmin', username: 'admin' } as never;
const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { versionCheck: 'on' } }); };

function build(existing: Record<string, unknown> = {}) {
  const student = {
    studentId: 'student-1', tenantId: 'tenant-a', firstName: 'Test', lastName: 'Student', primarySchoolId: 'school-1',
    currentGradeLevel: '1', status: 'active', version: 5, guardians: [], ...existing,
  };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getTableName: () => 'table',
    getItem: jest.fn().mockResolvedValue(student),
    putItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    updateItem: jest.fn(async () => ({ ...student })),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new (StudentsService as any)(
    ddb,
    { publishStudentUpdated: jest.fn().mockResolvedValue(undefined) },
    { getSchool: jest.fn().mockResolvedValue({ schoolId: 'school-1' }) },
    { generateStudentUniqueId: jest.fn() },
    { invalidateScope: jest.fn() },
    {} as any,
    {} as any,
  );
  svc.findByEmisStudentId = jest.fn().mockResolvedValue(null);
  svc.toStudentResponse = jest.fn((s: unknown) => s);
  return { svc: svc as StudentsService, ddb };
}

describe('versionCheck on student updates (CORE-13.B02)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('flag on: the update needs the version read', async () => {
    on();
    const { svc, ddb } = build();
    await svc.updateStudent('student-1', { firstName: 'Asha' } as never, ctx);
    const call = ddb.updateItem.mock.calls[0] as unknown[];
    expect(call[5]).toBe('#version = :expectedVersion');
    expect(call[4]).toMatchObject({ ':expectedVersion': 5 });
  });

  it('flag on: a concurrent edit is 409 VERSION_CONFLICT', async () => {
    on();
    const { svc, ddb } = build();
    ddb.updateItem.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    const err = await svc.updateStudent('student-1', { firstName: 'Asha' } as never, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('flag on: removing a linked guardian (the transaction path) is guarded too', async () => {
    on();
    const { svc, ddb } = build({ guardians: [{ guardianId: 'g1', userId: 'parent-1', firstName: 'G', lastName: 'One', relationship: 'mother', isPrimary: true, canPickup: true, hasPortalAccess: true }] });
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('c'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] }));
    const err = await svc.updateStudent('student-1', { guardians: [] } as never, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    const update = (ddb.transactWrite.mock.calls[0] as unknown[])[1] as Array<{ Update?: { ConditionExpression: string } }>;
    expect(update[0].Update?.ConditionExpression).toBe('(attribute_exists(entityKey)) AND #version = :expectedVersion');
  });

  it('flag off: unconditioned as before', async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    const { svc, ddb } = build();
    await svc.updateStudent('student-1', { firstName: 'Asha' } as never, ctx);
    expect((ddb.updateItem.mock.calls[0] as unknown[])[5]).toBeUndefined();
  });
});

describe('a student update that names the version the page read', () => {
  const guardian = { guardianId: 'g1', firstName: 'G', lastName: 'One', relationship: 'mother', isPrimary: true, canPickup: true, hasPortalAccess: false };

  it.each([
    ['a name', { firstName: 'Asha' }],
    ['the guardians', { guardians: [] }],
  ])('refuses %s saved from an old version, with versionCheck off, and writes nothing', async (_name, change) => {
    const { svc, ddb } = build({ guardians: [guardian] });
    const err = await svc.updateStudent('student-1', { ...change, expectedVersion: 4 } as never, ctx).catch((e: unknown) => e);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('writes on the version read, conditioned on it, and never stores the field', async () => {
    const { svc, ddb } = build();
    await svc.updateStudent('student-1', { firstName: 'Asha', expectedVersion: 5 } as never, ctx);
    const call = ddb.updateItem.mock.calls[0] as unknown[];
    expect(call[3]).not.toContain('expectedVersion =');
    expect(call[5]).toBe('#version = :expectedVersion');
    expect(call[4]).toMatchObject({ ':expectedVersion': 5 });
  });
});
