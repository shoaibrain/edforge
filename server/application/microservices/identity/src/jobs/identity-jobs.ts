import type { INestApplicationContext } from '@nestjs/common';
import { HttpException, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createParentAccountSchema } from '@aibrains/shared-types';
import {
  GUARDIAN_PROVISION_SCOPE,
  GUARDIAN_PROVISION_ROLES,
  JobContextError,
  jobActorAllowed,
  recordCoreMetric,
  recordIamFailure,
  verifyJobContext,
  type IdentityJobResult,
  type JobContext,
  type ProvisionGuardianPortalJob,
} from '@app/common-utils';
import { IdentityModule } from '../identity.module';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { PeopleAuditService } from '../common/services/people-audit.service';
import { UsersService } from '../users/users.service';
import { runAsJob } from '../common/job-scope';
import { GuardianUnlinkedConsumer, isGuardianUnlinkedEvent, type UnlinkedOutcome } from './guardian-unlinked.consumer';
import { isPortalAccessChangedEvent, PortalAccessChangedConsumer, type AccessChangeOutcome } from './portal-access-changed.consumer';
import { IdentityOutbox } from '../common/services/identity-outbox';
import { USER_EMAIL_CHANGED, UserEmailChangedPublisher } from '../users/email-change';
import { STAFF_LEAVE_DECIDED, StaffLeaveDecidedPublisher } from '../leave/leave-decided';
import { LOGIN_REISSUE_FOLLOW_UP, LOGIN_REISSUE_STRAGGLERS, LoginReissueService } from '../users/login-reissue.service';
import { AuthService } from '../auth/auth.service';
import { StaffAccountEffects } from '../staff/staff-account-effects';
import { STAFF_LOGIN_UNLINKED, type StaffLoginUnlinkedPayload } from '../staff/staff-login-unlinked';
import { StaffStatusEventPublisher } from '../staff/staff-status-event';
import { staffLifecycleOutboxHandlers } from '../staff/staff-lifecycle-outbox';
import { StaffLifecycleService } from '../staff/staff-lifecycle.service';
import { REPAIR_ACTOR, isRepairStaffLifecycleJob, type RepairStaffLifecycleJob, type RepairStaffLifecycleResult } from '../staff/staff-lifecycle-repair';
import type { OutboxOutcome } from '@app/common-utils';
import type { GlobalRole, RequestContext } from '../common/entities/base.entity';

/**
 * CORE-5.B08 — the identity jobs function (`index.jobsHandler`). The academics
 * worker invokes it with a signed job context (5.B01). It verifies the
 * signature, age and scope with the shared key, re-checks that the actor may
 * still provision at the school, and then runs the same `createParentAccount`
 * the HTTP route runs, on a session tagged with the job's tenant. A refusal
 * comes back as `{ ok: false, retryable: false }` for the caller to record; a
 * server-side failure is `retryable: true` or a thrown error, and the caller
 * retries.
 *
 * CORE-5.B14 — the same function is the target of the `GuardianUnlinked`
 * EventBridge rule (identity's event consumer).
 *
 * CORE-6.B10 — and of the staff lifecycle repair script's invocations.
 */
export interface JobsDeps {
  getApp: () => Promise<INestApplicationContext>;
  env?: NodeJS.ProcessEnv;
}

const refused = (code: string, status: number, retryable = false): IdentityJobResult => ({ ok: false, code, status, retryable });

function isProvisionJob(event: unknown): event is ProvisionGuardianPortalJob {
  const e = event as Partial<ProvisionGuardianPortalJob> | null;
  return !!e && e.version === 1 && e.command === 'provisionGuardianPortal' && !!e.job && typeof e.input === 'object' && e.input !== null;
}

