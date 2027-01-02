import { ConflictException, ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { decodeKey, localIsoDate, TABLE_KEY_NAMES } from '@app/common-utils';
import { createHash } from 'crypto';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import type { MarkWhatsappDto, WhatsappDoneItemDto, WhatsappDoneListDto, WhatsappQueueDto, WhatsappQueueItemDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import type { Guardian, Student } from '../../common/entities/student.entity';
import type { RequestContext } from '../../common/entities';
import { AcademicAuditService } from '../../common/services/academic-audit.service';
import { normalisePhone } from '../../students/contacts/contact-match';
import type { MessageConsentEntity } from '../absence-texts.service';
import type { ChannelAdapter, ChannelOutcome, DeliveryTarget } from '../delivery/message-delivery';
import type { MessagePrefsEntity } from '../prefs/message-prefs.service';
import type { SystemMessageEntity } from '../system/system-messages.service';
import { absenceAccess, absenceQueueRolesOn, officeStaffAt, type AbsenceAccess } from '../absence-access';
import { loadContactBlock, type ContactBlock } from '../contact-block';
import { readingGuardians, userRecordBlocked } from '../../common/record-access';

/**
 * #1798 slice 5 — the WhatsApp "next family" tap queue. EdForge never sends a
 * WhatsApp message and never claims one was delivered: a send that names
 * `whatsapp` puts each family on this queue, and a member of staff opens the
 * family's chat (a wa.me link with the message filled in) from their own
 * phone. What is recorded is only what staff did: `opened` or `skipped`.
 *
 * A family is a `guardian:{userId}` (has a login) or `family:{studentId}`
 * (no login: the student's primary guardian). The queue row holds no phone
 * number; the number is read from the student record when staff open the
 * queue, and only while the guardian's recorded WhatsApp consent covers that
 * same number and no contact restriction applies.
 */
export const WHATSAPP_QUEUE_RETENTION_DAYS = 30;
export const WHATSAPP_DONE_RETENTION_DAYS = 400;
const TAPPERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff']);
const FAMILY_RE = /^family:[0-9a-f-]{36}$/i;
/** #2373: queue rows a teacher's read looks through to find their own students' families. */
const TEACHER_SCAN_ROWS = 500;
const DONE_PAGE = 50;
/** The day list is only read on its own day; the `waDone` row keeps the record. */
const WHATSAPP_DONE_DAY_RETENTION_DAYS = 7;
const expiresAt = (at: Date, days: number) => Math.floor(at.getTime() / 1000) + days * 86_400;

export interface WhatsappQueueEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'WA_QUEUE';
  schoolId: string;
  sendId: string;
  party: string;
  queuedAt: string;
  ttl: number;
}

export interface WhatsappDoneEntity {
  tenantId: string;
  entityKey: string;
  entityType: 'WA_DONE';
  schoolId: string;
  sendId: string;
  party: string;
  status: 'opened' | 'skipped';
  by: string;
  at: string;
  ttl: number;
}

export interface WhatsappDoneDayEntity extends Omit<WhatsappDoneEntity, 'entityType'> {
  entityType: 'WA_DONE_DAY';
}

/** The `whatsapp` channel: puts the family on the school's tap queue. A send with no phone-based reach is skipped here, not at the door. */
export class WhatsappQueueAdapter implements ChannelAdapter {
  readonly channel = 'whatsapp' as const;

  constructor(
    private readonly ddb: Pick<DynamoDBClientService, 'getSystemClient' | 'getTableName' | 'getItem'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async deliver(target: DeliveryTarget): Promise<ChannelOutcome> {
    if (!target.sendRef.startsWith('send:')) return { status: 'skipped', reason: 'not_a_system_message' };
    if (!target.party.startsWith('guardian:') && !FAMILY_RE.test(target.party)) return { status: 'skipped', reason: 'not_a_family' };
    const client = this.ddb.getSystemClient();
    const sendId = target.sendRef.slice('send:'.length);
    const message = await this.ddb.getItem<SystemMessageEntity>(client, target.tenantId, EntityKeyBuilder.systemMessage(target.schoolId, sendId));
    if (!message) return { status: 'skipped', reason: 'message_missing' };
    if (target.party.startsWith('guardian:')) {
      const prefs = await this.ddb.getItem<MessagePrefsEntity>(client, target.tenantId, EntityKeyBuilder.messagePrefs(target.party));
      if (prefs?.mutedCategories?.includes(message.category)) return { status: 'skipped', reason: 'category_muted' };
    }
    const at = this.now();
    const row: WhatsappQueueEntity = {
      tenantId: target.tenantId,
      entityKey: EntityKeyBuilder.waQueue(target.schoolId, at.toISOString(), sendId, target.party),
      entityType: 'WA_QUEUE', schoolId: target.schoolId, sendId, party: target.party, queuedAt: at.toISOString(),
      ttl: expiresAt(at, WHATSAPP_QUEUE_RETENTION_DAYS),
    };
    await client.send(new PutCommand({ TableName: this.ddb.getTableName(), Item: row }));
    return { status: 'sent', reason: 'queued_for_staff' };
  }
}

function phoneDigest(tenantId: string, digits: string | undefined): string | undefined {
  return digits && createHash('sha256').update(`${tenantId}\u0000${digits}`).digest('hex');
}

/** Digits wa.me accepts: the number must already carry its country code (`+…` or `00…`). */
export function whatsappDigits(phone: string | undefined): { digits?: string; reason?: 'no_phone' | 'phone_needs_country_code' } {
  const digits = normalisePhone(phone);
  if (!digits) return { reason: 'no_phone' };
  const t = (phone ?? '').trim();
  if (t.startsWith('+')) return { digits };
  if (t.startsWith('00')) return { digits: digits.slice(2) };
  return { reason: 'phone_needs_country_code' };
}

/** The guardian a `family:` entry on the list stands for. */
export function familyGuardian(student: Student, block?: Pick<ContactBlock, 'person'>): Guardian | undefined {
  const all = readingGuardians(student);
  const open = all.filter((g) => !g.contactRestricted && !block?.person(g));
  return open.find((g) => g.isPrimary) ?? open[0] ?? all.find((g) => g.isPrimary) ?? all[0];
}

/** Whether the list can open a chat with this guardian: the number to use, or why not. */
export async function whatsappReach(
  ddb: Pick<DynamoDBClientService, 'getItem'>,
  client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
  tenantId: string,
  studentId: string,
  guardian: Guardian,
  block: ContactBlock,
): Promise<{ digits?: string; blocked?: NonNullable<WhatsappQueueItemDto['blockedReason']> }> {
  if (block.person(guardian)) return { blocked: 'contact_restricted' };
  const { digits, reason } = whatsappDigits(guardian.phone);
  if (!digits) return { blocked: reason };
  const consent = await ddb.getItem<MessageConsentEntity>(client, tenantId, EntityKeyBuilder.messageConsent(studentId, guardian.guardianId, 'whatsapp'));
  if (!consent) return { blocked: 'no_consent' };
  if (consent.status !== 'granted') return { blocked: 'consent_withdrawn' };
  if (consent.phoneDigest !== phoneDigest(tenantId, normalisePhone(guardian.phone))) return { blocked: 'consent_phone_changed' };
  return { digits };
}

@Injectable()
export class WhatsappQueueService {
  private readonly logger = new Logger(WhatsappQueueService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    @Optional() private readonly identityClient?: IdentityClientService,
  ) {}

  private async assertTapper(schoolId: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!TAPPERS.has(scope.role ?? '')) throw new ForbiddenException({ code: 'WHATSAPP_QUEUE_NOT_ALLOWED', message: 'Only the school\'s leaders and office staff can work the WhatsApp queue' });
  }

  /**
   * #2373: with acadAbsenceQueueRoles on, who may read and who may mark (see
   * absence-access.ts); off, the tappers do both, as before.
   */
  private async queueAccess(schoolId: string, context: RequestContext, need: 'read' | 'mark'): Promise<NonNullable<AbsenceAccess>> {
    if (!(await absenceQueueRolesOn(context))) {
      await this.assertTapper(schoolId, context);
      return { send: true };
    }
    const access = await absenceAccess(await this.dataScope.resolveScope(context.userId, schoolId, context), () => officeStaffAt(this.identityClient, schoolId, context));
    if (!access || (need === 'mark' && !access.send)) {
      throw new ForbiddenException({ code: 'WHATSAPP_QUEUE_NOT_ALLOWED', message: need === 'mark' ? 'Only the school office can work the WhatsApp queue' : 'You cannot read the school\'s WhatsApp queue' });
    }
    return access;
  }

  async list(schoolId: string, limit: number | undefined, context: RequestContext): Promise<WhatsappQueueDto> {
    const access = await this.queueAccess(schoolId, context, 'read');
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const want = limit ?? 10;
    const own = access.students;
    const items: WhatsappQueueItemDto[] = [];
    let block: ContactBlock | undefined;
    let startKey: Record<string, unknown> | undefined;
    let scanned = 0;
    do {
      const page = await this.ddb.query<WhatsappQueueEntity>(client, context.tenantId, EntityKeyBuilder.waQueuePrefix(schoolId), undefined, undefined, undefined, want, startKey);
      scanned += page.items.length;
      for (const row of page.items) {
        if (items.length >= want) break;
        const done = await this.ddb.getItem<WhatsappDoneEntity>(client, context.tenantId, EntityKeyBuilder.waDone(schoolId, row.sendId, row.party));
        if (done) continue;
        const message = await this.ddb.getItem<SystemMessageEntity>(client, context.tenantId, EntityKeyBuilder.systemMessage(schoolId, row.sendId));
        if (!message || await this.closedToParty(client, context.tenantId, message.studentId, row.party)) continue;
        block ??= await loadContactBlock(this.ddb, context.tenantId);
        const found = await this.family(client, context.tenantId, row.schoolId, row.party, block);
        if (own && !(found && own.has(found.student.studentId))) continue;
        const item = await this.itemFor(client, row, message, context.tenantId, block, found);
        if (!access.send) delete item.link;
        items.push(item);
      }
      // Only a teacher's read looks past the first page: their families may sit further down the school's queue.
      startKey = own && items.length < want && scanned < TEACHER_SCAN_ROWS ? decodeKey(page.lastEvaluatedKey) : undefined;
    } while (startKey);
    return { items, ...(!access.send && { readOnly: true }) };
  }

  /** What staff did today, on the school's clock. A teacher sees their own students' families only. */
  async done(schoolId: string, cursor: string | undefined, context: RequestContext, now = new Date()): Promise<WhatsappDoneListDto> {
    const access = await this.queueAccess(schoolId, context, 'read');
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const date = await this.schoolDate(context, now);
    const page = await this.ddb.query<WhatsappDoneDayEntity>(client, context.tenantId, EntityKeyBuilder.waDoneDayPrefix(schoolId, date), undefined, undefined, undefined, DONE_PAGE, decodeKey(cursor, { keys: TABLE_KEY_NAMES, expected: { tenantId: context.tenantId } }));
    const items: WhatsappDoneItemDto[] = [];
    const names = new Map<string, Promise<string | undefined>>();
    let block: ContactBlock | undefined;
    for (const row of page.items) {
      const message = await this.ddb.getItem<SystemMessageEntity>(client, context.tenantId, EntityKeyBuilder.systemMessage(schoolId, row.sendId));
      if (message && await this.closedToParty(client, context.tenantId, message.studentId, row.party)) continue;
      block ??= await loadContactBlock(this.ddb, context.tenantId);
      const found = await this.family(client, context.tenantId, schoolId, row.party, block);
      if (access.students && !(found && access.students.has(found.student.studentId))) continue;
      if (!names.has(row.by)) names.set(row.by, Promise.resolve(this.identityClient?.getUserDisplayName(row.by, context)));
      const byName = await names.get(row.by);
      items.push({
        sendId: row.sendId, party: row.party, status: row.status, at: row.at,
        ...(message && { title: message.title }),
        ...(found && { guardianName: `${found.guardian.firstName} ${found.guardian.lastName}`.trim(), studentName: `${found.student.firstName ?? ''} ${found.student.lastName ?? ''}`.trim() }),
        ...(byName && { byName }),
      });
    }
    return { date, items, ...(page.lastEvaluatedKey && { nextCursor: page.lastEvaluatedKey }) };
  }

  private async schoolDate(context: RequestContext, now: Date): Promise<string> {
    const timeZone = await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null;
    return localIsoDate(timeZone, now);
  }

  private async itemFor(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    row: WhatsappQueueEntity,
    message: SystemMessageEntity,
    tenantId: string,
    block: ContactBlock,
    known?: { student: Student; guardian: Guardian } | null,
  ): Promise<WhatsappQueueItemDto> {
    const base = { sendId: row.sendId, party: row.party, queuedAt: row.queuedAt, title: message.title };
    const found = await this.closedToParty(client, tenantId, message.studentId, row.party)
      ? null
      : known !== undefined ? known : await this.family(client, tenantId, row.schoolId, row.party, block);
    if (!found) return { ...base, blockedReason: 'guardian_not_found' };
    const { student, guardian } = found;
    const named = { ...base, guardianName: `${guardian.firstName} ${guardian.lastName}`.trim(), studentName: `${student.firstName ?? ''} ${student.lastName ?? ''}`.trim() };
    const { digits, blocked } = await whatsappReach(this.ddb, client, tenantId, student.studentId, guardian, block);
    if (!digits) return { ...named, blockedReason: blocked };
    return { ...named, link: `https://wa.me/${digits}?text=${encodeURIComponent(`${message.title}\n${message.body}`)}` };
  }

  /** A guardian is never messaged about a child whose record is closed to them, whichever child they are listed under. */
  private async closedToParty(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, tenantId: string, studentId: string | undefined, party: string): Promise<boolean> {
    if (!studentId || !party.startsWith('guardian:')) return false;
    const student = await this.ddb.getItem<Student>(client, tenantId, EntityKeyBuilder.student(studentId));
    return userRecordBlocked(student, party.slice('guardian:'.length));
  }

  /** The student and guardian a queue party stands for, at this school. */
  private async family(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, tenantId: string, schoolId: string, party: string, block: ContactBlock): Promise<{ student: Student; guardian: Guardian } | null> {
    if (FAMILY_RE.test(party)) {
      const student = await this.ddb.getItem<Student>(client, tenantId, EntityKeyBuilder.student(party.slice('family:'.length)));
      if (!student || student.primarySchoolId !== schoolId) return null;
      const guardian = familyGuardian(student, block);
      return guardian ? { student, guardian } : null;
    }
    const userId = party.slice('guardian:'.length);
    const links = await this.ddb.query<{ studentId: string }>(client, tenantId, EntityKeyBuilder.guardianLinkPrefix(userId), undefined, undefined, undefined, 50);
    for (const link of links.items) {
      const student = await this.ddb.getItem<Student>(client, tenantId, EntityKeyBuilder.student(link.studentId));
      const guardian = student?.primarySchoolId === schoolId ? readingGuardians(student).find((g) => g.userId === userId) : undefined;
      if (student && guardian) return { student, guardian };
    }
    return null;
  }

  /** Records what staff did. A repeat tap changes nothing and answers the same. */
  async mark(dto: MarkWhatsappDto, context: RequestContext, now = new Date()): Promise<{ status: 'opened' | 'skipped'; alreadyDone: boolean }> {
    await this.queueAccess(dto.schoolId, context, 'mark');
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const done: WhatsappDoneEntity = {
      tenantId: context.tenantId, entityKey: EntityKeyBuilder.waDone(dto.schoolId, dto.sendId, dto.party), entityType: 'WA_DONE',
      schoolId: dto.schoolId, sendId: dto.sendId, party: dto.party, status: dto.status, by: context.userId, at: now.toISOString(),
      ttl: expiresAt(now, WHATSAPP_DONE_RETENTION_DAYS),
    };
    const existing = await this.ddb.getItem<WhatsappDoneEntity>(client, context.tenantId, done.entityKey);
    if (existing) return { status: existing.status, alreadyDone: true };
    const queueKey = EntityKeyBuilder.waQueue(dto.schoolId, new Date(dto.queuedAt).toISOString(), dto.sendId, dto.party);
    const row = await this.ddb.getItem<WhatsappQueueEntity>(client, context.tenantId, queueKey);
    if (!row) throw new ConflictException({ code: 'WHATSAPP_NOT_QUEUED', message: 'This family is not on the queue' });
    if (dto.status === 'opened') {
      const message = await this.ddb.getItem<SystemMessageEntity>(client, context.tenantId, EntityKeyBuilder.systemMessage(dto.schoolId, dto.sendId));
      const item = message ? await this.itemFor(client, row, message, context.tenantId, await loadContactBlock(this.ddb, context.tenantId)) : undefined;
      if (!item?.link) throw new ConflictException({ code: 'WHATSAPP_NOT_LINKABLE', message: 'This family cannot be messaged on WhatsApp; skip it instead', meta: { blockedReason: item?.blockedReason } });
    }
    const day = await this.schoolDate(context, now);
    const dayRow: WhatsappDoneDayEntity = {
      ...done, entityType: 'WA_DONE_DAY', entityKey: EntityKeyBuilder.waDoneDay(dto.schoolId, day, done.at, dto.sendId, dto.party),
      ttl: expiresAt(now, WHATSAPP_DONE_DAY_RETENTION_DAYS),
    };
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.ddb.getTableName(), Item: done, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Delete: { TableName: this.ddb.getTableName(), Key: { tenantId: context.tenantId, entityKey: queueKey }, ConditionExpression: 'attribute_exists(entityKey)' } },
        { Put: { TableName: this.ddb.getTableName(), Item: dayRow } },
      ], [{ schoolId: dto.schoolId, action: 'WHATSAPP_QUEUE_MARKED', target: { type: 'whatsapp_queue', id: dto.sendId }, after: { status: dto.status, party: dto.party } }]);
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        const raced = await this.ddb.getItem<WhatsappDoneEntity>(client, context.tenantId, done.entityKey);
        if (raced) return { status: raced.status, alreadyDone: true };
        throw new ConflictException({ code: 'WHATSAPP_NOT_QUEUED', message: 'This family is not on the queue' });
      }
      throw err;
    }
    this.logger.log(`whatsapp queue: schoolId=${dto.schoolId} status=${dto.status}`);
    return { status: dto.status, alreadyDone: false };
  }
}

