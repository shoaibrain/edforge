import {
  trackPendingWork,
  flushPendingWork,
  pendingWorkCount,
} from './pending-work';

describe('pending-work tracker (#459)', () => {
  it('drains all tracked promises before flushPendingWork resolves', async () => {
    let resolveA!: () => void;
    let resolveB!: () => void;
    const settled: string[] = [];

    const a = trackPendingWork(
      new Promise<void>((r) => {
        resolveA = r;
      }).then(() => {
        settled.push('a');
      }),
    );
    const b = trackPendingWork(
      new Promise<void>((r) => {
        resolveB = r;
      }).then(() => {
        settled.push('b');
      }),
    );

    expect(pendingWorkCount()).toBe(2);

    let flushed = false;
    const flushPromise = flushPendingWork(1_000).then((res) => {
      flushed = true;
      return res;
    });

    await new Promise((r) => setImmediate(r));
    expect(flushed).toBe(false);

    resolveA();
    resolveB();
    const result = await flushPromise;
    await Promise.all([a, b]);

    expect(result).toEqual({ drained: 2, timedOut: 0 });
    expect(settled).toEqual(['a', 'b']);
    expect(pendingWorkCount()).toBe(0);
  });

  it('drains chained follow-up work registered while earlier work settles', async () => {
    const order: string[] = [];
    trackPendingWork(
      Promise.resolve().then(() => {
        order.push('first');
        trackPendingWork(
          Promise.resolve().then(() => {
            order.push('chained');
          }),
        );
      }),
    );

    const result = await flushPendingWork(1_000);
    expect(result.timedOut).toBe(0);
    expect(order).toEqual(['first', 'chained']);
    expect(pendingWorkCount()).toBe(0);
  });

  it('swallows rejected tracked promises on flush without breaking caller rejection', async () => {
    const failing = trackPendingWork(Promise.reject(new Error('put-events failed')));
    await expect(failing).rejects.toThrow('put-events failed');

    const result = await flushPendingWork(1_000);
    expect(result.timedOut).toBe(0);
    expect(pendingWorkCount()).toBe(0);
  });

  it('returns cleanly after the bounded timeout when an emission hangs', async () => {
    let releaseHung!: () => void;
    const hung = new Promise<void>((resolve) => {
      releaseHung = resolve;
    });
    trackPendingWork(hung);

    const result = await flushPendingWork(25);
    expect(result.timedOut).toBe(1);

    // Clean up hung promise so subsequent tests start empty
    releaseHung();
    await flushPendingWork(500);
    expect(pendingWorkCount()).toBe(0);
  });
});
