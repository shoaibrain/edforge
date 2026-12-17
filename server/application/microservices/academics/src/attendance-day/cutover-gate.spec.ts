import { CutoverGate, CUTOVER_GATE_KEY, GATE_CLOSED_TTL_MS, GATE_OPEN_TTL_MS } from './cutover-gate';

describe('attendance cutover gate (#1661)', () => {
  const client = {} as never;

  function build(record: unknown) {
    let now = 1_000_000;
    const ddb = { getItem: jest.fn().mockResolvedValue(record) };
    const gate = new CutoverGate(ddb, () => now);
    return { gate, ddb, tick: (ms: number) => { now += ms; } };
  }

  it('is closed until the parity run has recorded the gate, read strongly consistent', async () => {
    const h = build(null);
    expect(await h.gate.isOpen(client, 't1')).toBe(false);
    expect(h.ddb.getItem).toHaveBeenCalledWith(client, 't1', CUTOVER_GATE_KEY, true);
  });

  it('is open with a recorded parity run', async () => {
    const h = build({ parityAt: '2026-12-17T00:00:00Z' });
    expect(await h.gate.isOpen(client, 't1')).toBe(true);
  });

  it('a record without a parity time does not open it', async () => {
    expect(await build({ entityKey: CUTOVER_GATE_KEY }).gate.isOpen(client, 't1')).toBe(false);
  });

  it('a closed gate is re-read after 30 s, an open one after 5 minutes, per tenant', async () => {
    const h = build(null);
    await h.gate.isOpen(client, 't1');
    await h.gate.isOpen(client, 't1');
    expect(h.ddb.getItem).toHaveBeenCalledTimes(1);
    h.ddb.getItem.mockResolvedValue({ parityAt: 'x' });
    h.tick(GATE_CLOSED_TTL_MS);
    expect(await h.gate.isOpen(client, 't1')).toBe(true);
    h.tick(GATE_OPEN_TTL_MS - 1);
    await h.gate.isOpen(client, 't1');
    expect(h.ddb.getItem).toHaveBeenCalledTimes(2);
    await h.gate.isOpen(client, 't2');
    expect(h.ddb.getItem).toHaveBeenCalledTimes(3);
  });
});
