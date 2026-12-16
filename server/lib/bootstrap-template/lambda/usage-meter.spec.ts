import { buildHandler, usageRow } from './usage-meter';

const TENANT = '11111111-2222-3333-4444-555555555555';
const event = (detail: unknown) => ({ detail } as any);

describe('usage meter', () => {
  it('writes one USAGE row per tenant per day keyed by the bare tenant id', () => {
    expect(usageRow({ tenantId: TENANT, activeStudents: 120, asOf: '2026-12-17T01:50:00.000Z' })).toEqual({
      pk: TENANT, sk: 'USAGE#2026-12-17', activeStudents: 120, asOf: '2026-12-17T01:50:00.000Z', ttl: 1832032200,
    });
  });

  it('rejects a malformed event rather than writing a zero', () => {
    for (const bad of [
      { tenantId: 'x', activeStudents: 1, asOf: '2026-12-17T00:00:00Z' },
      { tenantId: TENANT, activeStudents: -1, asOf: '2026-12-17T00:00:00Z' },
      { tenantId: TENANT, activeStudents: 1.5, asOf: '2026-12-17T00:00:00Z' },
      { tenantId: TENANT, activeStudents: undefined, asOf: '2026-12-17T00:00:00Z' },
      { tenantId: TENANT, activeStudents: 1, asOf: 'nope' },
    ]) expect(() => usageRow(bad as any)).toThrow();
  });

  it('puts conditionally so an older or replayed event cannot overwrite a newer asOf', async () => {
    const send = jest.fn().mockResolvedValue({});
    await buildHandler({ send } as any, 'edforge-platform-basic')(event({ tenantId: TENANT, activeStudents: 7, asOf: '2026-12-17T01:50:00Z' }));
    const input = send.mock.calls[0][0].input ?? send.mock.calls[0][0].params;
    expect(input.TableName).toBe('edforge-platform-basic');
    expect(input.ConditionExpression).toBe('attribute_not_exists(pk) OR asOf < :asOf');
  });

  it('treats a lost conditional check as already recorded, and rethrows other errors', async () => {
    const lost = Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    await expect(buildHandler({ send: jest.fn().mockRejectedValue(lost) } as any, 't')(event({ tenantId: TENANT, activeStudents: 7, asOf: '2026-12-17T01:50:00Z' }))).resolves.toBeUndefined();
    await expect(buildHandler({ send: jest.fn().mockRejectedValue(new Error('throttled')) } as any, 't')(event({ tenantId: TENANT, activeStudents: 7, asOf: '2026-12-17T01:50:00Z' }))).rejects.toThrow('throttled');
  });
});
