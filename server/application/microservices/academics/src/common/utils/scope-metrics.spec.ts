import { recordScopeEmailFallback, scopeEmailFallbackEmf, scopeEmailFallbackEnabled, SCOPE_EMAIL_FALLBACK_METRIC } from './scope-metrics';

describe('scope email-fallback metric', () => {
  it('is one EMF line with the kind as its dimension', () => {
    const line = JSON.parse(scopeEmailFallbackEmf('teacher', 1000));
    expect(line._aws.Timestamp).toBe(1000);
    expect(line._aws.CloudWatchMetrics[0]).toEqual({
      Namespace: 'EdForge/Academics',
      Dimensions: [['Kind'], ['Kind', 'Outcome']],
      Metrics: [{ Name: SCOPE_EMAIL_FALLBACK_METRIC, Unit: 'Count' }],
    });
    expect(line.Kind).toBe('teacher');
    expect(line.Outcome).toBe('used');
    expect(JSON.parse(scopeEmailFallbackEmf('student', 1, 'refused_unverified')).Outcome).toBe('refused_unverified');
    expect(line[SCOPE_EMAIL_FALLBACK_METRIC]).toBe(1);
  });

  it('the email fallbacks are on unless SCOPE_EMAIL_FALLBACK=off', () => {
    expect(scopeEmailFallbackEnabled({})).toBe(true);
    expect(scopeEmailFallbackEnabled({ SCOPE_EMAIL_FALLBACK: 'on' })).toBe(true);
    expect(scopeEmailFallbackEnabled({ SCOPE_EMAIL_FALLBACK: 'OFF' })).toBe(false);
  });

  it('never throws when the writer does', () => {
    expect(() => recordScopeEmailFallback('student', 'used', () => { throw new Error('closed'); })).not.toThrow();
  });
});
