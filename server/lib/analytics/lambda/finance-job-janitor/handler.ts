/**
 * Finance Job Janitor — Sprint I.1
 *
 * Sweeps the finance DDB table for orphan FINANCE_JOB rows that are stuck in
 * `status='running'` past a staleness threshold. Marks each one `failed` with
 * a clear failure reason, then publishes a single summary to the operator-
 * alert SNS topic if anything was swept.
 *
 * Why this exists:
 *   Finance bulk workers (bulk_invoice_generate, bulk_invoice_pdf_export,
 *   bulk_receipt_pdf_export) run via `setImmediate(...)` inside the finance
 *   NestJS ECS task. If the task dies mid-run (deploy, OOM, ALB drain, ASG
 *   event, SIGTERM during graceful shutdown while work is in flight), no
 *   other code path will ever update the FinanceJob row's status. Without
 *   this janitor the row sits in `running` forever and the operator's UI
 *   poll spins.
 *
 *   The MVP.5 active-export sentinel row (FINANCE_ACTIVE_EXPORT#{schoolId})
 *   is NOT swept here — it carries its own DDB TTL per its design, so DDB's
 *   built-in expiration handles it. The janitor is only for the parent
 *   FINANCE_JOB row.
 *
 * Why a Query on GSI15 (cost-redesign Sprint 8):
 *   Until September 2026 this handler ran a Scan + FilterExpression over the
 *   whole table every five minutes. A Scan is billed on the bytes it reads,
 *   not the rows it returns, so the two janitors were 91 % of the account's
 *   DynamoDB reads (≈ $2/month) and grew with the table. GSI15 is a sparse
 *   index that only rows in `status='running'` populate (`gsi15pk =
 *   RUNNING_JOB#FINANCE_JOB`, `gsi15sk = startedAt`); the service sets the
 *   keys in `markRunning` and REMOVEs them on every terminal transition, so
 *   one Query with `gsi15sk < cutoff` returns exactly the stale set for a
 *   fraction of a read unit. The sweep runs every 15 minutes.
 *
 * Jobs that never start (#1522):
 *   `create` puts a queued job on GSI15 too, under `QUEUED_JOB#FINANCE_JOB`
 *   with `gsi15sk = createdAt`; `markRunning` moves it to the running
 *   partition and every terminal transition REMOVEs the keys. A job still
 *   queued after the same threshold never reached a worker (the SQS mapping
 *   was disabled, or the message expired), so a second Query fails it on
 *   `#status = :queued`. Jobs created before this key existed are not seen.
 *
 * Why 60 min staleness:
 *   Load test (Sprint I.7) shows 50-invoice ZIP export runs in ~17 s and
 *   projects 800 invoices to ~4.6 min. Merged-PDF variant (Sprint H) will
 *   run slightly longer. 60 min is ~10x the worst-case expected runtime —
 *   generous enough that a live job is never mistakenly swept, tight enough
 *   that operators don't wait 24 h to find out a job is wedged. Higher than
 *   the iemis threshold (30 min) because IEMIS runs cap out around 3 min.
 *
 * Idempotency:
 *   Each UpdateItem uses a ConditionExpression `#status = :running` so a
 *   row that's been touched between Scan and Update (e.g., the task came
 *   back and completed the job in the last few ms) wins. Conditional
 *   failures are logged but don't count as errors.
 *
 * Failure surface:
 *   The handler logs every error to stdout (CloudWatch). Unhandled
 *   exceptions throw → Lambda fails → metricErrors fires the alarm.
 *   The CDK construct attaches an alarm on `metricErrors > 2` over 15 min
 *   so a one-off transient retry doesn't page.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

// ============================================================================
// Configuration (env-driven for testability)
// ============================================================================

const STALE_THRESHOLD_MIN = parseInt(
  process.env.STALE_THRESHOLD_MIN ?? '60',
  10,
);
const TABLE_NAME = process.env.FINANCE_TABLE_NAME;
const ALERT_TOPIC_ARN = process.env.ALERT_TOPIC_ARN;

// ============================================================================
// Clients (module-scoped so warm-task invocations reuse them)
// ============================================================================

const ddbDoc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const sns = new SNSClient({});

// ============================================================================
// Types
// ============================================================================

interface OrphanRow {
  tenantId: string;
  entityKey: string;
  jobId?: string;
  jobType?: string;
  schoolId?: string;
  operatorId?: string;
  createdAt?: string;
  startedAt?: string;
}

interface PassResult {
  scanned: number;
  marked: number;
  conditionalSkips: number;
  errors: Array<{ tenantId: string; entityKey: string; message: string }>;
}

interface SweepResult extends PassResult {
  /** Jobs failed because they stayed `queued` past the threshold. */
  queued: PassResult;
}

