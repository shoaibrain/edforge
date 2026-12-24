import { Logger } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { ChannelAdapter, ChannelOutcome, DeliveryTarget } from '../delivery/message-delivery';
import { endpointHash, isPushEndpoint, type MessagePrefsEntity, type PushSubscriptionEntity, MAX_PUSH_SUBSCRIPTIONS } from '../prefs/message-prefs.service';
import { inQuietHours } from '../prefs/quiet-hours';
import type { SystemMessageEntity } from '../system/system-messages.service';
import { VAPID_SUBJECT, type VapidKeyStore } from './vapid-keys';
import { encryptPushPayload, vapidAuthorization } from './web-push';
import { testSinkActive, testSinkRow } from '@app/common-utils';

type Ddb = Pick<DynamoDBClientService, 'getSystemClient' | 'getItem' | 'query' | 'deleteItem' | 'putItem'>;
type Fetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: Buffer; redirect: 'manual'; signal: AbortSignal }) => Promise<{ status: number }>;

const SEND_TIMEOUT_MS = 5000;
/** A push the device was off for is dropped after this long: a stale "bus is late" does harm. */
const PUSH_TTL_SECONDS = 6 * 3600;
const BODY_MAX = 500;

/**
 * The `push` channel (#1798): one browser push per registered device of the
 * party, for system messages. A person who turned push off, muted the
 * category, is in quiet hours, or has no device is `skipped` (the message
 * still waits in their inbox). A device whose push service answers 404 or 410
 * is gone and its subscription is removed. Nothing is retried: the delivery
 * marker already stops a second send, and a push service outage must not turn
 * into repeats.
 *
 * The endpoint is checked against the push-service host list again here, the
 * request never follows a redirect, and it times out, so a stored row can
 * never aim the worker at an arbitrary address.
 */
export class PushAdapter implements ChannelAdapter {
  readonly channel = 'push' as const;
  private readonly logger = new Logger('PushAdapter');

  constructor(
    private readonly ddb: Ddb,
    private readonly keys: Pick<VapidKeyStore, 'get'>,
    private readonly fetchFn: Fetch = (url, init) => fetch(url, { ...init, body: new Uint8Array(init.body) }),
    private readonly now: () => Date = () => new Date(),
    /** #2398 — the tenant's METADATA tag; with `acadTestSinkPush` on, an `internal-` tenant's pushes go to the test sink. */
    private readonly tenantTag: (tenantId: string) => Promise<string | undefined> = async () => undefined,
  ) {}

  async deliver(target: DeliveryTarget): Promise<ChannelOutcome> {
    if (!target.sendRef.startsWith('send:')) return { status: 'skipped', reason: 'not_a_system_message' };
    if (target.party.startsWith('family:')) return { status: 'skipped', reason: 'whatsapp_only' };
    const client = this.ddb.getSystemClient();
    const prefs = await this.ddb.getItem<MessagePrefsEntity>(client, target.tenantId, EntityKeyBuilder.messagePrefs(target.party));
    if (prefs && prefs.push === false) return { status: 'skipped', reason: 'push_off' };

    const sendId = target.sendRef.slice('send:'.length);
    const item = await this.ddb.getItem<SystemMessageEntity>(client, target.tenantId, EntityKeyBuilder.systemMessage(target.schoolId, sendId));
    if (!item) return { status: 'skipped', reason: 'message_missing' };
    if (prefs?.mutedCategories?.includes(item.category)) return { status: 'skipped', reason: 'category_muted' };
    if (inQuietHours(prefs?.quietHours, prefs?.timeZone, this.now())) return { status: 'skipped', reason: 'quiet_hours' };

    const subs = await this.ddb.query<PushSubscriptionEntity>(client, target.tenantId, EntityKeyBuilder.pushSubscriptionPrefix(target.party), undefined, undefined, undefined, MAX_PUSH_SUBSCRIPTIONS + 5);
    if (await testSinkActive('acadTestSinkPush', target.tenantId, () => this.tenantTag(target.tenantId))) {
      await this.ddb.putItem(client, testSinkRow(target.tenantId, {
        channel: 'push', to: target.party, template: message.category, ref: message.sendId, subject: message.title, devices: subs.items.length,
      }, this.now()));
      return { status: 'sent' };
    }
    if (subs.items.length === 0) return { status: 'skipped', reason: 'no_subscription' };

    const keys = await this.keys.get();
    if (!keys) return { status: 'skipped', reason: 'push_not_configured' };

    // A lock screen is public: with acadPushTitleOnly the push carries the title, the link and the collapse tag, never the body.
    const payload = Buffer.from(JSON.stringify(
      (await academicFlagOn('acadPushTitleOnly', item.tenantId))
        ? { title: item.title, ...(item.link ? { link: item.link } : {}), tag: item.sendId }
        : {
            title: item.title,
            body: item.body.length > BODY_MAX ? `${item.body.slice(0, BODY_MAX - 1)}…` : item.body,
            ...(item.link ? { link: item.link } : {}),
            category: item.category,
            tag: item.sendId,
          },
    ));

    let sent = 0;
    let lastFailure = 'push_failed';
    for (const sub of subs.items) {
      if (!isPushEndpoint(sub.endpoint)) {
        await this.drop(client, target, sub);
        continue;
      }
      try {
        const res = await this.fetchFn(sub.endpoint, {
          method: 'POST',
          headers: {
            Authorization: vapidAuthorization(sub.endpoint, VAPID_SUBJECT, keys),
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: String(PUSH_TTL_SECONDS),
            Urgency: 'normal',
          },
          body: encryptPushPayload({ p256dh: sub.p256dh, auth: sub.auth }, payload),
          redirect: 'manual',
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (res.status >= 200 && res.status < 300) sent++;
        else if (res.status === 404 || res.status === 410) await this.drop(client, target, sub);
        else lastFailure = `push_http_${res.status}`;
      } catch (err) {
        lastFailure = err instanceof Error && err.name === 'TimeoutError' ? 'push_timeout' : 'push_error';
        this.logger.warn({ action: 'messaging.push_error', error: err instanceof Error ? err.name : 'unknown' });
      }
    }
    return sent > 0 ? { status: 'sent' } : { status: 'failed', reason: lastFailure };
  }

  private async drop(client: ReturnType<Ddb['getSystemClient']>, target: DeliveryTarget, sub: PushSubscriptionEntity): Promise<void> {
    await this.ddb.deleteItem(client, target.tenantId, EntityKeyBuilder.pushSubscription(target.party, endpointHash(sub.endpoint))).catch(() => undefined);
  }
}
