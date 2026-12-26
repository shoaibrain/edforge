import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { newOutboxItem, type OutboxItem } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { ChannelAdapter, ChannelOutcome, DeliveryTarget } from '../delivery/message-delivery';
import { endpointHash, isPushEndpoint, type MessagePrefsEntity, type PushSubscriptionEntity, MAX_PUSH_SUBSCRIPTIONS } from '../prefs/message-prefs.service';
import { inQuietHours, quietHoursEnd } from '../prefs/quiet-hours';
import { isRestrictedGuardian } from '../family-recipients';
import { loadContactBlock } from '../contact-block';
import { PUSH_TITLES, TIME_CRITICAL_CATEGORIES, messageChild, survivingStudent, type SystemMessageEntity } from '../system/system-messages.service';
import { VAPID_SUBJECT, type VapidKeyStore } from './vapid-keys';
import { encryptPushPayload, vapidAuthorization } from './web-push';
import { testSinkActive, testSinkRow } from '@app/common-utils';

type Ddb = Pick<DynamoDBClientService, 'getSystemClient' | 'getItem' | 'query' | 'deleteItem' | 'putItem'> & Partial<Pick<DynamoDBClientService, 'getTableName'>>;
type Fetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: Buffer; redirect: 'manual'; signal: AbortSignal }) => Promise<{ status: number }>;

const SEND_TIMEOUT_MS = 5000;
/** A push the device was off for is dropped after this long: a stale "bus is late" does harm. */
const PUSH_TTL_SECONDS = 6 * 3600;
/** A held push is held again at most this often (the person moved their window meanwhile), then dropped. */
const MAX_HOLDS = 2;

export const PUSH_HELD = 'PUSH_HELD';

export interface PushHeldPayload extends Record<string, unknown> {
  schoolId: string;
  sendRef: string;
  party: string;
  /** How many times this push has been held so far. */
  holds: number;
}

/** The outbox row that sends a push held over quiet hours; its id is fixed per push and hold, so a repeat writes nothing new. */
export function pushHeldItem(tenantId: string, payload: PushHeldPayload, at: Date, now: Date = new Date()): OutboxItem<PushHeldPayload> {
  const h = createHash('sha256').update(`${tenantId}\u0000${payload.sendRef}\u0000${payload.party}\u0000${payload.holds}`).digest('hex');
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  const item = newOutboxItem<PushHeldPayload>(tenantId, PUSH_HELD, payload, now, id);
  item.nextAttemptAt = at.toISOString();
  item.gsi15sk = item.nextAttemptAt;
  return item;
}

