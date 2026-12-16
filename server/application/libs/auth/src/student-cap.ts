import { ForbiddenException, Logger } from '@nestjs/common';
import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export interface StudentCapFacts {
  cap: number | null;
  snapshot: number | null;
}

export interface StudentCapRefusal {
  code: 'PLAN_STUDENT_CAP';
  message: string;
}

/**
 * Pure: null when a batch of new students may go ahead, otherwise why not.
 * A missing cap or a missing snapshot never refuses, and a missing snapshot is
 * never read as 0 against a cap: the nightly count can be absent or stale, so
 * this check only stops a batch that is large enough to clear the cap even on
 * the last known count.
 */
export function studentCapRefusal(batch: number, facts: StudentCapFacts): StudentCapRefusal | null {
  const { cap, snapshot } = facts;
  if (!Number.isInteger(batch) || batch <= 0) return null;
  if (cap === null || snapshot === null) return null;
  const room = Math.max(cap - snapshot, 0);
  if (batch <= room) return null;
  return {
    code: 'PLAN_STUDENT_CAP',
    message: `${batch === 1 ? 'Enrolling this student' : `Adding ${batch} students`} would pass the plan's limit: room for ${room} more active students (${snapshot} of ${cap} used at the last nightly count)`,
  };
}

const asCount = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** Reads the cap from `{tenantId}/PLAN` and the latest `USAGE#` snapshot, both with the caller's tenant-vended session. */
export class PlatformStudentCapReader {
  constructor(
    private readonly clientFor: (tenantId: string, bearer: string) => Promise<DynamoDBDocumentClient>,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async read(tenantId: string, bearer: string): Promise<StudentCapFacts> {
    const client = await this.clientFor(tenantId, bearer);
    const table = this.env.PLATFORM_TABLE_NAME || 'edforge-platform-basic';
    const plan = await client.send(new GetCommand({
      TableName: table,
      Key: { pk: tenantId, sk: 'PLAN' },
      ProjectionExpression: 'activeStudentCap',
    }));
    const cap = asCount(plan.Item?.activeStudentCap);
    if (cap === null) return { cap: null, snapshot: null };
    const usage = await client.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :u)',
      ExpressionAttributeValues: { ':pk': tenantId, ':u': 'USAGE#' },
      ScanIndexForward: false,
      Limit: 1,
      ProjectionExpression: 'activeStudents',
    }));
    return { cap, snapshot: asCount(usage.Items?.[0]?.activeStudents) };
  }
}

/** The import-time check. Fails open on any read error, like the plan gate. */
export class StudentCapGate {
  private readonly logger: Logger;

  constructor(private readonly reader: Pick<PlatformStudentCapReader, 'read'>, name: string) {
    this.logger = new Logger(name);
  }

  async check(tenantId: string, bearer: string, batch: number): Promise<void> {
    if (!bearer || !tenantId) return;
    let facts: StudentCapFacts;
    try {
      facts = await this.reader.read(tenantId, bearer);
    } catch (err: unknown) {
      this.logger.warn(`student cap check failed (allowing): ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const refusal = studentCapRefusal(batch, facts);
    if (refusal) throw new ForbiddenException({ code: refusal.code, message: refusal.message });
  }
}
