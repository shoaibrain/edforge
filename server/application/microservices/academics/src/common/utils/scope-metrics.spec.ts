import { recordScopeEmailFallback, scopeEmailFallbackEmf, SCOPE_EMAIL_FALLBACK_METRIC } from './scope-metrics';

describe('scope email-fallback metric', () => {
  it('is one EMF line with the kind as its dimension', () => {
    const line = JSON.parse(scopeEmailFallbackEmf('teacher', 1000));
    expect(line._aws.Timestamp).toBe(1000);
    expect(line._aws.CloudWatchMetrics[0]).toEqual({
      Namespace: 'EdForge/Academics',
      Dimensions: [['Kind']],
      Metrics: [{ Name: SCOPE_EMAIL_FALLBACK_METRIC, Unit: 'Count' }],
    });
    expect(line.Kind).toBe('teacher');
    expect(line[SCOPE_EMAIL_FALLBACK_METRIC]).toBe(1);
  });

  it('never throws when the writer does', () => {
    expect(() => recordScopeEmailFallback('student', () => { throw new Error('closed'); })).not.toThrow();
  });
});
