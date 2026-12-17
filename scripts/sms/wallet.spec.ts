import { parseArgs, run, ACADEMICS_TABLE } from './wallet';

const T = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('parseArgs', () => {
  it('reads balance, ledger and top-up, with rupees as whole paisa', () => {
    expect(parseArgs(['balance', T])).toEqual({ action: 'balance', tenantId: T });
    expect(parseArgs(['ledger', T, '--limit', '10'])).toEqual({ action: 'ledger', tenantId: T, limit: 10 });
    expect(parseArgs(['top-up', T, '--amount-npr', '1500.50', '--method', 'bank', '--reference', 'NIC 4411', '--actor', 'shoaib']))
      .toEqual({ action: 'top-up', tenantId: T, amountPaisa: 150_050, method: 'bank', reference: 'NIC 4411', actor: 'shoaib' });
  });

  it('refuses a top-up without amount, method, reference or actor, an e-mail actor, and bad amounts', () => {
    const base = ['top-up', T, '--amount-npr', '100', '--method', 'cash', '--reference', 'r1', '--actor', 'shoaib'];
    expect(() => parseArgs(base.filter((_, i) => i !== 2 && i !== 3))).toThrow('usage');
    expect(() => parseArgs([...base.slice(0, 5), 'card', ...base.slice(6)])).toThrow('usage');
    expect(() => parseArgs([...base.slice(0, 9), 'a@b.np'])).toThrow('short name');
    expect(() => parseArgs([...base.slice(0, 3), '-5', ...base.slice(4)])).toThrow('rupees');
    expect(() => parseArgs(['balance'])).toThrow('usage');
    expect(() => parseArgs(['drain', T])).toThrow('usage');
  });
});

describe('run', () => {
  it('a top-up writes credit, entry and reference lock in one transaction, then reports the balance', async () => {
    const sent: any[] = [];
    const ddb = { send: jest.fn(async (c: any) => { sent.push(c); return c.constructor.name === 'GetCommand' ? { Item: { balancePaisa: 150_000 } } : {}; }) };
    const out = await run(ddb, { action: 'top-up', tenantId: T, amountPaisa: 150_000, method: 'cash', reference: 'receipt 12', actor: 'shoaib' }, new Date('2026-12-17T00:00:00Z'), () => 'e1');
    expect(sent[0].constructor.name).toBe('TransactWriteCommand');
    expect(sent[0].input.TransactItems).toHaveLength(3);
    expect(sent[0].input.TransactItems[0].Update.TableName).toBe(ACADEMICS_TABLE);
    expect(out).toMatchObject({ toppedUp: 'NPR 1500.00', balance: 'NPR 1500.00' });
  });

  it('a reference already recorded is refused with a plain message', async () => {
    const err = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }] });
    const ddb = { send: jest.fn().mockRejectedValue(err) };
    await expect(run(ddb, { action: 'top-up', tenantId: T, amountPaisa: 100, method: 'cash', reference: 'receipt 12', actor: 'shoaib' })).rejects.toThrow('already recorded');
  });

  it('lists the ledger in rupees', async () => {
    const ddb = { send: jest.fn().mockResolvedValue({ Items: [{ at: 'a', kind: 'SEND_CHARGE', amountPaisa: -240, sendId: 's1', messages: 2, segments: 2, by: 'head-1' }] }) };
    expect(await run(ddb, { action: 'ledger', tenantId: T, limit: 5 })).toEqual([{ at: 'a', kind: 'SEND_CHARGE', amount: 'NPR -2.40', sendId: 's1', messages: 2, segments: 2, by: 'head-1' }]);
  });
});
