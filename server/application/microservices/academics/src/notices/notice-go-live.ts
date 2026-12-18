import { Logger } from '@nestjs/common';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { NoticeEntity } from './notices.service';
import type { NoticeAnnouncerService } from './notice-announcer.service';

export const NOTICE_GO_LIVE = 'NOTICE_GO_LIVE';

export interface NoticeGoLivePayload extends Record<string, unknown> {
  schoolId: string;
  noticeId: string;
  publishAt: string;
}

/** The outbox item that announces a scheduled notice when its time comes (the sweep runs every five minutes). */
export function noticeGoLiveItem(tenantId: string, payload: NoticeGoLivePayload, now: Date = new Date()): OutboxItem<NoticeGoLivePayload> {
  const item = newOutboxItem<NoticeGoLivePayload>(tenantId, NOTICE_GO_LIVE, payload, now);
  return { ...item, nextAttemptAt: payload.publishAt, gsi15sk: payload.publishAt };
}

/**
 * Announces a scheduled notice once it is live, from the notice as it stands at
 * that moment: a notice withdrawn, deleted, rescheduled (its new time has its
 * own item) or turned into a staff notice is left alone, and edited text is
 * what families get. An early delivery throws so the outbox retries it later;
 * a failed announcement throws too, and the per-notice dedupe key keeps a retry
 * from sending twice.
 */
export class NoticeGoLiveHandler {
  private readonly logger = new Logger(NoticeGoLiveHandler.name);

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getItem'>,
    private readonly announcer: Pick<NoticeAnnouncerService, 'announceOrThrow'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(item: OutboxItem): Promise<'announced' | 'skipped'> {
    const p = item.payload as Partial<NoticeGoLivePayload>;
    if (!p.schoolId || !p.noticeId || !p.publishAt) {
      this.logger.error({ action: 'notices.go_live.malformed', outboxKey: item.entityKey });
      return 'skipped';
    }
    const at = this.now();
    if (Date.parse(p.publishAt) > at.getTime()) throw new Error(`scheduled for ${p.publishAt}, not due`);
    const notice = await this.ddb.getItem<NoticeEntity>(this.ddb.getSystemClient(), item.tenantId, EntityKeyBuilder.notice(p.schoolId, p.noticeId));
    if (!notice || notice.isActive === false || notice.status !== 'published' || notice.publishAt !== p.publishAt) {
      this.logger.log({ action: 'notices.go_live.skipped', noticeId: p.noticeId });
      return 'skipped';
    }
    if (notice.expiresAt && notice.expiresAt <= at.toISOString()) return 'skipped';
    const context = { tenantId: item.tenantId, userId: 'system:notice-go-live', jwtToken: '' } as RequestContext;
    await this.announcer.announceOrThrow(notice, context, at);
    this.logger.log({ action: 'notices.go_live.announced', noticeId: p.noticeId });
    return 'announced';
  }
}