type OrphanState = 'running' | 'queued';

interface PassOutcome {
  result: PassResult;
  /** The rows this pass actually failed, in sweep order. */
  markedJobs: OrphanRow[];
}

// ============================================================================
// Handler
// ============================================================================

export async function handler(): Promise<SweepResult> {
  if (!TABLE_NAME) {
    throw new Error('FINANCE_TABLE_NAME env var is required');
  }
  if (!ALERT_TOPIC_ARN) {
    throw new Error('ALERT_TOPIC_ARN env var is required');
  }

  const cutoffIso = new Date(
    Date.now() - STALE_THRESHOLD_MIN * 60 * 1000,
  ).toISOString();
  const nowIso = new Date().toISOString();

  console.log(
    `[finance-job-janitor] sweep starting — staleThresholdMin=${STALE_THRESHOLD_MIN}, cutoffIso=${cutoffIso}, table=${TABLE_NAME}`,
  );

  const orphans = await queryOrphanJobs(TABLE_NAME, RUNNING_JOBS_PK, cutoffIso);
  console.log(
    `[finance-job-janitor] query complete — ${orphans.length} orphan(s) found`,
  );
  const running = await sweep(TABLE_NAME, orphans, 'running', nowIso);

  const neverStarted = await queryOrphanJobs(TABLE_NAME, QUEUED_JOBS_PK, cutoffIso);
  console.log(
    `[finance-job-janitor] queued query complete — ${neverStarted.length} job(s) never started`,
  );
  const queued = await sweep(TABLE_NAME, neverStarted, 'queued', nowIso);

  const result: SweepResult = { ...running.result, queued: queued.result };

  console.log('[finance-job-janitor] sweep complete', JSON.stringify(result));

  if (
    result.marked + result.queued.marked > 0 ||
    result.errors.length + result.queued.errors.length > 0
  ) {
    await publishSnsAlert(running.markedJobs, queued.markedJobs, result, cutoffIso);
  }

  return result;
}

async function sweep(
  tableName: string,
  orphans: OrphanRow[],
  state: OrphanState,
  nowIso: string,
): Promise<PassOutcome> {
  const result: PassResult = { scanned: orphans.length, marked: 0, conditionalSkips: 0, errors: [] };
  const markedJobs: OrphanRow[] = [];
  for (const orphan of orphans) {
    const outcome = await markOrphanFailed(tableName, orphan, state, nowIso);
    if (outcome === 'marked') {
      result.marked += 1;
      markedJobs.push(orphan);
    } else if (outcome === 'condition-failed') {
      result.conditionalSkips += 1;
    } else {
      result.errors.push({
        tenantId: orphan.tenantId,
        entityKey: orphan.entityKey,
        message: outcome.message,
      });
    }
  }
  return { result, markedJobs };
}

// ============================================================================
// Query helper — the sparse running-jobs index (GSI15), paginated
// ============================================================================

/**
 * Partition of GSI15 that holds FINANCE_JOB rows. Mirrors
 * `GSIKeyBuilder.runningJob('FINANCE_JOB')` in the service; the janitor
 * bundle is self-contained, so the value is repeated here.
 */
const RUNNING_JOBS_INDEX = 'GSI15';
const RUNNING_JOBS_PK = 'RUNNING_JOB#FINANCE_JOB';
/** Mirrors `GSIKeyBuilder.queuedJob('FINANCE_JOB')`. */
const QUEUED_JOBS_PK = 'QUEUED_JOB#FINANCE_JOB';

async function queryOrphanJobs(
  tableName: string,
  partition: string,
  cutoffIso: string,
): Promise<OrphanRow[]> {
  const orphans: OrphanRow[] = [];
  let lastEvaluatedKey: Record<string, unknown> | undefined;

  do {
    const out = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: RUNNING_JOBS_INDEX,
        KeyConditionExpression: 'gsi15pk = :pk AND gsi15sk < :cutoff',
        ExpressionAttributeValues: {
          ':pk': partition,
          ':cutoff': cutoffIso,
        },
        ProjectionExpression:
          'tenantId, entityKey, jobId, jobType, schoolId, operatorId, createdAt, startedAt',
        ExclusiveStartKey: lastEvaluatedKey,
      }),
    );

    for (const item of out.Items ?? []) {
      orphans.push({
        tenantId: String(item.tenantId),
        entityKey: String(item.entityKey),
        jobId: item.jobId ? String(item.jobId) : undefined,
        jobType: item.jobType ? String(item.jobType) : undefined,
        schoolId: item.schoolId ? String(item.schoolId) : undefined,
        operatorId: item.operatorId ? String(item.operatorId) : undefined,
        createdAt: item.createdAt ? String(item.createdAt) : undefined,
        startedAt: item.startedAt ? String(item.startedAt) : undefined,
      });
    }

    lastEvaluatedKey = out.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return orphans;
}

