import { ForbiddenException, Logger } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { JobContextError, signJobContext, verifyJobContext, type JobContext, type SignedJobContext } from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import type { RequestContext } from '../entities/base.entity';

type IdentityRow = Record<string, unknown> | undefined;

export interface JobRunnerDeps {
  /** Reads a row of the identity table with the function's own role (it has GetItem there). */
  readIdentity?: (tenantId: string, entityKey: string) => Promise<IdentityRow>;
  env?: NodeJS.ProcessEnv;
}

export interface JobGrant {
  /** The scope the job needs in its context, e.g. `guardian:provision`. */
  scope: string;
  schoolId: string;
  /** School roles that may still do this when the job runs; TenantAdmin always may. */
  roles: readonly string[];
}

/**
 * CORE-5.B01 (XM-05) — issues and runs jobs on a signed job context instead
 * of the operator's JWT. `issue` signs who asked, for which tenant and what
 * the job may do. `authorise` verifies the signature, the age and the scope,
 * then re-checks the actor's access as it is now (an active TenantAdmin, or an
 * active, unexpired role at the school among `roles`), and returns a client on
 * a session tagged with the job's tenant. An expired operator token does not
 * stop the job; a revoked actor or a tampered context does.
 */
export class JobRunner {
  private readonly logger = new Logger(JobRunner.name);
  private readonly env: NodeJS.ProcessEnv;
  private readonly readIdentity: (tenantId: string, entityKey: string) => Promise<IdentityRow>;

  constructor(private readonly ddb: DynamoDBClientService, deps: JobRunnerDeps = {}) {
    this.env = deps.env ?? process.env;
    this.readIdentity = deps.readIdentity ?? identityReader(this.env);
  }

  issue(context: Pick<RequestContext, 'tenantId' | 'userId'>, scopes: string[]): SignedJobContext {
    return signJobContext({ tenantId: context.tenantId, actorUserId: context.userId, scopes }, this.env.JOB_CONTEXT_KEY);
  }

  async authorise(signed: unknown, grant: JobGrant): Promise<{ ctx: JobContext; client: DynamoDBDocumentClient }> {
    let ctx: JobContext;
    try {
      ctx = verifyJobContext(signed, this.env.JOB_CONTEXT_KEY, { scope: grant.scope });
    } catch (err: unknown) {
      const reason = err instanceof JobContextError ? err.reason : 'malformed';
      this.logger.warn({ action: 'job.context_refused', reason, scope: grant.scope });
      throw new ForbiddenException({ code: 'JOB_CONTEXT_REFUSED', reason });
    }
    if (!(await this.actorStillAllowed(ctx, grant))) {
      this.logger.warn({ action: 'job.actor_revoked', scope: grant.scope, schoolId: grant.schoolId });
      throw new ForbiddenException({ code: 'JOB_ACTOR_REVOKED', reason: 'actor-no-longer-allowed' });
    }
    return { ctx, client: await this.ddb.getClientForJob(ctx.tenantId) };
  }

  private async actorStillAllowed(ctx: JobContext, grant: JobGrant): Promise<boolean> {
    const user = await this.readIdentity(ctx.tenantId, `USER#${ctx.actorUserId}`);
    if (user?.globalRole === 'TenantAdmin' && (user.status === 'active' || user.status === undefined)) return true;
    const row = await this.readIdentity(ctx.tenantId, `USER#${ctx.actorUserId}#ROLE#${grant.schoolId}`);
    if (!row || row.isActive !== true) return false;
    if (typeof row.expiresAt === 'string' && new Date(row.expiresAt) <= new Date()) return false;
    const held = Array.isArray(row.roles) && row.roles.includes(row.role) ? (row.roles as string[]) : [row.role as string];
    return held.some((r) => grant.roles.includes(r));
  }
}

function identityReader(env: NodeJS.ProcessEnv): (tenantId: string, entityKey: string) => Promise<IdentityRow> {
  let doc: DynamoDBDocumentClient | undefined;
  return async (tenantId, entityKey) => {
    doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: env.AWS_REGION, maxAttempts: 3 }));
    const result = await doc.send(new GetCommand({
      TableName: env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
      Key: { tenantId, entityKey },
    }));
    return result.Item as IdentityRow;
  };
}
