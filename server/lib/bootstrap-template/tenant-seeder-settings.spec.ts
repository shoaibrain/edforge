/**
 * CORE-13.B07 (DATA-12) — the seeder's SETTINGS write is retried and never
 * swallowed: a retried event whose METADATA already exists still writes a
 * missing SETTINGS row, and a write that keeps failing throws so the event is
 * retried. Runs the synthesized inline handler against a fake DynamoDB client.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { TenantSeederLambda } from './tenant-seeder-lambda';

type Put = { input: { Item: { entityKey: { S: string } } } };

function inlineCode(): string {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'SeederTest');
  new TenantSeederLambda(stack, 'Seeder', { eventBusName: 'bus' });
  const fns = Template.fromStack(stack).findResources('AWS::Lambda::Function') as Record<string, { Properties?: { Code?: { ZipFile?: string } } }>;
  const code = Object.values(fns).map((f) => f.Properties?.Code?.ZipFile).find((c) => typeof c === 'string' && c.includes('seedSettings'));
  if (!code) throw new Error('seeder inline code not found');
  return code;
}

function handlerWith(send: (cmd: Put) => Promise<unknown>) {
  const mod: { exports: { handler?: (e: unknown) => Promise<{ statusCode: number; body: string }> } } = { exports: {} };
  const fakeRequire = (name: string) => {
    if (name !== '@aws-sdk/client-dynamodb') throw new Error(`unexpected require ${name}`);
    return { DynamoDBClient: class { send = send; }, PutItemCommand: class { constructor(public input: unknown) {} } };
  };
  const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
  new Function('require', 'module', 'exports', 'process', 'console', inlineCode())(fakeRequire, mod, mod.exports, process, quiet);
  return mod.exports.handler!;
}

const event = { detail: { tenantId: 'tenant-1', tier: 'BASIC', tenantName: 'Test School', tenantTag: 'internal-dev', archetype: 'GENERIC' } };
const conditional = () => Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
const throttled = () => Object.assign(new Error('slow down'), { name: 'ProvisionedThroughputExceededException' });
const keyOf = (c: Put) => c.input.Item.entityKey.S;

describe('seeder SETTINGS write (CORE-13.B07)', () => {
  it('a new tenant: METADATA then SETTINGS', async () => {
    const puts: string[] = [];
    const out = await handlerWith(async (c) => { puts.push(keyOf(c)); return {}; })(event);
    expect(puts).toEqual(['METADATA', 'SETTINGS#WORKSPACE']);
    expect(JSON.parse(out.body)).toMatchObject({ message: 'Tenant metadata and workspace settings seeded successfully', settings: 'created' });
  });

  it('a retried event with METADATA present still writes a missing SETTINGS row', async () => {
    const puts: string[] = [];
    const out = await handlerWith(async (c) => { puts.push(keyOf(c)); if (keyOf(c) === 'METADATA') throw conditional(); return {}; })(event);
    expect(puts).toEqual(['METADATA', 'SETTINGS#WORKSPACE']);
    expect(JSON.parse(out.body)).toMatchObject({ message: 'Tenant metadata already exists, skipped', settings: 'created' });
  });

  it('both rows present: nothing is overwritten', async () => {
    const out = await handlerWith(async () => { throw conditional(); })(event);
    expect(JSON.parse(out.body)).toMatchObject({ settings: 'exists' });
  });

  it('a transient SETTINGS failure is retried', async () => {
    let failures = 2;
    const puts: string[] = [];
    const out = await handlerWith(async (c) => { puts.push(keyOf(c)); if (keyOf(c) !== 'METADATA' && failures-- > 0) throw throttled(); return {}; })(event);
    expect(puts.filter((k) => k === 'SETTINGS#WORKSPACE')).toHaveLength(3);
    expect(JSON.parse(out.body)).toMatchObject({ settings: 'created' });
  });

  it('a SETTINGS write that keeps failing throws, so the event is retried', async () => {
    await expect(handlerWith(async (c) => { if (keyOf(c) !== 'METADATA') throw throttled(); return {}; })(event)).rejects.toThrow('slow down');
  });

  it('writes regional, branding, and policies as native DynamoDB Maps (#460)', async () => {
    let settingsItem: Record<string, Record<string, unknown>> | undefined;
    await handlerWith(async (c) => {
      if (keyOf(c) === 'SETTINGS#WORKSPACE') {
        settingsItem = c.input.Item as unknown as Record<string, Record<string, unknown>>;
      }
      return {};
    })(event);

    expect(settingsItem).toBeDefined();
    expect(settingsItem!.regional).toHaveProperty('M');
    expect(settingsItem!.regional).not.toHaveProperty('S');
    expect(settingsItem!.branding).toEqual({ M: { organizationName: { S: 'Test School' } } });
    expect(settingsItem!.policies).toEqual({ M: { defaultAttendancePolicy: { S: 'per_section_granular' } } });
    const regionalMap = settingsItem!.regional.M as Record<string, Record<string, unknown>>;
    expect(regionalMap.defaultTimezone).toEqual({ S: 'America/New_York' });
    expect(regionalMap.enableDualDateDisplay).toEqual({ BOOL: false });
  });

  it.each([['PABSON', 'daily_presence'], ['GENERIC', 'per_section_granular'], ['', 'per_section_granular']])(
    'the default attendance policy follows the archetype (%p -> %s)',
    async (archetype, expected) => {
      let item: Record<string, Record<string, unknown>> | undefined;
      await handlerWith(async (c) => { if (keyOf(c) === 'SETTINGS#WORKSPACE') item = c.input.Item as unknown as Record<string, Record<string, unknown>>; return {}; })(
        { detail: { ...event.detail, archetype } },
      );
      expect(item!.policies).toEqual({ M: { defaultAttendancePolicy: { S: expected } } });
    },
  );
});
