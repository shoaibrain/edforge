import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { ServiceJobsQueue, JobsDlqAlarm, serviceJobsQueueName, JOBS_QUEUE_STALL_SECONDS } from './service-jobs-queue';
import { ALARM_METRIC_LIMIT } from './finance-schedules';

describe('ServiceJobsQueue + JobsDlqAlarm (C3.7 / C3.11)', () => {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  const fin = new ServiceJobsQueue(stack, 'F', { serviceName: 'finance', tier: 'basic', workerTimeout: cdk.Duration.seconds(900) });
  const aca = new ServiceJobsQueue(stack, 'A', { serviceName: 'academics', tier: 'basic', workerTimeout: cdk.Duration.seconds(900) });
  new JobsDlqAlarm(stack, 'Alarm', { tier: 'basic', deadLetterQueues: { finance: fin.deadLetterQueue, academics: aca.deadLetterQueue } });
  const t = Template.fromStack(stack);

  it('names queues deterministically, encrypts them, keeps messages a day, visibility = worker timeout + 60 s, DLQ after three receives', () => {
    expect(serviceJobsQueueName('finance', 'BASIC')).toBe('edforge-finance-jobs-basic');
    t.resourceCountIs('AWS::SQS::Queue', 4);
    t.hasResourceProperties('AWS::SQS::Queue', Match.objectLike({ QueueName: 'edforge-finance-jobs-basic', SqsManagedSseEnabled: true, MessageRetentionPeriod: 86400, VisibilityTimeout: 960, RedrivePolicy: Match.objectLike({ maxReceiveCount: 3 }) }));
    t.hasResourceProperties('AWS::SQS::Queue', Match.objectLike({ QueueName: 'edforge-academics-jobs-basic-dlq', MessageRetentionPeriod: 86400 }));
  });

  it('is one alarm over both dead-letter queues', () => {
    t.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    t.hasResourceProperties('AWS::CloudWatch::Alarm', Match.objectLike({ AlarmName: 'edforge-jobs-dlq-basic', Threshold: 0, Metrics: Match.arrayWith([Match.objectLike({ Expression: 'FILL(finance, 0) + FILL(academics, 0)' })]) }));
  });
});

describe('JobsDlqAlarm also fires on a stalled jobs queue (#1522)', () => {
  const stack = new cdk.Stack(new cdk.App(), 'S', { env: { account: '111111111111', region: 'ap-south-1' } });
  const fin = new ServiceJobsQueue(stack, 'F', { serviceName: 'finance', tier: 'basic', workerTimeout: cdk.Duration.seconds(900) });
  const aca = new ServiceJobsQueue(stack, 'A', { serviceName: 'academics', tier: 'basic', workerTimeout: cdk.Duration.seconds(900) });
  new JobsDlqAlarm(stack, 'Alarm', {
    tier: 'basic',
    deadLetterQueues: { finance: fin.deadLetterQueue, academics: aca.deadLetterQueue, 'identity-events': fin.deadLetterQueue },
    jobQueues: { finance: fin.queue, academics: aca.queue },
  });
  const t = Template.fromStack(stack);
  const alarm = Object.values(t.findResources('AWS::CloudWatch::Alarm'))[0] as any;

  it('stays the one alarm, same name, and ORs the queue ages into the DLQ sum', () => {
    t.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expect(alarm.Properties.AlarmName).toBe('edforge-jobs-dlq-basic');
    expect(JOBS_QUEUE_STALL_SECONDS).toBe(1800);
    expect(alarm.Properties.Metrics.find((m: any) => m.Expression).Expression).toBe(
      'IF(FILL(finance, 0) + FILL(academics, 0) + FILL(identityevents, 0) > 0 OR FILL(financeage, 0) > 1800 OR FILL(academicsage, 0) > 1800, 1, 0)',
    );
  });

  it('reads the oldest-message age of each jobs queue', () => {
    const ages = alarm.Properties.Metrics.filter((m: any) => m.Id.endsWith('age'));
    expect(ages.map((m: any) => m.Id).sort()).toEqual(['academicsage', 'financeage']);
    for (const m of ages) {
      expect(m.MetricStat).toMatchObject({ Metric: { Namespace: 'AWS/SQS', MetricName: 'ApproximateAgeOfOldestMessage' }, Stat: 'Maximum', Period: 300 });
    }
  });
});

