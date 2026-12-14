import { readAttendanceRules } from './reader';

describe('readAttendanceRules', () => {
  it('falls back to the default rules and logs a warning when a read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const ddb = { send: jest.fn().mockRejectedValue(new Error('AccessDeniedException')) };
    const rules = await readAttendanceRules(ddb as never, 'identity', 'tenant-A', 'school-1');
    expect(rules.schoolWeek).toEqual([1, 2, 3, 4, 5]);
    expect(rules.timeZone).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(String(warn.mock.calls[0][0])).toContain('attendance rules read failed');
    warn.mockRestore();
  });
});
