import { buildReport, formatReport, headroom } from './limits-report';

function client(handlers: Record<string, (input: any) => unknown>) {
  const calls: string[] = [];
  return { calls, send: jest.fn(async (cmd: { constructor: { name: string }; input: unknown }) => { calls.push(cmd.constructor.name); return handlers[cmd.constructor.name]?.(cmd.input) ?? {}; }) };
}

const READ_ONLY = /^(Get|List|Describe)/;
const now = new Date('2026-12-23T12:00:00Z');
const minute = (m: number) => new Date(now.getTime() - m * 60_000);

function clients() {
  return {
    lambda: client({
      GetAccountSettingsCommand: () => ({ AccountLimit: { ConcurrentExecutions: 1000, UnreservedConcurrentExecutions: 990 } }),
      ListFunctionsCommand: () => ({ Functions: [{ FunctionName: 'edforge-identity' }, { FunctionName: 'other-app' }] }),
      GetFunctionConcurrencyCommand: (i: { FunctionName: string }) => (i.FunctionName === 'edforge-identity' ? { ReservedConcurrentExecutions: 10 } : {}),
    }),
    ddb: client({
      ListTablesCommand: () => ({ TableNames: ['edforge-identity-basic', 'someone-else'] }),
      DescribeTableCommand: () => ({ Table: { BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' } } }),
    }),
    cw: client({
      ListMetricsCommand: () => ({ Metrics: [{ Dimensions: [{ Name: 'ApiName', Value: 'tenant-api' }] }, { Dimensions: [{ Name: 'ApiName', Value: 'tenant-api' }, { Name: 'Stage', Value: 'prod' }] }] }),
      GetMetricDataCommand: () => ({
        MetricDataResults: [
          { Id: 'conc', Values: [12, 40, 7], Timestamps: [minute(120), minute(60), minute(1)] },
          { Id: 'thr', Values: [0, 3], Timestamps: [minute(1440), minute(1)] },
          { Id: 'api0', Values: [60, 300, 120], Timestamps: [minute(3), minute(2), minute(1)] },
          { Id: 'tbl0', Values: [2], Timestamps: [minute(1440)] },
        ],
      }),
    }),
    quotas: client({
      ListServiceQuotasCommand: (i: { ServiceCode: string }) => {
        if (i.ServiceCode === 'ses') throw Object.assign(new Error('x'), { name: 'AccessDeniedException' });
        return { Quotas: i.ServiceCode === 'apigateway' ? [{ QuotaName: 'Throttle rate', Value: 10000, Unit: 'None' }, { QuotaName: 'Resources per API', Value: 300 }] : [] };
      },
    }),
  };
}

describe('limits report (#2400)', () => {
  it('only reads: every AWS call is a Get, List or Describe', async () => {
    const c = clients();
    await buildReport(7, c as never, now);
    const all = [...c.lambda.calls, ...c.ddb.calls, ...c.cw.calls, ...c.quotas.calls].map((n) => n.replace(/Command$/, ''));
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((n) => !READ_ONLY.test(n))).toEqual([]);
  });

  it('keeps to EdForge resources, finds the busiest minute and reads quotas by name', async () => {
    const r = await buildReport(7, clients() as never, now);
    expect(r.lambda).toMatchObject({ accountLimit: 1000, unreserved: 990, edforgeFunctions: 1, reserved: [{ name: 'edforge-identity', reserved: 10 }], peakConcurrent: 40, throttles: 3 });
    expect(r.api.peakPerSecond).toBe(5);
    expect(r.tables).toEqual([{ name: 'edforge-identity-basic', mode: 'on-demand', read: undefined, write: undefined, throttled: 2 }]);
    expect(r.quotas).toEqual(expect.arrayContaining([{ service: 'apigateway', name: 'Throttle rate', value: 10000, unit: 'None' }, { service: 'ses', name: 'not readable (AccessDeniedException)' }]));
    expect(r.quotas.find((q) => q.name === 'Resources per API')).toBeUndefined();
  });

  it('prints counts and headroom, never an account id or ARN', async () => {
    const text = formatReport(await buildReport(7, clients() as never, now), now);
    expect(text).toContain('Peak: 5.00 requests a second');
    expect(text).toContain('Throttled invocations: 3.');
    expect(text).not.toMatch(/arn:|\b\d{12}\b/);
    expect(headroom(100, 5)).toBe('95% free');
    expect(headroom(undefined, 5)).toBe('unknown');
  });
});
