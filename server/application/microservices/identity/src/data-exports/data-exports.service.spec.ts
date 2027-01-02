import { HttpException, InternalServerErrorException } from '@nestjs/common';
import { DataExportsService, cooldownUntil, effectiveState, type DataExportDeps, type DataExportRow } from './data-exports.service';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { DataExportsController } from './data-exports.controller';

const NOW = new Date('2026-12-16T05:00:00.000Z');
const CALLER = { tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', userId: 'user-1', jwtToken: 'jwt' };
const PREFIX = `tenants/${CALLER.tenantId}/data-export/`;

function setup(row?: Partial<DataExportRow>, opts: { failedEntries?: number } = {}) {
  const ddbSend = jest.fn(async () => ({ Item: row }));
  const busSend = jest.fn(async () => ({ FailedEntryCount: opts.failedEntries ?? 0 }));
  const presign = jest.fn(async () => 'https://signed.example/x');
  const deps: DataExportDeps = {
    tenantDb: jest.fn(async () => ({ send: ddbSend }) as never),
    s3Client: jest.fn(async () => ({}) as never),
    eventBridge: () => ({ send: busSend }) as never,
    presign: presign as never,
    now: () => NOW,
    env: { EVENT_BUS_NAME: 'sbt-bus', DATA_EXPORT_BUCKET: 'pdfs-bucket', PLATFORM_TABLE_NAME: 'edforge-platform-basic', TABLE_NAME: 'edforge-identity-basic' },
  };
  return { svc: DataExportsService.withDeps(deps), deps, ddbSend, busSend, presign };
}

describe('cooldownUntil', () => {
  it('allows a first export, a failed one, and one started 24 hours ago or more', () => {
    expect(cooldownUntil(undefined, NOW)).toBeNull();
    expect(cooldownUntil({ state: 'failed', startedAt: '2026-12-16T04:00:00.000Z' }, NOW)).toBeNull();
    expect(cooldownUntil({ state: 'ready', startedAt: '2026-12-15T05:00:00.000Z' }, NOW)).toBeNull();
    expect(cooldownUntil({ state: 'building', startedAt: '2026-12-16T04:45:00.000Z' }, NOW)).toBe('2026-12-17T04:45:00.000Z');
  });

  it('a building row past the function timeout is a dead run: no cooldown, shown as failed', () => {
    expect(cooldownUntil({ state: 'building', startedAt: '2026-12-16T04:39:59.000Z' }, NOW)).toBeNull();
    expect(effectiveState({ state: 'building', startedAt: '2026-12-16T04:39:59.000Z' }, NOW)).toBe('failed');
    expect(effectiveState({ state: 'building', startedAt: '2026-12-16T04:40:00.000Z' }, NOW)).toBe('building');
    expect(effectiveState({ state: 'ready', startedAt: '2026-12-15T04:00:00.000Z' }, NOW)).toBe('ready');
  });
});

describe('DataExportsService.request', () => {
  it('reads its own tenant row with the caller session and puts one event with the tenant from the token', async () => {
    const { svc, deps, ddbSend, busSend } = setup();
    const res = await svc.request(CALLER);
    expect(res.state).toBe('requested');
    expect(deps.tenantDb).toHaveBeenCalledWith(CALLER.tenantId, 'jwt');
    expect((ddbSend.mock.calls[0] as unknown[])[0]).toMatchObject({ params: { TableName: 'edforge-platform-basic', Key: { pk: CALLER.tenantId, sk: 'DATA_EXPORT' } } });
    expect((ddbSend.mock.calls[1] as unknown[])[0]).toMatchObject({
      type: 'PutCommand',
      params: {
        TableName: 'edforge-identity-basic',
        Item: { tenantId: CALLER.tenantId, entityKey: `DATA_EXPORT_REQUEST#${res.requestId}`, requestId: res.requestId, requestedBy: 'user-1', requestedAt: NOW.toISOString() },
        ConditionExpression: 'attribute_not_exists(entityKey)',
      },
    });
    expect(ddbSend.mock.invocationCallOrder[1]).toBeLessThan(busSend.mock.invocationCallOrder[0]);
    // jest.setup.js stands AWS commands in as { type, params }.
    const cmd = (busSend.mock.calls[0] as unknown as [{ type: string; params: { Entries: Array<Record<string, string>> } }])[0];
    expect(cmd.type).toBe('PutEventsCommand');
    const entry = cmd.params.Entries[0];
    expect(entry).toMatchObject({ EventBusName: 'sbt-bus', Source: 'edforge.identity-service', DetailType: 'TenantDataExportRequested' });
    expect(JSON.parse(entry.Detail)).toEqual({ tenantId: CALLER.tenantId, requestId: res.requestId, requestedBy: 'user-1', requestedAt: NOW.toISOString() });
  });

  it('answers 429 with the next allowed time inside the window and puts nothing', async () => {
    const { svc, busSend } = setup({ state: 'ready', startedAt: '2026-12-16T01:00:00.000Z' });
    const err = await svc.request(CALLER).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ errorCode: 'DATA_EXPORT_RATE_LIMITED', nextAllowedAt: '2026-12-17T01:00:00.000Z' });
    expect(busSend).not.toHaveBeenCalled();
  });

  it('fails loudly when the bus refuses the event', async () => {
    const { svc } = setup(undefined, { failedEntries: 1 });
    await expect(svc.request(CALLER)).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('DataExportsService.latest', () => {
  const ready = (over: Partial<DataExportRow> = {}): Partial<DataExportRow> => ({
    state: 'ready', requestId: 'r', startedAt: '2026-12-16T01:00:00.000Z', readyAt: '2026-12-16T01:05:00.000Z',
    expiresAt: '2026-12-23T01:05:00.000Z', archiveKey: `${PREFIX}e1/edforge-export-2026-12-16.zip`, sha256: 'abc', bytes: 10, rows: 5, documents: 1, ...over,
  });

  it('none, building and failed carry no link', async () => {
    expect(await setup().svc.latest(CALLER)).toEqual({ state: 'none' });
    expect(await setup({ state: 'building', startedAt: '2026-12-16T04:50:00.000Z' }).svc.latest(CALLER)).toEqual({
      state: 'building', startedAt: '2026-12-16T04:50:00.000Z', nextAllowedAt: '2026-12-17T04:50:00.000Z',
    });
    expect(await setup({ state: 'building', startedAt: '2026-12-16T04:00:00.000Z' }).svc.latest(CALLER)).toEqual({
      state: 'failed', startedAt: '2026-12-16T04:00:00.000Z', nextAllowedAt: undefined,
    });
    const failed = await setup({ state: 'failed', startedAt: '2026-12-16T04:00:00.000Z' }).svc.latest(CALLER);
    expect(failed).toEqual({ state: 'failed', startedAt: '2026-12-16T04:00:00.000Z', nextAllowedAt: undefined });
    const recorded = await setup({ state: 'failed', startedAt: '2026-12-16T04:00:00.000Z', updatedAt: '2026-12-16T04:02:00.000Z' }).svc.latest(CALLER);
    expect(recorded.failedAt).toBe('2026-12-16T04:02:00.000Z');
  });

  it('ready: a 10-minute link signed with the caller tenant credentials for the archive key', async () => {
    const { svc, deps, presign } = setup(ready());
    const view = await svc.latest(CALLER);
    expect(view).toMatchObject({ state: 'ready', downloadUrl: 'https://signed.example/x', downloadUrlExpiresAt: '2026-12-16T05:10:00.000Z', sha256: 'abc', rows: 5 });
    expect(view.fileName).toMatch(/\.zip$/);
    expect(deps.s3Client).toHaveBeenCalledWith('jwt');
    const [, cmd, opts] = presign.mock.calls[0] as unknown as [unknown, { input: { Bucket: string; Key: string } }, { expiresIn: number }];
    expect(cmd.input).toEqual({ Bucket: 'pdfs-bucket', Key: `${PREFIX}e1/edforge-export-2026-12-16.zip` });
    expect(opts).toEqual({ expiresIn: 600 });
  });

  it('expired: no link', async () => {
    const { svc, presign } = setup(ready({ expiresAt: '2026-12-16T05:00:00.000Z' }));
    expect(await svc.latest(CALLER)).toMatchObject({ state: 'expired' });
    expect(presign).not.toHaveBeenCalled();
  });

  it.each([
    'tenants/ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee/data-export/e1/x.zip',
    `tenants/${CALLER.tenantId}/offboarding-export/e1/x.zip`,
    'x.zip',
  ])('never signs a key outside the caller data-export prefix: %s', async (archiveKey) => {
    const { svc, presign } = setup(ready({ archiveKey }));
    await expect(svc.latest(CALLER)).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(presign).not.toHaveBeenCalled();
  });
});

describe('DataExportsController', () => {
  it('both routes are TenantAdmin only', () => {
    for (const handler of [DataExportsController.prototype.request, DataExportsController.prototype.latest]) {
      expect(Reflect.getMetadata('__guards__', handler)).toContain(GlobalRoleGuard);
      const roles = Reflect.getMetadataKeys(handler).map((k) => Reflect.getMetadata(k, handler)).find((v) => JSON.stringify(v) === '["TenantAdmin"]' || v === 'TenantAdmin');
      expect(roles).toBeDefined();
    }
  });
});
