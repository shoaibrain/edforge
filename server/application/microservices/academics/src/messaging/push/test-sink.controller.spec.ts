/** #2398 — GET /messages/test-sink: TenantAdmin only, 404 on a tenant that does not sink, newest first. */
import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { testSinkActive, testSinkRow } from '@app/common-utils';
import { TestSinkController } from './test-sink.controller';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), testSinkActive: jest.fn() }));

const T = 'tenant-a';
const admin = { tenantId: T, globalRole: 'TenantAdmin', userId: 'u' } as never;
const req = { headers: { authorization: 'Bearer x' } } as never;

function build() {
  const now = Date.now();
  const rows = [
    testSinkRow(T, { channel: 'push', to: 'staff:1', template: 'transport' }, new Date(now - 60_000), 'a'),
    testSinkRow(T, { channel: 'push', to: 'staff:2', template: 'notice' }, new Date(now - 30_000), 'b'),
  ];
  const ddb = { getClient: jest.fn(async () => ({})), query: jest.fn(async () => ({ items: rows })) };
  const metadata = { getTenantMetadata: jest.fn(async () => ({ tenantId: T, tenantTag: 'internal-dev' })) };
  return { controller: new TestSinkController(ddb as never, metadata as never), ddb, metadata };
}

describe('TestSinkController (#2398)', () => {
  beforeEach(() => (testSinkActive as jest.Mock).mockReset());

  it('refuses anyone but the tenant admin before reading anything', async () => {
    const { controller, ddb } = build();
    await expect(controller.list(undefined, undefined, { ...(admin as object), globalRole: 'TenantUser' } as never, req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(testSinkActive).not.toHaveBeenCalled();
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('answers 404 when the tenant does not sink', async () => {
    (testSinkActive as jest.Mock).mockResolvedValue(false);
    const { controller, ddb } = build();
    await expect(controller.list(undefined, undefined, admin, req)).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('lists the pushes newest first, filtered by recipient', async () => {
    (testSinkActive as jest.Mock).mockImplementation(async (flag: string, _t: string, readTag: () => Promise<string>) => flag === 'acadTestSinkPush' && (await readTag()) === 'internal-dev');
    const { controller, ddb } = build();
    const all = await controller.list(undefined, undefined, admin, req);
    expect(all.items.map((m) => m.to)).toEqual(['staff:2', 'staff:1']);
    expect(ddb.query).toHaveBeenCalledWith({}, T, 'TEST_SINK#', undefined, undefined, undefined, 500, undefined);
    expect((await controller.list(undefined, 'staff:1', admin, req)).items).toHaveLength(1);
  });

  it('refuses a since that is not a date', async () => {
    (testSinkActive as jest.Mock).mockResolvedValue(true);
    const { controller } = build();
    await expect(controller.list('yesterday', undefined, admin, req)).rejects.toBeInstanceOf(BadRequestException);
  });
});