/**
 * The `push` channel (#1798): one browser push per registered device of the
 * party, for system messages. A person who turned push off, muted the
 * category, is in quiet hours, or has no device is `skipped` (the message
 * still waits in their inbox). With `acadPushQuietHold` on when the message
 * was sent (#2370, `quietHold` on the row), a push in quiet hours is held and
 * sent when the window ends (`PUSH_HELD`), except a time-critical one (a bus or
 * same-day attendance alert), which is never held and goes out at once. Any
 * push past the message's `staleAfter` is dropped, not sent late. A device whose push service answers 404 or 410
 * is gone and its subscription is removed. Nothing is retried: the delivery
 * marker already stops a second send, and a push service outage must not turn
 * into repeats.
 * A safety alert (a child unaccounted for) goes through quiet hours and a muted
 * category whatever the switches say; push turned off still wins.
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

  /** `holds`: how often this push was already held over quiet hours (the held-push job passes it). */
  async deliver(target: DeliveryTarget, holds = 0): Promise<ChannelOutcome> {
    if (!target.sendRef.startsWith('send:')) return { status: 'skipped', reason: 'not_a_system_message' };
    if (target.party.startsWith('family:')) return { status: 'skipped', reason: 'whatsapp_only' };
    const client = this.ddb.getSystemClient();
    const prefs = await this.ddb.getItem<MessagePrefsEntity>(client, target.tenantId, EntityKeyBuilder.messagePrefs(target.party));
    if (prefs && prefs.push === false) return { status: 'skipped', reason: 'push_off' };

    const sendId = target.sendRef.slice('send:'.length);
    const item = await this.ddb.getItem<SystemMessageEntity>(client, target.tenantId, EntityKeyBuilder.systemMessage(target.schoolId, sendId));
    if (!item) return { status: 'skipped', reason: 'message_missing' };
    if (!item.safetyAlert && prefs?.mutedCategories?.includes(item.category)) return { status: 'skipped', reason: 'category_muted' };
    // Checked again here: a held or delayed push may go out after the school stopped contact.
    const about = messageChild(item);
    if (about && target.party.startsWith('guardian:')) {
      const student = await survivingStudent(this.ddb, target.tenantId, about);
      if (isRestrictedGuardian(student, target.party.slice('guardian:'.length))) return { status: 'skipped', reason: 'contact_restricted' };
    }
    if (item.staleAfter && this.now().getTime() >= Date.parse(item.staleAfter)) return { status: 'skipped', reason: 'stale' };
    if (!item.safetyAlert && inQuietHours(prefs?.quietHours, prefs?.timeZone, this.now())) {
      const timeCritical = item.timeCritical ?? TIME_CRITICAL_CATEGORIES.includes(item.category);
      if (!(item.quietHold && timeCritical)) {
        const end = item.quietHold && holds < MAX_HOLDS ? quietHoursEnd(prefs?.quietHours, prefs?.timeZone, this.now()) : undefined;
        if (!end) return { status: 'skipped', reason: 'quiet_hours' };
        await this.hold(client, target, end, holds + 1);
        return { status: 'skipped', reason: 'quiet_hours_held' };
      }
    }

    const subs = await this.ddb.query<PushSubscriptionEntity>(client, target.tenantId, EntityKeyBuilder.pushSubscriptionPrefix(target.party), undefined, undefined, undefined, MAX_PUSH_SUBSCRIPTIONS + 5);
    const lockTitle = item.pushTitle && PUSH_TITLES.includes(item.pushTitle) ? item.pushTitle : PUSH_TITLES[0];
    if (await testSinkActive('acadTestSinkPush', target.tenantId, () => this.tenantTag(target.tenantId))) {
      await this.ddb.putItem(client, testSinkRow(target.tenantId, {
        channel: 'push', to: target.party, template: item.category, ref: item.sendId, subject: item.title, devices: subs.items.length,
      }, this.now()));
      return { status: 'sent' };
    }
    if (subs.items.length === 0) return { status: 'skipped', reason: 'no_subscription' };

    const keys = await this.keys.get();
    if (!keys) return { status: 'skipped', reason: 'push_not_configured' };

    // A lock screen is public: the push carries fixed words, the link and the collapse tag. The message's own title and body stay behind sign-in.
    const payload = Buffer.from(JSON.stringify({ title: lockTitle, ...(item.link ? { link: item.link } : {}), tag: item.sendId }));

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

  /** Writes the held-push row; a row already there for this hold is the same push, so it is left alone. */
  private async hold(client: ReturnType<Ddb['getSystemClient']>, target: DeliveryTarget, at: Date, holds: number): Promise<void> {
    const item = pushHeldItem(target.tenantId, { schoolId: target.schoolId, sendRef: target.sendRef, party: target.party, holds }, at, this.now());
    try {
      await client.send(new PutCommand({ TableName: this.ddb.getTableName!(), Item: item, ConditionExpression: 'attribute_not_exists(entityKey)' }));
    } catch (err) {
      if ((err as { name?: string } | null)?.name !== 'ConditionalCheckFailedException') throw err;
    }
    this.logger.log({ action: 'messaging.push_held', sendRef: target.sendRef, until: item.nextAttemptAt });
  }

  private async drop(client: ReturnType<Ddb['getSystemClient']>, target: DeliveryTarget, sub: PushSubscriptionEntity): Promise<void> {
    await this.ddb.deleteItem(client, target.tenantId, EntityKeyBuilder.pushSubscription(target.party, endpointHash(sub.endpoint))).catch(() => undefined);
  }
}

/**
 * Sends a push held over quiet hours when the window ends, through the same
 * checks as any push (switch, muted kinds, quiet hours again, devices), and
 * records the result on the person's delivery record.
 */
export class PushHeldHandler {
  private readonly logger = new Logger('PushHeldHandler');

  constructor(
    private readonly ddb: Ddb & Pick<DynamoDBClientService, 'getTableName'>,
    private readonly push: Pick<PushAdapter, 'deliver'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(item: OutboxItem): Promise<ChannelOutcome> {
    const p = item.payload as Partial<PushHeldPayload>;
    if (!p.schoolId || !p.sendRef || !p.party || typeof p.holds !== 'number') {
      this.logger.error({ action: 'messaging.push_held_malformed', outboxKey: item.entityKey });
      return { status: 'skipped', reason: 'malformed' };
    }
    const target: DeliveryTarget = { tenantId: item.tenantId, schoolId: p.schoolId, sendRef: p.sendRef, party: p.party };
    let outcome: ChannelOutcome;
    try {
      const marked = p.party.startsWith('guardian:') && (await loadContactBlock(this.ddb, item.tenantId)).login(p.party.slice('guardian:'.length));
      outcome = marked ? { status: 'skipped', reason: 'contact_restricted' } : await this.push.deliver(target, p.holds);
    } catch (err) {
      outcome = { status: 'failed', reason: err instanceof Error ? err.message.slice(0, 200) : 'error' };
    }
    await this.ddb.getSystemClient().send(new UpdateCommand({
      TableName: this.ddb.getTableName(),
      Key: { tenantId: item.tenantId, entityKey: EntityKeyBuilder.messageDelivery(p.schoolId, p.sendRef, p.party) },
      UpdateExpression: 'SET outcomes.#push = :o',
      ConditionExpression: 'attribute_exists(outcomes)',
      ExpressionAttributeNames: { '#push': 'push' },
      ExpressionAttributeValues: { ':o': { ...outcome, at: this.now().toISOString() } },
    })).catch((err: unknown) => {
      this.logger.warn({ action: 'messaging.push_held_outcome_write_failed', error: err instanceof Error ? err.message : String(err) });
    });
    return outcome;
  }
}
