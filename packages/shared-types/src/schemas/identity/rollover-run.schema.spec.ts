import { ROLLOVER_REPORTED_STEPS, ROLLOVER_SERVER_STEPS, ROLLOVER_STEPS, reportedRolloverStepSchema, startRolloverRunSchema } from './rollover-run.schema';

describe('rollover run schemas (#1944)', () => {
  it('splits every step between the server and the reporting services', () => {
    expect([...ROLLOVER_SERVER_STEPS, ...ROLLOVER_REPORTED_STEPS].sort()).toEqual([...ROLLOVER_STEPS].sort());
    expect(reportedRolloverStepSchema.safeParse('year').success).toBe(false);
  });

  it('refuses a start without the paused-entry confirmation', () => {
    expect(startRolloverRunSchema.safeParse({}).success).toBe(false);
    expect(startRolloverRunSchema.safeParse({ entryPausedConfirmed: true }).success).toBe(true);
  });
});
