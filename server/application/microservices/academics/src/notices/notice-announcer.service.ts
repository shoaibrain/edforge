import { Injectable, Logger } from '@nestjs/common';
import { decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { familyRecipients, skippedRecipients } from '../messaging/family-recipients';
import type { NoticeAudienceEntity, NoticeEntity } from './notices.service';

/** One system-message send takes at most this many recipients. */
const SEND_CAP = 3000;

/**
 * #1798 — tells families when a notice is published: an in-app message and a
 * push, to the guardians (and portal-enabled students) of the students the
 * notice reaches, by the same rule the notice board uses to show it (no filter
 * is every student; a grade, classroom, tag or group filter is any of them),
 * and only those `familyRecipients` allows.
 * A staff notice is not announced here. The message carries the notice's own
 * title and text, which the school wrote for families; it is sent once per
 * notice (the dedupe key is the notice), and a failure here never fails the
 * publish. A notice scheduled for later is announced when its time comes by
 * the go-live job (notice-go-live.ts), from the notice as it stands then: a
 * message queued at scheduling time would keep stale text and could not be
 * called back if the school withdrew or edited the notice first.
 */
@Injectable()
export class NoticeAnnouncerService {
  private readonly logger = new Logger(NoticeAnnouncerService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly identity: IdentityClientService,
    private readonly systemMessages: SystemMessagesService,
  ) {}

  /** Announces a notice that is live now. A failure is logged and never thrown: it must not fail a publish. */
  async announce(notice: NoticeEntity, context: RequestContext, now: Date = new Date()): Promise<void> {
    try {
      await this.announceOrThrow(notice, context, now);
    } catch (err) {
      this.logger.warn({ action: 'notices.announce_failed', noticeId: notice.noticeId, error: err instanceof Error ? err.message : 'unknown' });
    }
  }

  /** The same, but a failure throws so the go-live job is retried; the dedupe key makes a retry safe. */
  async announceOrThrow(notice: NoticeEntity, context: RequestContext, now: Date = new Date()): Promise<void> {
    if (notice.audience === 'staff' || notice.status !== 'published') return;
    if (notice.publishAt && new Date(notice.publishAt) > now) return;
    const recipients = await this.recipients(notice, context, now);
    for (let i = 0; i * SEND_CAP < recipients.length; i++) {
      await this.systemMessages.send({ tenantId: context.tenantId }, {
        schoolId: notice.schoolId, source: 'notices.published', dedupeKey: `${notice.noticeId}:${i}`, category: 'notice',
        recipients: recipients.slice(i * SEND_CAP, (i + 1) * SEND_CAP),
        title: notice.title.slice(0, 120), body: notice.body.slice(0, 1000), link: `/notices/${notice.noticeId}`,
        channels: ['in_app', 'push'],
      });
    }
  }

  private async recipients(n: NoticeEntity, context: RequestContext, now: Date): Promise<string[]> {
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const filtered = !!(n.gradeLevels || n.sectionIds || n.tagIds || n.groupIds);

    const targeted = new Set<string>();
    if ((n.tagIds || n.groupIds) && n.audienceGen) {
      const rows = await queryEveryPage<NoticeAudienceEntity>(async (startKey, pageSize) => {
        const r = await this.ddb.query<NoticeAudienceEntity>(client, tenantId, EntityKeyBuilder.noticeAudiencePrefix(n.schoolId, n.noticeId), undefined, undefined, undefined, pageSize, startKey);
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }, 100);
      for (const row of rows) if (row.gen === n.audienceGen) targeted.add(row.studentId);
    }

    const inSections = new Set<string>();
    if (n.sectionIds?.length) {
      const today = localIsoDate(await this.identity.getTenantTimezone(context));
      for (const sectionId of n.sectionIds) {
        const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
          const r = await this.ddb.query<SectionEnrollment>(client, tenantId, `SEC_ENROLL#${n.schoolId}#${sectionId}#`, undefined, undefined, undefined, pageSize, startKey);
          return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
        }, 100);
        for (const e of rows) {
          const began = (e.beginDate ?? e.enrolledAt)?.slice(0, 10);
          if (e.isActive !== false && (!began || began <= today)) inSections.add(e.studentId);
        }
      }
    }

    const students = await queryEveryPage<Student>(async (startKey, pageSize) => {
      const r = await this.ddb.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, n.schoolId), 'STUDENT#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'STUDENT' }, undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 500);

    const reached = students.filter((s) => !filtered
      || targeted.has(s.studentId) || inSections.has(s.studentId)
      || (!!n.gradeLevels && !!s.currentGradeLevel && n.gradeLevels.includes(s.currentGradeLevel)));
    const recipients = familyRecipients(reached, { includeStudent: true, schoolId: n.schoolId });
    this.logger.log({ action: 'notices.announce_recipients', sent: recipients.length, skipped: skippedRecipients(reached, n.schoolId) });
    return recipients;
  }
}
