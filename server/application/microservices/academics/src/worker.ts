import type { INestApplicationContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { AcademicsModule } from './academics.module';
import { StudentsService } from './students/students.service';
import { GuardianEmailSync, isUserEmailChangedEvent, type UserEmailChangedEnvelope } from './students/guardian-email-sync';
import { IemisImportJobsService } from './students/iemis-import-jobs.service';
import { IemisImportStagingService } from './students/iemis-import-staging.service';
import type { IemisImportJobMessage } from './students/academics-jobs-dispatcher.service';
import { HttpClientService } from '@app/http-client';
import { FinanceWebhooks, isFinanceWebhookJobMessage, type FinanceWebhookJobMessage } from './enrollment/finance-webhooks';
import type { OutboxHandler } from '@app/common-utils';
import { AcademicsOutbox, isOutboxDispatchMessage, type OutboxDispatchMessage } from './common/services/academics-outbox';
import { DynamoDBClientService } from './common/services/dynamodb-client.service';
import type { RequestContext } from './common/entities/base.entity';
import { PROVISION_GUARDIAN_PORTAL } from './students/guardian-portal-provisioning';
import { GuardianPortalProvisioner } from './students/guardian-portal-worker';
import { GUARDIAN_UNLINKED, GuardianUnlinkedPublisher } from './students/guardian-unlinked';
import { AccessExpiryHandler, GUARDIAN_ACCESS_EXPIRY, PORTAL_ACCESS_CHANGED, PortalAccessChangedPublisher } from './students/portal-access-lifecycle';
import { GradeLetterRederiver, REDERIVE_GRADE_LETTERS } from './grades/letter-rederive';
import { PUBLISH_SCHEDULED_CLASSWORK, ScheduledClassworkPublisher } from './classwork/scheduled-publish';
import { RESIDENTIAL_BACK_SAFE, RESIDENTIAL_LATE_BACK, ResidentialLateBackHandler } from './residential/residential-late-back';
import { RESIDENTIAL_ABSENT_LEADERS, ResidentialAbsentLeadersHandler } from './residential/residential-absence-alert';
import { MissingLadderHandler, TRANSPORT_MISSING_CLOSED, TRANSPORT_MISSING_STEP } from './transport/missing-ladder';
import { INQUIRY_FOLLOW_UP, InquiryFollowUpHandler } from './inquiries/inquiry-follow-up';
import { ABSENCE_AUTO_NOTICE, AbsenceAutoNoticeHandler } from './messaging/absence-notices/absence-auto-notice';
import { PAPER_EXPIRY_WARNING, PaperExpiryWarningHandler } from './record-documents/paper-expiry-warning';
import { SystemInboxAdapter } from './messaging/system/system-messages.service';
import { isStaffLeaveDecidedEvent, StaffLeaveNotice, type StaffLeaveDecidedEnvelope } from './messaging/staff-leave-notice';
import { PUSH_HELD, PushAdapter, PushHeldHandler } from './messaging/push/push-adapter';
import { TenantMetadataReaderService } from './common/services/tenant-metadata-reader.service';
import { ABSENCE_WHATSAPP_QUEUE, AbsenceWhatsappHandler } from './messaging/absence-whatsapp';
import { SystemMessagesService } from './messaging/system/system-messages.service';
import { NOTICE_GO_LIVE, NoticeGoLiveHandler } from './notices/notice-go-live';
import { NoticeAnnouncerService } from './notices/notice-announcer.service';
import { IdentityTableScheduleAuthority, PUBLISH_SCHEDULED_RESULTS, ScheduledResultsPublisher } from './results/results-schedule';
import { identityReader } from './common/services/job-runner';
import { ResultCardsService } from './results/result-cards.service';
import { WhatsappQueueAdapter } from './messaging/whatsapp/whatsapp-queue.service';
import { vapidKeyStore } from './messaging/push/vapid-keys';
import { S3Client } from '@aws-sdk/client-s3';
import { COLLECTOR_PHOTO_CHECK, CollectorPhotoRetention } from './collectors/collector-photo-retention';
import { AcademicAuditService } from './common/services/academic-audit.service';
import { MESSAGE_FANOUT, MessageFanout, MessagingQueue, isDeliveryChunkMessage, processDeliveryChunk, type ChannelAdapter, type DeliveryChannel, type DeliveryChunkMessage } from './messaging/delivery/message-delivery';

/**
 * Cost-redesign C3.11 — the SQS worker entry for the IEMIS import.
 * `queued` → load the staged rows, run executeIemisImportAsync (which
 * claims the job with a `queued`-only markRunning), delete the staged
 * rows. `running` → a duplicate delivery; drop it (the IEMIS janitor marks
 * stale runs failed after 30 min). Finished or unknown → drop.
 *
 * After the import returns the job is read back; a job still `queued` or
 * `running` means its final write failed, and the invocation ends with
 * `JobOutcomeError` so the functions-errors alarm fires (not a batch item
 * failure: the redelivery is dropped above, and the alarm budget has no slot
 * for a job-failure metric).
 *
 * ACAD-6.B06 — a `generic_import` message runs the generic import's
 * background job the same way (executeGenericImportAsync).
 *
 * CORE-3.B06 — a `finance_webhook` message is one queued finance billing call:
 * the worker makes it, and a failed call is a batch item failure, so SQS
 * redelivers it and, after maxReceiveCount, the DLQ alarm fires. Finance bills
 * once per enrollmentId, so a redelivery of a call that did land is harmless.
 *
 * CORE-5.B00 — an `outbox` message names an outbox item; the worker delivers
 * it (5.B08: `PROVISION_GUARDIAN_PORTAL`; 5.B14: `GUARDIAN_UNLINKED`). The outbox keeps its own attempts and backoff, so a failed delivery is
 * acknowledged here and retried by the sweep when due. The scheduled
 * `{ outboxSweep: true }` event runs that sweep.
 *
 * #1798 — a `messaging_chunk` message (from the messaging queue, its own event
 * source mapping) delivers one chunk of a send. A marker-write failure is a
 * batch item failure, so SQS redelivers the chunk; people already marked are
 * skipped.
 */
export interface WorkerDeps {
  getApp: () => Promise<INestApplicationContext>;
  logger?: Logger;
  /** Outbox handlers by kind. */
  outboxHandlers?: (app: INestApplicationContext) => Record<string, OutboxHandler>;
  /** Delivery channels by name; a channel with none records `channel_unavailable`. */
  channelAdapters?: (app: INestApplicationContext) => Partial<Record<DeliveryChannel, ChannelAdapter>>;
}
export type RecordOutcome = 'ran' | 'delivered' | 'dropped-duplicate' | 'dropped-finished' | 'dropped-unknown' | 'outbox' | 'messaging_chunk';
export interface OutboxSweepEvent { outboxSweep: true }

export class JobOutcomeError extends Error {}

export function createWorkerHandler(deps: WorkerDeps) {
  const logger = deps.logger ?? new Logger('worker');

  async function deliverFinanceWebhook(record: SQSRecord, msg: FinanceWebhookJobMessage): Promise<RecordOutcome> {
    const app = await deps.getApp();
    const webhooks = new FinanceWebhooks(app.get(HttpClientService, { strict: false }));
    const attempt = record.attributes?.ApproximateReceiveCount;
    try {
      await webhooks.post(msg.webhook, msg.body, msg.context);
    } catch (err: unknown) {
      const e = err as { message?: string; response?: { status?: number } };
      logger.warn({ action: 'worker.finance_webhook_failed', jobId: msg.jobId, webhook: msg.webhook, attempt, statusCode: e.response?.status, error: e.message });
      throw err;
    }
    logger.log({ action: 'worker.finance_webhook_delivered', jobId: msg.jobId, webhook: msg.webhook, attempt });
    return 'delivered';
  }

  const handlersFor = deps.outboxHandlers ?? (() => ({}));
  const outboxFor = (app: INestApplicationContext) => new AcademicsOutbox(app.get(DynamoDBClientService, { strict: false }));

  async function deliverOutbox(msg: OutboxDispatchMessage): Promise<RecordOutcome> {
    const app = await deps.getApp();
    const outcome = await outboxFor(app).deliver(msg, handlersFor(app));
    logger.log({ action: 'worker.outbox', outboxKey: msg.outboxKey, outcome });
    return 'outbox';
  }

  async function deliverChunk(msg: DeliveryChunkMessage): Promise<RecordOutcome> {
    const app = await deps.getApp();
    const adapters = deps.channelAdapters?.(app) ?? {};
    const result = await processDeliveryChunk(app.get(DynamoDBClientService, { strict: false }), msg, adapters);
    logger.log({ action: 'worker.messaging_chunk', sendRef: msg.sendRef, chunk: msg.chunk, ...result });
    return 'messaging_chunk';
  }

  async function processRecord(record: SQSRecord): Promise<RecordOutcome> {
    const parsed: unknown = JSON.parse(record.body);
    if ((parsed as { jobType?: string } | null)?.jobType === 'messaging_chunk') {
      if (!isDeliveryChunkMessage(parsed)) throw new Error(`malformed messaging_chunk message ${record.messageId}`);
      return deliverChunk(parsed);
    }
    if ((parsed as { jobType?: string } | null)?.jobType === 'outbox') {
      if (!isOutboxDispatchMessage(parsed)) throw new Error(`malformed outbox message ${record.messageId}`);
      return deliverOutbox(parsed);
    }
    if ((parsed as { jobType?: string } | null)?.jobType === 'finance_webhook') {
      if (!isFinanceWebhookJobMessage(parsed)) throw new Error(`malformed finance_webhook message ${record.messageId}`);
      return deliverFinanceWebhook(record, parsed);
    }
    const msg = parsed as IemisImportJobMessage;
    if (msg.version !== 1 || (msg.jobType !== 'iemis_import' && msg.jobType !== 'generic_import') || !msg.jobId || !msg.stagingKey) throw new Error(`malformed job message ${record.messageId}`);
    const context: RequestContext = { ...msg.context, tenantId: msg.tenantId } as RequestContext;
    const app = await deps.getApp();
    const jobs = app.get(IemisImportJobsService, { strict: false });
    const job = await jobs.get(msg.jobId, context);
    if (!job) { logger.warn({ action: 'worker.job_missing', jobId: msg.jobId }); return 'dropped-unknown'; }
    if (job.status === 'running') { logger.log({ action: 'worker.duplicate_delivery', jobId: msg.jobId }); return 'dropped-duplicate'; }
    if (job.status !== 'queued') { logger.log({ action: 'worker.already_finished', jobId: msg.jobId, status: job.status }); return 'dropped-finished'; }
    const staging = app.get(IemisImportStagingService, { strict: false });
    const rows = await staging.get(msg.stagingKey, context);
    const started = Date.now();
    const students = app.get(StudentsService, { strict: false });
    if (msg.jobType === 'generic_import') {
      await students.executeGenericImportAsync(msg.jobId, rows as unknown as Array<Record<string, unknown>>, msg.schoolId, context, msg.enrollInAcademicYearId);
    } else {
      await students.executeIemisImportAsync(msg.jobId, rows, msg.schoolId, context, msg.enrollInAcademicYearId);
    }
    await staging.delete(msg.stagingKey, context);
    logger.log({ action: 'worker.ran', jobId: msg.jobId, rows: rows.length, durationMs: Date.now() - started });
    const after = await jobs.get(msg.jobId, context);
    if (after && (after.status === 'queued' || after.status === 'running')) {
      throw new JobOutcomeError(`job ${msg.jobId} (${msg.jobType}) is still '${after.status}' after the import returned`);
    }
    return 'ran';
  }

  return async (event: SQSEvent | OutboxSweepEvent | UserEmailChangedEnvelope | StaffLeaveDecidedEnvelope): Promise<SQSBatchResponse> => {
    // CORE-13.B08 — identity's UserEmailChanged, delivered by its EventBridge
    // rule. A thrown error is retried by EventBridge, then dead-lettered.
    if (isUserEmailChangedEvent(event)) {
      const app = await deps.getApp();
      const outcome = await new GuardianEmailSync(app.get(DynamoDBClientService, { strict: false })).handle(event);
      logger.log({ action: 'worker.user_email_changed', outcome });
      return { batchItemFailures: [] };
    }
    if (isStaffLeaveDecidedEvent(event)) {
      const app = await deps.getApp();
      const outcome = await new StaffLeaveNotice(app.get(SystemMessagesService, { strict: false })).handle(event);
      logger.log({ action: 'worker.staff_leave_decided', outcome });
      return { batchItemFailures: [] };
    }
    if ('outboxSweep' in event && event.outboxSweep === true) {
      const app = await deps.getApp();
      const counts = await outboxFor(app).sweep(handlersFor(app));
      logger.log({ action: 'worker.outbox_sweep', ...counts });
      return { batchItemFailures: [] };
    }
    const batchItemFailures: SQSBatchItemFailure[] = [];
    for (const record of (event as SQSEvent).Records) {
      try {
        await processRecord(record);
      } catch (err) {
        if (err instanceof JobOutcomeError) {
          logger.error({ action: 'worker.job_outcome', messageId: record.messageId, error: err.message });
          throw err;
        }
        // Reported as a failure so SQS redelivers and, after maxReceiveCount,
        // the DLQ alarm fires; acking would lose the job silently. A
        // redelivery of a job that did start is dropped above.
        logger.error({ action: 'worker.record_error', messageId: record.messageId, error: err instanceof Error ? err.message : String(err) });
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };
}

let cachedApp: Promise<INestApplicationContext> | undefined;
export async function getApplicationContext(): Promise<INestApplicationContext> {
  cachedApp ??= NestFactory.createApplicationContext(AcademicsModule, { logger: ['error', 'warn', 'log'] });
  return cachedApp;
}

/** The outbox kinds this worker delivers (CORE-5.B08, 5.B14, ACAD-4.B06, ACAD-8.B08, #2381). */
export function productionOutboxHandlers(app: INestApplicationContext): Record<string, OutboxHandler> {
  const ddb = app.get(DynamoDBClientService, { strict: false });
  const provisioner = new GuardianPortalProvisioner(ddb);
  const unlinked = new GuardianUnlinkedPublisher(ddb);
  const accessChanged = new PortalAccessChangedPublisher(ddb);
  const accessExpiry = new AccessExpiryHandler(ddb);
  const letters = new GradeLetterRederiver(ddb);
  const scheduledClasswork = new ScheduledClassworkPublisher(ddb);
  const fanout = new MessageFanout(new MessagingQueue());
  const absenceWhatsapp = new AbsenceWhatsappHandler(ddb, app.get(SystemMessagesService, { strict: false }));
  const noticeGoLive = new NoticeGoLiveHandler(ddb, app.get(NoticeAnnouncerService, { strict: false }));
  const pushHeld = new PushHeldHandler(ddb, new PushAdapter(ddb, vapidKeyStore));
  const inquiryFollowUp = new InquiryFollowUpHandler(ddb, app.get(SystemMessagesService, { strict: false }));
  const absenceAutoNotice = new AbsenceAutoNoticeHandler(ddb, app.get(SystemMessagesService, { strict: false }));
  const scheduledResults = new ScheduledResultsPublisher(
    ddb,
    app.get(ResultCardsService, { strict: false }),
    new IdentityTableScheduleAuthority(identityReader(process.env)),
    app.get(SystemMessagesService, { strict: false }),
  );
  const lateBack = new ResidentialLateBackHandler(ddb, app.get(SystemMessagesService, { strict: false }));
  const absentLeaders = new ResidentialAbsentLeadersHandler(ddb);
  const missing = new MissingLadderHandler(ddb, app.get(SystemMessagesService, { strict: false }));
  const paperExpiry = new PaperExpiryWarningHandler(ddb, app.get(SystemMessagesService, { strict: false }));
  const collectorPhotos = new CollectorPhotoRetention(ddb, app.get(AcademicAuditService, { strict: false }), new S3Client({}));
  return {
    [PROVISION_GUARDIAN_PORTAL]: async (item) => {
      await provisioner.handle(item);
    },
    [GUARDIAN_UNLINKED]: async (item) => {
      await unlinked.handle(item);
    },
    // CORE-11.B01 — portal access moves or ends with the student.
    [PORTAL_ACCESS_CHANGED]: async (item) => {
      await accessChanged.handle(item);
    },
    [GUARDIAN_ACCESS_EXPIRY]: async (item) => {
      await accessExpiry.handle(item);
    },
    // ACAD-4.B06 — letters follow a changed default grading policy.
    [REDERIVE_GRADE_LETTERS]: async (item) => {
      await letters.handle(item);
    },
    // ACAD-8.B08 — a scheduled classwork item is published when due.
    [PUBLISH_SCHEDULED_CLASSWORK]: async (item) => {
      await scheduledClasswork.handle(item);
    },
    // #1798 — an absence send's families go on the WhatsApp tap queue.
    [ABSENCE_WHATSAPP_QUEUE]: async (item) => {
      await absenceWhatsapp.handle(item);
    },
    // #1798 — a scheduled notice is announced to families when it goes live.
    [NOTICE_GO_LIVE]: async (item) => {
      await noticeGoLive.handle(item);
    },
    // #2434 — each step of a Missing case, and word to those alerted when it closes.
    [TRANSPORT_MISSING_STEP]: async (item) => {
      await missing.step(item);
    },
    [TRANSPORT_MISSING_CLOSED]: async (item) => {
      await missing.closed(item);
    },
    // #1938 — the assigned staff member is reminded on an inquiry's follow-up day.
    // #2498 — at the school's send time, families of students still absent are told; a late arrival gets a correction.
    [ABSENCE_AUTO_NOTICE]: async (item) => {
      await absenceAutoNotice.handle(item);
    },
    [INQUIRY_FOLLOW_UP]: async (item) => {
      await inquiryFollowUp.handle(item);
    },
    // #2388 — a paper's owner and its managers are warned 60 and 30 days before it runs out.
    [PAPER_EXPIRY_WARNING]: async (item) => {
      await paperExpiry.handle(item);
    },
    // The principal and admins are told when a boarder is marked absent at roll call.
    [RESIDENTIAL_ABSENT_LEADERS]: async (item) => {
      await absentLeaders.handle(item);
    },
    // #2439 — wardens and guardians are told when a boarder is not back from a pass.
    [RESIDENTIAL_LATE_BACK]: async (item) => {
      await lateBack.handle(item);
    },
    [RESIDENTIAL_BACK_SAFE]: async (item) => {
      await lateBack.backSafe(item);
    },
    // #1798 — one send becomes its delivery chunks on the messaging queue.
    [MESSAGE_FANOUT]: async (item) => {
      await fanout.handle(item);
    },
    // #2370 — a push held over the person's quiet hours goes out when they end.
    [PUSH_HELD]: async (item) => {
      await pushHeld.handle(item);
    },
    // #2381 — an exam's results publish at the time set for them.
    [PUBLISH_SCHEDULED_RESULTS]: async (item) => {
      await scheduledResults.handle(item);
    },
    // #2431 — a collector's photo is deleted 30 days after it stops being needed.
    [COLLECTOR_PHOTO_CHECK]: async (item) => {
      await collectorPhotos.handle(item);
    },
  };
}

/** The delivery channels this worker runs (#1798): in-app, browser push and the WhatsApp tap queue for system messages. */
export function productionChannelAdapters(app: INestApplicationContext): Partial<Record<DeliveryChannel, ChannelAdapter>> {
  const ddb = app.get(DynamoDBClientService, { strict: false });
  const metadata = new TenantMetadataReaderService();
  const tenantTag = async (tenantId: string) => (await metadata.getTenantMetadata(tenantId)).tenantTag;
  return { in_app: new SystemInboxAdapter(ddb), push: new PushAdapter(ddb, vapidKeyStore, undefined, undefined, tenantTag), whatsapp: new WhatsappQueueAdapter(ddb) };
}

export const workerHandler = createWorkerHandler({ getApp: getApplicationContext, outboxHandlers: productionOutboxHandlers, channelAdapters: productionChannelAdapters });
