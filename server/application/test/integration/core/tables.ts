/**
 * DynamoDB Local tables for the Platform Core integration specs (CORE-0.B01).
 *
 * Every service table is built by the same EcsDynamoDB construct, so one
 * schema fits identity, academics and finance. `table-schema.json` is a copy
 * of the synthesized construct, kept honest by
 * server/lib/tenant-template/ecs-dynamodb-schema.spec.ts.
 *
 * Run against DynamoDB Local:
 *   docker run -d --rm -p 8000:8000 amazon/dynamodb-local
 *   LOCALSTACK_ENDPOINT=http://localhost:8000 npm run test:integration -- core
 */
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, type CreateTableCommandInput } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import * as fs from 'fs';
import * as path from 'path';

interface TableSchema {
  KeySchema: NonNullable<CreateTableCommandInput['KeySchema']>;
  AttributeDefinitions: NonNullable<CreateTableCommandInput['AttributeDefinitions']>;
  GlobalSecondaryIndexes: NonNullable<CreateTableCommandInput['GlobalSecondaryIndexes']>;
}

export const TABLE_SCHEMA: TableSchema = JSON.parse(fs.readFileSync(path.join(__dirname, 'table-schema.json'), 'utf8'));

export const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';

export function localDynamoDB(): DynamoDBClient {
  return new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 't', secretAccessKey: 't' } });
}

export function documentClient(raw: DynamoDBClient): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
}

/** A unique table name per spec run, so parallel specs never share data. */
export function uniqueTableName(service: string): string {
  return `core-${service}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

export function coreTableInput(tableName: string): CreateTableCommandInput {
  return {
    TableName: tableName,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: TABLE_SCHEMA.KeySchema,
    AttributeDefinitions: TABLE_SCHEMA.AttributeDefinitions,
    GlobalSecondaryIndexes: TABLE_SCHEMA.GlobalSecondaryIndexes,
  };
}

export async function createCoreTable(raw: DynamoDBClient, tableName: string): Promise<void> {
  await raw.send(new CreateTableCommand(coreTableInput(tableName)));
}

export async function deleteCoreTable(raw: DynamoDBClient, tableName: string): Promise<void> {
  await raw.send(new DeleteTableCommand({ TableName: tableName })).catch(() => undefined);
}
