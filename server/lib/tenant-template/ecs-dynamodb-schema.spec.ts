import * as fs from 'fs';
import * as path from 'path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { EcsDynamoDB } from './ecs-dynamodb';

/**
 * The integration harness (server/application/test/integration/core) creates
 * its DynamoDB Local tables from a checked-in copy of the production table
 * schema. This spec synthesizes the real EcsDynamoDB construct and fails when
 * the copy has drifted. Regenerate with:
 *   UPDATE_TABLE_SCHEMA=1 npx jest lib/tenant-template/ecs-dynamodb-schema.spec.ts
 */
const FIXTURE = path.resolve(__dirname, '../../application/test/integration/core/table-schema.json');

interface Gsi {
  IndexName: string;
  KeySchema: { AttributeName: string; KeyType: string }[];
  Projection: { ProjectionType: string };
}

function synthesizedSchema() {
  const stack = new Stack(new App(), 'SchemaHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
  new EcsDynamoDB(stack, 'Table', { name: 'schema', tableName: 'schema-harness', partitionKey: 'tenantId', sortKey: 'entityKey', tenantName: 'basic' });
  const table = Object.values(Template.fromStack(stack).findResources('AWS::DynamoDB::Table'))[0] as { Properties: Record<string, unknown> };
  const p = table.Properties;
  const gsis = ((p.GlobalSecondaryIndexes as Gsi[]) ?? [])
    .map((g) => ({ IndexName: g.IndexName, KeySchema: g.KeySchema, Projection: { ProjectionType: g.Projection.ProjectionType } }))
    .sort((a, b) => a.IndexName.localeCompare(b.IndexName, 'en', { numeric: true }));
  const attrs = (p.AttributeDefinitions as { AttributeName: string; AttributeType: string }[])
    .slice()
    .sort((a, b) => a.AttributeName.localeCompare(b.AttributeName, 'en', { numeric: true }));
  return { KeySchema: p.KeySchema, AttributeDefinitions: attrs, GlobalSecondaryIndexes: gsis };
}

describe('integration table schema fixture (CORE-0.B01)', () => {
  it('matches the EcsDynamoDB construct', () => {
    const actual = synthesizedSchema();
    if (process.env.UPDATE_TABLE_SCHEMA === '1') fs.writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + '\n');
    expect(JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))).toEqual(actual);
  });
});
