import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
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

  it('leaves zero <API_B_URL> sentinels after withApiBServiceUrls; identity reaches academics only', () => {
    const apiBUrl = 'https://example.execute-api.ap-south-1.amazonaws.com/prod';
    // #2200 decision 5: identity reads GET /academics/flags/my with the
    // caller's token for my/settings?include=switches. That route never calls
    // identity back, so no request cycle; identity still has no finance URL
    // and calls itself never.
    expect(env('identity').IDENTITY_SERVICE_URL).toBeUndefined();
    expect(env('identity').FINANCE_SERVICE_URL).toBeUndefined();
    expect(env('identity').ACADEMICS_SERVICE_URL).toBe('<API_B_URL>');
    for (const name of ['identity', 'academics', 'finance'] as const) {
      const resolved = withApiBServiceUrls(env(name), apiBUrl);
      for (const [k, v] of Object.entries(resolved)) {
        expect(v).not.toBe('<API_B_URL>');
        if ((SERVICE_URL_KEYS as readonly string[]).includes(k)) {
          expect(v).toBe(apiBUrl);
        }
      }
    }
  });

  // The public check row is written under a grant that names every attribute it
  // may carry: a field added to the row and not to the grant denies the write.
  it.each(['academics', 'finance'])('%s may write every field of the public check row, and no other attribute', (service) => {
    const file = join(__dirname, '../../application/libs/common-utils/src/doc-verify.ts');
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const row = source.statements.find((st): st is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(st) && st.name.text === 'DocVerifyRow')!;
    const fields = row.members.map((m) => (m.name as ts.Identifier).text);

    const statements = (info.Containers.find((c) => c.name === service) as unknown as {
      policy: { Statement: Array<{ Condition?: Record<string, Record<string, string[]>> }> };
    }).policy.Statement;
    const granted = statements.flatMap((st) => st.Condition?.['ForAllValues:StringEquals']?.['dynamodb:Attributes'] ?? []);

    expect([...granted].sort()).toEqual([...fields].sort());
  });
});
