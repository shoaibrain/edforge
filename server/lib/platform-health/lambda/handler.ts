/**
 * #1522 B — nightly, read-only platform health check.
 *
 * After the 2026-10 account suspension three SQS triggers stayed disabled and
 * three tables lost their KMS key, and nothing said so for six weeks. This
 * check lists every Lambda event source mapping of an `edforge-` function and
 * describes every `edforge-` DynamoDB table, and emails the operator topic
 * when a mapping is not Enabled, there are no mappings at all, or a table is
 * not ACTIVE, has lost its KMS key or is archived. A healthy run publishes
 * nothing and logs one summary line. A run that cannot finish publishes that
 * too, so a broken check is never silent.
 *
 * Messages carry function, queue and table names only: no ids, ARNs or data.
 */
import { LambdaClient, ListEventSourceMappingsCommand, type EventSourceMappingConfiguration } from '@aws-sdk/client-lambda';
import { DynamoDBClient, DescribeTableCommand, ListTablesCommand, type TableDescription } from '@aws-sdk/client-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

export const NAME_PREFIX = 'edforge-';

export interface Clients {
  lambda: Pick<LambdaClient, 'send'>;
  dynamodb: Pick<DynamoDBClient, 'send'>;
  sns: Pick<SNSClient, 'send'>;
}

const lastSegment = (arn: string | undefined): string => (arn ?? '').split(':').pop() ?? '';

/** Function name of a mapping, without account, region or alias. */
export const mappingFunction = (m: EventSourceMappingConfiguration): string => {
  const parts = (m.FunctionArn ?? '').split(':');
  const i = parts.indexOf('function');
  return i >= 0 ? parts[i + 1] ?? '' : '';
};

export function mappingProblems(mappings: EventSourceMappingConfiguration[]): string[] {
  const ours = mappings.filter((m) => mappingFunction(m).startsWith(NAME_PREFIX));
  if (ours.length === 0) return ['no event source mappings found for edforge functions (the job workers have no triggers)'];
  return ours
    .filter((m) => m.State !== 'Enabled' && m.State !== 'Updating' && m.State !== 'Creating' && m.State !== 'Enabling')
    .map((m) => `event source mapping ${mappingFunction(m)} <- ${lastSegment(m.EventSourceArn)} is ${m.State ?? 'in an unknown state'}`);
}

export function tableProblems(name: string, t: TableDescription | undefined): string[] {
  if (!t) return [`table ${name} could not be described`];
  const out: string[] = [];
  if (t.TableStatus !== 'ACTIVE' && t.TableStatus !== 'UPDATING') out.push(`table ${name} is ${t.TableStatus ?? 'in an unknown state'}`);
  if (t.SSEDescription?.InaccessibleEncryptionDateTime) out.push(`table ${name} cannot reach its KMS key since ${t.SSEDescription.InaccessibleEncryptionDateTime.toISOString()}`);
  if (t.ArchivalSummary?.ArchivalDateTime) out.push(`table ${name} was archived (${t.ArchivalSummary.ArchivalReason ?? 'no reason given'})`);
  return out;
}

async function listMappings(c: Clients): Promise<EventSourceMappingConfiguration[]> {
  const all: EventSourceMappingConfiguration[] = [];
  let Marker: string | undefined;
  do {
    const page = await c.lambda.send(new ListEventSourceMappingsCommand({ Marker, MaxItems: 100 }));
    all.push(...(page.EventSourceMappings ?? []));
    Marker = page.NextMarker;
  } while (Marker);
  return all;
}

async function listTables(c: Clients): Promise<string[]> {
  const names: string[] = [];
  let ExclusiveStartTableName: string | undefined;
  do {
    const page = await c.dynamodb.send(new ListTablesCommand({ ExclusiveStartTableName, Limit: 100 }));
    names.push(...(page.TableNames ?? []).filter((n) => n.startsWith(NAME_PREFIX)));
    ExclusiveStartTableName = page.LastEvaluatedTableName;
  } while (ExclusiveStartTableName);
  return names;
}

export interface HealthResult {
  mappings: number;
  tables: number;
  problems: string[];
}

export async function check(c: Clients): Promise<HealthResult> {
  const mappings = await listMappings(c);
  const problems = mappingProblems(mappings);
  const tables = await listTables(c);
  for (const name of tables) {
    let t: TableDescription | undefined;
    try {
      t = (await c.dynamodb.send(new DescribeTableCommand({ TableName: name }))).Table;
    } catch {
      t = undefined;
    }
    problems.push(...tableProblems(name, t));
  }
  if (tables.length === 0) problems.push('no edforge tables found');
  return { mappings: mappings.filter((m) => mappingFunction(m).startsWith(NAME_PREFIX)).length, tables: tables.length, problems };
}

export async function run(c: Clients, topicArn: string, env: string): Promise<HealthResult | { failed: string }> {
  let result: HealthResult;
  try {
    result = await check(c);
  } catch (err) {
    const reason = (err as { name?: string }).name ?? 'Error';
    await c.sns.send(new PublishCommand({
      TopicArn: topicArn,
      Subject: `EdForge ${env}: nightly platform check could not run`,
      Message: `The nightly platform health check stopped with ${reason}. Run scripts/operations/aws-monitor-check.sh by hand (docs/operations/platform-health-check.md).`,
    }));
    console.log(JSON.stringify({ msg: 'platform-health-check', ok: false, failed: reason }));
    return { failed: reason };
  }
  console.log(JSON.stringify({ msg: 'platform-health-check', ok: result.problems.length === 0, mappings: result.mappings, tables: result.tables, problems: result.problems.length }));
  if (result.problems.length > 0) {
    await c.sns.send(new PublishCommand({
      TopicArn: topicArn,
      Subject: `EdForge ${env}: ${result.problems.length} platform problem(s) found`,
      Message: [
        `The nightly platform health check found ${result.problems.length} problem(s):`,
        ...result.problems.map((p) => `- ${p}`),
        '',
        'What to do: docs/operations/platform-health-check.md and the "After an AWS account suspension" checklist in docs/operations/finance-bulk-ops-runbook.md.',
      ].join('\n'),
    }));
  }
  return result;
}

export const handler = async (): Promise<HealthResult | { failed: string }> => {
  const topicArn = process.env.OPERATOR_TOPIC_ARN;
  if (!topicArn) throw new Error('OPERATOR_TOPIC_ARN is not set');
  return run({ lambda: new LambdaClient({}), dynamodb: new DynamoDBClient({}), sns: new SNSClient({}) }, topicArn, process.env.ENVIRONMENT_LABEL ?? 'prod');
};
