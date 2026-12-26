import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey } from '@app/common-utils';
import type {
  MessageChannel,
  MessageInboxDto,
  MessageInboxQueryDto,
  MessagingSettingsDto,
  SendStaffMessageDto,
  StaffMessageRecipientDto,
  StaffMessageSendDto,
  StaffReminderDto,
  UpdateMessagingSettingsDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { staffOnDate } from '../sections/section-staff';
import { MAX_TRANSACT_ITEMS, conditionFailedAt, countOutcomes, requireMessaging, sendIdFor } from './messaging-common';
import { schoolDay } from '../common/services/school-day';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export interface StaffMessageSendEntity extends BaseEntity, Omit<StaffMessageSendDto, 'dryRun'> {
  entityType: 'MESSAGE_SEND';
  kind: 'staff';
  requestId?: string;
  reminder?: StaffReminderDto;
}

export interface MessageInboxEntity extends BaseEntity {
  entityType: 'MESSAGE_INBOX';
  staffId: string;
  sendId: string;
  schoolId: string;
  subject: string;
  body: string;
  sectionIds: string[];
  sentAt: string;
  sentBy: string;
  reminder?: StaffReminderDto;
}

/** One reminder per classroom, reason and day: the marker row is written with the send and refuses a second. */
export interface ReminderMarkerEntity extends BaseEntity {
  entityType: 'MESSAGE_REMINDER_MARKER';
  schoolId: string;
  sectionId: string;
  sendId: string;
}

export interface MessagingSettingsEntity extends BaseEntity {
  entityType: 'MESSAGING_SETTINGS';
  schoolId: string;
  staffEmailEnabled: boolean;
  /** Unset: the school has not chosen, which allows it. */
  studentOfficeMessagesEnabled?: boolean;
}

const INBOX_PAGE = 50;

function reminderRateLimited(sectionIds: string[]): ConflictException {
  return new ConflictException({
    code: 'REMINDER_RATE_LIMITED',
    message: 'A reminder was already sent for these classrooms today',
    meta: { sectionIds },
  });
}

function markerConditionFailed(error: unknown, from: number, count: number): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | null;
  if (e?.name !== 'TransactionCanceledException') return false;
  return (e.CancellationReasons ?? []).slice(from, from + count).some((r) => r.Code === 'ConditionalCheckFailed');
}
/** The send row and its audit row leave the rest of the transaction for inbox rows. */
export const MAX_STAFF_RECIPIENTS = MAX_TRANSACT_ITEMS - 2;

function sendDto(e: StaffMessageSendEntity, dryRun = false): StaffMessageSendDto {
  return {
    sendId: e.sendId, schoolId: e.schoolId, subject: e.subject, body: e.body,
    sectionIds: e.sectionIds, sectionsWithoutStaff: e.sectionsWithoutStaff, channels: e.channels,
    recipients: e.recipients, counts: e.counts, dryRun,
    ...(!dryRun && { sentAt: e.sentAt, sentBy: e.sentBy }),
  };
}

/**
 * ACAD-9.B01 (#1251.1) — a message to the staff of chosen classrooms. The
 * recipients are the people on each classroom today (3.B09 `staff[]` with its
 * dated history, or the legacy teacher ids): the teacher of record and
 * everyone else on it, once each however many of the classrooms they are on.
 * In-app delivery is an inbox row written with the send log and its audit row
 * in one transaction. Email is the school's choice (POL-A2 recommended
 * default); with no email delivery service in the platform yet, an email
 * outcome is recorded `not_sent` (`channel_unavailable`), never claimed.
 */
