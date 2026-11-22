import * as fs from 'fs';
import * as path from 'path';
import { App, Stack } from 'aws-cdk-lib';
import { EcsDynamoDB } from './ecs-dynamodb';

/**
 * Service code that runs a DynamoDB transaction on the tenant client is
 * authorized item by item against the ABAC statement, and DynamoDB Local
 * evaluates no IAM. This scan maps every transaction item kind (and PartiQL)
 * found in service source to the IAM action it needs and fails when the
 * tenant-bound ABAC statement does not grant it. Scan is left out: it runs
 * only on the system client (the service's own role), never through ABAC.
 */
const SOURCE_ROOTS = ['microservices', 'libs'].map((d) => path.resolve(__dirname, '../../application', d));

const ITEM_KINDS: { kind: string; pattern: RegExp; actions: string[]; transactOnly?: boolean }[] = [
  { kind: 'TransactWriteItems ConditionCheck', pattern: /\bConditionCheck\s*:/, actions: ['dynamodb:ConditionCheckItem'] },
  { kind: 'TransactWriteItems Put', pattern: /\bPut\s*:\s*\{/, actions: ['dynamodb:PutItem'], transactOnly: true },
  { kind: 'TransactWriteItems Update', pattern: /\bUpdate\s*:\s*\{/, actions: ['dynamodb:UpdateItem'], transactOnly: true },
  { kind: 'TransactWriteItems Delete', pattern: /\bDelete\s*:\s*\{/, actions: ['dynamodb:DeleteItem'], transactOnly: true },
  { kind: 'TransactGetItems', pattern: /\bTransactGet(Items|Command)\b/, actions: ['dynamodb:GetItem'] },
  {
    kind: 'PartiQL',
    pattern: /\b(ExecuteStatement|BatchExecuteStatement|ExecuteTransaction)(Command)?\b/,
    actions: ['dynamodb:PartiQLSelect', 'dynamodb:PartiQLInsert', 'dynamodb:PartiQLUpdate', 'dynamodb:PartiQLDelete'],
  },
];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'dist' ? [] : sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) && !e.name.endsWith('.d.ts') ? [p] : [];
  });
}

function abacTableActions(): string[] {
  const stack = new Stack(new App(), 'AbacActionsHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
  const storage = new EcsDynamoDB(stack, 'Storage', {
    name: 'academics',
    partitionKey: 'tenantId',
    sortKey: 'entityKey',
    tableName: 'edforge-academics-basic',
    tenantName: 'basic',
  });
  const doc = stack.resolve(storage.policyDocument.toJSON()) as { Statement: { Action: string | string[]; Resource: unknown; Condition?: unknown }[] };
  return doc.Statement.filter((s) => s.Condition && !JSON.stringify(s.Resource).includes('/index/')).flatMap((s) => ([] as string[]).concat(s.Action));
}

describe('ABAC grants every DynamoDB transaction item kind service code uses', () => {
  const granted = new Set(abacTableActions());
  const uses = SOURCE_ROOTS.flatMap(sourceFiles).flatMap((file) => {
    const text = fs.readFileSync(file, 'utf8');
    const transactional = /\bTransact(Write|Get)|TransactItems\b/.test(text);
    return ITEM_KINDS.filter((k) => (!k.transactOnly || transactional) && k.pattern.test(text)).map((k) => ({
      file: path.relative(path.resolve(__dirname, '../..'), file),
      kind: k.kind,
      actions: k.actions,
    }));
  });

  it('finds the ConditionCheck items in service code (the scan is not vacuous)', () => {
    expect(uses.some((u) => u.kind === 'TransactWriteItems ConditionCheck')).toBe(true);
  });

  it('every action those item kinds need is on the tenant-bound ABAC statement', () => {
    const missing = uses.flatMap((u) => u.actions.filter((a) => !granted.has(a)).map((a) => `${u.file}: ${u.kind} needs ${a}`));
    expect(missing).toEqual([]);
  });
});
