import { QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  buildKeyUpdate,
  keyOne,
  loadPayments,
  parseArgs,
  planKeys,
  type PaymentKeyRow,
} from './finance-backfill-receipt-number-keys';

const T = 'tenant-1';
const S = 'school-1';
const row = (id: string, over: Partial<PaymentKeyRow> = {}): PaymentKeyRow => ({
  tenantId: T,
  entityKey: `PAYMENT#${S}#${id}`,
  paymentId: id,
  schoolId: S,
  receiptNumber: `RCP-SCH-2611-${id}`,
  ...over,
});

describe('planKeys', () => {
  it('keys a payment with a receipt number and no GSI3 key, under the service key builders', () => {
    const plan = planKeys([row('0001')]);
    expect(plan.toKey).toEqual([expect.objectContaining({
      gsi3pk: `TENANT#${T}#SCHOOL#${S}`,
      gsi3sk: 'RECEIPT#RCP-SCH-2611-0001',
    })]);
  });

  it('skips payments with no receipt (pending, failed) and ones already keyed: a re-run writes nothing', () => {
    const keyed = row('0002', { gsi3pk: `TENANT#${T}#SCHOOL#${S}`, gsi3sk: 'RECEIPT#RCP-SCH-2611-0002' });
    const plan = planKeys([row('a', { receiptNumber: null }), keyed]);
    expect(plan.toKey).toEqual([]);
    expect(plan.noReceipt).toBe(1);
    expect(plan.alreadyKeyed).toBe(1);
  });

  it('never overwrites a GSI3 key that is not the payment own receipt key', () => {
    const plan = planKeys([row('0003', { gsi3sk: 'RECEIPT#OTHER' })]);
    expect(plan.toKey).toEqual([]);
    expect(plan.conflicting).toHaveLength(1);
  });
});

describe('the write', () => {
  const [p] = planKeys([row('0004')]).toKey;

  it('sets only the two GSI3 attributes, conditional on them being absent and the receipt unchanged', () => {
    const u = buildKeyUpdate('tbl', p);
    expect(u.Key).toEqual({ tenantId: T, entityKey: `PAYMENT#${S}#0004` });
    expect(u.UpdateExpression).toBe('SET gsi3pk = :pk, gsi3sk = :sk');
    expect(u.ConditionExpression).toContain('attribute_not_exists(gsi3sk)');
    expect(u.ConditionExpression).toContain('receiptNumber = :receipt');
    expect(u.ExpressionAttributeValues?.[':receipt']).toBe('RCP-SCH-2611-0004');
  });

  it('a payment changed or keyed mid-run is skipped, any other error is fatal', async () => {
    const conditional = { send: jest.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' })) };
    expect(await keyOne(conditional, 'tbl', p)).toBe('skipped_changed');
    const ok = { send: jest.fn().mockResolvedValue({}) };
    expect(await keyOne(ok, 'tbl', p)).toBe('written');
    expect(ok.send.mock.calls[0][0]).toBeInstanceOf(UpdateCommand);
    const boom = { send: jest.fn().mockRejectedValue(new Error('throttled')) };
    await expect(keyOne(boom, 'tbl', p)).rejects.toThrow('throttled');
  });
});

describe('loadPayments', () => {
  it('queries one tenant PAYMENT# range, paging to the end', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [row('1')], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [row('2')] });
    const rows = await loadPayments({ send }, { table: 'tbl', tenant: T });
    expect(rows.map((r) => r.paymentId)).toEqual(['1', '2']);
    expect(send.mock.calls[0][0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[0][0].input.ExpressionAttributeValues[':tenant']).toBe(T);
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: 1 });
  });

  it('scans only with --all-tenants', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await loadPayments({ send }, { table: 'tbl' });
    expect(send.mock.calls[0][0]).toBeInstanceOf(ScanCommand);
  });
});

describe('parseArgs', () => {
  it('is a dry run unless --apply, and needs a tenant scope', () => {
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', T]).apply).toBe(false);
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', T, '--apply']).apply).toBe(true);
    expect(() => parseArgs(['--table', 't', '--region', 'r'])).toThrow(/--tenant/);
    expect(() => parseArgs(['--table', 't', '--region', 'r', '--tenant', T, '--all-tenants'])).toThrow(/not both/);
    expect(() => parseArgs(['--table', 't', '--region', 'r', '--tenant', T, '--limit', '0'])).toThrow(/at least 1/);
  });
});
