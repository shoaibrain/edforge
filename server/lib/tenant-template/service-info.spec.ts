import { readFileSync } from 'fs';
import { join } from 'path';
import { SERVICE_URL_KEYS, withApiBServiceUrls } from '../utilities/service-urls';

/**
 * `service-info.txt` feeds each service function's environment
 * (tenant-template-stack.ts spreads `info.environment`). Pins the settings
 * an operator is expected to change by configuration alone.
 */
describe('service-info.txt', () => {
  const info = JSON.parse(readFileSync(join(__dirname, '../../service-info.txt'), 'utf8')) as {
    Containers: Array<Record<string, unknown> & { name: string; environment?: Record<string, string> }>;
  };
  const env = (name: string) => info.Containers.find((c) => c.name === name)?.environment ?? {};

  it('academics carries the scope email-fallback switch, on by default', () => {
    expect(env('academics').SCOPE_EMAIL_FALLBACK).toBe('on');
  });

  it.each(['identity', 'academics', 'finance'])('%s gets the internal key, and no previous key (CORE-1.B11, CORE-3.B12)', (name) => {
    expect(env(name).INTERNAL_API_KEY).toBe('<INTERNAL_API_KEY>');
    expect(env(name).INTERNAL_API_KEY_PREVIOUS).toBeUndefined();
  });

  it('carries no retired ECS container fields (image, cpu, memoryLimitMiB, desiredCount, containerPort, portMappings)', () => {
    const retiredFields = ['image', 'cpu', 'memoryLimitMiB', 'desiredCount', 'containerPort', 'portMappings', 'healthCheck'];
    for (const container of info.Containers) {
      for (const field of retiredFields) {
        expect(container[field]).toBeUndefined();
      }
    }
  });

  it('leaves zero <API_B_URL> sentinels after withApiBServiceUrls and keeps identity free of sibling URLs', () => {
    const apiBUrl = 'https://example.execute-api.ap-south-1.amazonaws.com/prod';
    for (const key of SERVICE_URL_KEYS) {
      expect(env('identity')[key]).toBeUndefined();
    }
    for (const name of ['academics', 'finance'] as const) {
      const resolved = withApiBServiceUrls(env(name), apiBUrl);
      for (const [k, v] of Object.entries(resolved)) {
        expect(v).not.toBe('<API_B_URL>');
        if ((SERVICE_URL_KEYS as readonly string[]).includes(k)) {
          expect(v).toBe(apiBUrl);
        }
      }
    }
  });
});
