import { parseArgs, planClaims, putFor, summarize } from './finance-written-off-claims-backfill';

const inv = (id: string, status: string, keys?: string[]) => ({ entityKey: `INVOICE#s#${id}`, invoiceId: id, status, periodClaimKeys: keys, createdAt: '2026-12-01T00:00:00Z' });

describe('planClaims', () => {
  it('puts back a missing claim of a written-off invoice', () => {
    const plan = planClaims([inv('a', 'written_off', ['K1'])], []);
    expect(plan.put).toEqual([{ invoiceKey: 'INVOICE#s#a', invoiceId: 'a', claimKey: 'K1', createdAt: '2026-12-01T00:00:00Z' }]);
  });

  it('ignores invoices that are not written off', () => {
    expect(planClaims([inv('a', 'paid', ['K1']), inv('b', 'cancelled', ['K2'])], []).put).toEqual([]);
  });

  it('counts a claim it already holds, and reports a month billed again by another invoice without touching it', () => {
    const plan = planClaims([inv('a', 'written_off', ['K1', 'K2'])], [{ entityKey: 'K1', invoiceId: 'a' }, { entityKey: 'K2', invoiceId: 'b' }]);
    expect(plan.put).toEqual([]);
    expect(plan.alreadyClaimed).toBe(1);
    expect(plan.rebilled).toEqual([{ invoiceKey: 'INVOICE#s#a', claimKey: 'K2', heldBy: 'b' }]);
  });

  it('counts a written-off invoice with no claim keys and leaves it alone', () => {
    const plan = planClaims([inv('a', 'written_off')], []);
    expect(summarize(plan)).toEqual({ toPut: 0, rebilled: 0, noClaimKeys: 1, alreadyClaimed: 0 });
  });
});

describe('putFor / parseArgs', () => {
  it('never overwrites an existing claim', () => {
    const cmd = putFor('t', 'tenant', { invoiceKey: 'i', invoiceId: 'a', claimKey: 'K1' });
    expect(cmd.input.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(cmd.input.Item).toMatchObject({ tenantId: 'tenant', entityKey: 'K1', entityType: 'INVOICE_PERIOD', invoiceId: 'a' });
  });

  it('is a dry run unless --apply, and needs one tenant', () => {
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x']).apply).toBe(false);
    expect(parseArgs(['--table', 't', '--region', 'r', '--tenant', 'x', '--apply']).apply).toBe(true);
    expect(() => parseArgs(['--table', 't', '--region', 'r'])).toThrow('--tenant');
  });
});
