import { SchoolsService } from './schools.service';
import type { CreateSchoolDto, SchoolType } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = { tenantId: 'tenant-1', userId: 'user-1', jwtToken: 'jwt', globalRole: 'TenantAdmin' } as unknown as RequestContext;

const dto = {
  schoolCode: 'NEW',
  name: 'New School',
  schoolType: 'high' as SchoolType,
  gradeRange: { start: '9', end: '10' },
  address: { street1: '1 Test St', country: 'USA' },
} as CreateSchoolDto;

function build(transactWrite: jest.Mock) {
  const db: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getSystemClient: jest.fn().mockReturnValue({}),
    getTableName: jest.fn().mockReturnValue('identity'),
    getItem: jest.fn().mockResolvedValue({ archetype: 'GENERIC' }),
    putItem: jest.fn(),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
    transactWrite,
  };
  const events: any = { publishSchoolCreated: jest.fn().mockResolvedValue(undefined) };
  const bells: any = { applyPreset: jest.fn().mockResolvedValue(undefined) };
  return { db, events, bells, service: new SchoolsService(db, events, {} as any, bells, {} as any) };
}

describe('createSchool — the school and its config are written together', () => {
  it('writes both rows in one transaction, each only if new', async () => {
    const { service, db } = build(jest.fn().mockResolvedValue(undefined));
    const created = await service.createSchool(dto, ctx);

    expect(db.putItem).not.toHaveBeenCalled();
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    const puts = db.transactWrite.mock.calls[0][1].map((i: any) => i.Put);
    expect(puts).toHaveLength(2);
    expect(puts[0].Item).toMatchObject({ tenantId: 'tenant-1', schoolId: created.schoolId, status: 'setup' });
    expect(puts[1].Item.entityKey).not.toBe(puts[0].Item.entityKey);
    for (const put of puts) {
      expect(put).toMatchObject({ TableName: 'identity', ConditionExpression: 'attribute_not_exists(entityKey)' });
      expect(put.Item.tenantId).toBe('tenant-1');
    }
  });

  it('a failed write leaves nothing behind, so the same create can be retried', async () => {
    const write = jest.fn().mockRejectedValueOnce(new Error('throttled')).mockResolvedValue(undefined);
    const { service, db, events, bells } = build(write);

    await expect(service.createSchool(dto, ctx)).rejects.toThrow('throttled');
    expect(db.putItem).not.toHaveBeenCalled();
    expect(bells.applyPreset).not.toHaveBeenCalled();
    expect(events.publishSchoolCreated).not.toHaveBeenCalled();

    await expect(service.createSchool(dto, ctx)).resolves.toMatchObject({ schoolCode: 'NEW' });
  });

  it('refuses while the tenant record is missing, and writes nothing', async () => {
    const write = jest.fn();
    const { service, db } = build(write);
    db.getItem.mockResolvedValue(null);

    await expect(service.createSchool(dto, ctx)).rejects.toMatchObject({ response: { errorCode: 'TENANT_SETUP_INCOMPLETE' } });
    expect(write).not.toHaveBeenCalled();
    expect(db.putItem).not.toHaveBeenCalled();
  });
});
