import { flag } from '@app/common-utils';
import type { RequestContext } from '../entities/base.entity';
import type { DynamoDBClientService } from './dynamodb-client.service';
import { SamePersonRefusal, withSamePersonCheck } from './same-person-check';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), flag: jest.fn() }));

const context = { tenantId: 't1', userId: 'admin', globalRole: 'TenantAdmin', jwtToken: 'x' } as RequestContext;
const sam = { entityType: 'STAFF', staffId: '5f0000000001', firstName: 'Sam', lastSurname: 'Lee', email: 'sam@school.test', phone: '9801234567' };

function store(staff: object[] = [sam]) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'identity',
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: prefix === 'STAFF#' ? staff
        : prefix === 'USER#admin#ROLE#' ? [{ schoolId: 'school-1', role: 'Principal', isActive: true }] : [],
    })),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    putItem: jest.fn().mockResolvedValue(undefined),
  };
  return { ddb, service: ddb as unknown as DynamoDBClientService };
}

const subject = { firstName: 'Sam', lastName: 'Lee', email: 'sam@school.test' };
const run = (service: DynamoDBClientService, input: Partial<Parameters<typeof withSamePersonCheck>[2]> = {}, create = jest.fn(async () => 'new-id'), ctx = context) =>
  withSamePersonCheck(service, ctx, { subject, ...input }, create, (id) => id);

describe('withSamePersonCheck', () => {
  beforeEach(() => (flag as jest.Mock).mockResolvedValue('on'));

  it('creates without reading anything while the switch is off', async () => {
    (flag as jest.Mock).mockResolvedValue('off');
    const { ddb, service } = store();
    await expect(run(service)).resolves.toBe('new-id');
    expect(ddb.query).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses an unanswered match, naming it, and creates nothing', async () => {
    const { service } = store();
    const create = jest.fn(async () => 'new-id');
    const refused = await run(service, {}, create).catch((e: SamePersonRefusal) => e);
    expect((refused as SamePersonRefusal).getResponse()).toMatchObject({ code: 'SAME_PERSON_UNANSWERED', candidates: [{ id: sam.staffId, matchedOn: ['email'] }] });
    expect(create).not.toHaveBeenCalled();
  });

  it('creates once the match is answered, and remembers the answer', async () => {
    const { ddb, service } = store();
    await expect(run(service, { differentFrom: [sam.staffId] })).resolves.toBe('new-id');
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ entityType: 'PERSON_DIFFERENT', ids: ['new-id', sam.staffId] });
  });

  it('keeps birth date and personal phone from anyone but an account admin', async () => {
    const { service } = store([{ ...sam, birthDate: '1990-02-03', primarySchoolId: 'school-1' }]);
    const refused = await run(service, {}, undefined, { ...context, globalRole: 'TenantUser' } as RequestContext).catch((e: SamePersonRefusal) => e);
    const [shown] = ((refused as SamePersonRefusal).getResponse() as { candidates: object[] }).candidates;
    expect(shown).not.toHaveProperty('phone');
    expect(shown).not.toHaveProperty('birthDate');
  });

  it('tells anyone else to ask an account admin about a match at another school, and takes no answer from them', async () => {
    const { service } = store([{ ...sam, primarySchoolId: 'school-2' }]);
    const create = jest.fn(async () => 'new-id');
    const refused = await run(service, { differentFrom: [sam.staffId] }, create, { ...context, globalRole: 'TenantUser' } as RequestContext)
      .catch((e: SamePersonRefusal) => e);
    expect((refused as SamePersonRefusal).getResponse()).toEqual(expect.not.objectContaining({ candidates: expect.anything() }));
    expect((refused as SamePersonRefusal).getResponse()).toMatchObject({ code: 'SAME_PERSON_NEEDS_ADMIN' });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses the second of two creates of one person at once, and frees the lock after a create', async () => {
    const { ddb, service } = store([]);
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('held'), { name: 'TransactionCanceledException' }));
    const create = jest.fn(async () => 'new-id');
    await expect(run(service, {}, create)).rejects.toMatchObject({ response: { code: 'SAME_PERSON_BEING_ADDED' } });
    expect(create).not.toHaveBeenCalled();

    await run(service, {}, create);
    const [, acquired] = ddb.transactWrite.mock.calls[1] as unknown as [unknown, Array<{ Put?: object }>];
    const [, released] = ddb.transactWrite.mock.calls[2] as unknown as [unknown, Array<{ Delete?: object }>];
    expect(released).toHaveLength(acquired.length);
    expect(released.every((i) => i.Delete)).toBe(true);
  });
});
