import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { decodeKey } from '@app/common-utils';
import type {
  ConversationListDto, ConversationMessageDto, ConversationMessagesDto, ConversationPartyDto, ConversationSummaryDto,
  MarkConversationReadDto, SendConversationMessageDto, StartConversationDto, StartConversationResultDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { RequestContext } from '../../common/entities';
import { SystemInboxService } from '../system/system-inbox.service';
import { SystemMessagesService } from '../system/system-messages.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/**
 * #1798 slice 2 — conversations. This first cut is staff to staff (direct and
 * group); families and students arrive with the contact rules from live school
 * records. A conversation is one row with a message counter; every message is
 * its own row numbered by that counter, so a send is one small transaction
 * and a retried send (same client message id) returns the first result. Each
 * member has a link row holding their read position, which is also how their
 * inbox finds the conversation: all links are read, the conversations batch
 * fetched, and the list sorted in memory (DynamoDB cannot order by a field
 * that changes), hiding conversations idle for 90 days.
 *
 * Notification of a new message goes through the system-message path with a
 * body that says only "New message", so no text reaches a lock screen.
 */
export const CONVERSATION_RETENTION_DAYS = 400;
export const CONVERSATION_IDLE_HIDE_DAYS = 90;
export const CONVERSATION_PAGE = 50;
export const MAX_CONVERSATION_LINKS = 500;
export const MESSAGES_DEFAULT_LIMIT = 30;
const PREVIEW_LENGTH = 120;
const SEND_ATTEMPTS = 3;
const GONE_STATUSES = new Set(['terminated', 'resigned', 'inactive']);

