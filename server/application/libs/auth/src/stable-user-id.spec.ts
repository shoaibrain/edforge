import { stableUserId, STABLE_USER_ID_CLAIM } from './stable-user-id';
import { revocationClaims } from './session-revocation';

const bearer = (payload: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(payload)).toString('base64')}.s`;

describe('stableUserId', () => {
  it('prefers custom:edforgeUserId over sub', () => {
    expect(stableUserId({ sub: 'new-sub', [STABLE_USER_ID_CLAIM]: 'first-sub' })).toBe('first-sub');
  });

  it('falls back to sub when the claim is missing or blank', () => {
    expect(stableUserId({ sub: 'sub-1' })).toBe('sub-1');
    expect(stableUserId({ sub: 'sub-1', [STABLE_USER_ID_CLAIM]: '  ' })).toBe('sub-1');
    expect(stableUserId({ sub: 'sub-1', [STABLE_USER_ID_CLAIM]: 42 })).toBe('sub-1');
  });

  it('has no id when neither is a string', () => {
    expect(stableUserId({})).toBeUndefined();
  });

  it('is the user id the revocation gate looks sessions up by', () => {
    expect(revocationClaims(bearer({ sub: 'new-sub', [STABLE_USER_ID_CLAIM]: 'first-sub', 'custom:tenantId': 't1' }))?.userId).toBe('first-sub');
    expect(revocationClaims(bearer({ sub: 'sub-1', 'custom:tenantId': 't1' }))?.userId).toBe('sub-1');
  });
});
