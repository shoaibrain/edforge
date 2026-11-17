import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * `service-info.txt` feeds each service function's environment
 * (tenant-template-stack.ts spreads `info.environment`). Pins the settings
 * an operator is expected to change by configuration alone.
 */
describe('service-info.txt', () => {
  const info = JSON.parse(readFileSync(join(__dirname, '../../service-info.txt'), 'utf8')) as {
    Containers: Array<{ name: string; environment?: Record<string, string> }>;
  };
  const env = (name: string) => info.Containers.find((c) => c.name === name)?.environment ?? {};

  it('academics carries the scope email-fallback switch, on by default', () => {
    expect(env('academics').SCOPE_EMAIL_FALLBACK).toBe('on');
  });

  it.each(['identity', 'academics', 'finance'])('%s gets the current and the previous internal key (CORE-1.B11)', (name) => {
    expect(env(name).INTERNAL_API_KEY).toBe('<INTERNAL_API_KEY>');
    expect(env(name).INTERNAL_API_KEY_PREVIOUS).toBe('<INTERNAL_API_KEY_PREVIOUS>');
  });
});