// ============================================================================
// Update helper — conditional on still-running
// ============================================================================

type MarkOutcome = 'marked' | 'condition-failed' | { message: string };

const FAILURE_REASON: Record<OrphanState, string> = {
  running: `Auto-marked failed by finance-job-janitor — task-killed-during-work (no status update in ${STALE_THRESHOLD_MIN} min)`,
  queued: `Auto-marked failed by finance-job-janitor — never-started (still queued after ${STALE_THRESHOLD_MIN} min; submit it again)`,
};

async function markOrphanFailed(
  tableName: string,
  orphan: OrphanRow,
  state: OrphanState,
  nowIso: string,
): Promise<MarkOutcome> {
  try {
    await ddbDoc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { tenantId: orphan.tenantId, entityKey: orphan.entityKey },
        UpdateExpression:
          'SET #status = :failed, failureReason = :reason, completedAt = :now, updatedAt = :now, updatedBy = :janitor REMOVE gsi15pk, gsi15sk',
        ConditionExpression: '#status = :state',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':failed': 'failed',
          ':state': state,
          ':reason': FAILURE_REASON[state],
          ':now': nowIso,
          ':janitor': 'system:finance-job-janitor',
        },
      }),
    );
    return 'marked';
  } catch (e) {
    const err = e as { name?: string; message?: string };
    if (err.name === 'ConditionalCheckFailedException') {
      console.log(
        `[finance-job-janitor] conditional skip — ${orphan.entityKey} no longer in ${state} state (won by the worker)`,
      );
      // A queued row that moved on was re-keyed or detached by that transition.
      if (state === 'running') await detachFromRunningIndex(tableName, orphan);
      return 'condition-failed';
    }
    console.error(
      `[finance-job-janitor] error marking ${orphan.entityKey}:`,
      err.message ?? 'unknown',
    );
    return { message: err.message ?? 'unknown error' };
  }
}

/**
 * A row that left `running` without dropping its GSI15 keys (a write that
 * raced this sweep, or a code path older than the index) would otherwise be
 * re-read on every sweep. Drop the keys once the status has moved on.
 */
async function detachFromRunningIndex(
  tableName: string,
  orphan: OrphanRow,
): Promise<void> {
  try {
    await ddbDoc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { tenantId: orphan.tenantId, entityKey: orphan.entityKey },
        UpdateExpression: 'REMOVE gsi15pk, gsi15sk',
        ConditionExpression: '#status <> :running',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':running': 'running' },
      }),
    );
  } catch (e) {
    const err = e as { name?: string; message?: string };
    if (err.name !== 'ConditionalCheckFailedException') {
      console.error(
        `[finance-job-janitor] error detaching ${orphan.entityKey} from ${RUNNING_JOBS_INDEX}:`,
        err.message ?? 'unknown',
      );
    }
  }
}

// ============================================================================
// SNS summary
// ============================================================================

async function publishSnsAlert(
  sweptJobs: OrphanRow[],
  neverStartedJobs: OrphanRow[],
  result: SweepResult,
  cutoffIso: string,
): Promise<void> {
  const marked = result.marked + result.queued.marked;
  const errors = [...result.errors, ...result.queued.errors];
  const subject =
    errors.length > 0
      ? `[EdForge] Finance Job Janitor: ${marked} swept, ${errors.length} error(s)`
      : `[EdForge] Finance Job Janitor: ${marked} orphan job(s) marked failed`;

  const describe = (o: OrphanRow) => ({
    tenantId: o.tenantId,
    jobId: o.jobId,
    jobType: o.jobType,
    schoolId: o.schoolId,
    operatorId: o.operatorId,
    createdAt: o.createdAt,
    startedAt: o.startedAt,
  });
  const body = {
    summary: result,
    cutoffIso,
    swept: sweptJobs.map(describe),
    neverStarted: neverStartedJobs.map(describe),
    errors,
  };

  await sns.send(
    new PublishCommand({
      TopicArn: ALERT_TOPIC_ARN,
      Subject: subject.slice(0, 100),
      Message: JSON.stringify(body, null, 2),
    }),
  );
}
