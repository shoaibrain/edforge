import { ListEventSourceMappingsCommand } from '@aws-sdk/client-lambda';
import { DescribeTableCommand, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { PublishCommand } from '@aws-sdk/client-sns';
import { check, mappingProblems, run, tableProblems, type Clients } from './handler';

const fnArn = (name: string) => `arn:aws:lambda:ap-south-1:111111111111:function:${name}`;
const queueArn = (name: string) => `arn:aws:sqs:ap-south-1:111111111111:${name}`;

function clients(opts: { mappings?: any[][]; tables?: Record<string, any>; listTablesPages?: string[][]; failOn?: string } = {}) {
  const mappingPages = opts.mappings ?? [[{ FunctionArn: fnArn('edforge-finance-worker-basic'), EventSourceArn: queueArn('edforge-finance-jobs-basic'), State: 'Enabled' }]];
  const tables = opts.tables ?? { 'edforge-identity-basic': { TableStatus: 'ACTIVE' } };
  const tablePages = opts.listTablesPages ?? [[...Object.keys(tables), 'other-team-table']];
  const published: any[] = [];
  const lambda = { send: jest.fn(async (cmd: any) => {
    if (opts.failOn === 'lambda') throw Object.assign(new Error('x'), { name: 'AccessDeniedException' });
    expect(cmd).toBeInstanceOf(ListEventSourceMappingsCommand);
    const i = cmd.input.Marker ? Number(cmd.input.Marker) : 0;
    return { EventSourceMappings: mappingPages[i], NextMarker: i + 1 < mappingPages.length ? String(i + 1) : undefined };
  }) };
  const dynamodb = { send: jest.fn(async (cmd: any) => {
    if (cmd instanceof ListTablesCommand) {
      const i = cmd.input.ExclusiveStartTableName ? Number(cmd.input.ExclusiveStartTableName.split('#')[1]) : 0;
      return { TableNames: tablePages[i], LastEvaluatedTableName: i + 1 < tablePages.length ? `page#${i + 1}` : undefined };
    }
    if (cmd instanceof DescribeTableCommand) {
      const t = tables[cmd.input.TableName!];
      if (!t) throw Object.assign(new Error('nf'), { name: 'ResourceNotFoundException' });
      return { Table: t };
    }
    throw new Error('unexpected command');
  }) };
  const sns = { send: jest.fn(async (cmd: any) => { expect(cmd).toBeInstanceOf(PublishCommand); published.push(cmd.input); return {}; }) };
  return { c: { lambda, dynamodb, sns } as unknown as Clients, published, dynamodb };
}

describe('platform health check (#1522 B)', () => {
  beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('a disabled edforge mapping is a problem; other teams\' mappings are ignored', () => {
    const problems = mappingProblems([
      { FunctionArn: fnArn('edforge-academics-worker-basic'), EventSourceArn: queueArn('edforge-academics-jobs-basic'), State: 'Disabled' },
      { FunctionArn: fnArn('edforge-finance-worker-basic:live'), EventSourceArn: queueArn('edforge-finance-jobs-basic'), State: 'Enabled' },
      { FunctionArn: fnArn('someone-else'), EventSourceArn: queueArn('q'), State: 'Disabled' },
    ]);
    expect(problems).toEqual(['event source mapping edforge-academics-worker-basic <- edforge-academics-jobs-basic is Disabled']);
  });

  it('no edforge mappings at all is a problem', () => {
    expect(mappingProblems([])).toHaveLength(1);
  });

  it('transitional mapping states are not problems', () => {
    for (const State of ['Creating', 'Enabling', 'Updating']) {
      expect(mappingProblems([{ FunctionArn: fnArn('edforge-x'), State }])).toEqual([]);
    }
  });

  it('flags a non-ACTIVE table, a lost KMS key and an archived table', () => {
    expect(tableProblems('t', { TableStatus: 'ACTIVE' })).toEqual([]);
    expect(tableProblems('t', { TableStatus: 'INACCESSIBLE_ENCRYPTION_CREDENTIALS', SSEDescription: { InaccessibleEncryptionDateTime: new Date('2026-10-06T00:00:00Z') } })).toEqual([
      'table t is INACCESSIBLE_ENCRYPTION_CREDENTIALS',
      'table t cannot reach its KMS key since 2026-10-06T00:00:00.000Z',
    ]);
    expect(tableProblems('t', { TableStatus: 'ARCHIVED', ArchivalSummary: { ArchivalDateTime: new Date(), ArchivalReason: 'INACCESSIBLE_ENCRYPTION_CREDENTIALS' } })).toHaveLength(2);
    expect(tableProblems('t', undefined)).toEqual(['table t could not be described']);
  });

  it('pages through mappings and tables and only describes edforge tables', async () => {
    const { c, dynamodb } = clients({
      mappings: [[{ FunctionArn: fnArn('edforge-a'), State: 'Enabled' }], [{ FunctionArn: fnArn('edforge-b'), State: 'Enabled' }]],
      tables: { 'edforge-a': { TableStatus: 'ACTIVE' }, 'edforge-b': { TableStatus: 'ACTIVE' } },
      listTablesPages: [['edforge-a', 'not-ours'], ['edforge-b']],
    });
    const r = await check(c);
    expect(r).toEqual({ mappings: 2, tables: 2, problems: [] });
    const described = dynamodb.send.mock.calls.map(([cmd]: any) => cmd).filter((cmd: any) => cmd instanceof DescribeTableCommand).map((cmd: any) => cmd.input.TableName);
    expect(described).toEqual(['edforge-a', 'edforge-b']);
  });

  it('a healthy run publishes nothing', async () => {
    const { c, published } = clients();
    await run(c, 'topic', 'basic');
    expect(published).toEqual([]);
  });

  it('problems are emailed once, by name only', async () => {
    const { c, published } = clients({
      mappings: [[{ FunctionArn: fnArn('edforge-finance-worker-basic'), EventSourceArn: queueArn('edforge-finance-jobs-basic'), State: 'Disabled' }]],
      tables: { 'edforge-finance-basic': { TableStatus: 'ARCHIVED', ArchivalSummary: { ArchivalDateTime: new Date() } } },
    });
    await run(c, 'topic', 'basic');
    expect(published).toHaveLength(1);
    expect(published[0].TopicArn).toBe('topic');
    expect(published[0].Subject).toBe('EdForge basic: 3 platform problem(s) found');
    expect(published[0].Message).toContain('edforge-finance-worker-basic <- edforge-finance-jobs-basic is Disabled');
    expect(published[0].Message).not.toContain('111111111111');
  });

  it('a check that cannot run says so on the topic instead of failing silently', async () => {
    const { c, published } = clients({ failOn: 'lambda' });
    const r = await run(c, 'topic', 'basic');
    expect(r).toEqual({ failed: 'AccessDeniedException' });
    expect(published[0].Subject).toBe('EdForge basic: nightly platform check could not run');
  });
});
