import { coreMetricLine, flaggedRefusal } from './flag-enforcement';

describe('flaggedRefusal', () => {
  it('off (or any unknown mode) neither refuses nor records', () => {
    const lines: string[] = [];
    expect(flaggedRefusal('off', 'M', { Role: 'Parent' }, (l) => lines.push(l))).toBe(false);
    expect(flaggedRefusal('bogus', 'M', { Role: 'Parent' }, (l) => lines.push(l))).toBe(false);
    expect(lines).toEqual([]);
  });

  it('warn records the metric and lets the request through', () => {
    const lines: string[] = [];
    expect(flaggedRefusal('warn', 'M', { Role: 'Parent' }, (l) => lines.push(l))).toBe(false);
    expect(JSON.parse(lines[0])).toMatchObject({ Role: 'Parent', Mode: 'warn', M: 1 });
  });

  it('enforce records the metric and refuses', () => {
    const lines: string[] = [];
    expect(flaggedRefusal('enforce', 'M', { Role: 'Parent' }, (l) => lines.push(l))).toBe(true);
    expect(JSON.parse(lines[0])).toMatchObject({ Mode: 'enforce', M: 1 });
  });

  it('a failing writer never throws', () => {
    expect(flaggedRefusal('enforce', 'M', {}, () => { throw new Error('stdout gone'); })).toBe(true);
  });
});

describe('coreMetricLine', () => {
  it('is an EMF document in the EdForge/Core namespace with the dimensions as one set', () => {
    const doc = JSON.parse(coreMetricLine('RoleReadOutOfScope', { CallerRole: 'Teacher', Mode: 'warn' }, 1));
    expect(doc._aws).toEqual({
      Timestamp: 1,
      CloudWatchMetrics: [{ Namespace: 'EdForge/Core', Dimensions: [['CallerRole', 'Mode']], Metrics: [{ Name: 'RoleReadOutOfScope', Unit: 'Count' }] }],
    });
    expect(doc.RoleReadOutOfScope).toBe(1);
  });
});
