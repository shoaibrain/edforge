/**
 * CORE-10.B03 — IAM failure metrics: one Count per metric with the single
 * dimension `Service` (what a CORE-10.B04 alarm watches), detail as plain
 * fields; and the outbox's overdue time per sweep.
 */
import { IAM_FAILURE_METRICS, iamFailureLine, recordIamFailure } from './iam-metrics';
import { recordOutboxOverdue } from './outbox';

describe('IAM failure metrics (CORE-10.B03; rollup CORE-10.B04)', () => {
  it('a line publishes the metric under EdForge/Core with Service as its only dimension', () => {
    const line = JSON.parse(iamFailureLine('DelegationDenied', 'identity', { reason: 'TARGET_NOT_JUNIOR' }, 1));
    expect(line).toEqual({
      _aws: {
        Timestamp: 1,
        CloudWatchMetrics: [{
          Namespace: 'EdForge/Core',
          Dimensions: [['Service']],
          Metrics: [{ Name: 'DelegationDenied', Unit: 'Count' }, { Name: 'IamFailure', Unit: 'Count' }],
        }],
      },
      reason: 'TARGET_NOT_JUNIOR',
      Service: 'identity',
      DelegationDenied: 1,
      IamFailure: 1,
    });
  });

  it('detail cannot overwrite the service or the count', () => {
    const line = JSON.parse(iamFailureLine('SchoolBindingViolation', 'academics', { Service: 'other', SchoolBindingViolation: '9', IamFailure: '9' }));
    expect(line).toMatchObject({ Service: 'academics', SchoolBindingViolation: 1, IamFailure: 1 });
  });

  it('never throws, whatever the writer does', () => {
    expect(() => recordIamFailure('RoleReadOutOfScope', 'identity', {}, () => { throw new Error('stdout closed'); })).not.toThrow();
  });

  it('names every metric the plan lists', () => {
    expect([...IAM_FAILURE_METRICS].sort()).toEqual([
      'DelegationDenied', 'GuardianLinkFailed', 'GuardianProvisionFailed', 'GuardianProvisionRefused',
      'LifecycleEffectFailed', 'OutboxDeadLettered', 'RoleReadOutOfScope', 'SchoolBindingViolation',
    ]);
  });
});

describe('OutboxOverdueSeconds (CORE-10.B03)', () => {
  let lines: Array<Record<string, unknown>>;
  beforeEach(() => {
    lines = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => { lines.push(JSON.parse(String(l))); return true; }) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  const now = new Date('2026-11-17T01:00:00.000Z');

  it('is how far past its next attempt the most overdue item is', () => {
    recordOutboxOverdue('academics', [{ nextAttemptAt: '2026-11-17T00:59:00.000Z' }, { nextAttemptAt: '2026-11-17T00:50:00.000Z' }], now);
    expect(lines).toEqual([expect.objectContaining({ Service: 'academics', OutboxOverdueSeconds: 600 })]);
    expect((lines[0]._aws as { CloudWatchMetrics: Array<{ Dimensions: string[][] }> }).CloudWatchMetrics[0].Dimensions).toEqual([['Service']]);
  });

  it('is 0 when nothing is due', () => {
    recordOutboxOverdue('identity', [], now);
    expect(lines).toEqual([expect.objectContaining({ Service: 'identity', OutboxOverdueSeconds: 0 })]);
  });
});
