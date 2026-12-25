import { loadContactBlock } from './contact-block';
import { SystemMessagesService } from './system/system-messages.service';

const T = 'tenant-a';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const MUM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const asked = { guardians: [{ userId: DAD, contactId: 'c-dad', phone: '+977 9800000001' }, { userId: MUM, contactId: 'c-mum', phone: '+977 9800000002' }] };
const sibling = { guardians: [{ contactId: 'c-dad', phone: '9800000001', contactRestricted: true }] };

function ddbOf(...pages: unknown[][]) {
  const query = jest.fn();
  for (const [i, items] of pages.entries()) {
    query.mockResolvedValueOnce({ items, ...(i < pages.length - 1 && { lastEvaluatedKey: Buffer.from('{"k":1}').toString('base64') }) });
  }
  return { query, getSystemClient: () => ({}) };
}

describe('loadContactBlock', () => {
  it('blocks the login and number of a person marked only on a sibling, across pages', async () => {
    const block = await loadContactBlock(ddbOf([asked], [sibling]) as never, T);
    expect(block.login(DAD)).toBe(true);
    expect(block.login(MUM)).toBe(false);
    expect(block.number('+977 9800000001')).toBe(true);
    expect(block.number('+977 9800000002')).toBe(false);
    expect(block.number(undefined)).toBe(false);
  });

  it('does not treat a shared number as the same person', async () => {
    const block = await loadContactBlock(ddbOf([asked, { guardians: [{ contactId: 'c-other', phone: '9800000002', contactRestricted: true }] }]) as never, T);
    expect(block.login(MUM)).toBe(false);
    expect(block.number('9800000002')).toBe(true);
  });
});

describe('a person typed twice, marked only on the new child', () => {
  const older = { guardians: [{ userId: DAD, contactId: 'c-old', firstName: 'Hari', lastName: 'Rai', email: 'dad@school.example', phone: '+977 9800000001' }] };
  const marked = (over: object) => ({ guardians: [{ contactId: 'c-new', contactRestricted: true, ...over }] });
  const dadBlocked = async (over: object) => (await loadContactBlock(ddbOf([older, marked(over)]) as never, T)).login(DAD);

  it('blocks the older child\'s login by email', async () => {
    await expect(dadBlocked({ email: ' Dad@school.example' })).resolves.toBe(true);
  });

  it('blocks it by number and name together, not by number alone', async () => {
    await expect(dadBlocked({ firstName: 'hari', lastName: 'RAI', phone: '9800000001' })).resolves.toBe(true);
    await expect(dadBlocked({ firstName: 'Sita', lastName: 'Rai', phone: '9800000001' })).resolves.toBe(false);
  });
});

describe('a guardian with no login yet', () => {
  it('is the same person by contact record, email or number', async () => {
    const marked = { guardians: [{ contactId: 'c-dad', email: 'Dad@school.example', phone: '9800000001', contactRestricted: true }] };
    const block = await loadContactBlock(ddbOf([marked]) as never, T);
    expect(block.person({ contactId: 'c-dad' } as never)).toBe(true);
    expect(block.person({ email: 'dad@school.example ' } as never)).toBe(true);
    expect(block.person({ phone: '+977 9800000001' } as never)).toBe(true);
    expect(block.person({ contactId: 'c-mum', email: 'mum@school.example', phone: '9800000002' } as never)).toBe(false);
  });
});

describe('SystemMessagesService with a guardian marked on a sibling', () => {
  const input = { schoolId: SCHOOL, source: 'finance.fee_reminder', dedupeKey: 'n1', category: 'billing' as const, recipients: [`guardian:${DAD}`, `guardian:${MUM}`], title: 'Fee reminder', body: 'Due' };
  const saved = process.env.CORE_FLAGS_JSON;
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadSystemMessages@tenant:${T}`]: 'on' } }); });
  afterAll(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });

  function build(ddb: object) {
    const transactWrite = jest.fn().mockResolvedValue(undefined);
    const svc = new SystemMessagesService({ ...ddb, getTableName: () => 't', transactWrite } as never);
    svc.queue = { dispatch: jest.fn() } as never;
    return { svc, transactWrite };
  }

  it('queues the other parent only', async () => {
    const { svc, transactWrite } = build(ddbOf([asked, sibling]));
    await expect(svc.send({ tenantId: T }, input)).resolves.toMatchObject({ status: 'queued', recipients: 1 });
    const [message, fanout] = transactWrite.mock.calls[0][1];
    expect(message.Put.Item.withheldNoContact).toEqual([`guardian:${DAD}`]);
    expect(JSON.stringify(fanout)).not.toContain(DAD);
  });

  it('records why when the only recipient is withheld, and queues no delivery', async () => {
    const { svc, transactWrite } = build(ddbOf([asked, sibling]));
    await expect(svc.send({ tenantId: T }, { ...input, recipients: [`guardian:${DAD}`] })).resolves.toMatchObject({ recipients: 0 });
    const writes = transactWrite.mock.calls[0][1];
    expect(writes).toHaveLength(1);
    expect(writes[0].Put.Item.withheldNoContact).toEqual([`guardian:${DAD}`]);
  });

  it('sends nothing when the records cannot be read', async () => {
    const { svc, transactWrite } = build({ query: jest.fn().mockRejectedValue(new Error('down')), getSystemClient: () => ({}) });
    await expect(svc.send({ tenantId: T }, input)).rejects.toThrow('down');
    expect(transactWrite).not.toHaveBeenCalled();
  });
});
