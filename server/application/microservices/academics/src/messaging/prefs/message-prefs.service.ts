import { ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';
import type { MessagePrefsDto, PushKeyDto, PushSubscribeDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { VapidKeyStore, vapidKeyStore } from '../push/vapid-keys';

/**
 * #1798 — what one person wants from messages: whether devices get pushes,
 * quiet hours, muted categories, and the browser push subscriptions. Per
 * party (the role they act in: `guardian:{userId}`, `student:{id}`, `staff:{id}`,
 * the same keys the delivery spine addresses), in the academics table, so the delivery worker
 * reads it with no cross-service call and no IAM change. Identity's
 * `notifications` object stays the home of email settings; messaging does
 * not read it.
 */
export const MAX_PUSH_SUBSCRIPTIONS = 5;
/** A subscription not re-confirmed by its browser in this long expires (DynamoDB TTL). */
export const PUSH_SUBSCRIPTION_RETENTION_DAYS = 180;
export const DEFAULT_MESSAGE_PREFS: MessagePrefsDto = { push: true, quietHours: null, mutedCategories: [] };

/** Push services a browser hands out endpoints on. An endpoint on any other host is refused, so the sender is never pointed at an arbitrary URL. */
const PUSH_HOSTS: RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];
export function isPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

export const endpointHash = (endpoint: string): string => createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
const expiresAt = (now: Date) => Math.floor(now.getTime() / 1000) + PUSH_SUBSCRIPTION_RETENTION_DAYS * 86_400;

export interface PushSubscriptionEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'PUSH_SUB';
  party: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
  ttl: number;
}

export interface MessagePrefsEntity extends MessagePrefsDto {
  tenantId: string;
  entityKey: string;
  entityType: 'MSG_PREFS';
  party: string;
  /** The school's time zone when the person saved quiet hours, so the worker can read the window without a request. */
  timeZone?: string;
  updatedAt: string;
}

export class PushEndpointError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

@Injectable()
export class MessagePrefsService {
  constructor(private readonly ddb: DynamoDBClientService) {}

  async get(tenantId: string, party: string): Promise<MessagePrefsDto> {
    const row = await this.ddb.getItem<MessagePrefsEntity>(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.messagePrefs(party));
    return row ? { push: row.push, quietHours: row.quietHours ?? null, mutedCategories: row.mutedCategories ?? [] } : { ...DEFAULT_MESSAGE_PREFS };
  }

  /** Full replace: the caller sends the whole object. */
  async put(tenantId: string, party: string, prefs: MessagePrefsDto, timeZone?: string, now: Date = new Date()): Promise<MessagePrefsDto> {
    const clean: MessagePrefsDto = { push: prefs.push, quietHours: prefs.quietHours, mutedCategories: [...new Set(prefs.mutedCategories)] };
    await this.ddb.putItem(this.ddb.getSystemClient(), {
      tenantId, entityKey: EntityKeyBuilder.messagePrefs(party), entityType: 'MSG_PREFS', party, ...clean,
      ...(clean.quietHours && timeZone ? { timeZone } : {}), updatedAt: now.toISOString(),
    });
    return clean;
  }

  /** The public key a browser subscribes with, from the platform key pair; 503 until the owner has created it. */
  async publicKey(keys: Pick<VapidKeyStore, 'get'> = vapidKeyStore): Promise<PushKeyDto> {
    const pair = await keys.get();
    if (!pair) throw new ServiceUnavailableException({ code: 'PUSH_NOT_CONFIGURED', message: 'Push notifications are not set up yet' });
    return { publicKey: pair.publicKey };
  }

  /** Saves the caller's subscription. Re-subscribing the same endpoint refreshes it; a sixth device is refused. */
  async subscribe(tenantId: string, party: string, dto: PushSubscribeDto, now: Date = new Date()): Promise<{ subscribed: true }> {
    if (!isPushEndpoint(dto.endpoint)) throw new PushEndpointError('PUSH_ENDPOINT_NOT_ALLOWED', 'That is not a push service address');
    const client = this.ddb.getSystemClient();
    const key = EntityKeyBuilder.pushSubscription(party, endpointHash(dto.endpoint));
    const existing = await this.ddb.getItem<PushSubscriptionEntity>(client, tenantId, key);
    if (!existing) {
      const all = await this.ddb.query<PushSubscriptionEntity>(client, tenantId, EntityKeyBuilder.pushSubscriptionPrefix(party), undefined, undefined, undefined, MAX_PUSH_SUBSCRIPTIONS + 1);
      if (all.items.length >= MAX_PUSH_SUBSCRIPTIONS) {
        throw new ConflictException({ code: 'PUSH_SUBSCRIPTION_LIMIT', message: `At most ${MAX_PUSH_SUBSCRIPTIONS} devices can get push notifications. Remove one first.` });
      }
    }
    const row: PushSubscriptionEntity = {
      tenantId, entityKey: key, entityType: 'PUSH_SUB', party, endpoint: dto.endpoint,
      p256dh: dto.keys.p256dh, auth: dto.keys.auth, createdAt: existing?.createdAt ?? now.toISOString(), ttl: expiresAt(now),
    };
    await this.ddb.putItem(client, row);
    return { subscribed: true };
  }

  /** Removes the caller's subscription for that endpoint. Idempotent. */
  async unsubscribe(tenantId: string, party: string, endpoint: string): Promise<{ unsubscribed: true }> {
    await this.ddb.deleteItem(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.pushSubscription(party, endpointHash(endpoint)));
    return { unsubscribed: true };
  }
}
