import { Injectable, Logger } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import type { SkippedRecipients } from '../messaging/family-recipients';
import type { NoticeEntity } from './notices.service';
import { NoticeAudienceResolver } from './notice-audience';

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
  readonly audience: NoticeAudienceResolver;

  constructor(
    ddb: DynamoDBClientService,
    identity: IdentityClientService,
    private readonly systemMessages: SystemMessagesService,
  ) {
    this.audience = new NoticeAudienceResolver(ddb, identity);
  }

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
    let skipped: SkippedRecipients | undefined;
    const recipients = (await this.audience.families(notice, context, (s) => { skipped = s; })).map((m) => m.party);
    this.logger.log({ action: 'notices.announce_recipients', sent: recipients.length, skipped });
    for (let i = 0; i * SEND_CAP < recipients.length; i++) {
      await this.systemMessages.send({ tenantId: context.tenantId }, {
        schoolId: notice.schoolId, source: 'notices.published', dedupeKey: `${notice.noticeId}:${i}`, category: 'notice',
        recipients: recipients.slice(i * SEND_CAP, (i + 1) * SEND_CAP),
        pushTitle: 'New notice from school',
        title: notice.title.slice(0, 120), body: notice.body.slice(0, 1000), link: `/notices/${notice.noticeId}`,
        channels: ['in_app', 'push'],
      });
    }
  }
}