describe('jobs workers consume with an explicitly enabled mapping (#1522)', () => {
  it('every SQS event source in the tenant template sets enabled: true', () => {
    const src = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    const sources = src.match(/new lambdaEventSources\.SqsEventSource\([^)]*\)/g) ?? [];
    expect(sources).toHaveLength(3);
    for (const s of sources) expect(s).toContain('enabled: true');
  });

  it('enabled: true is written to the mapping, so a deploy re-enables one turned off by hand', () => {
    const stack = new cdk.Stack(new cdk.App(), 'E', { env: { account: '111111111111', region: 'ap-south-1' } });
    const q = new ServiceJobsQueue(stack, 'Q', { serviceName: 'finance', tier: 'basic', workerTimeout: cdk.Duration.seconds(900) });
    const fn = new lambda.Function(stack, 'Fn', { runtime: lambda.Runtime.NODEJS_20_X, handler: 'index.h', code: lambda.Code.fromInline('exports.h=async()=>{}') });
    fn.addEventSource(new lambdaEventSources.SqsEventSource(q.queue, { batchSize: 1, enabled: true }));
    Template.fromStack(stack).hasResourceProperties('AWS::Lambda::EventSourceMapping', { Enabled: true });
  });
});

describe('messaging delivery queue (#1798 slice 1)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');

  it('the tenant template feeds the jobs alarm at most the 10 metrics one alarm can read (8 with messaging)', () => {
    // Every DLQ and every jobs queue handed to JobsDlqAlarm is one metric.
    const dlqs = src.match(/jobDeadLetterQueues(\[[^\]]+\]|\.\w+) = /g) ?? [];
    const ages = src.match(/jobQueues(\[[^\]]+\]|\.\w+) = /g) ?? [];
    // academics and finance assign by info.name inside their own blocks.
    expect(dlqs).toHaveLength(5);
    expect(ages).toHaveLength(3);
    expect(dlqs.length + ages.length).toBe(8);
    expect(dlqs.length + ages.length).toBeLessThanOrEqual(ALARM_METRIC_LIMIT);
  });

  it('the jobs alarm refuses more than 10 metrics at synth, not at deploy', () => {
    const stack = new cdk.Stack(new cdk.App(), 'L', { env: { account: '111111111111', region: 'ap-south-1' } });
    const qs = Array.from({ length: 6 }, (_, i) => new ServiceJobsQueue(stack, `Q${i}`, { serviceName: `s${i}`, tier: 'basic', workerTimeout: cdk.Duration.seconds(60) }));
    const dlq = (n: number) => Object.fromEntries(qs.slice(0, n).map((q, i) => [`s${i}`, q.deadLetterQueue]));
    const age = (n: number) => Object.fromEntries(qs.slice(0, n).map((q, i) => [`s${i}`, q.queue]));
    expect(() => new JobsDlqAlarm(stack, 'Ok', { tier: 'basic', deadLetterQueues: dlq(5), jobQueues: age(5) })).not.toThrow();
    expect(() => new JobsDlqAlarm(new cdk.Stack(new cdk.App(), 'M'), 'Bad', { tier: 'basic', deadLetterQueues: dlq(6), jobQueues: age(5) })).toThrow(/11 metrics/);
  });

  it('is its own queue with its own mapping on the academics worker, sized apart from the imports', () => {
    expect(src).toContain('new ServiceJobsQueue(this, "MessagingQueue", { serviceName: "messaging", tier: props.tier, workerTimeout })');
    expect(src).toContain('worker.fn.addEventSource(new lambdaEventSources.SqsEventSource(messaging.queue, { batchSize: 10, maxConcurrency: 5, reportBatchItemFailures: true, enabled: true }))');
    expect(src).toContain('messaging.queue.grantConsumeMessages(worker.role)');
    expect(src).toContain('messaging.queue.grantSendMessages(worker.role)');
    expect(src).toContain('messaging.queue.grantSendMessages(svc.role)');
    expect(src).toContain('worker.fn.addEnvironment("MESSAGING_QUEUE_URL", messaging.queue.queueUrl)');
    expect(src).toContain('svc.fn.addEnvironment("MESSAGING_QUEUE_URL", messaging.queue.queueUrl)');
    expect(serviceJobsQueueName('messaging', 'BASIC')).toBe('edforge-messaging-jobs-basic');
  });
});