@Injectable()
export class StaffMessagesService {
  private readonly logger = new Logger(StaffMessagesService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async send(dto: SendStaffMessageDto, context: RequestContext, now = new Date()): Promise<StaffMessageSendDto> {
    const dryRun = dto.dryRun === true;
    if (!dryRun) await requireMessaging('acadStaffMessages', context.tenantId, 'STAFF_MESSAGES_DISABLED', 'Messaging classroom staff');
    const { schoolId } = dto;
    const sectionIds = [...new Set(dto.sectionIds)];
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const outside = sectionIds.filter((id) => !this.dataScope.isSectionInScope(scope, id));
    if (outside.length) {
      throw new ForbiddenException({ code: 'SECTION_NOT_IN_SCOPE', message: 'Some classrooms are not in your scope at the school', meta: { sectionIds: outside } });
    }
    if (dto.reminder && scope.type !== 'school') {
      throw new ForbiddenException({ code: 'REMINDER_LEADER_ONLY', message: 'Only a school lead can send a staff reminder' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const sendId = sendIdFor(context.tenantId, schoolId, 'staff', dto.requestId);
    if (!dryRun && dto.requestId) {
      const earlier = await this.load(client, schoolId, sendId, context);
      if (earlier) return sendDto(earlier);
    }

    const found = await this.dynamoDb.batchGetItems<CourseSection>(
      client, sectionIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, id) })),
    );
    const live = new Map(found.filter((s) => s.isActive !== false && s.schoolId === schoolId).map((s) => [s.sectionId, s]));
    const missing = sectionIds.filter((id) => !live.has(id));
    if (missing.length) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: 'Some classrooms were not found at the school', meta: { sectionIds: missing } });
    }

    const today = await schoolDay(this.identityClient, context, now);
    const byStaff = new Map<string, StaffMessageRecipientDto['sections']>();
    const sectionsWithoutStaff: string[] = [];
    for (const id of sectionIds) {
      const staff = staffOnDate(live.get(id)!, today);
      if (!staff.length) sectionsWithoutStaff.push(id);
      for (const s of staff) {
        const on = byStaff.get(s.staffId) ?? [];
        if (!on.some((x) => x.sectionId === id)) on.push({ sectionId: id, classroomPosition: s.classroomPosition });
        byStaff.set(s.staffId, on);
      }
    }
    const limit = MAX_STAFF_RECIPIENTS - (dto.reminder ? sectionIds.length : 0);
    if (byStaff.size > limit) {
      throw new ConflictException({ code: 'MESSAGE_TOO_MANY_RECIPIENTS', message: `A message reaches at most ${limit} staff; send it in parts`, meta: { recipients: byStaff.size, limit } });
    }
    const markers: ReminderMarkerEntity[] = [];
    if (dto.reminder) {
      const sentAt = now.toISOString();
      for (const sectionId of sectionIds) {
        markers.push({
          tenantId: context.tenantId,
          entityKey: EntityKeyBuilder.reminderMarker(schoolId, dto.reminder.reason, sectionId, dto.reminder.date),
          entityType: 'MESSAGE_REMINDER_MARKER', schoolId, sectionId, sendId,
          createdAt: sentAt, createdBy: context.userId, updatedAt: sentAt, updatedBy: context.userId, version: 1,
        });
      }
      const held = await this.dynamoDb.batchGetItems<ReminderMarkerEntity>(client, markers.map((m) => ({ tenantId: m.tenantId, entityKey: m.entityKey })));
      const limited = held.filter((m) => m.sendId !== sendId).map((m) => m.sectionId);
      if (limited.length) throw reminderRateLimited(limited);
    }

    const channels = [...new Set<MessageChannel>(dto.channels ?? ['in_app'])];
    const emailEnabled = channels.includes('email') && (await this.settingsRow(client, schoolId, context))?.staffEmailEnabled === true;
    const recipients: StaffMessageRecipientDto[] = [];
    for (const [staffId, sections] of byStaff) {
      for (const channel of channels) {
        if (channel === 'in_app') recipients.push({ staffId, sections, channel, status: 'delivered' });
        else recipients.push({ staffId, sections, channel, ...(emailEnabled ? { status: 'not_sent', reason: 'channel_unavailable' } : { status: 'suppressed', reason: 'email_not_enabled' }) });
      }
    }

    const sentAt = now.toISOString();
    const entity: StaffMessageSendEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.messageSend(schoolId, sendId),
      entityType: 'MESSAGE_SEND',
      kind: 'staff',
      sendId, schoolId, subject: dto.subject, body: dto.body, sectionIds, sectionsWithoutStaff, channels,
      recipients, counts: countOutcomes(recipients), sentAt, sentBy: context.userId,
      ...(dto.requestId && { requestId: dto.requestId }),
      ...(dto.reminder && { reminder: dto.reminder }),
      createdAt: sentAt, createdBy: context.userId, updatedAt: sentAt, updatedBy: context.userId, version: 1,
    };
    if (dryRun) return sendDto(entity, true);

    const table = this.dynamoDb.getTableName();
    const put = (Item: object): TransactItem => ({ Put: { TableName: table, Item, ConditionExpression: 'attribute_not_exists(entityKey)' } });
    const inbox: MessageInboxEntity[] = channels.includes('in_app')
      ? [...byStaff].map(([staffId, sections]) => ({
          tenantId: context.tenantId,
          entityKey: EntityKeyBuilder.messageInbox(schoolId, staffId, sentAt, sendId),
          entityType: 'MESSAGE_INBOX',
          staffId, sendId, schoolId, subject: dto.subject, body: dto.body,
          sectionIds: sections.map((s) => s.sectionId), sentAt, sentBy: context.userId,
          ...(dto.reminder && { reminder: dto.reminder }),
          createdAt: sentAt, createdBy: context.userId, updatedAt: sentAt, updatedBy: context.userId, version: 1,
        }))
      : [];
    try {
      await this.audit.commit(client, context, [put(entity), ...inbox.map(put), ...markers.map(put)], [{
        schoolId,
        action: dto.reminder ? 'STAFF_REMINDER_SENT' : 'STAFF_MESSAGE_SENT',
        target: { type: 'MessageSend', id: sendId },
        after: { sectionIds, channels, recipientCount: byStaff.size, counts: entity.counts, ...(dto.reminder && { reminder: dto.reminder }) },
        mutationId: `message-send:${sendId}`,
      }]);
    } catch (error) {
      if (dto.requestId && conditionFailedAt(error, 0)) {
        const earlier = await this.load(client, schoolId, sendId, context);
        if (earlier) return sendDto(earlier);
      }
      if (markers.length && markerConditionFailed(error, 1 + inbox.length, markers.length)) {
        throw reminderRateLimited(sectionIds);
      }
      throw error;
    }
    this.logger.log(`staff message sent: schoolId=${schoolId} sendId=${sendId} sections=${sectionIds.length} recipients=${byStaff.size} channels=${channels.join(',')}`);
    return sendDto(entity);
  }

  async get(schoolId: string, sendId: string, context: RequestContext): Promise<StaffMessageSendDto> {
    await this.dataScope.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const row = await this.load(client, schoolId, sendId, context);
    if (!row) throw new NotFoundException({ code: 'MESSAGE_SEND_NOT_FOUND', message: 'No such message at the school', meta: { sendId } });
    return sendDto(row);
  }

  /** The caller's in-app messages at the school, newest first. */
  async inbox(query: MessageInboxQueryDto, context: RequestContext): Promise<MessageInboxDto> {
    const { schoolId } = query;
    const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const held = await this.identityClient.getUserRole(context.userId, schoolId, httpContext, context.email, context.emailVerified);
    const staffId = held?.staffId ?? (await this.identityClient.getOwnStaffId(context.userId, context)).staffId;
    if (!staffId) return { items: [] };
    const prefix = EntityKeyBuilder.messageInboxPrefix(schoolId, staffId);
    const startKey = decodeKey(query.cursor, { expected: { tenantId: context.tenantId }, keys: ['tenantId', 'entityKey'] });
    if (startKey && !String(startKey.entityKey).startsWith(prefix)) throw new BadRequestException('Invalid cursor');
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const page = await this.dynamoDb.query<MessageInboxEntity>(
      client, context.tenantId, prefix, query.kind === 'reminder' ? 'attribute_exists(reminder)' : undefined, undefined, undefined, INBOX_PAGE, startKey,
    );
    return {
      items: page.items.map((m) => ({ sendId: m.sendId, schoolId: m.schoolId, subject: m.subject, body: m.body, sectionIds: m.sectionIds, sentAt: m.sentAt, sentBy: m.sentBy, ...(m.reminder && { reminder: m.reminder }) })),
      ...(page.lastEvaluatedKey && { lastEvaluatedKey: page.lastEvaluatedKey }),
    };
  }

  async settings(schoolId: string, context: RequestContext): Promise<MessagingSettingsDto> {
    await this.dataScope.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    return settingsDto(schoolId, await this.settingsRow(client, schoolId, context), await academicFlagOn('acadStudentOfficeMessages', context.tenantId));
  }

  async updateSettings(schoolId: string, dto: UpdateMessagingSettingsDto, context: RequestContext): Promise<MessagingSettingsDto> {
    const studentOfficeOn = await academicFlagOn('acadStudentOfficeMessages', context.tenantId);
    const studentChoice = dto.studentOfficeMessagesEnabled;
    if (studentChoice !== undefined && !studentOfficeOn) {
      throw new ConflictException({ code: 'STUDENT_OFFICE_MESSAGES_DISABLED', message: 'Students writing to the office is not turned on for this tenant', meta: { flag: 'acadStudentOfficeMessages' } });
    }
    await this.dataScope.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const existing = await this.settingsRow(client, schoolId, context);
    // The student choice alone does not need staff messaging; touching the staff email choice does.
    if (studentChoice === undefined || dto.staffEmailEnabled !== (existing?.staffEmailEnabled === true)) {
      await requireMessaging('acadStaffMessages', context.tenantId, 'STAFF_MESSAGES_DISABLED', 'Messaging classroom staff');
    }
    const now = new Date().toISOString();
    const row: MessagingSettingsEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.messagingSettings(schoolId),
      entityType: 'MESSAGING_SETTINGS',
      schoolId,
      staffEmailEnabled: dto.staffEmailEnabled,
      ...((studentChoice ?? existing?.studentOfficeMessagesEnabled) !== undefined ? { studentOfficeMessagesEnabled: studentChoice ?? existing?.studentOfficeMessagesEnabled } : {}),
      createdAt: existing?.createdAt ?? now, createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now, updatedBy: context.userId, version: (existing?.version ?? 0) + 1,
    };
    const table = this.dynamoDb.getTableName();
    const put: TransactItem = existing
      ? { Put: { TableName: table, Item: row, ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': existing.version } } }
      : { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } };
    try {
      await this.audit.commit(client, context, [put], [{
        schoolId,
        action: 'MESSAGING_SETTINGS_UPDATED',
        target: { type: 'MessagingSettings', id: schoolId },
        before: { staffEmailEnabled: existing?.staffEmailEnabled ?? false, ...(studentChoice !== undefined ? { studentOfficeMessagesEnabled: existing?.studentOfficeMessagesEnabled !== false } : {}) },
        after: { staffEmailEnabled: dto.staffEmailEnabled, ...(studentChoice !== undefined ? { studentOfficeMessagesEnabled: studentChoice } : {}) },
      }]);
    } catch (error) {
      if (conditionFailedAt(error, 0)) {
        throw new ConflictException({ code: 'MESSAGING_SETTINGS_CHANGED', message: 'The settings changed while you were editing; reload and try again', meta: { schoolId } });
      }
      throw error;
    }
    return settingsDto(schoolId, row, studentOfficeOn);
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, sendId: string, context: RequestContext): Promise<StaffMessageSendEntity | null> {
    const row = await this.dynamoDb.getItem<StaffMessageSendEntity>(client, context.tenantId, EntityKeyBuilder.messageSend(schoolId, sendId));
    return row && row.kind === 'staff' ? row : null;
  }

  private settingsRow(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<MessagingSettingsEntity | null> {
    return this.dynamoDb.getItem<MessagingSettingsEntity>(client, context.tenantId, EntityKeyBuilder.messagingSettings(schoolId));
  }
}

function settingsDto(schoolId: string, row: MessagingSettingsEntity | null, studentOfficeOn: boolean): MessagingSettingsDto {
  return {
    schoolId,
    staffEmailEnabled: row?.staffEmailEnabled === true,
    ...(studentOfficeOn ? { studentOfficeMessagesEnabled: row?.studentOfficeMessagesEnabled !== false } : {}),
    ...(row && { updatedAt: row.updatedAt, updatedBy: row.updatedBy }),
  };
}
