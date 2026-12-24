import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CHOICES } from '@app/common-utils';
import { AccessChoicesService } from './access-choices.service';
import { accessChoicesKey } from './school-answers';
import type { RequestContext } from '../common/entities/base.entity';

const T = 't1';
const ctx = (userId: string, globalRole = 'TenantUser') => ({ userId, tenantId: T, email: '', globalRole, jwtToken: 'x', username: userId }) as RequestContext;
const admin = ctx('owner', 'TenantAdmin');
const principal = ctx('principal');
const teacher = ctx('teacher');

const saved = process.env.CORE_FLAGS_JSON;
const flag = (mode: 'on' | 'off') => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [`acadSchoolAccessChoices@tenant:${T}`]: mode } }); };

function setup() {
  const rows = new Map<string, Record<string, unknown>>([['SCHOOL#s1', { entityKey: 'SCHOOL#s1' }]]);
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key) ?? null),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => {
      const { Item, ConditionExpression, ExpressionAttributeValues } = items[0].Put;
      const current = rows.get(Item.entityKey);
      const ok = ConditionExpression === 'attribute_not_exists(entityKey)' ? !current : current?.version === ExpressionAttributeValues[':version'];
      if (!ok) throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
      rows.set(Item.entityKey, Item);
    }),
  };
  const scope = { principalSchools: jest.fn(async (c: RequestContext) => new Set(c.userId === 'principal' ? ['s1'] : [])) };
  const service = new AccessChoicesService(ddb as never, scope as never);
  const record = jest.fn();
  (service as any).peopleAudit = { record };
  return { service, rows, ddb, record };
}

beforeEach(() => flag('on'));
afterAll(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });

describe('AccessChoicesService', () => {
  it('is 404 while the switch is off, admin included', async () => {
    flag('off');
    const { service, ddb } = setup();
    await expect(service.get('s1', admin)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.change('s1', 0, { results: 'principal' }, admin)).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('shows every question with no answers, to an admin and the principal only', async () => {
    const { service } = setup();
    const view = await service.get('s1', principal);
    expect(view.version).toBe(0);
    expect(view.questions.map((q) => q.question)).toEqual(Object.keys(CHOICES));
    expect(view.questions.every((q) => q.answer === null)).toBe(true);
    expect(view.questions.find((q) => q.question === 'refunds')).toMatchObject({ default: 'accountant', defaultWithMoneyApprovals: 'principal' });
    await expect(service.get('s1', teacher)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.get('s1', admin)).resolves.toMatchObject({ schoolId: 's1' });
  });

  it('only an admin changes an answer', async () => {
    const { service, ddb } = setup();
    for (const who of [principal, teacher]) {
      await expect(service.change('s1', 0, { results: 'principal' }, who)).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('saves, keeps other answers, goes back to the default with null, and audits before and after', async () => {
    const { service, rows, record } = setup();
    await service.change('s1', 0, { results: 'principal' }, admin);
    await service.change('s1', 1, { notices: 'adminsOnly' }, admin);
    expect(rows.get(accessChoicesKey('s1'))).toMatchObject({ answers: { results: 'principal', notices: 'adminsOnly' }, version: 2, updatedBy: 'owner' });
    const view = await service.change('s1', 2, { results: null }, admin);
    expect(rows.get(accessChoicesKey('s1'))!.answers).toEqual({ notices: 'adminsOnly' });
    expect(view.version).toBe(3);
    expect(record).toHaveBeenLastCalledWith(admin, expect.objectContaining({
      action: 'ACCESS_CHOICES_CHANGED',
      before: { answers: { results: 'principal', notices: 'adminsOnly' } },
      after: { answers: { notices: 'adminsOnly' } },
    }));
  });

  it.each<[Record<string, string>]>([
    [{ nonsense: 'principal' }], [{ results: 'office' }], [{ results: 'toString' }], [{ constructor: 'principal' }],
  ])('refuses %o and saves nothing', async (answers) => {
    const { service, ddb } = setup();
    await expect(service.change('s1', 0, answers, admin)).rejects.toBeInstanceOf(BadRequestException);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses a stale version, also when two admins save at once', async () => {
    const { service, ddb, record } = setup();
    await service.change('s1', 0, { results: 'principal' }, admin);
    await expect(service.change('s1', 0, { results: 'adminsOnly' }, admin)).rejects.toBeInstanceOf(ConflictException);
    record.mockClear();
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' }));
    await expect(service.change('s1', 1, { results: 'adminsOnly' }, admin)).rejects.toBeInstanceOf(ConflictException);
    expect(record).not.toHaveBeenCalled();
  });

  it('is 404 for a school that is not there', async () => {
    const { service } = setup();
    await expect(service.get('s2', admin)).rejects.toBeInstanceOf(NotFoundException);
  });
});
