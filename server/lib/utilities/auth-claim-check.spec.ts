import * as fs from 'fs';
import * as path from 'path';
import { parseAuthClaimCheck } from './auth-claim-check';

describe('parseAuthClaimCheck (CORE-10.B07)', () => {
  it('unset or empty leaves the services at their default', () => {
    expect(parseAuthClaimCheck(undefined)).toBeUndefined();
    expect(parseAuthClaimCheck(' ')).toBeUndefined();
  });

  it.each([['off', 'off'], ['warn', 'warn'], ['ENFORCE', 'enforce'], [' warn ', 'warn']])('reads %s', (raw, mode) => {
    expect(parseAuthClaimCheck(raw)).toBe(mode);
  });

  it.each(['on', 'true', 'strict'])('refuses %s', (raw) => {
    expect(() => parseAuthClaimCheck(raw)).toThrow('CDK_PARAM_AUTH_CLAIM_CHECK');
  });

  it('names the modes the services read', () => {
    const strategy = fs.readFileSync(path.join(__dirname, '../../application/libs/auth/src/jwt.strategy.ts'), 'utf8');
    expect(strategy).toContain("export type ClaimCheckMode = 'off' | 'warn' | 'enforce';");
    expect(strategy).toContain('process.env.AUTH_CLAIM_CHECK');
  });
});
