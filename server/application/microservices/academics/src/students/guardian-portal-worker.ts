import { ForbiddenException, Logger } from '@nestjs/common';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  GUARDIAN_PROVISION_SCOPE,
  GUARDIAN_PROVISION_ROLES,
  recordIamFailure,
  type IdentityJobResult,
  type OutboxItem,
  type ProvisionGuardianPortalJob,
} from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { JobRunner } from '../common/services/job-runner';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import { loadContactBlock } from '../messaging/contact-block';
import type { ProvisionGuardianPortalPayload } from './guardian-portal-provisioning';
import { guardianLinkTransaction } from './guardian-link-transaction';
import { associationPortalItems } from './contacts/association-link';

export const IDENTITY_JOBS_FUNCTION_ENV = 'IDENTITY_JOBS_FUNCTION_NAME';

export interface IdentityJobs {
  provisionGuardianPortal(job: ProvisionGuardianPortalJob): Promise<IdentityJobResult>;
}

/** Invokes the identity jobs function (`index.jobsHandler`) and returns its result. */
export class LambdaIdentityJobs implements IdentityJobs {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private lambda?: LambdaClient) {}

  async provisionGuardianPortal(job: ProvisionGuardianPortalJob): Promise<IdentityJobResult> {
    const functionName = this.env[IDENTITY_JOBS_FUNCTION_ENV];
    if (!functionName) throw new Error(`${IDENTITY_JOBS_FUNCTION_ENV} is not set`);
    this.lambda ??= new LambdaClient({});
    const out = await this.lambda.send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(job)) }));
    if (out.FunctionError) throw new Error(`identity jobs function failed: ${out.FunctionError}`);
    return JSON.parse(Buffer.from(out.Payload ?? new Uint8Array()).toString('utf8')) as IdentityJobResult;
  }
}

export type ProvisionOutcome = 'invited' | 'linked' | 'already-linked' | 'failed' | 'gone';

function isPayload(p: unknown): p is ProvisionGuardianPortalPayload {
  const v = p as Partial<ProvisionGuardianPortalPayload> | null;
  return !!v && typeof v.studentId === 'string' && typeof v.guardianId === 'string' && typeof v.schoolId === 'string' && !!v.job;
}

/**
 * CORE-5.B08 (GP-02, GP-03, GP-05) — delivers a `PROVISION_GUARDIAN_PORTAL`
 * outbox item (5.B07). Verifies the job context and the actor (5.B01), reads
 * the guardian from the student row, asks identity to create or reuse the
 * account and add the `guardian` grant (4.B04), then writes the guardian's
 * `userId`, its link row (5.B03) and `linkStatus` in one transaction
 * conditioned on the student version it read. A refusal is recorded as
 * `linkStatus: failed` with its code and the item completes; a server-side
 * failure throws, so the outbox retries it.
 */
export class GuardianPortalProvisioner {
  private readonly logger = new Logger(GuardianPortalProvisioner.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly jobs: JobRunner = new JobRunner(ddb),
    private readonly identity: IdentityJobs = new LambdaIdentityJobs(),
  ) {}