const partyKey = (p: ConversationPartyDto): string => `${p.kind}:${p.id}`;
const partyOf = (key: string): ConversationPartyDto => {
  const i = key.indexOf(':');
  return { kind: key.slice(0, i) as ConversationPartyDto['kind'], id: key.slice(i + 1) };
};
const expiresAt = (iso: string) => Math.floor(Date.parse(iso) / 1000) + CONVERSATION_RETENTION_DAYS * 86_400;
const preview = (text: string) => (text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH - 1)}…` : text);

interface ConversationEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'CONV';
  schoolId: string;
  conversationId: string;
  kind: 'direct' | 'group';
  title?: string;
  members: Array<{ party: string; label?: string }>;
  createdBy: string;
  createdAt: string;
  lastSeq: number;
  lastMessageAt: string;
  lastMessagePreview: string;
  ttl: number;
}

interface MessageEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'CONV_MSG';
  conversationId: string;
  seq: number;
  sender: string;
  text: string;
  replyToSeq?: number;
  sentAt: string;
  ttl: number;
}

interface LinkEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'MY_CONV';
  party: string;
  schoolId: string;
  conversationId: string;
  lastReadSeq: number;
  ttl: number;
}

interface ClientMarker {
  tenantId: string;
  entityKey: string;
  entityType: 'CONV_CLIENT';
  conversationId: string;
  seq: number;
  ttl: number;
}

function canceled(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'TransactionCanceledException';
}

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly parties: SystemInboxService,
    private readonly identity: IdentityClientService,
    private readonly systemMessages: SystemMessagesService,
  ) {}

  /** The caller's own party at the school. Staff only in this cut. */
  private async callerParty(schoolId: string, context: RequestContext): Promise<string> {
    const party = await this.parties.party(schoolId, context);
    if (!party) throw new NotFoundException({ code: 'NO_MESSAGE_PARTY', message: 'You have no messaging profile at this school' });
    if (!party.startsWith('staff:')) throw new ForbiddenException({ code: 'CONVERSATIONS_STAFF_ONLY', message: 'Conversations are open to school staff for now' });
    return party;
  }

  private async staffLabel(staffId: string, schoolId: string, context: RequestContext): Promise<string | undefined> {
    const staff = await this.identity.getStaffIfExists(staffId, context);
    if (!staff) return undefined;
    const atSchool = staff.primarySchoolId === schoolId || (staff.schoolAssignments ?? []).some((a) => a.schoolId === schoolId);
    if (!atSchool || GONE_STATUSES.has((staff.employmentStatus ?? '').toLowerCase())) return undefined;
    return `${staff.firstName} ${staff.lastSurname}`.trim();
  }

  async list(query: { schoolId: string; cursor?: string }, context: RequestContext, now: Date = new Date()): Promise<ConversationListDto> {
    const party = await this.callerParty(query.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const prefix = EntityKeyBuilder.conversationLinkPrefix(party, query.schoolId);
    const links: LinkEntity[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.query<LinkEntity>(client, tenantId, prefix, undefined, undefined, undefined, 100, start);
      links.push(...page.items);
      start = page.hasMore ? decodeKey(page.lastEvaluatedKey) : undefined;
    } while (start && links.length < MAX_CONVERSATION_LINKS);
    const convs = await this.ddb.batchGetItems<ConversationEntity>(client, links.map((l) => ({ tenantId, entityKey: EntityKeyBuilder.conversation(query.schoolId, l.conversationId) })));
    const read = new Map(links.map((l) => [l.conversationId, l.lastReadSeq]));
    const cutoff = now.getTime() - CONVERSATION_IDLE_HIDE_DAYS * 86_400_000;
    let rows = convs
      .filter((c) => Date.parse(c.lastMessageAt) >= cutoff)
      .sort((a, b) => (a.lastMessageAt === b.lastMessageAt ? a.conversationId.localeCompare(b.conversationId) : b.lastMessageAt.localeCompare(a.lastMessageAt)));
    if (query.cursor) {
      const after = parseCursor(query.cursor);
      rows = rows.filter((c) => c.lastMessageAt < after.at || (c.lastMessageAt === after.at && c.conversationId.localeCompare(after.id) > 0));
    }
    const pageRows = rows.slice(0, CONVERSATION_PAGE);
    const last = pageRows[pageRows.length - 1];
    return {
      items: pageRows.map((c) => summary(c, Math.max(0, c.lastSeq - (read.get(c.conversationId) ?? 0)))),
      ...(rows.length > CONVERSATION_PAGE && last ? { cursor: Buffer.from(JSON.stringify({ at: last.lastMessageAt, id: last.conversationId })).toString('base64url') } : {}),
    };
  }

  async start(dto: StartConversationDto, context: RequestContext, now: Date = new Date()): Promise<StartConversationResultDto> {
    const caller = await this.callerParty(dto.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();

    const replay = await this.ddb.getItem<ClientMarker>(client, tenantId, EntityKeyBuilder.conversationClient(dto.schoolId, caller, dto.clientMessageId));
    if (replay) return this.resultOf(tenantId, dto.schoolId, replay.conversationId, replay.seq, caller);

    const others = dto.parties.map(partyKey);
    if (others.includes(caller)) throw new BadRequestException({ code: 'CONVERSATION_SELF', message: 'You cannot start a conversation with yourself' });
    const labels = new Map<string, string | undefined>();
    for (const p of dto.parties) {
      if (p.kind !== 'staff') throw new ForbiddenException({ code: 'CONVERSATION_PARTY_NOT_ALLOWED', message: 'You can message school staff for now' });
      const label = await this.staffLabel(p.id, dto.schoolId, context);
      if (label === undefined) throw new BadRequestException({ code: 'CONVERSATION_PARTY_UNKNOWN', message: 'Someone you named is not staff at this school' });
      labels.set(partyKey(p), label);
    }

    if (dto.kind === 'direct') {
      const existing = await this.ddb.getItem<{ conversationId: string }>(client, tenantId, EntityKeyBuilder.conversationDirect(dto.schoolId, caller, others[0]));
      if (existing) return this.sendInto(dto.schoolId, existing.conversationId, caller, { text: dto.text, clientMessageId: dto.clientMessageId }, context, now);
    }

    const at = now.toISOString();
    const conversationId = randomUUID();
    const callerLabel = (await this.identity.getStaffIfExists(caller.slice('staff:'.length), context).catch(() => null)) ?? undefined;
    const members = [
      { party: caller, label: callerLabel ? `${callerLabel.firstName} ${callerLabel.lastSurname}`.trim() : undefined },
      ...others.map((party) => ({ party, label: labels.get(party) })),
    ].map((m) => (m.label ? m : { party: m.party }));
    const conv: ConversationEntity = {
      tenantId, entityKey: EntityKeyBuilder.conversation(dto.schoolId, conversationId), entityType: 'CONV',
      schoolId: dto.schoolId, conversationId, kind: dto.kind, ...(dto.title ? { title: dto.title } : {}), members,
      createdBy: caller, createdAt: at, lastSeq: 1, lastMessageAt: at, lastMessagePreview: preview(dto.text), ttl: expiresAt(at),
    };
    const items: TransactItem[] = [
      { Put: { TableName: this.ddb.getTableName(), Item: conv, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ...members.map((m): TransactItem => ({
        Put: { TableName: this.ddb.getTableName(), Item: this.link(tenantId, m.party, dto.schoolId, conversationId, m.party === caller ? 1 : 0, at) },
      })),
      { Put: { TableName: this.ddb.getTableName(), Item: this.messageRow(tenantId, dto.schoolId, conversationId, 1, caller, dto.text, at) } },
      { Put: { TableName: this.ddb.getTableName(), Item: this.marker(tenantId, dto.schoolId, caller, dto.clientMessageId, conversationId, 1, at), ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ...(dto.kind === 'direct' ? [{
        Put: {
          TableName: this.ddb.getTableName(),
          Item: { tenantId, entityKey: EntityKeyBuilder.conversationDirect(dto.schoolId, caller, others[0]), entityType: 'CONV_DIRECT', conversationId, ttl: expiresAt(at) },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      } as TransactItem] : []),
    ];
    try {
      await this.ddb.transactWrite(client, items);
    } catch (err) {
      if (!canceled(err)) throw err;
      // A concurrent start of the same direct conversation, or a retry of this one, won the race: answer from it.
      const again = await this.ddb.getItem<ClientMarker>(client, tenantId, EntityKeyBuilder.conversationClient(dto.schoolId, caller, dto.clientMessageId));
      if (again) return this.resultOf(tenantId, dto.schoolId, again.conversationId, again.seq, caller);
      if (dto.kind === 'direct') {
        const existing = await this.ddb.getItem<{ conversationId: string }>(client, tenantId, EntityKeyBuilder.conversationDirect(dto.schoolId, caller, others[0]));
        if (existing) return this.sendInto(dto.schoolId, existing.conversationId, caller, { text: dto.text, clientMessageId: dto.clientMessageId }, context, now);
      }
      throw new ConflictException({ code: 'CONVERSATION_CONFLICT', message: 'Could not start the conversation. Try again.' });
    }
    await this.notify(context, dto.schoolId, conversationId, 1, caller, members.map((m) => m.party), callerLabel ? `${callerLabel.firstName} ${callerLabel.lastSurname}`.trim() : 'A colleague');
    return { conversation: summary(conv, 0), message: toMessage(this.messageRow(tenantId, dto.schoolId, conversationId, 1, caller, dto.text, at)) };
  }

  async send(conversationId: string, dto: SendConversationMessageDto, context: RequestContext, now: Date = new Date()): Promise<ConversationMessageDto> {
    const caller = await this.callerParty(dto.schoolId, context);
    return (await this.sendInto(dto.schoolId, conversationId, caller, dto, context, now)).message;
  }

  private async sendInto(
    schoolId: string, conversationId: string, caller: string,
    dto: { text: string; clientMessageId: string; replyToSeq?: number }, context: RequestContext, now: Date,
  ): Promise<StartConversationResultDto> {
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const markerKey = EntityKeyBuilder.conversationClient(schoolId, caller, dto.clientMessageId);
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
      const replay = await this.ddb.getItem<ClientMarker>(client, tenantId, markerKey, true);
      if (replay) return this.resultOf(tenantId, schoolId, replay.conversationId, replay.seq, caller);
      const own = await this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(caller, schoolId, conversationId));
      const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(schoolId, conversationId), true) : null;
      if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
      if (dto.replyToSeq !== undefined && dto.replyToSeq > conv.lastSeq) throw new BadRequestException({ code: 'CONVERSATION_REPLY_INVALID', message: 'That message does not exist' });
      const seq = conv.lastSeq + 1;
      const at = now.toISOString();
      const row = this.messageRow(tenantId, schoolId, conversationId, seq, caller, dto.text, at, dto.replyToSeq);
      try {
        await this.ddb.transactWrite(client, [
          {
            Update: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId, entityKey: conv.entityKey },
              UpdateExpression: 'SET lastSeq = :next, lastMessageAt = :at, lastMessagePreview = :p, #ttl = :ttl',
              ConditionExpression: 'lastSeq = :cur',
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: { ':next': seq, ':cur': conv.lastSeq, ':at': at, ':p': preview(dto.text), ':ttl': expiresAt(at) },
            },
          },
          { Put: { TableName: this.ddb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
          { Put: { TableName: this.ddb.getTableName(), Item: this.marker(tenantId, schoolId, caller, dto.clientMessageId, conversationId, seq, at), ConditionExpression: 'attribute_not_exists(entityKey)' } },
          {
            Update: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId, entityKey: own.entityKey },
              UpdateExpression: 'SET lastReadSeq = :next, #ttl = :ttl',
              ConditionExpression: 'attribute_exists(entityKey)',
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: { ':next': seq, ':ttl': expiresAt(at) },
            },
          },
        ]);
      } catch (err) {
        if (canceled(err)) continue; // another message took this number, or a retry already wrote: look again
        throw err;
      }
      const sender = conv.members.find((m) => m.party === caller);
      await this.notify(context, schoolId, conversationId, seq, caller, conv.members.map((m) => m.party), sender?.label ?? 'A colleague');
      return { conversation: summary({ ...conv, lastSeq: seq, lastMessageAt: at, lastMessagePreview: preview(dto.text) }, 0), message: toMessage(row) };
    }
    throw new ConflictException({ code: 'CONVERSATION_BUSY', message: 'The conversation is busy. Try again.' });
  }

  async messages(conversationId: string, query: { schoolId: string; before?: number; limit?: number }, context: RequestContext): Promise<ConversationMessagesDto> {
    const caller = await this.callerParty(query.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const own = await this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(caller, query.schoolId, conversationId));
    const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(query.schoolId, conversationId)) : null;
    if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    const limit = query.limit ?? MESSAGES_DEFAULT_LIMIT;
    const start = query.before ? { tenantId, entityKey: EntityKeyBuilder.conversationMessage(query.schoolId, conversationId, query.before) } : undefined;
    const page = await this.ddb.query<MessageEntity>(client, tenantId, EntityKeyBuilder.conversationMessagePrefix(query.schoolId, conversationId), undefined, undefined, undefined, limit, start);
    const links = await this.ddb.batchGetItems<LinkEntity>(client, conv.members.map((m) => ({ tenantId, entityKey: EntityKeyBuilder.conversationLink(m.party, query.schoolId, conversationId) })));
    const last = page.items[page.items.length - 1];
    return {
      items: page.items.map(toMessage),
      reads: links.map((l) => ({ party: partyOf(l.party), lastReadSeq: l.lastReadSeq })),
      ...(page.hasMore && last && last.seq > 1 ? { nextBefore: last.seq } : {}),
    };
  }

  async markRead(conversationId: string, dto: MarkConversationReadDto, context: RequestContext): Promise<{ read: true }> {
    const caller = await this.callerParty(dto.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const own = await this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(caller, dto.schoolId, conversationId));
    const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(dto.schoolId, conversationId)) : null;
    if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    if (dto.seq > conv.lastSeq) throw new BadRequestException({ code: 'CONVERSATION_SEQ_INVALID', message: 'That message does not exist' });
    const ttl = expiresAt(new Date().toISOString());
    try {
      await this.ddb.updateItem(client, tenantId, own.entityKey, 'SET lastReadSeq = :seq, #ttl = :ttl', { ':seq': dto.seq, ':ttl': ttl }, 'lastReadSeq < :seq', { '#ttl': 'ttl' });
    } catch (err) {
      if ((err as { name?: string } | null)?.name !== 'ConditionalCheckFailedException') throw err;
      await this.ddb.updateItem(client, tenantId, own.entityKey, 'SET #ttl = :ttl', { ':ttl': ttl }, 'attribute_exists(entityKey)', { '#ttl': 'ttl' });
    }
    return { read: true };
  }

  private async resultOf(tenantId: string, schoolId: string, conversationId: string, seq: number, caller: string): Promise<StartConversationResultDto> {
    const client = this.ddb.getSystemClient();
    const conv = await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(schoolId, conversationId), true);
    const msg = await this.ddb.getItem<MessageEntity>(client, tenantId, EntityKeyBuilder.conversationMessage(schoolId, conversationId, seq), true);
    if (!conv || !msg) throw new ServiceUnavailableException({ code: 'CONVERSATION_READ_FAILED', message: 'Could not read the conversation. Try again.' });
    const link = await this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(caller, schoolId, conversationId));
    return { conversation: summary(conv, Math.max(0, conv.lastSeq - (link?.lastReadSeq ?? 0))), message: toMessage(msg) };
  }

  /** "New message" to the other members' devices. Best effort: a notification failure never fails a send. */
  private async notify(context: RequestContext, schoolId: string, conversationId: string, seq: number, sender: string, members: string[], senderLabel: string): Promise<void> {
    const recipients = members.filter((m) => m !== sender);
    if (recipients.length === 0) return;
    try {
      await this.systemMessages.send({ tenantId: context.tenantId }, {
        schoolId, source: 'messages.new', dedupeKey: `${conversationId}:${seq}`, category: 'general', recipients,
        title: senderLabel.slice(0, 120), body: 'New message', link: `/messages/${conversationId}`, channels: ['push'],
      });
    } catch (err) {
      this.logger.warn({ action: 'conversations.notify_failed', conversationId, seq, error: err instanceof Error ? err.message : 'unknown' });
    }
  }

  private link(tenantId: string, party: string, schoolId: string, conversationId: string, lastReadSeq: number, at: string): LinkEntity {
    return { tenantId, entityKey: EntityKeyBuilder.conversationLink(party, schoolId, conversationId), entityType: 'MY_CONV', party, schoolId, conversationId, lastReadSeq, ttl: expiresAt(at) };
  }

  private messageRow(tenantId: string, schoolId: string, conversationId: string, seq: number, sender: string, text: string, at: string, replyToSeq?: number): MessageEntity {
    return {
      tenantId, entityKey: EntityKeyBuilder.conversationMessage(schoolId, conversationId, seq), entityType: 'CONV_MSG', conversationId, seq, sender, text,
      ...(replyToSeq ? { replyToSeq } : {}), sentAt: at, ttl: expiresAt(at),
    };
  }

  private marker(tenantId: string, schoolId: string, party: string, clientMessageId: string, conversationId: string, seq: number, at: string): ClientMarker {
    return { tenantId, entityKey: EntityKeyBuilder.conversationClient(schoolId, party, clientMessageId), entityType: 'CONV_CLIENT', conversationId, seq, ttl: Math.floor(Date.parse(at) / 1000) + 7 * 86_400 };
  }
}

function parseCursor(cursor: string): { at: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { at?: unknown; id?: unknown };
    if (typeof v.at === 'string' && typeof v.id === 'string') return { at: v.at, id: v.id };
  } catch { /* fall through */ }
  throw new BadRequestException({ code: 'CONVERSATION_CURSOR_INVALID', message: 'cursor is not valid' });
}

function summary(c: ConversationEntity, unread: number): ConversationSummaryDto {
  return {
    conversationId: c.conversationId, schoolId: c.schoolId, kind: c.kind, ...(c.title ? { title: c.title } : {}),
    members: c.members.map((m) => ({ party: partyOf(m.party), ...(m.label ? { label: m.label } : {}) })),
    lastSeq: c.lastSeq, lastMessageAt: c.lastMessageAt, lastMessagePreview: c.lastMessagePreview, unread, createdAt: c.createdAt,
  };
}

function toMessage(m: MessageEntity): ConversationMessageDto {
  return { seq: m.seq, sender: partyOf(m.sender), text: m.text, ...(m.replyToSeq ? { replyToSeq: m.replyToSeq } : {}), sentAt: m.sentAt };
}