export function createIdentityJobsHandler(deps: JobsDeps) {
  const env = deps.env ?? process.env;
  const logger = new Logger('identity-jobs');

  const unlinked = new GuardianUnlinkedConsumer(deps.getApp, env);
  const accessChanged = new PortalAccessChangedConsumer(deps.getApp, env);

  /** CORE-6.B04 — the scheduled identity outbox sweep: each item runs in its own tenant's job scope. */
  async function sweepOutbox(): Promise<Record<OutboxOutcome, number>> {
    const app = await deps.getApp();
    const ddb = app.get(DynamoDBClientService, { strict: false });
    const effects = new StaffAccountEffects(ddb, app.get(UsersService, { strict: false }), app.get(AuthService, { strict: false }));
    const emailChanged = new UserEmailChangedPublisher(env);
    const leaveDecided = new StaffLeaveDecidedPublisher(env);
    const counts = await new IdentityOutbox(ddb).sweep({
      ...staffLifecycleOutboxHandlers({
        effects: () => effects,
        lifecycle: () => app.get(StaffLifecycleService, { strict: false }),
        events: new StaffStatusEventPublisher(env),
        run: runAsJob,
        contextFor: (tenantId, actorUserId) => ({ tenantId, userId: actorUserId, email: '', globalRole: 'TenantAdmin', jwtToken: '' }),
      }),
      // CORE-13.B08 — a Cognito email change, on to academics' guardian copies.
      [USER_EMAIL_CHANGED]: async (item) => { await emailChanged.handle(item); },
      [STAFF_LEAVE_DECIDED]: async (item) => { await leaveDecided.handle(item); },
      // A login moved to a new email: the old Cognito user goes, the invitation goes out.
      [LOGIN_REISSUE_FOLLOW_UP]: (item) => runAsJob(item.tenantId, () => app.get(LoginReissueService, { strict: false }).followUp(item)),
      // A login taken off a staff record loses its staff access.
      [STAFF_LOGIN_UNLINKED]: (item) => runAsJob(item.tenantId, () => {
        const { userId, actorUserId } = item.payload as StaffLoginUnlinkedPayload;
        return app.get(UsersService, { strict: false })
          .endUnlinkedStaffLoginAccess(userId, { tenantId: item.tenantId, userId: actorUserId, email: '', globalRole: 'TenantAdmin', jwtToken: '' });
      }),
      // Ten minutes later: rows a concurrent writer put under the old user id move to the new one.
      [LOGIN_REISSUE_STRAGGLERS]: (item) => runAsJob(item.tenantId, () => app.get(LoginReissueService, { strict: false }).moveStragglers(item)),
    });
    logger.log({ action: 'identity_job.outbox_sweep', ...counts });
    return counts;
  }

  /** CORE-6.B10 — one staff member from the owner-reviewed repair list, as the system actor. */
  async function repairStaff(job: RepairStaffLifecycleJob): Promise<RepairStaffLifecycleResult> {
    return runAsJob(job.tenantId, async (): Promise<RepairStaffLifecycleResult> => {
      const app = await deps.getApp();
      const context: RequestContext = { tenantId: job.tenantId, userId: REPAIR_ACTOR, email: '', globalRole: 'TenantAdmin', jwtToken: '' };
      try {
        const result = await app.get(StaffLifecycleService, { strict: false }).repair(job.staffId, context, { dryRun: job.dryRun });
        logger.log({ action: 'identity_job.staff_lifecycle_repair', outcome: result.outcome, effects: result.plan.effects.length });
        return { ok: true, outcome: result.outcome, effects: result.plan.effects.map((e) => e.kind) };
      } catch (err: unknown) {
        if (!(err instanceof HttpException)) throw err;
        const status = err.getStatus();
        const body = err.getResponse() as { code?: string } | string;
        const code = typeof body === 'object' && body?.code ? body.code : `HTTP_${status}`;
        logger.warn({ action: 'identity_job.staff_lifecycle_repair_refused', status, code });
        return { ok: false, code, status, retryable: status >= 500 };
      }
    });
  }

  return async (event: unknown): Promise<IdentityJobResult | UnlinkedOutcome | AccessChangeOutcome | Record<OutboxOutcome, number> | RepairStaffLifecycleResult> => {
    if ((event as { outboxSweep?: boolean } | null)?.outboxSweep === true) return sweepOutbox();
    if (isRepairStaffLifecycleJob(event)) return repairStaff(event);
    // CORE-5.B14 — the EventBridge rule delivers GuardianUnlinked here too.
    if (isGuardianUnlinkedEvent(event)) return unlinked.handle(event);
    // CORE-11.B01 — and PortalAccessChanged (transfer, or the end of a POL-05 window).
    if (isPortalAccessChangedEvent(event)) return accessChanged.handle(event);
    if (!isProvisionJob(event)) return refused('MALFORMED_JOB', 400);
    const input = createParentAccountSchema.safeParse(event.input);
    if (!input.success) return refused('INVALID_GUARDIAN', 400);

    let ctx: JobContext;
    try {
      ctx = verifyJobContext(event.job, env.JOB_CONTEXT_KEY, { scope: GUARDIAN_PROVISION_SCOPE });
    } catch (err: unknown) {
      const reason = err instanceof JobContextError ? err.reason : 'malformed';
      logger.warn({ action: 'identity_job.context_refused', reason });
      return reason === 'no-key' ? refused('JOB_CONTEXT_KEY_MISSING', 500, true) : refused('JOB_CONTEXT_REFUSED', 403);
    }

    return runAsJob(ctx.tenantId, async () => {
      const app = await deps.getApp();
      const ddb = app.get(DynamoDBClientService, { strict: false });
      const client = await ddb.getClient(ctx.tenantId, '');
      const read = (tenantId: string, key: string) => ddb.getItem<Record<string, unknown>>(client, tenantId, key);
      if (!(await jobActorAllowed(read, ctx, { schoolId: input.data.schoolId, roles: GUARDIAN_PROVISION_ROLES }))) {
        logger.warn({ action: 'identity_job.actor_refused', schoolId: input.data.schoolId });
        return refused('JOB_ACTOR_REVOKED', 403);
      }
      const actor = await read(ctx.tenantId, `USER#${ctx.actorUserId}`);
      const context: RequestContext = {
        tenantId: ctx.tenantId,
        userId: ctx.actorUserId,
        email: typeof actor?.email === 'string' ? actor.email : '',
        globalRole: (actor?.globalRole as GlobalRole | undefined) ?? 'TenantUser',
        jwtToken: '',
      };

      try {
        const account = await app.get(UsersService, { strict: false }).createParentAccount(input.data, context);
        await new PeopleAuditService(ddb).record(context, {
          action: 'GUARDIAN_PORTAL_PROVISIONED',
          target: { type: 'USER', id: account.userId },
          subject: { userId: account.userId, schoolId: input.data.schoolId, studentId: input.data.studentId },
          after: { reused: account.reused === true, inviteSent: account.inviteSent === true },
          reason: 'queued guardian portal provisioning',
        });
        logger.log({ action: 'identity_job.provisioned', schoolId: input.data.schoolId, reused: account.reused === true });
        return { ok: true, userId: account.userId, reused: account.reused === true, inviteSent: account.inviteSent === true };
      } catch (err: unknown) {
        if (!(err instanceof HttpException)) throw err;
        const status = err.getStatus();
        const body = err.getResponse() as { code?: string } | string;
        const code = typeof body === 'object' && body?.code ? body.code : `HTTP_${status}`;
        // A placeholder guardian email is a data gap the school fixes, not a permissions failure: it must not page anyone.
        // So is a guardian who may already be here: a job cannot ask, so an admin invites them from the screen.
        if (code === 'EMAIL_NOT_DELIVERABLE' || code.startsWith('SAME_PERSON_')) recordCoreMetric('GuardianProvisionSkipped', { Service: 'identity', code });
        else recordIamFailure('GuardianProvisionRefused', 'identity', { code });
        logger.warn({ action: 'identity_job.refused', status, code });
        return refused(code, status, status >= 500 || code === 'SAME_PERSON_BEING_ADDED');
      }
    });
  };
}

let cachedApp: Promise<INestApplicationContext> | undefined;
async function getApplicationContext(): Promise<INestApplicationContext> {
  cachedApp ??= NestFactory.createApplicationContext(IdentityModule, { logger: ['error', 'warn', 'log'] });
  return cachedApp;
}

export const jobsHandler = createIdentityJobsHandler({ getApp: getApplicationContext });
