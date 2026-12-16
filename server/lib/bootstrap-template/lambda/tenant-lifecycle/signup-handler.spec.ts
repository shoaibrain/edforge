import { rejectsClientSecret } from './signup-handler';

describe('rejectsClientSecret', () => {
  it('re-reads the secret when Cognito refuses the client (400 invalid_client) or the endpoint answers 401', () => {
    expect(rejectsClientSecret(400, '{"error":"invalid_client"}')).toBe(true);
    expect(rejectsClientSecret(401, '')).toBe(true);
  });

  it('keeps the secret for failures that are not about the client secret', () => {
    expect(rejectsClientSecret(400, '{"error":"invalid_scope"}')).toBe(false);
    expect(rejectsClientSecret(400, '')).toBe(false);
    expect(rejectsClientSecret(500, 'invalid_client')).toBe(false);
    expect(rejectsClientSecret(429, '')).toBe(false);
  });
});
