/**
 * #1569 BA3 (workspace lock record, lock failure no longer swallowed) and
 * BA19 (first year opened only by an organization admin, after confirming the
 * workspace; flag acadFirstYearAdminOnly).
 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { AcademicYearsService } from './academic-years.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import type { GlobalRole, RequestContext } from '../common/entities/base.entity';

const TENANT = 'tenant-1';
const admin: RequestContext = { userId: 'admin-1', tenantId: TENANT, email: '', globalRole: 'TenantAdmin' as GlobalRole, jwtToken: 'jwt' };
const principal: RequestContext = { ...admin, userId: 'principal-1', globalRole: 'TenantUser' as GlobalRole };

const year = (status: string) => ({
  tenantId: TENANT, entityType: 'ACADEMIC_YEAR', schoolId: 'school-1', yearId: 'y1', name: '2083',
  startDate: '2026-04-15', endDate: '2027-04-13', status, isCurrent: true, calendarType: 'semester',
  createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z', version: 1,
  entityKey: 'SCHOOL#school-1#YEAR#y1',
});

function build(settings: Record<string, unknown> | null, yearStatus = 'planning') {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === 'SETTINGS#WORKSPACE' ? settings : year(yearStatus))),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === 'SETTINGS#WORKSPACE' ? undefined : { ...year('active') })),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  ddb.queryFilled = DynamoDBClientService.prototype.queryFilled.bind(ddb);
  const service = new AcademicYearsService(ddb as never, new AuditedWriteService(ddb as never), { createSession: jest.fn() } as never);
  const lockWrites = () => ddb.updateItem.mock.calls.filter((c: any[]) => c[2] === 'SETTINGS#WORKSPACE');
  return { ddb, service, lockWrites };
}

const activate = (service: AcademicYearsService, ctx: RequestContext) =>
  service.updateAcademicYearStatus('school-1', 'y1', { status: 'active' } as never, ctx);

function setMode(mode?: string): void {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { acadFirstYearAdminOnly: mode } });
}

afterEach(() => { setMode(undefined); jest.restoreAllMocks(); });

describe('BA3: the workspace lock record', () => {
  it('records when and by which school year it first locked, without overwriting an earlier record', async () => {
    const { service, lockWrites } = build({ isLocked: false });
    await activate(service, admin);
    const [, , , expr, values, condition] = lockWrites()[0];
    expect(expr).toContain('firstLockedAt = if_not_exists(firstLockedAt, :now)');
    expect(expr).toContain('firstLockedBy = if_not_exists(firstLockedBy, :holder)');
    expect(values[':holder']).toEqual({ schoolId: 'school-1', yearId: 'y1' });
    expect(condition).toBe('isLocked = :false OR attribute_not_exists(isLocked)');
  });

  it('retries a failed lock once and succeeds', async () => {
    const { ddb, service, lockWrites } = build({ isLocked: false });
    const real = ddb.updateItem.getMockImplementation();
    let failures = 1;
    ddb.updateItem.mockImplementation(async (...args: any[]) => {
      if (args[2] === 'SETTINGS#WORKSPACE' && failures-- > 0) throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
      return real(...args);
    });
    await expect(activate(service, admin)).resolves.toMatchObject({ status: 'active' });
    expect(lockWrites()).toHaveLength(2);
  });

  it('answers 503 WORKSPACE_LOCK_FAILED when the lock fails twice (no longer swallowed)', async () => {
    const { ddb, service } = build({ isLocked: false });
    const real = ddb.updateItem.getMockImplementation();
    ddb.updateItem.mockImplementation(async (...args: any[]) => {
      if (args[2] === 'SETTINGS#WORKSPACE') throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
      return real(...args);
    });
    const err = await activate(service, admin).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: 'WORKSPACE_LOCK_FAILED' });
  });

  it('setting an active year active again retries the lock', async () => {
    const { service, lockWrites } = build({ isLocked: false }, 'active');
    await activate(service, admin);
    expect(lockWrites()).toHaveLength(1);
  });

  it('an already-locked workspace is not an error', async () => {
    const { ddb, service } = build({ isLocked: true });
    const real = ddb.updateItem.getMockImplementation();
    ddb.updateItem.mockImplementation(async (...args: any[]) => {
      if (args[2] === 'SETTINGS#WORKSPACE') throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
      return real(...args);
    });
    await expect(activate(service, admin)).resolves.toMatchObject({ status: 'active' });
  });

  it('a completed → active reopen by override does not relock', async () => {
    const { service, lockWrites } = build({ isLocked: false }, 'completed');
    await service.updateAcademicYearStatus('school-1', 'y1', { status: 'active', override: true, overrideReason: 'reopen for fix' } as never, admin);
    expect(lockWrites()).toHaveLength(0);
  });
});

describe('BA19: opening the first school year (acadFirstYearAdminOnly)', () => {
  it('off (default): a Principal still opens it and the settings row is read once, to render the year, not for the gate', async () => {
    const { ddb, service } = build({ isLocked: false });
    await expect(activate(service, principal)).resolves.toMatchObject({ status: 'active' });
    expect(ddb.getItem.mock.calls.filter((c: any[]) => c[2] === 'SETTINGS#WORKSPACE')).toHaveLength(1);
  });

  it('enforce: a Principal gets 403 FIRST_YEAR_ADMIN_ONLY and nothing is written', async () => {
    setMode('enforce');
    const { ddb, service } = build({ isLocked: false, workspaceConfirmedAt: '2026-01-01' });
    const err = await activate(service, principal).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'FIRST_YEAR_ADMIN_ONLY' });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('enforce: an admin who has not confirmed the workspace gets 409 WORKSPACE_NOT_CONFIRMED', async () => {
    setMode('on');
    const { ddb, service } = build({ isLocked: false });
    const err = await activate(service, admin).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'WORKSPACE_NOT_CONFIRMED' });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('enforce: a missing settings row counts as unconfirmed', async () => {
    setMode('enforce');
    const { service } = build(null);
    await expect(activate(service, admin)).rejects.toBeInstanceOf(ConflictException);
  });

  it('enforce: an admin after confirming opens it', async () => {
    setMode('enforce');
    const { service } = build({ isLocked: false, workspaceConfirmedAt: '2026-01-01' });
    await expect(activate(service, admin)).resolves.toMatchObject({ status: 'active' });
  });

  it('enforce: once the workspace is locked, a Principal opens later years as before', async () => {
    setMode('enforce');
    const { service } = build({ isLocked: true });
    await expect(activate(service, principal)).resolves.toMatchObject({ status: 'active' });
  });

  it('warn: counts the would-be refusal and lets it through', async () => {
    setMode('warn');
    const lines: string[] = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((l: any) => { lines.push(String(l)); return true; });
    const { service } = build({ isLocked: false });
    await expect(activate(service, principal)).resolves.toMatchObject({ status: 'active' });
    expect(lines.some((l) => l.includes('FirstYearOpenRefused') && l.includes('FIRST_YEAR_ADMIN_ONLY'))).toBe(true);
  });
});
