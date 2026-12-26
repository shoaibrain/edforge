import { createHash } from 'crypto';
import type { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type BaseEntity } from '../../common/entities/base.entity';
import type { SystemMessageCategory, PushTitle, SystemMessageChannel, SystemMessagesService } from './system-messages.service';

export interface RemindedPartyEntity extends BaseEntity {
  entityType: 'REMINDED_PARTY';
  kind: 'notice' | 'form';
  refId: string;
  schoolId: string;
  party: string;
  /** The school day of the last reminder (school time zone). */
  remindedOn: string;
  remindedAt: string;
  ttl: number;
}

export interface RecentReminderInput {
  tenantId: string;
  userId: string;
  kind: 'notice' | 'form';
  refId: string;
  schoolId: string;
  /** The school's local date today. */
  date: string;
  source: string;
  category: SystemMessageCategory;
  title: string;
  pushTitle: PushTitle;
  body: string;
  link: string;
  /** Each group goes on its own channels (families in-app and push, staff in-app only). */
  groups: Array<{ tag: string; parties: string[]; channels: SystemMessageChannel[] }>;
}

export interface RecentReminderResult {
  status: 'sent' | 'already_sent' | 'nobody' | 'disabled';
  sent: number;
  skipped: number;
}

const SEND_CAP = 3000;
const KEEP_DAYS = 30;

/**
 * #2421 — one reminder a school day per person: a party already reminded about
 * this notice or form today is skipped, everyone else is sent one system
 * message on their group's channels. The send's dedupe key is the day plus the
 * exact recipient set, so two calls racing over the same people write once,
 * and a later call that day still reaches people who were not due before.
 */
export async function remindNotRecently(
  deps: { dynamoDb: DynamoDBClientService; systemMessages: SystemMessagesService },
  input: RecentReminderInput,
  now: Date = new Date(),
): Promise<RecentReminderResult> {
  const { dynamoDb, systemMessages } = deps;
  const client = dynamoDb.getSystemClient();
  const keyOf = (party: string) => EntityKeyBuilder.remindedParty(input.kind, input.schoolId, input.refId, party);
  const all = [...new Set(input.groups.flatMap((g) => g.parties))];
  if (all.length === 0) return { status: 'nobody', sent: 0, skipped: 0 };

  const rows = await dynamoDb.batchGetItems<RemindedPartyEntity>(client, all.map((p) => ({ tenantId: input.tenantId, entityKey: keyOf(p) })));
  const recent = new Set(rows.filter((r) => r.entityType === 'REMINDED_PARTY' && r.remindedOn === input.date).map((r) => r.party));

  const reached: string[] = [];
  let skipped = recent.size;
  const seen = new Set<string>();
  for (const group of input.groups) {
    const due = [...new Set(group.parties)].filter((p) => !recent.has(p) && !seen.has(p)).sort();
    due.forEach((p) => seen.add(p));
    for (let i = 0; i * SEND_CAP < due.length; i++) {
      const chunk = due.slice(i * SEND_CAP, (i + 1) * SEND_CAP);
      const digest = createHash('sha256').update(chunk.join('\n')).digest('hex').slice(0, 24);
      const r = await systemMessages.send({ tenantId: input.tenantId }, {
        schoolId: input.schoolId, source: input.source, category: input.category,
        dedupeKey: `${input.refId}:${input.date}:${group.tag}:${digest}`,
        recipients: chunk, title: input.title.slice(0, 120), pushTitle: input.pushTitle, body: input.body, link: input.link, channels: group.channels,
      }, now);
      if (r.status === 'disabled') return { status: 'disabled', sent: 0, skipped: 0 };
      if (r.status === 'duplicate') skipped += chunk.length;
      else reached.push(...chunk);
    }
  }

  if (reached.length > 0) {
    const at = now.toISOString();
    const ttl = Math.floor(now.getTime() / 1000) + KEEP_DAYS * 86400;
    await dynamoDb.batchWriteItems(client, reached.map((party) => ({
      PutRequest: {
        Item: {
          tenantId: input.tenantId, entityKey: keyOf(party), entityType: 'REMINDED_PARTY', kind: input.kind, refId: input.refId,
          schoolId: input.schoolId, party, remindedOn: input.date, remindedAt: at, ttl,
          createdAt: at, createdBy: input.userId, updatedAt: at, updatedBy: input.userId, version: 1,
        } satisfies RemindedPartyEntity,
      },
    })));
  }
  return { status: reached.length > 0 ? 'sent' : 'already_sent', sent: reached.length, skipped };
}