  async handle(item: OutboxItem): Promise<ProvisionOutcome> {
    if (!isPayload(item.payload)) {
      this.logger.error({ action: 'guardian_provision.malformed', outboxKey: item.entityKey });
      return 'gone';
    }
    const p = item.payload;

    let client: DynamoDBDocumentClient;
    try {
      const authorised = await this.jobs.authorise(p.job, { scope: GUARDIAN_PROVISION_SCOPE, schoolId: p.schoolId, roles: GUARDIAN_PROVISION_ROLES });
      if (authorised.ctx.tenantId !== item.tenantId) return this.fail(this.ddb.getSystemClient(), item.tenantId, p, 'JOB_TENANT_MISMATCH');
      client = authorised.client;
    } catch (err: unknown) {
      if (!(err instanceof ForbiddenException)) throw err;
      const code = (err.getResponse() as { code?: string }).code ?? 'JOB_CONTEXT_REFUSED';
      return this.fail(this.ddb.getSystemClient(), item.tenantId, p, code);
    }

    const found = await this.guardian(client, item.tenantId, p);
    if (!found) return 'gone';
    const { student, index, guardian } = found;
    if (guardian.userId) return 'already-linked';
    if (!guardian.email) return this.fail(client, item.tenantId, p, 'NO_EMAIL', found);
    // The invitation waits in the outbox, so a "no contact" mark set since it was queued counts.
    if ((await loadContactBlock(this.ddb, item.tenantId)).person(guardian)) return this.fail(client, item.tenantId, p, 'CONTACT_RESTRICTED', found);

    const result = await this.identity.provisionGuardianPortal({
      version: 1,
      command: 'provisionGuardianPortal',
      job: p.job,
      input: {
        schoolId: p.schoolId,
        studentId: p.studentId,
        guardianId: guardian.guardianId,
        email: guardian.email,
        firstName: guardian.firstName,
        lastName: guardian.lastName,
        ...(guardian.phone && { phone: guardian.phone }),
      },
    });
    if (result.ok === false) {
      if (result.retryable) throw new Error(`identity refused with ${result.status} ${result.code}; retrying`);
      return this.fail(client, item.tenantId, p, result.code, found);
    }

    const status = result.reused ? 'linked' : 'invited';
    const { items, guardians: linkedGuardians } = guardianLinkTransaction({
      table: this.ddb.getTableName(),
      tenantId: item.tenantId,
      student,
      guardianIndex: index,
      userId: result.userId,
      linkedBy: p.job.actorUserId,
      now: new Date().toISOString(),
      guardianFields: { linkStatus: status, linkFailureCode: undefined },
      expectVersion: student.version,
    });
    items.push(...(await associationPortalItems(this.ddb, client, this.ddb.getTableName(), item.tenantId, student.studentId, student.guardians, linkedGuardians, p.job.actorUserId, new Date().toISOString())));
    await this.ddb.transactWrite(client, items);
    this.logger.log({ action: 'guardian_provision.done', outcome: status, schoolId: p.schoolId });
    return status;
  }

  private async guardian(client: DynamoDBDocumentClient, tenantId: string, p: ProvisionGuardianPortalPayload) {
    const student = await this.ddb.getItem<Student>(client, tenantId, EntityKeyBuilder.student(p.studentId), true);
    const index = student?.guardians?.findIndex((g) => g.guardianId === p.guardianId) ?? -1;
    if (!student || index < 0) {
      this.logger.warn({ action: 'guardian_provision.gone', schoolId: p.schoolId });
      return undefined;
    }
    return { student, index, guardian: student.guardians![index] as Guardian };
  }

  /** Records the refusal on the guardian, conditioned on the version read, and completes the item. */
  private async fail(
    client: DynamoDBDocumentClient,
    tenantId: string,
    p: ProvisionGuardianPortalPayload,
    code: string,
    found?: { student: Student; index: number; guardian: Guardian },
  ): Promise<ProvisionOutcome> {
    // A guardian who may already be here is a question for an admin, not a failure to page anyone for.
    if (!code.startsWith('SAME_PERSON_')) recordIamFailure('GuardianProvisionFailed', 'academics', { code });
    this.logger.warn({ action: 'guardian_provision.failed', code, schoolId: p.schoolId });
    const current = found ?? (await this.guardian(client, tenantId, p));
    if (!current || current.guardian.userId) return 'failed';
    const guardians = [...(current.student.guardians ?? [])];
    guardians[current.index] = { ...current.guardian, linkStatus: 'failed', linkFailureCode: code };
    const table = this.ddb.getTableName();
    const at = new Date().toISOString();
    const key = EntityKeyBuilder.student(p.studentId);
    const update = 'SET guardians = :guardians, updatedAt = :now, #version = if_not_exists(#version, :zero) + :inc';
    const values = { ':guardians': guardians, ':now': at, ':zero': 0, ':inc': 1, ':v': current.student.version };
    const condition = 'attribute_exists(entityKey) AND #version = :v';
    const names = { '#version': 'version' };
    const links = await associationPortalItems(this.ddb, client, table, tenantId, p.studentId, current.student.guardians, guardians, 'system:guardian-provision', at);
    if (links.length) {
      await this.ddb.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId, entityKey: key },
            UpdateExpression: update,
            ExpressionAttributeValues: values,
            ExpressionAttributeNames: names,
            ConditionExpression: condition,
          },
        },
        ...links,
      ]);
    } else {
      await this.ddb.updateItem(client, tenantId, key, update, values, condition, names);
    }
    return 'failed';
  }
}
