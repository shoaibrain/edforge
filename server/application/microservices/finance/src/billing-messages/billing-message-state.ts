import { createHash } from 'crypto';

export type BillingDocumentKind = 'invoice' | 'receipt';
export const BILLING_MESSAGE_PREFIX = 'BILLING_MSG#';

/** Best first. */
export const DELIVERY_STATES = ['read', 'delivered', 'sent', 'queued', 'failed', 'not_sent'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

export interface StateAt { state: DeliveryState; at?: string; reason?: string }
export type ChannelName = 'inApp' | 'push' | 'whatsapp';

/** What academics answers for one send, person by person. */
export interface SendDelivery {
  sendId: string;
  found: boolean;
  createdAt?: string;
  people: Array<{
    party: string;
    claimedAt: string;
    outcomes: Partial<Record<'in_app' | 'push' | 'whatsapp' | 'sms', {
      status: 'sent' | 'failed' | 'skipped';
      at: string;
      reason?: string;
      readAt?: string;
      staff?: { status: 'opened' | 'skipped'; at: string };
    }>>;
  }>;
}

export interface BillingMessageRecipient { party: string; name: string }

export interface PersonStatus extends StateAt {
  name: string;
  channels: Partial<Record<ChannelName, StateAt>>;
}

export const billingMessageKey = (schoolId: string, kind: BillingDocumentKind, documentId: string, messageId?: string): string =>
  `${BILLING_MESSAGE_PREFIX}${schoolId}#${kind}#${documentId}#${messageId ?? ''}`;

/** One message per (document, idempotency key): a repeat press never sends twice. */
export function billingMessageId(tenantId: string, schoolId: string, kind: BillingDocumentKind, documentId: string, idempotencyKey: string): string {
  return createHash('sha256').update(`${tenantId}\u0000${schoolId}\u0000${kind}\u0000${documentId}\u0000${idempotencyKey}`).digest('hex').slice(0, 32);
}

const rank = (s: DeliveryState) => DELIVERY_STATES.indexOf(s);

/** The better of two states; on a tie, the earlier time (when that state was first reached). */
export function best<T extends StateAt>(states: T[]): T | undefined {
  let out: T | undefined;
  for (const s of states) {
    if (!out || rank(s.state) < rank(out.state) || (rank(s.state) === rank(out.state) && (s.at ?? '') < (out.at ?? ''))) out = s;
  }
  return out;
}

type Outcome = NonNullable<SendDelivery['people'][number]['outcomes']['in_app']>;

/**
 * One channel's state from what the delivery spine recorded. Nothing is
 * claimed without a record: an in-app copy is `delivered` once it is in the
 * inbox and `read` once opened; a push is `delivered` once the push service
 * took it; the WhatsApp tap queue is `queued` until staff open the chat
 * (`sent`, never `delivered`: EdForge cannot see WhatsApp) or skip it.
 */
export function channelState(channel: 'in_app' | 'push' | 'whatsapp', o: Outcome): StateAt {
  const reason = o.reason ? { reason: o.reason } : {};
  if (o.status === 'failed') return { state: 'failed', at: o.at, ...reason };
  if (o.status === 'skipped') return { state: 'not_sent', at: o.at, ...reason };
  if (channel === 'in_app') return o.readAt ? { state: 'read', at: o.readAt } : { state: 'delivered', at: o.at };
  if (channel === 'push') return { state: 'delivered', at: o.at };
  if (o.staff?.status === 'opened') return { state: 'sent', at: o.staff.at };
  if (o.staff?.status === 'skipped') return { state: 'not_sent', at: o.staff.at, reason: 'skipped_by_staff' };
  return { state: 'queued', at: o.at };
}

const CHANNEL_NAMES = { in_app: 'inApp', push: 'push', whatsapp: 'whatsapp' } as const;

/**
 * Each recipient's state across the message's sends (in-app and push go as
 * two sends to the same people). A recipient with no delivery record yet is
 * `queued`: handed to messaging, nothing known past that.
 */
export function peopleStatus(recipients: BillingMessageRecipient[], sends: SendDelivery[], queuedAt: string): PersonStatus[] {
  return recipients.map((r) => {
    const channels: PersonStatus['channels'] = {};
    for (const send of sends) {
      const person = send.people.find((p) => p.party === r.party);
      if (!person) continue;
      for (const channel of ['in_app', 'push', 'whatsapp'] as const) {
        const o = person.outcomes[channel];
        if (!o) continue;
        const name = CHANNEL_NAMES[channel];
        channels[name] = best([channels[name], channelState(channel, o)].filter((s): s is StateAt => !!s));
      }
    }
    const overall = best(Object.values(channels)) ?? { state: 'queued' as const, at: queuedAt };
    return { name: r.name, state: overall.state, ...(overall.at ? { at: overall.at } : {}), ...(overall.reason ? { reason: overall.reason } : {}), channels };
  });
}
