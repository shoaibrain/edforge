import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage, thumbnailKey } from '@app/common-utils';
import { MESSAGE_ATTACHMENT_MAX_BYTES } from '@aibrains/shared-types';
import type {
  ConversationAttachmentDownloadDto, ConversationAttachmentThumbnailDto, ConversationAttachmentUploadDto, CreateConversationAttachmentDto, MessageAttachmentDto,
  ConversationListDto, ConversationMessageDto, ConversationMessagesDto, ConversationPartyDto, ConversationSummaryDto,
  ConversationRecipientDto, ConversationRecipientsDto, ConversationRecipientsQueryDto,
  MarkConversationReadDto, SendConversationMessageDto, StartConversationDto, StartConversationResultDto,
  LeaveConversationDto, LeaveConversationResultDto, MuteConversationDto,
  AssignConversationDto, CloseConversationDto, ConversationOfficeDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../common/entities/base.entity';
import type { RequestContext } from '../../common/entities';
import { AcademicAuditService } from '../../common/services/academic-audit.service';
import { AcademicFileStorageService, UPLOAD_URL_SECONDS } from '../../common/services/academic-file-storage.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import type { Student } from '../../common/entities/student.entity';
import type { CourseSection } from '../../common/entities/course.entity';
import type { SectionEnrollment } from '../../common/entities/section-enrollment.entity';
import type { StaffResponse } from '../../common/services/identity-client.service';
import { staffOnDate } from '../../sections/section-staff';
import { ChildTeachersService } from './child-teachers.service';
import { SystemInboxService } from '../system/system-inbox.service';
import { SystemMessagesService } from '../system/system-messages.service';
import { guardianRecipients, isOpenGuardian, isRestrictedGuardian, studentIsCurrent } from '../family-recipients';
import type { MessagingSettingsEntity } from '../staff-messages.service';
import { loadContactBlock } from '../contact-block';
import { readingGuardians } from '../../common/record-access';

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
const MAX_WATCHERS = 6;
const MAX_OFFICE_WATCHERS = 25;
const OFFICE_WATCH_DAYS = 30;
/** #2372 — an unsent draft file's row lives two days; its bytes, tagged as a draft by the scanner, go after 7 days (documents bucket lifecycle). */
const DRAFT_ATTACHMENT_DAYS = 2;
/** One push when a conversation first has something unread, then a reminder every fifth unread message: a busy thread does not buzz a phone for every line. */
const PUSH_AT_UNREAD = (unreadBefore: number) => unreadBefore <= 0 || unreadBefore % 5 === 0;
/** Who may read the school's family and student conversations: the school's leaders. */
const SUPERVISORS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
const leadParty = (schoolId: string) => `lead:${schoolId}`;
/** Who answers families at the school office: the leaders and office staff, never teachers. */
const OFFICE_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff']);
const officeParty = (schoolId: string) => `office:${schoolId}`;
/**
 * A tenant admin with no staff record: an account that answers the school office
 * inbox. It is not a published party kind, so it is kept on stored rows and never
 * put in a response.
 */
const ACCOUNT_PREFIX = 'account:';
const isAccountParty = (party: string) => party.startsWith(ACCOUNT_PREFIX);
const STUDENT_OFFICE_REFUSED = { code: 'STUDENT_OFFICE_MESSAGES_OFF', message: 'Students cannot write to the school office here' };
const OFFICE_LABEL = 'School office';
const GUARDIAN_RESTRICTED = { code: 'CONVERSATION_GUARDIAN_RESTRICTED', message: 'This parent or guardian cannot be messaged about this child' };
/** Staff record roles that map to an office role at the school (identity's staff-role to school-role table). */
const OFFICE_STAFF_ROLES = new Set(['principal', 'vice_principal', 'admin_staff', 'support_staff', 'it_staff', 'librarian', 'contractor', ...OFFICE_ROLES]);
const GONE_STATUSES = new Set(['terminated', 'resigned', 'inactive']);
const RECIPIENTS_DEFAULT_LIMIT = 50;
/** Pages of 100 read from the school's staff directory: a school's whole staff, with room to spare. */
const MAX_STAFF_PAGES = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  /** The child a family or student conversation is about. */
  studentId?: string;
  /** School leaders can read it in the supervised view (family and student conversations). */
  supervised?: boolean;
  members: Array<{ party: string; label?: string; readOnly?: boolean }>;
  createdBy: string;
  createdAt: string;
  lastSeq: number;
  lastMessageAt: string;
  lastMessagePreview: string;
  /** Who sent message `seq`; read only while that is still the last one. `by` is who wrote a message sent as the office. */
  lastSender?: { seq: number; party: string; by?: string };
  ttl: number;
  /** #2371 — the office's handling of a family conversation. Absent on rows never assigned or closed: open, version 0. */
  officeState?: 'open' | 'closed';
  officeVersion?: number;
  assignee?: { party: string; label?: string };
  assignedBy?: string;
  assignedAt?: string;
  closedAt?: string;
  closedBy?: string;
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
  /** For a message sent as the school office: the staff member who wrote it. */
  sentBy?: string;
  attachments?: MessageAttachmentDto[];
  /** #2424 — a system line: `left` is "<name> left", sent as the one who left. */
  event?: 'left';
  sentAt: string;
  ttl: number;
}

interface AttachmentEntity {
  tenantId: string;
  entityKey: string;
  /** CONV_DRAFT_ATT (#2372): announced before the conversation exists, bound to it by the start. */
  entityType: 'CONV_ATT' | 'CONV_DRAFT_ATT';
  attachmentId: string;
  uploadedBy: string;
  fileName: string;
  fileType: MessageAttachmentDto['fileType'];
  fileSize: number;
  storageKey: string;
  attState: 'pending' | 'sent';
  /** On a draft once sent: the conversation it went into. */
  conversationId?: string;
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
  readOnly?: boolean;
  /** #2424 — no push for this member while set; unread still counts. */
  muted?: boolean;
  /** #2424 — the member left a staff group: kept for the record, no longer theirs. */
  leftAt?: string;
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

interface Caller {
  party: string;
  kind: 'staff' | 'guardian' | 'student';
  /** The children a guardian or student is linked to at the school. */
  studentIds: string[];
  /** Staff who may answer the school office inbox (flag acadOfficeInbox on, office role). */
  office: boolean;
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
    private readonly dataScope: DataScopeService,
    private readonly childTeachers: ChildTeachersService,
    private readonly audit: AcademicAuditService,
    private readonly storage: AcademicFileStorageService,
  ) {}

  /** The caller's own party at the school and, for a guardian or student, the children they are linked to. */
  private async caller(schoolId: string, context: RequestContext): Promise<Caller> {
    const party = await this.parties.party(schoolId, context);
    if (!party) return this.accountCaller(schoolId, context);
    const kind = partyOf(party).kind as Caller['kind'];
    if (kind === 'staff') {
      const office = (await academicFlagOn('acadOfficeInbox', context.tenantId)) && OFFICE_ROLES.has((await this.dataScope.resolveScope(context.userId, schoolId, context)).role ?? '');
      return { party, kind, studentIds: [], office };
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const linked = scope.studentIds ?? [];
    return { party, kind, studentIds: kind === 'student' ? linked.slice(0, 1) : linked, office: false };
  }

  /**
   * The tenant admin runs every school in the workspace and need not be on any
   * school's staff. With the office inbox on they read and answer it as the
   * office; they have no inbox of their own and start no conversation. Anyone
   * else without a staff record has no place in messages.
   */
  private async accountCaller(schoolId: string, context: RequestContext): Promise<Caller> {
    const none = new NotFoundException({ code: 'NO_MESSAGE_PARTY', message: 'You have no messaging profile at this school' });
    if ((await this.dataScope.resolveScope(context.userId, schoolId, context)).role !== 'TenantAdmin') throw none;
    if (!(await academicFlagOn('acadOfficeInbox', context.tenantId))) throw none;
    return { party: `${ACCOUNT_PREFIX}${context.userId}`, kind: 'staff', studentIds: [], office: true };
  }

  /** Announces a file for a conversation and returns the presigned upload. The file is attached by naming its id in a send. */
  async createAttachment(conversationId: string, dto: CreateConversationAttachmentDto, context: RequestContext, now: Date = new Date()): Promise<ConversationAttachmentUploadDto> {
    await this.assertAttachmentsOn(context);
    const who = await this.caller(dto.schoolId, context);
    const { tenantId } = context;
    const own = await this.ownLink(who, dto.schoolId, conversationId, tenantId);
    const conv = own ? await this.ddb.getItem<ConversationEntity>(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.conversation(dto.schoolId, conversationId)) : null;
    if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    await this.assertStillTheirs(who, conv, tenantId);
    if (own.readOnly) throw new ForbiddenException({ code: 'CONVERSATION_READ_ONLY', message: 'You can read this conversation but not write in it' });
    await this.assertAddresseeOpen(who, conv, tenantId);
    const attachmentId = randomUUID();
    const storageKey = await this.attachmentStorageKey(context, dto, [dto.schoolId, conversationId, attachmentId]);
    const row: AttachmentEntity = {
      tenantId, entityKey: EntityKeyBuilder.conversationAttachment(dto.schoolId, conversationId, attachmentId), entityType: 'CONV_ATT', attachmentId,
      uploadedBy: who.party, fileName: dto.fileName, fileType: dto.fileType, fileSize: dto.fileSize, storageKey, attState: 'pending', ttl: expiresAt(now.toISOString()),
    };
    await this.ddb.putItem(this.ddb.getSystemClient(), row, 'attribute_not_exists(entityKey)');
    return { attachmentId, uploadUrl: await this.storage.uploadUrl(context.jwtToken, storageKey, dto.fileType, dto.fileSize, 'documents'), uploadExpiresIn: UPLOAD_URL_SECONDS };
  }

  /** A short-lived download link for a file on a message, for a member of the conversation (a watching guardian too). */
  async attachmentDownload(conversationId: string, attachmentId: string, query: { schoolId: string }, context: RequestContext): Promise<ConversationAttachmentDownloadDto> {
    const att = await this.visibleAttachment(conversationId, attachmentId, query, context);
    const scan = (await this.storage.scanState(context.jwtToken, att.storageKey)) ?? 'pending';
    return {
      ...attachmentDto(att), scan,
      ...(scan === 'clean' ? { downloadUrl: await this.storage.downloadUrl(context.jwtToken, att.storageKey, att.fileName, 'documents') } : {}),
    };
  }

  /**
   * #2372 — announces a file for the first message of a conversation that does not exist yet, and returns the presigned upload.
   * The start that names its id carries it; until then only its uploader can see or use it, exactly as on a conversation.
   */
  async createDraftAttachment(dto: CreateConversationAttachmentDto, context: RequestContext, now: Date = new Date()): Promise<ConversationAttachmentUploadDto> {
    await this.assertDraftsOn(context);
    const who = await this.caller(dto.schoolId, context);
    const { tenantId } = context;
    const attachmentId = randomUUID();
    const storageKey = await this.attachmentStorageKey(context, dto, [dto.schoolId, 'drafts', attachmentId]);
    const row: AttachmentEntity = {
      tenantId, entityKey: EntityKeyBuilder.conversationDraftAttachment(dto.schoolId, who.party, attachmentId), entityType: 'CONV_DRAFT_ATT', attachmentId,
      uploadedBy: who.party, fileName: dto.fileName, fileType: dto.fileType, fileSize: dto.fileSize, storageKey, attState: 'pending',
      ttl: Math.floor(now.getTime() / 1000) + DRAFT_ATTACHMENT_DAYS * 86_400,
    };
    await this.ddb.putItem(this.ddb.getSystemClient(), row, 'attribute_not_exists(entityKey)');
    return { attachmentId, uploadUrl: await this.storage.uploadUrl(context.jwtToken, storageKey, dto.fileType, dto.fileSize, 'documents'), uploadExpiresIn: UPLOAD_URL_SECONDS };
  }

  /** #2372 — the uploader's own unsent draft file: where the scan stands, and a link once clean. */
  async draftAttachmentDownload(attachmentId: string, query: { schoolId: string }, context: RequestContext): Promise<ConversationAttachmentDownloadDto> {
    await this.assertDraftsOn(context);
    const who = await this.caller(query.schoolId, context);
    const att = await this.ddb.getItem<AttachmentEntity>(this.ddb.getSystemClient(), context.tenantId, EntityKeyBuilder.conversationDraftAttachment(query.schoolId, who.party, attachmentId));
    if (!att || att.attState !== 'pending') throw new NotFoundException({ code: 'ATTACHMENT_NOT_FOUND', message: 'No such attachment' });
    const scan = (await this.storage.scanState(context.jwtToken, att.storageKey)) ?? 'pending';
    return {
      ...attachmentDto(att), scan,
      ...(scan === 'clean' ? { downloadUrl: await this.storage.downloadUrl(context.jwtToken, att.storageKey, att.fileName, 'documents') } : {}),
    };
  }

  /** A file on a conversation the caller is in (a watching guardian too); a file not yet on a message only for the one who announced it. */
  private async visibleAttachment(conversationId: string, attachmentId: string, query: { schoolId: string }, context: RequestContext): Promise<AttachmentEntity> {
    await this.assertAttachmentsOn(context);
    const who = await this.caller(query.schoolId, context);
    const { tenantId } = context;
    const own = await this.ownLink(who, query.schoolId, conversationId, tenantId);
    const conv = own ? await this.ddb.getItem<ConversationEntity>(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.conversation(query.schoolId, conversationId)) : null;
    if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    await this.assertStillTheirs(who, conv, tenantId);
    const att = await this.ddb.getItem<AttachmentEntity>(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.conversationAttachment(query.schoolId, conversationId, attachmentId));
    // A file not yet on a message is visible only to the one who announced it, so they can see when the scan is done.
    if (!att || (att.attState !== 'sent' && att.uploadedBy !== who.party)) throw new NotFoundException({ code: 'ATTACHMENT_NOT_FOUND', message: 'No such attachment' });
    return att;
  }

  /** #2372 — a short-lived link to an image's 96px copy, for whoever may download the file itself. */
  async attachmentThumbnail(conversationId: string, attachmentId: string, query: { schoolId: string }, context: RequestContext): Promise<ConversationAttachmentThumbnailDto> {
    if (!(await academicFlagOn('acadImageThumbnails', context.tenantId))) {
      throw new ConflictException({ code: 'IMAGE_THUMBNAILS_DISABLED', message: 'Image thumbnails are not turned on for this tenant', meta: { flag: 'acadImageThumbnails' } });
    }
    const att = await this.visibleAttachment(conversationId, attachmentId, query, context);
    const thumbKey = thumbnailOf(att);
    if (!thumbKey) throw new NotFoundException({ code: 'THUMBNAIL_NOT_AVAILABLE', message: 'This file has no thumbnail' });
    const scan = (await this.storage.scanState(context.jwtToken, att.storageKey)) ?? 'pending';
    // The scanner writes the copy, tagged clean, only after the original passed; until it is there the answer stays pending.
    const ready = scan === 'clean' && (await this.storage.scanState(context.jwtToken, thumbKey)) === 'clean';
    return {
      attachmentId, scan: scan === 'clean' && !ready ? 'pending' : scan,
      ...(ready ? { thumbnailUrl: await this.storage.downloadUrl(context.jwtToken, thumbKey, `${att.attachmentId}.jpg`, 'documents', 'inline') } : {}),
    };
  }

  /** With thumbnails on, a file is stored as `.../original` so the scanner writes its 96px copy beside it (images only). */
  private async attachmentStorageKey(context: RequestContext, dto: CreateConversationAttachmentDto, parts: string[]): Promise<string> {
    const thumbs = dto.fileType !== 'application/pdf' && (await academicFlagOn('acadImageThumbnails', context.tenantId));
    return AcademicFileStorageService.documentKey(context.tenantId, 'messages', ...parts, ...(thumbs ? ['original'] : []));
  }

  private async assertDraftsOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadFirstMessageFiles', context.tenantId))) {
      throw new ConflictException({ code: 'FIRST_MESSAGE_FILES_DISABLED', message: 'Files on a first message are not turned on for this tenant', meta: { flag: 'acadFirstMessageFiles' } });
    }
    await this.assertAttachmentsOn(context);
  }

  private async assertAttachmentsOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadMessageAttachments', context.tenantId))) {
      throw new ConflictException({ code: 'MESSAGE_ATTACHMENTS_DISABLED', message: 'Message attachments are not turned on for this tenant', meta: { flag: 'acadMessageAttachments' } });
    }
  }

  /** The files a send names: announced by the sender here, still unsent, and uploaded as announced. */
  private async loadAttachments(schoolId: string, conversationId: string, ids: string[], caller: string, context: RequestContext): Promise<AttachmentEntity[]> {
    await this.assertAttachmentsOn(context);
    const { tenantId } = context;
    const unique = [...new Set(ids)];
    const rows = await this.ddb.batchGetItems<AttachmentEntity>(this.ddb.getSystemClient(), unique.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.conversationAttachment(schoolId, conversationId, id) })));
    const byId = new Map(rows.map((r) => [r.attachmentId, r]));
    const found = unique.map((id) => byId.get(id));
    if (found.some((r) => !r || r.uploadedBy !== caller || r.attState !== 'pending')) {
      throw new BadRequestException({ code: 'ATTACHMENT_NOT_AVAILABLE', message: 'An attachment is unknown, not yours, or already sent' });
    }
    return this.uploadedAsAnnounced(found as AttachmentEntity[], context);
  }

  /** #2372 — the draft files a start names: the caller's own (the key holds their party), still unsent, and uploaded as announced. */
  private async loadDrafts(schoolId: string, ids: string[], caller: string, context: RequestContext): Promise<AttachmentEntity[]> {
    await this.assertDraftsOn(context);
    const { tenantId } = context;
    const unique = [...new Set(ids)];
    const rows = await this.ddb.batchGetItems<AttachmentEntity>(this.ddb.getSystemClient(), unique.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.conversationDraftAttachment(schoolId, caller, id) })));
    const byId = new Map(rows.map((r) => [r.attachmentId, r]));
    const found = unique.map((id) => byId.get(id));
    if (found.some((r) => !r || r.entityType !== 'CONV_DRAFT_ATT' || r.uploadedBy !== caller || r.attState !== 'pending')) {
      throw new BadRequestException({ code: 'ATTACHMENT_NOT_AVAILABLE', message: 'An attachment is unknown, not yours, or already sent' });
    }
    return this.uploadedAsAnnounced(found as AttachmentEntity[], context);
  }

  private async uploadedAsAnnounced(found: AttachmentEntity[], context: RequestContext): Promise<AttachmentEntity[]> {
    const ready: AttachmentEntity[] = [];
    for (const a of found) {
      // Only a file the scanner passed can go on a message; its type was checked from the bytes, and an image may have been rewritten, so the size is read back.
      const scan = await this.storage.scanState(context.jwtToken, a.storageKey);
      if (scan === null) throw new ConflictException({ code: 'ATTACHMENT_NOT_UPLOADED', message: 'The file has not been uploaded yet', meta: { attachmentId: a.attachmentId } });
      if (scan === 'pending') throw new ConflictException({ code: 'ATTACHMENT_SCANNING', message: 'The file is still being checked. Try again in a moment.', meta: { attachmentId: a.attachmentId } });
      if (scan === 'rejected') throw new ConflictException({ code: 'ATTACHMENT_REJECTED', message: 'The file did not pass the safety check', meta: { attachmentId: a.attachmentId } });
      const stored = await this.storage.head(context.jwtToken, a.storageKey, 'documents');
      if (!stored || stored.contentType !== a.fileType || (stored.contentLength ?? 0) > MESSAGE_ATTACHMENT_MAX_BYTES) {
        throw new ConflictException({ code: 'ATTACHMENT_UPLOAD_MISMATCH', message: 'The uploaded file is not the one announced', meta: { attachmentId: a.attachmentId } });
      }
      ready.push({ ...a, fileSize: stored.contentLength ?? a.fileSize });
    }
    return ready;
  }

  /** The caller's own link, or for office staff the school office's shared one. */
  private async ownLink(who: Caller, schoolId: string, conversationId: string, tenantId: string): Promise<LinkEntity | null> {
    const client = this.ddb.getSystemClient();
    const found = await this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(who.party, schoolId, conversationId));
    const own = found && !found.leftAt ? found : null;
    if (own || !who.office) return own;
    return this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(officeParty(schoolId), schoolId, conversationId));
  }

  /**
   * A guardian or student keeps access only while the child is still theirs, and a guardian only while the school lets them be
   * contacted about that child. The exception is the guardian's own conversation with the school office: the school stays reachable.
   */
  private async assertStillTheirs(caller: Pick<Caller, 'party' | 'kind' | 'studentIds'>, conv: ConversationEntity, tenantId: string): Promise<void> {
    if (caller.kind === 'staff') return;
    const notTheirs = !conv.studentId || !caller.studentIds.includes(conv.studentId);
    if (notTheirs || (!officeGuardian(conv) && (await this.restrictedParties(tenantId, conv.studentId!, [caller.party])).size > 0)) {
      throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    }
  }

  /** Which of these parties are guardians the school has stopped contact with about this child, read from the live record each time. */
  private async restrictedParties(tenantId: string, studentId: string, parties: string[]): Promise<Set<string>> {
    const guardians = parties.filter((p) => p.startsWith('guardian:'));
    if (guardians.length === 0) return new Set();
    const student = await this.ddb.getItem<Student>(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.student(studentId), true);
    return new Set(guardians.filter((p) => isRestrictedGuardian(student, partyOf(p).id)));
  }

  /**
   * Staff are refused when the guardian they would be writing to is restricted. A guardian who only reads along is left out
   * instead, and the office may answer the guardian's own conversation with it, having been shown the restriction.
   */
  private async assertAddresseeOpen(who: Caller, conv: ConversationEntity, tenantId: string): Promise<void> {
    if (who.kind !== 'staff' || !conv.studentId || officeGuardian(conv)) return;
    const addressees = conv.members.filter((m) => !m.readOnly).map((m) => m.party);
    if ((await this.restrictedParties(tenantId, conv.studentId, addressees)).size > 0) throw new ForbiddenException(GUARDIAN_RESTRICTED);
    const guardians = addressees.filter((p) => p.startsWith('guardian:'));
    if (guardians.length === 0) return;
    const block = await loadContactBlock(this.ddb, tenantId);
    if (guardians.some((p) => block.login(partyOf(p).id))) throw new ForbiddenException(GUARDIAN_RESTRICTED);
  }

  private async officeGuardianRestricted(tenantId: string, conv: ConversationEntity): Promise<boolean> {
    const guardian = officeGuardian(conv);
    return !!guardian && !!conv.studentId && (await this.restrictedParties(tenantId, conv.studentId, [guardian])).size > 0;
  }

  private async staffLabel(staffId: string, schoolId: string, context: RequestContext): Promise<string | undefined> {
    const staff = await this.identity.getStaffIfExists(staffId, context);
    return staff ? staffCard(staff, schoolId)?.name : undefined;
  }

  /** A guardian or student may not read staff records; identity's names read gives the teacher's name, current staff at the school only. */
  private async familyStaffLabel(staffId: string, schoolId: string, context: RequestContext): Promise<string | undefined> {
    try {
      return (await this.identity.getStaffNames(schoolId, [staffId], context)).get(staffId)?.name;
    } catch (error) {
      this.logger.warn({ action: 'conversations.staff_names_unavailable', error: error instanceof Error ? error.message : 'unknown' });
      throw new ServiceUnavailableException({ code: 'STAFF_NAMES_UNAVAILABLE', message: 'The teacher could not be looked up. Try again.' });
    }
  }

  /**
   * #2200 — the people the caller may start a conversation with, by the rules
   * `plan` and `planOffice` enforce, read from live school records. Staff:
   * the school's other current staff, and the guardians and students of the
   * children they teach today. A guardian: the teachers of each linked child
   * today and, with the office inbox on, the school office about that child.
   * A student: their own teachers today. Names, roles and (for staff callers)
   * photos only; a family caller's teacher names come from identity's names
   * read (acadStaffNamesRead), since staff records are closed to them.
   */
  async recipients(query: ConversationRecipientsQueryDto, context: RequestContext): Promise<ConversationRecipientsDto> {
    if (!(await academicFlagOn('acadConversationRecipients', context.tenantId))) {
      throw new NotFoundException({ code: 'CONVERSATION_RECIPIENTS_DISABLED', message: 'Not found' });
    }
    const after = query.cursor ? parseRecipientCursor(query.cursor) : undefined;
    const who = await this.caller(query.schoolId, context);
    const found = who.kind === 'staff' ? await this.staffRecipients(who, query.schoolId, context) : await this.familyRecipients(who, query.schoolId, context);
    const q = query.q?.toLowerCase();
    let rows = [...found.items.values()]
      .filter((r) => !q || nameMatches(r.name, q))
      .map((r) => ({ r, key: recipientSortKey(r) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    if (after !== undefined) rows = rows.filter((x) => x.key > after);
    const limit = query.limit ?? RECIPIENTS_DEFAULT_LIMIT;
    const page = rows.slice(0, limit);
    return {
      items: page.map((x) => x.r),
      ...(rows.length > limit ? { cursor: Buffer.from(JSON.stringify({ k: page[page.length - 1].key })).toString('base64url') } : {}),
      ...(found.partial ? { partial: true as const } : {}),
    };
  }

  private async staffRecipients(who: Caller, schoolId: string, context: RequestContext): Promise<{ items: Map<string, ConversationRecipientDto>; partial: boolean }> {
    const me = who.party.slice('staff:'.length);
    const items = new Map<string, ConversationRecipientDto>();
    let partial = false;
    try {
      let cursor: string | undefined;
      for (let pages = 0; pages < MAX_STAFF_PAGES; pages++) {
        const page = await this.identity.getSchoolStaff(schoolId, context, { limit: 100, ...(cursor ? { cursor } : {}) });
        for (const staff of page.items ?? []) {
          const card = staff.staffId !== me && UUID_RE.test(staff.staffId) ? staffCard(staff, schoolId) : undefined;
          if (card?.name) add(items, { party: { kind: 'staff', id: staff.staffId }, kind: 'staff', ...card });
        }
        cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
        if (!cursor) break;
      }
      if (cursor) partial = true;
    } catch (error) {
      partial = true;
      this.logger.warn({ action: 'conversations.recipients.staff_unavailable', error: error instanceof Error ? error.message : 'unknown' });
    }

    const client = this.ddb.getSystemClient();
    const today = localIsoDate(await this.identity.getTenantTimezone(context));
    const scope = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const gsi1 = <T>(prefix: string) => queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.ddb.queryGSI<T>(client, 'GSI1', scope, prefix, 'begins_with', 'isActive = :live', { ':live': true }, undefined, pageSize, true, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 100);
    const sections = (await gsi1<CourseSection>('SECTION#'))
      .filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && s.schoolId === schoolId && staffOnDate(s, today).some((x) => x.staffId === me));
    const studentIds = new Set<string>();
    for (const section of sections) {
      for (const e of await gsi1<SectionEnrollment>(`SEC_ENROLL#${section.sectionId}#`)) {
        const began = (e.beginDate ?? e.enrolledAt)?.slice(0, 10);
        if (e.schoolId === schoolId && e.sectionId === section.sectionId && e.studentId && (!began || began <= today)) studentIds.add(e.studentId);
      }
    }
    const students = studentIds.size
      ? await this.ddb.batchGetItems<Student>(client, [...studentIds].map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })))
      : [];
    const block = students.some((s) => s.guardians?.some((g) => g.userId)) ? await loadContactBlock(this.ddb, context.tenantId) : undefined;
    for (const student of students) {
      if (student.tenantId !== context.tenantId || !studentIsCurrent(student, schoolId) || !UUID_RE.test(student.studentId)) continue;
      const about = { studentId: student.studentId, name: `${student.firstName} ${student.lastName}`.trim() };
      add(items, { party: { kind: 'student', id: student.studentId }, kind: 'student', name: about.name, about });
      for (const g of student.guardians ?? []) {
        const name = `${g.firstName ?? ''} ${g.lastName ?? ''}`.trim();
        if (g.userId && isOpenGuardian(student, g.userId) && !block?.login(g.userId) && UUID_RE.test(g.userId) && name) add(items, { party: { kind: 'guardian', id: g.userId }, kind: 'guardian', name, about });
      }
    }
    return { items, partial };
  }

  private async familyRecipients(who: Caller, schoolId: string, context: RequestContext): Promise<{ items: Map<string, ConversationRecipientDto>; partial: boolean }> {
    const items = new Map<string, ConversationRecipientDto>();
    let partial = false;
    const me = partyOf(who.party).id;
    const office = who.kind === 'guardian'
      ? await academicFlagOn('acadOfficeInbox', context.tenantId)
      : await this.studentOfficeOpen(schoolId, context);
    const wanted: Array<{ teacherId: string; about: { studentId: string; name: string } }> = [];
    for (const studentId of who.studentIds) {
      const student = await this.ddb.getItem<Student>(this.ddb.getSystemClient(), context.tenantId, EntityKeyBuilder.student(studentId));
      if (!student || student.status === 'inactive' || !UUID_RE.test(studentId)) continue;
      if (who.kind === 'guardian' && !readingGuardians(student).some((g) => g.userId === me)) continue;
      if (who.kind === 'student' && me !== studentId) continue;
      const about = { studentId, name: `${student.firstName} ${student.lastName}`.trim() };
      if (office && (who.kind === 'guardian' || studentIsCurrent(student, schoolId))) add(items, { party: { kind: 'office', id: schoolId }, kind: 'office', name: OFFICE_LABEL, about });
      if (who.kind === 'guardian' && !isOpenGuardian(student, me)) continue;
      for (const teacherId of await this.childTeachers.teachingStaffIds(studentId, schoolId, context)) {
        if (UUID_RE.test(teacherId)) wanted.push({ teacherId, about });
      }
    }
    if (wanted.length === 0) return { items, partial };
    let names = new Map<string, { name: string; role?: string }>();
    try {
      names = await this.identity.getStaffNames(schoolId, wanted.map((w) => w.teacherId), context);
    } catch (error) {
      partial = true;
      this.logger.warn({ action: 'conversations.recipients.teacher_unavailable', error: error instanceof Error ? error.message : 'unknown' });
    }
    for (const { teacherId, about } of wanted) {
      const card = names.get(teacherId);
      if (card?.name) add(items, { party: { kind: 'staff', id: teacherId }, kind: 'staff', name: card.name, ...(card.role ? { role: card.role } : {}), about });
    }
    return { items, partial };
  }

  async list(query: { schoolId: string; cursor?: string }, context: RequestContext, now: Date = new Date()): Promise<ConversationListDto> {
    const who = await this.caller(query.schoolId, context);
    // Watchers are pushed by staff id, so an account without a record is not one.
    if (who.office && !isAccountParty(who.party)) await this.watchOffice(who, query.schoolId, context.tenantId, now);
    return this.listFor(who, query, context, now);
  }

  private async listFor(who: Caller, query: { schoolId: string; cursor?: string }, context: RequestContext, now: Date): Promise<ConversationListDto> {
    const party = who.party;
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const links: LinkEntity[] = [];
    for (const owner of who.office ? [party, officeParty(query.schoolId)] : [party]) {
      const prefix = EntityKeyBuilder.conversationLinkPrefix(owner, query.schoolId);
      const before = links.length;
      let start: Record<string, unknown> | undefined;
      do {
        const page = await this.ddb.query<LinkEntity>(client, tenantId, prefix, undefined, undefined, undefined, 100, start);
        links.push(...page.items.filter((l) => !l.leftAt));
        start = page.hasMore ? decodeKey(page.lastEvaluatedKey) : undefined;
      } while (start && links.length - before < MAX_CONVERSATION_LINKS);
    }
    const convs = await this.ddb.batchGetItems<ConversationEntity>(client, links.map((l) => ({ tenantId, entityKey: EntityKeyBuilder.conversation(query.schoolId, l.conversationId) })));
    const read = new Map(links.map((l) => [l.conversationId, l.lastReadSeq]));
    const muted = (await academicFlagOn('acadConversationMute', context.tenantId)) ? new Set(links.filter((l) => l.muted && l.party === party).map((l) => l.conversationId)) : new Set<string>();
    const cutoff = now.getTime() - CONVERSATION_IDLE_HIDE_DAYS * 86_400_000;
    const officeView = await this.officeView(who, context);
    const closed = new Set<string>();
    if (who.kind === 'guardian') {
      for (const studentId of who.studentIds) if ((await this.restrictedParties(tenantId, studentId, [party])).size > 0) closed.add(studentId);
    }
    let rows = convs
      .filter((c) => Date.parse(c.lastMessageAt) >= cutoff)
      .filter((c) => who.kind === 'staff' || (!!c.studentId && who.studentIds.includes(c.studentId) && (!closed.has(c.studentId) || !!officeGuardian(c))))
      .sort((a, b) => (a.lastMessageAt === b.lastMessageAt ? a.conversationId.localeCompare(b.conversationId) : b.lastMessageAt.localeCompare(a.lastMessageAt)));
    if (query.cursor) {
      const after = parseCursor(query.cursor);
      rows = rows.filter((c) => c.lastMessageAt < after.at || (c.lastMessageAt === after.at && c.conversationId.localeCompare(after.id) > 0));
    }
    const pageRows = rows.slice(0, CONVERSATION_PAGE);
    const last = pageRows[pageRows.length - 1];
    const flagged = new Set<string>();
    if (who.office) {
      for (const c of pageRows) if (await this.officeGuardianRestricted(tenantId, c)) flagged.add(c.conversationId);
    }
    return {
      items: pageRows.map((c) => ({
        ...summary(c, Math.max(0, c.lastSeq - (read.get(c.conversationId) ?? 0)), party, officeView),
        ...(muted.has(c.conversationId) ? { muted: true } : {}),
        ...(flagged.has(c.conversationId) ? { guardianContactRestricted: true as const } : {}),
      })),
      ...(rows.length > CONVERSATION_PAGE && last ? { cursor: Buffer.from(JSON.stringify({ at: last.lastMessageAt, id: last.conversationId })).toString('base64url') } : {}),
    };
  }

  async start(dto: StartConversationDto, context: RequestContext, now: Date = new Date()): Promise<StartConversationResultDto> {
    const who = await this.caller(dto.schoolId, context);
    const caller = who.party;
    // The other side of a new conversation would have no one to name.
    if (isAccountParty(caller)) throw new ForbiddenException({ code: 'CONVERSATION_PARTY_NOT_ALLOWED', message: 'You cannot message that person' });
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();

    const replay = await this.ddb.getItem<ClientMarker>(client, tenantId, EntityKeyBuilder.conversationClient(dto.schoolId, caller, dto.clientMessageId));
    if (replay) return this.resultOf(tenantId, dto.schoolId, replay.conversationId, replay.seq, who);

    const others = dto.parties.map(partyKey);
    if (others.includes(caller)) throw new BadRequestException({ code: 'CONVERSATION_SELF', message: 'You cannot start a conversation with yourself' });
    const plan = await this.plan(dto, who, context);

    const directKey = dto.kind === 'direct' ? EntityKeyBuilder.conversationDirect(plan.studentId ? `${dto.schoolId}#${plan.studentId}` : dto.schoolId, caller, others[0]) : undefined;
    if (directKey) {
      const existing = await this.ddb.getItem<{ conversationId: string }>(client, tenantId, directKey);
      if (existing) return this.sendInto(dto.schoolId, existing.conversationId, who, { text: dto.text, clientMessageId: dto.clientMessageId, draftAttachmentIds: dto.attachmentIds }, context, now);
    }

    const loaded = dto.attachmentIds?.length ? await this.loadDrafts(dto.schoolId, dto.attachmentIds, caller, context) : [];
    const at = now.toISOString();
    const conversationId = randomUUID();
    const drafts = await this.copyDrafts(loaded, dto.schoolId, conversationId, context);
    const members = [
      { party: caller, label: plan.callerLabel },
      ...others.map((party) => ({ party, label: plan.labels.get(party) })),
      ...plan.watchers.map((w) => ({ party: w.party, label: w.label, readOnly: true })),
    ].map((m) => ({ party: m.party, ...(m.label ? { label: m.label } : {}), ...('readOnly' in m && m.readOnly ? { readOnly: true } : {}) }));
    const conv: ConversationEntity = {
      tenantId, entityKey: EntityKeyBuilder.conversation(dto.schoolId, conversationId), entityType: 'CONV',
      schoolId: dto.schoolId, conversationId, kind: dto.kind, ...(dto.title ? { title: dto.title } : {}), ...(plan.studentId ? { studentId: plan.studentId, supervised: true } : {}), members,
      createdBy: caller, createdAt: at, lastSeq: 1, lastMessageAt: at, lastMessagePreview: preview(dto.text), lastSender: { seq: 1, party: caller }, ttl: expiresAt(at),
    };
    const items: TransactItem[] = [
      { Put: { TableName: this.ddb.getTableName(), Item: conv, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ...members.map((m): TransactItem => ({
        Put: { TableName: this.ddb.getTableName(), Item: { ...this.link(tenantId, m.party, dto.schoolId, conversationId, m.party === caller ? 1 : 0, at), ...(m.readOnly ? { readOnly: true } : {}) } },
      })),
      ...(plan.studentId ? [{
        Put: { TableName: this.ddb.getTableName(), Item: { ...this.link(tenantId, leadParty(dto.schoolId), dto.schoolId, conversationId, 0, at), readOnly: true } },
      } as TransactItem] : []),
      { Put: { TableName: this.ddb.getTableName(), Item: this.messageRow(tenantId, dto.schoolId, conversationId, 1, caller, dto.text, at, undefined, undefined, drafts) } },
      { Put: { TableName: this.ddb.getTableName(), Item: this.marker(tenantId, dto.schoolId, caller, dto.clientMessageId, conversationId, 1, at), ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ...this.bindDrafts(drafts, dto.schoolId, conversationId, at),
      ...(directKey ? [{
        Put: {
          TableName: this.ddb.getTableName(),
          Item: { tenantId, entityKey: directKey, entityType: 'CONV_DIRECT', conversationId, ttl: expiresAt(at) },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      } as TransactItem] : []),
    ];
    try {
      await this.ddb.transactWrite(client, items);
    } catch (err) {
      if (!canceled(err)) throw err;
      // A concurrent start of the same direct conversation, or a retry of this one, won the race: answer from it.
      const again = await this.ddb.getItem<ClientMarker>(client, tenantId, EntityKeyBuilder.conversationClient(dto.schoolId, caller, dto.clientMessageId), true);
      if (again) return this.resultOf(tenantId, dto.schoolId, again.conversationId, again.seq, who);
      if (directKey) {
        const existing = await this.ddb.getItem<{ conversationId: string }>(client, tenantId, directKey, true);
        if (existing) return this.sendInto(dto.schoolId, existing.conversationId, who, { text: dto.text, clientMessageId: dto.clientMessageId, draftAttachmentIds: dto.attachmentIds }, context, now);
      }
      throw new ConflictException({ code: 'CONVERSATION_CONFLICT', message: 'Could not start the conversation. Try again.' });
    }
    await this.notify(context, dto.schoolId, conversationId, 1, caller, members.filter((m) => !m.readOnly).map((m) => m.party), plan.callerLabel ?? 'New message', caller, plan.studentId);
    return { conversation: summary(conv, 0, caller), message: toMessage(this.messageRow(tenantId, dto.schoolId, conversationId, 1, caller, dto.text, at, undefined, undefined, drafts)) };
  }

  /**
   * Who may start this conversation, from live school records. Staff to staff
   * is open to staff at the school. A family or student conversation is always
   * one to one with a teacher of the child today, about that child, and never
   * between families, students, or a family and a student. A student's
   * conversation with a teacher is watched read-only by their guardians.
   */
  private async plan(dto: StartConversationDto, who: Caller, context: RequestContext): Promise<{
    labels: Map<string, string | undefined>; callerLabel?: string; watchers: Array<{ party: string; label?: string }>; studentId?: string;
  }> {
    const labels = new Map<string, string | undefined>();
    const staffCaller = who.kind === 'staff';
    const callerStaffId = staffCaller ? who.party.slice('staff:'.length) : undefined;

    if (staffCaller && dto.parties.every((p) => p.kind === 'staff')) {
      for (const p of dto.parties) {
        const label = await this.staffLabel(p.id, dto.schoolId, context);
        if (label === undefined) throw new BadRequestException({ code: 'CONVERSATION_PARTY_UNKNOWN', message: 'Someone you named is not staff at this school' });
        labels.set(partyKey(p), label);
      }
      return { labels, callerLabel: await this.staffLabel(callerStaffId!, dto.schoolId, context), watchers: [] };
    }

    const notAllowed = () => new ForbiddenException({ code: 'CONVERSATION_PARTY_NOT_ALLOWED', message: 'You cannot message that person' });
    if (dto.parties.some((p) => p.kind === 'office')) return this.planOffice(dto, who, context, notAllowed);
    if (dto.kind !== 'direct') throw new ForbiddenException({ code: 'CONVERSATIONS_STAFF_ONLY', message: 'Groups are for school staff' });
    const other = dto.parties[0];
    if (staffCaller ? other.kind !== 'guardian' && other.kind !== 'student' : other.kind !== 'staff') throw notAllowed();
    const studentId = dto.studentId;
    if (!studentId) throw new BadRequestException({ code: 'CONVERSATION_STUDENT_REQUIRED', message: 'Say which child this is about' });
    if (!staffCaller && !who.studentIds.includes(studentId)) throw new ForbiddenException({ code: 'CONVERSATION_NOT_YOUR_CHILD', message: 'That child is not linked to you' });
    const teacherId = staffCaller ? callerStaffId! : other.id;
    const teachers = await this.childTeachers.teachingStaffIds(studentId, dto.schoolId, context);
    if (!teachers.has(teacherId)) throw new ForbiddenException({ code: 'CONVERSATION_NOT_CHILDS_TEACHER', message: 'That teacher does not teach this child' });

    const student = await this.ddb.getItem<Student>(this.ddb.getSystemClient(), context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || !studentIsCurrent(student, dto.schoolId)) throw new BadRequestException({ code: 'CONVERSATION_PARTY_UNKNOWN', message: 'That child is not at this school' });
    const guardianLabel = (userId: string) => {
      const g = readingGuardians(student).find((x) => x.userId === userId);
      return g ? `${g.firstName} ${g.lastName}`.trim() : undefined;
    };
    const studentLabel = `${student.firstName} ${student.lastName}`.trim();

    const familyParty = staffCaller ? other : partyOf(who.party);
    if (familyParty.kind === 'student' && familyParty.id !== studentId) throw notAllowed();
    if (familyParty.kind === 'guardian' && guardianLabel(familyParty.id) === undefined) throw notAllowed();
    // A guardian under a custody or no-contact restriction is never listed, and naming one anyway is refused.
    if (familyParty.kind === 'guardian' && !isOpenGuardian(student, familyParty.id)) throw notAllowed();
    if (familyParty.kind === 'guardian' && staffCaller && (await loadContactBlock(this.ddb, context.tenantId)).login(familyParty.id)) throw notAllowed();
    const teacherLabel = staffCaller ? await this.staffLabel(teacherId, dto.schoolId, context) : await this.familyStaffLabel(teacherId, dto.schoolId, context);
    if (teacherLabel === undefined) throw new BadRequestException({ code: 'CONVERSATION_PARTY_UNKNOWN', message: 'That teacher is not at this school' });
    const familyLabel = familyParty.kind === 'student' ? studentLabel : guardianLabel(familyParty.id);
    if (staffCaller) labels.set(partyKey(other), familyLabel); else labels.set(partyKey(other), teacherLabel);

    const watchers = familyParty.kind === 'student'
      ? guardianRecipients(student, dto.schoolId)
          .slice(0, MAX_WATCHERS).map((party) => ({ party, label: guardianLabel(party.slice('guardian:'.length)) }))
      : [];
    return { labels, callerLabel: staffCaller ? teacherLabel : familyLabel, watchers, studentId };
  }

  private async studentOfficeSwitchedOn(context: RequestContext): Promise<boolean> {
    return (await academicFlagOn('acadStudentOfficeMessages', context.tenantId)) && (await academicFlagOn('acadOfficeInbox', context.tenantId));
  }

  /** Students may write to the office: the tenant switch and the office inbox are on, and the school has not turned it off. */
  private async studentOfficeOpen(schoolId: string, context: RequestContext): Promise<boolean> {
    if (!(await this.studentOfficeSwitchedOn(context))) return false;
    const row = await this.ddb.getItem<MessagingSettingsEntity>(this.ddb.getSystemClient(), context.tenantId, EntityKeyBuilder.messagingSettings(schoolId));
    return row?.studentOfficeMessagesEnabled !== false;
  }

  /**
   * A guardian writes to the school office about one of their own children, and
   * a student about themself where the school allows it. No guardian watches a
   * student's office conversation: the student may be writing about home, and
   * the approved Supervised view is for school leaders only. Staff do not start
   * office conversations.
   */
  private async planOffice(dto: StartConversationDto, who: Caller, context: RequestContext, notAllowed: () => ForbiddenException): Promise<{
    labels: Map<string, string | undefined>; callerLabel?: string; watchers: Array<{ party: string; label?: string }>; studentId?: string;
  }> {
    const other = dto.parties[0];
    if (who.kind === 'staff' || dto.parties.length !== 1 || other.id !== dto.schoolId) throw notAllowed();
    if (who.kind === 'guardian' && !(await academicFlagOn('acadOfficeInbox', context.tenantId))) throw notAllowed();
    if (who.kind === 'student' && !(await this.studentOfficeSwitchedOn(context))) throw notAllowed();
    if (who.kind === 'student' && !(await this.studentOfficeOpen(dto.schoolId, context))) throw new ForbiddenException(STUDENT_OFFICE_REFUSED);
    const studentId = dto.studentId;
    if (!studentId) throw new BadRequestException({ code: 'CONVERSATION_STUDENT_REQUIRED', message: 'Say which child this is about' });
    if (!who.studentIds.includes(studentId)) throw new ForbiddenException({ code: 'CONVERSATION_NOT_YOUR_CHILD', message: 'That child is not linked to you' });
    const student = await this.ddb.getItem<Student>(this.ddb.getSystemClient(), context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.status === 'inactive') throw new BadRequestException({ code: 'CONVERSATION_PARTY_UNKNOWN', message: 'That child is not at this school' });
    const labels = new Map([[partyKey(other), OFFICE_LABEL]]);
    if (who.kind === 'student') {
      if (partyOf(who.party).id !== studentId) throw notAllowed();
      if (!studentIsCurrent(student, dto.schoolId)) throw new BadRequestException({ code: 'CONVERSATION_PARTY_UNKNOWN', message: 'You are not enrolled at this school' });
      return { labels, callerLabel: `${student.firstName} ${student.lastName}`.trim(), watchers: [], studentId };
    }
    const guardian = readingGuardians(student).find((g) => g.userId === partyOf(who.party).id);
    if (!guardian) throw notAllowed();
    return {
      labels,
      callerLabel: `${guardian.firstName} ${guardian.lastName}`.trim(),
      watchers: [],
      studentId,
    };
  }

  async send(conversationId: string, dto: SendConversationMessageDto, context: RequestContext, now: Date = new Date()): Promise<ConversationMessageDto> {
    const who = await this.caller(dto.schoolId, context);
    return (await this.sendInto(dto.schoolId, conversationId, who, dto, context, now)).message;
  }

  private async sendInto(
    schoolId: string, conversationId: string, who: Caller,
    dto: { text: string; clientMessageId: string; replyToSeq?: number; attachmentIds?: string[]; draftAttachmentIds?: string[] }, context: RequestContext, now: Date,
  ): Promise<StartConversationResultDto> {
    const caller = who.party;
    const { tenantId } = context;
    let checked = false;
    let attached: AttachmentEntity[] | undefined;
    let drafts: AttachmentEntity[] | undefined;
    const client = this.ddb.getSystemClient();
    const markerKey = EntityKeyBuilder.conversationClient(schoolId, caller, dto.clientMessageId);
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
      const replay = await this.ddb.getItem<ClientMarker>(client, tenantId, markerKey, true);
      if (replay) return this.resultOf(tenantId, schoolId, replay.conversationId, replay.seq, who);
      const own = await this.ownLink(who, schoolId, conversationId, tenantId);
      const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(schoolId, conversationId), true) : null;
      if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
      await this.assertStillTheirs(who, conv, tenantId);
      const viaOffice = own.party === officeParty(schoolId);
      await this.assertAddresseeOpen(who, conv, tenantId);
      if (own.readOnly) throw new ForbiddenException({ code: 'CONVERSATION_READ_ONLY', message: 'You can read this conversation but not write in it' });
      if (!checked && conv.studentId && who.kind === 'staff' && !viaOffice) {
        const teachers = await this.childTeachers.teachingStaffIds(conv.studentId, schoolId, context);
        if (!teachers.has(caller.slice('staff:'.length))) throw new ForbiddenException({ code: 'CONVERSATION_NOT_CHILDS_TEACHER', message: 'You no longer teach this child' });
      }
      // Turned off later: the student keeps the history and the office can still answer, but the student writes no more.
      if (!checked && who.kind === 'student' && isOfficeConversation(conv) && !(await this.studentOfficeOpen(schoolId, context))) throw new ForbiddenException(STUDENT_OFFICE_REFUSED);
      checked = true;
      if (dto.replyToSeq !== undefined && dto.replyToSeq > conv.lastSeq) throw new BadRequestException({ code: 'CONVERSATION_REPLY_INVALID', message: 'That message does not exist' });
      if (dto.attachmentIds?.length && !attached) attached = await this.loadAttachments(schoolId, conversationId, dto.attachmentIds, caller, context);
      if (dto.draftAttachmentIds?.length && !drafts) drafts = await this.copyDrafts(await this.loadDrafts(schoolId, dto.draftAttachmentIds, caller, context), schoolId, conversationId, context);
      const seq = conv.lastSeq + 1;
      const at = now.toISOString();
      // A family writing to the office reopens a closed conversation; the version guard keeps a close that lands meanwhile from hiding the message.
      const familyToOffice = !viaOffice && who.kind !== 'staff' && isOfficeConversation(conv);
      const officeVersion = conv.officeVersion ?? 0;
      const reopen = familyToOffice && conv.officeState === 'closed';
      const row = this.messageRow(tenantId, schoolId, conversationId, seq, viaOffice ? own.party : caller, dto.text, at, dto.replyToSeq, viaOffice ? caller : undefined, [...(attached ?? []), ...(drafts ?? [])]);
      const lastSender = { seq, party: row.sender, ...(row.sentBy ? { by: row.sentBy } : {}) };
      try {
        await this.ddb.transactWrite(client, [
          {
            Update: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId, entityKey: conv.entityKey },
              UpdateExpression: `SET lastSeq = :next, lastMessageAt = :at, lastMessagePreview = :p, lastSender = :ls, #ttl = :ttl${reopen ? ', officeState = :open, officeVersion = :ovNext' : ''}`,
              ConditionExpression: familyToOffice ? `lastSeq = :cur AND ${versionCondition(officeVersion)}` : 'lastSeq = :cur',
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: {
                ':next': seq, ':cur': conv.lastSeq, ':at': at, ':p': preview(dto.text), ':ls': lastSender, ':ttl': expiresAt(at),
                ...(familyToOffice ? { ':ov': officeVersion } : {}), ...(reopen ? { ':open': 'open', ':ovNext': officeVersion + 1 } : {}),
              },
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
          ...(attached ?? []).map((a): TransactItem => ({
            Update: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId, entityKey: a.entityKey },
              UpdateExpression: 'SET attState = :sent',
              ConditionExpression: 'attState = :pending',
              ExpressionAttributeValues: { ':sent': 'sent', ':pending': 'pending' },
            },
          })),
          ...this.bindDrafts(drafts ?? [], schoolId, conversationId, at),
          ...(conv.supervised ? [{
            Update: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId, entityKey: EntityKeyBuilder.conversationLink(leadParty(schoolId), schoolId, conversationId) },
              UpdateExpression: 'SET #ttl = :ttl',
              ConditionExpression: 'attribute_exists(entityKey)',
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: { ':ttl': expiresAt(at) },
            },
          } as TransactItem] : []),
        ]);
      } catch (err) {
        if (canceled(err)) continue; // another message took this number, or a retry already wrote: look again
        throw err;
      }
      const sender = conv.members.find((m) => m.party === own.party);
      await this.notify(context, schoolId, conversationId, seq, own.party, conv.members.filter((m) => !m.readOnly).map((m) => m.party), sender?.label ?? 'A colleague', caller, officeGuardian(conv) ? undefined : conv.studentId);
      const sent: ConversationEntity = { ...conv, lastSeq: seq, lastMessageAt: at, lastMessagePreview: preview(dto.text), lastSender, ...(reopen ? { officeState: 'open' as const, officeVersion: officeVersion + 1 } : {}) };
      return { conversation: summary(sent, 0, caller, viaOffice && (await this.officeView(who, context))), message: toMessage(row, who.kind === 'staff') };
    }
    throw new ConflictException({ code: 'CONVERSATION_BUSY', message: 'The conversation is busy. Try again.' });
  }

  async messages(conversationId: string, query: { schoolId: string; before?: number; limit?: number }, context: RequestContext): Promise<ConversationMessagesDto> {
    const who = await this.caller(query.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const own = await this.ownLink(who, query.schoolId, conversationId, tenantId);
    const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(query.schoolId, conversationId)) : null;
    if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    await this.assertStillTheirs(who, conv, tenantId);
    const read = await this.pageOf(conv, query, context, who.kind === 'staff');
    // Office staff are told before they reply.
    const page = who.office && (await this.officeGuardianRestricted(tenantId, conv)) ? { ...read, guardianContactRestricted: true as const } : read;
    return own.party === officeParty(query.schoolId) && isOfficeConversation(conv) && (await this.officeView(who, context)) ? { ...page, office: officeDto(conv) } : page;
  }

  /** Office staff see who has a family conversation and whether it is closed, with acadOfficeAssign on. Families never do. */
  private async officeView(who: Caller, context: RequestContext): Promise<boolean> {
    return who.office && (await academicFlagOn('acadOfficeAssign', context.tenantId));
  }

  /**
   * #2371 — an office staff member gives a family conversation to a colleague
   * in the office, or takes it (no staffId). `version` must be the one they
   * last read, so two people taking it at once cannot both win. Audited in
   * the same write.
   */
  async assign(conversationId: string, dto: AssignConversationDto, context: RequestContext, now: Date = new Date()): Promise<ConversationSummaryDto> {
    const { who, conv, link } = await this.officeConversation(conversationId, dto.schoolId, context);
    // Only someone on the staff can hold a conversation.
    if (!dto.staffId && isAccountParty(who.party)) throw new BadRequestException({ code: 'OFFICE_ASSIGNEE_INVALID', message: 'Choose who in the office takes this' });
    const selfId = who.party.slice('staff:'.length);
    const staffId = dto.staffId ?? selfId;
    const label = staffId === selfId ? await this.staffLabel(staffId, dto.schoolId, context) : await this.officeStaffLabel(staffId, dto.schoolId, context);
    if (staffId !== selfId && label === undefined) throw new BadRequestException({ code: 'OFFICE_ASSIGNEE_INVALID', message: 'That person is not office staff at this school' });
    const at = now.toISOString();
    const assignee = { party: `staff:${staffId}`, ...(label ? { label } : {}) };
    const next: ConversationEntity = { ...conv, assignee, assignedBy: who.party, assignedAt: at, officeVersion: (conv.officeVersion ?? 0) + 1 };
    await this.writeOffice(conv, dto.version, 'SET assignee = :assignee, assignedBy = :by, assignedAt = :at, officeVersion = :ovNext',
      { ':assignee': assignee, ':by': who.party, ':at': at }, {
        schoolId: dto.schoolId, action: 'CONVERSATION_ASSIGNED', target: { type: 'conversation', id: conversationId },
        before: { assigneeStaffId: conv.assignee ? partyOf(conv.assignee.party).id : null, version: conv.officeVersion ?? 0 },
        after: { assigneeStaffId: staffId, version: next.officeVersion },
      }, context);
    return summary(next, Math.max(0, next.lastSeq - link.lastReadSeq), who.party, true);
  }

  /** #2371 — the office is done with a family conversation. The family's next message reopens it. */
  async close(conversationId: string, dto: CloseConversationDto, context: RequestContext, now: Date = new Date()): Promise<ConversationSummaryDto> {
    const { who, conv, link } = await this.officeConversation(conversationId, dto.schoolId, context);
    if (conv.officeState === 'closed') throw new ConflictException({ code: 'CONVERSATION_ALREADY_CLOSED', message: 'This conversation is already closed', meta: { office: officeDto(conv) } });
    const at = now.toISOString();
    const next: ConversationEntity = { ...conv, officeState: 'closed', closedAt: at, closedBy: who.party, officeVersion: (conv.officeVersion ?? 0) + 1 };
    await this.writeOffice(conv, dto.version, 'SET officeState = :closed, closedAt = :at, closedBy = :by, officeVersion = :ovNext',
      { ':closed': 'closed', ':by': who.party, ':at': at }, {
        schoolId: dto.schoolId, action: 'CONVERSATION_CLOSED', target: { type: 'conversation', id: conversationId },
        before: { state: conv.officeState ?? 'open', version: conv.officeVersion ?? 0 },
        after: { state: 'closed', version: next.officeVersion },
      }, context);
    return summary(next, Math.max(0, next.lastSeq - link.lastReadSeq), who.party, true);
  }

  /** The family conversation as the office holds it, for an office staff member; 404 for anyone and anything else. */
  private async officeConversation(conversationId: string, schoolId: string, context: RequestContext): Promise<{ who: Caller; conv: ConversationEntity; link: LinkEntity }> {
    if (!(await academicFlagOn('acadOfficeAssign', context.tenantId))) {
      throw new ConflictException({ code: 'OFFICE_ASSIGN_DISABLED', message: 'Assigning office conversations is not turned on for this tenant', meta: { flag: 'acadOfficeAssign' } });
    }
    const who = await this.caller(schoolId, context);
    const client = this.ddb.getSystemClient();
    const link = who.office ? await this.ddb.getItem<LinkEntity>(client, context.tenantId, EntityKeyBuilder.conversationLink(officeParty(schoolId), schoolId, conversationId)) : null;
    const conv = link ? await this.ddb.getItem<ConversationEntity>(client, context.tenantId, EntityKeyBuilder.conversation(schoolId, conversationId), true) : null;
    if (!link || !conv || !isOfficeConversation(conv)) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    return { who, conv, link };
  }

  private async writeOffice(
    conv: ConversationEntity, version: number, expression: string, values: Record<string, unknown>,
    event: Parameters<AcademicAuditService['commit']>[3][number], context: RequestContext,
  ): Promise<void> {
    const current = conv.officeVersion ?? 0;
    const conflict = async () => {
      const latest = await this.ddb.getItem<ConversationEntity>(this.ddb.getSystemClient(), context.tenantId, conv.entityKey, true);
      return new ConflictException({ code: 'CONVERSATION_VERSION_CONFLICT', message: 'Someone else changed this conversation first', meta: { office: officeDto(latest ?? conv) } });
    };
    if (version !== current) throw await conflict();
    try {
      await this.audit.commit(this.ddb.getSystemClient(), context, [{
        Update: {
          TableName: this.ddb.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: conv.entityKey },
          UpdateExpression: expression,
          ConditionExpression: versionCondition(current),
          ExpressionAttributeValues: { ...values, ':ov': current, ':ovNext': current + 1 },
        },
      }], [event]);
    } catch (err) {
      if (canceled(err)) throw await conflict();
      throw err;
    }
  }

  /** A staff member at the school, still employed, whose role there is an office role. */
  private async officeStaffLabel(staffId: string, schoolId: string, context: RequestContext): Promise<string | undefined> {
    const staff = await this.identity.getStaffIfExists(staffId, context);
    if (!staff) return undefined;
    const assignment = (staff.schoolAssignments ?? []).find((a) => a.schoolId === schoolId);
    if (!assignment && staff.primarySchoolId !== schoolId) return undefined;
    if (GONE_STATUSES.has((staff.employmentStatus ?? '').toLowerCase())) return undefined;
    if (!OFFICE_STAFF_ROLES.has(assignment?.role ?? staff.role ?? '')) return undefined;
    return `${staff.firstName} ${staff.lastSurname}`.trim();
  }

  /** The school's family and student conversations, for its leaders. Never a person's own inbox. */
  async supervisedList(query: { schoolId: string; cursor?: string }, context: RequestContext, now: Date = new Date()): Promise<ConversationListDto> {
    await this.assertSupervisor(query.schoolId, context);
    const list = await this.listFor({ party: leadParty(query.schoolId), kind: 'staff', studentIds: [], office: false }, query, context, now);
    // The preview is a slice of a child's message and this list read leaves no audit row, so it carries none.
    return { ...list, items: list.items.map(({ lastSender: _, ...c }) => ({ ...c, unread: 0, lastMessagePreview: '' })) };
  }

  /** A leader reads a family or student conversation. Every page read is audited, and a failed audit write refuses the read. */
  async supervisedMessages(conversationId: string, query: { schoolId: string; before?: number; limit?: number }, context: RequestContext): Promise<ConversationMessagesDto> {
    await this.assertSupervisor(query.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const link = await this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(leadParty(query.schoolId), query.schoolId, conversationId));
    const conv = link ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(query.schoolId, conversationId)) : null;
    if (!link || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    await this.audit.commit(client, context, [], [{
      schoolId: query.schoolId, action: 'CONVERSATION_SUPERVISED_READ', target: { type: 'conversation', id: conversationId },
      after: { studentId: conv.studentId, page: query.before ? 'older' : 'latest' },
    }]);
    return this.pageOf(conv, query, context, true);
  }

  private async assertSupervisor(schoolId: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!SUPERVISORS.has(scope.role ?? '')) throw new ForbiddenException({ code: 'SUPERVISION_NOT_ALLOWED', message: 'Only the school\'s leaders can read family conversations' });
  }

  private async pageOf(conv: ConversationEntity, query: { schoolId: string; before?: number; limit?: number }, context: RequestContext, staffView: boolean): Promise<ConversationMessagesDto> {
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const conversationId = conv.conversationId;
    const limit = query.limit ?? MESSAGES_DEFAULT_LIMIT;
    const start = query.before ? { tenantId, entityKey: EntityKeyBuilder.conversationMessage(query.schoolId, conversationId, query.before) } : undefined;
    const page = await this.ddb.query<MessageEntity>(client, tenantId, EntityKeyBuilder.conversationMessagePrefix(query.schoolId, conversationId), undefined, undefined, undefined, limit, start);
    const links = await this.ddb.batchGetItems<LinkEntity>(client, conv.members.map((m) => ({ tenantId, entityKey: EntityKeyBuilder.conversationLink(m.party, query.schoolId, conversationId) })));
    const last = page.items[page.items.length - 1];
    return {
      items: page.items.map((m) => toMessage(m, staffView)),
      reads: links.map((l) => ({ party: partyOf(l.party), lastReadSeq: l.lastReadSeq })),
      ...(page.hasMore && last && last.seq > 1 ? { nextBefore: last.seq } : {}),
    };
  }

  async markRead(conversationId: string, dto: MarkConversationReadDto, context: RequestContext): Promise<{ read: true }> {
    const who = await this.caller(dto.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const own = await this.ownLink(who, dto.schoolId, conversationId, tenantId);
    const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(dto.schoolId, conversationId)) : null;
    if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    await this.assertStillTheirs(who, conv, tenantId);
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

  /** #2424 — mute or unmute one conversation for the caller. The body names the state wanted, so a repeat or a retry changes nothing. */
  async mute(conversationId: string, dto: MuteConversationDto, context: RequestContext): Promise<ConversationSummaryDto> {
    await this.assertMuteOn(context);
    const who = await this.caller(dto.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    const own = await this.ownLink(who, dto.schoolId, conversationId, tenantId);
    const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(dto.schoolId, conversationId)) : null;
    if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    await this.assertStillTheirs(who, conv, tenantId);
    // The shared office link belongs to every office staff member; one of them muting it would silence the rest.
    if (own.party !== who.party) throw new ConflictException({ code: 'CONVERSATION_MUTE_OFFICE', message: 'A conversation in the school office inbox cannot be muted for one person' });
    try {
      await this.ddb.updateItem(client, tenantId, own.entityKey, 'SET muted = :muted', { ':muted': dto.muted }, 'attribute_exists(entityKey)');
    } catch (err) {
      if ((err as { name?: string } | null)?.name !== 'ConditionalCheckFailedException') throw err;
      throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
    }
    return { ...summary(conv, Math.max(0, conv.lastSeq - own.lastReadSeq), who.party), ...(dto.muted ? { muted: true } : {}) };
  }

  /**
   * #2424 — the caller leaves a staff-only group. The others see "<name> left"
   * as the next message; taking that number under the same lastSeq guard as a
   * send keeps two leaves (or a leave and a send) from losing each other's
   * change to the member list. The caller's link is kept, marked left.
   */
  async leave(conversationId: string, dto: LeaveConversationDto, context: RequestContext, now: Date = new Date()): Promise<LeaveConversationResultDto> {
    await this.assertMuteOn(context);
    const who = await this.caller(dto.schoolId, context);
    const { tenantId } = context;
    const client = this.ddb.getSystemClient();
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
      const own = await this.ownLink(who, dto.schoolId, conversationId, tenantId);
      const conv = own ? await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(dto.schoolId, conversationId), true) : null;
      if (!own || !conv) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'No such conversation' });
      await this.assertStillTheirs(who, conv, tenantId);
      const me = conv.members.find((m) => m.party === who.party);
      if (who.kind !== 'staff' || own.party !== who.party || !me || !isColleagueGroup(conv)) {
        throw new ConflictException({ code: 'CONVERSATION_CANNOT_LEAVE', message: 'Only a group of school staff can be left' });
      }
      const seq = conv.lastSeq + 1;
      const at = now.toISOString();
      const text = `${me.label ?? 'A colleague'} left`;
      const row: MessageEntity = { ...this.messageRow(tenantId, dto.schoolId, conversationId, seq, who.party, text, at), event: 'left' };
      try {
        await this.ddb.transactWrite(client, [
          {
            Update: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId, entityKey: conv.entityKey },
              UpdateExpression: 'SET members = :members, lastSeq = :next, lastMessageAt = :at, lastMessagePreview = :p, #ttl = :ttl',
              ConditionExpression: 'lastSeq = :cur',
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: { ':members': conv.members.filter((m) => m.party !== who.party), ':next': seq, ':cur': conv.lastSeq, ':at': at, ':p': preview(text), ':ttl': expiresAt(at) },
            },
          },
          { Put: { TableName: this.ddb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
          {
            Update: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId, entityKey: own.entityKey },
              UpdateExpression: 'SET leftAt = :at, lastReadSeq = :next',
              ConditionExpression: 'attribute_exists(entityKey)',
              ExpressionAttributeValues: { ':at': at, ':next': seq },
            },
          },
        ]);
      } catch (err) {
        if (canceled(err)) continue;
        throw err;
      }
      return { left: true, conversationId };
    }
    throw new ConflictException({ code: 'CONVERSATION_BUSY', message: 'The conversation is busy. Try again.' });
  }

  private async assertMuteOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadConversationMute', context.tenantId))) {
      throw new ConflictException({ code: 'CONVERSATION_MUTE_DISABLED', message: 'Muting and leaving conversations is not turned on for this tenant', meta: { flag: 'acadConversationMute' } });
    }
  }

  private async resultOf(tenantId: string, schoolId: string, conversationId: string, seq: number, who: Caller): Promise<StartConversationResultDto> {
    const caller = who.party;
    const client = this.ddb.getSystemClient();
    const conv = await this.ddb.getItem<ConversationEntity>(client, tenantId, EntityKeyBuilder.conversation(schoolId, conversationId), true);
    const msg = await this.ddb.getItem<MessageEntity>(client, tenantId, EntityKeyBuilder.conversationMessage(schoolId, conversationId, seq), true);
    if (!conv || !msg) throw new ServiceUnavailableException({ code: 'CONVERSATION_READ_FAILED', message: 'Could not read the conversation. Try again.' });
    await this.assertStillTheirs(who, conv, tenantId);
    const link = await this.ddb.getItem<LinkEntity>(client, tenantId, EntityKeyBuilder.conversationLink(caller, schoolId, conversationId));
    return { conversation: summary(conv, Math.max(0, conv.lastSeq - (link?.lastReadSeq ?? 0)), caller), message: toMessage(msg, caller.startsWith('staff:')) };
  }

  /** Office staff who opened the office inbox lately: they are the ones pushed when a family writes. */
  private async officeWatchers(schoolId: string, tenantId: string): Promise<string[]> {
    const page = await this.ddb.query<{ staffId: string }>(this.ddb.getSystemClient(), tenantId, EntityKeyBuilder.officeWatchPrefix(schoolId), undefined, undefined, undefined, MAX_OFFICE_WATCHERS);
    return page.items.map((w) => `staff:${w.staffId}`);
  }

  /** Remembers that this staff member reads the office inbox, for 30 days from their last visit. Best effort. */
  private async watchOffice(who: Caller, schoolId: string, tenantId: string, now: Date): Promise<void> {
    try {
      await this.ddb.putItem(this.ddb.getSystemClient(), {
        tenantId, entityKey: EntityKeyBuilder.officeWatch(schoolId, who.party.slice('staff:'.length)), entityType: 'OFFICE_WATCH',
        staffId: who.party.slice('staff:'.length), ttl: Math.floor(now.getTime() / 1000) + OFFICE_WATCH_DAYS * 86_400,
      });
    } catch (err) {
      this.logger.warn({ action: 'conversations.office_watch_failed', error: err instanceof Error ? err.message : 'unknown' });
    }
  }

  /** "New message" to the other members' devices. Best effort: a notification failure never fails a send. */
  private async notify(context: RequestContext, schoolId: string, conversationId: string, seq: number, sender: string, members: string[], senderLabel: string, actor: string, studentId?: string): Promise<void> {
    try {
      const { tenantId } = context;
      const client = this.ddb.getSystemClient();
      const office = officeParty(schoolId);
      const watchers = members.includes(office) ? await this.officeWatchers(schoolId, tenantId) : [];
      const candidates = [...new Set([...members.filter((m) => m !== office), ...watchers])].filter((m) => m !== sender && m !== actor);
      if (candidates.length === 0) return;
      const restricted = studentId ? await this.restrictedParties(tenantId, studentId, candidates) : new Set<string>();
      const links = await this.ddb.batchGetItems<LinkEntity>(client, [...candidates, ...(watchers.length ? [office] : [])].map((m) => ({ tenantId, entityKey: EntityKeyBuilder.conversationLink(m, schoolId, conversationId) })));
      const unread = new Map(links.map((l) => [l.party, seq - 1 - l.lastReadSeq]));
      const officeUnread = unread.get(office) ?? 0;
      const muted = links.some((l) => l.muted) && (await academicFlagOn('acadConversationMute', context.tenantId)) ? new Set(links.filter((l) => l.muted && l.party !== office).map((l) => l.party)) : new Set<string>();
      const recipients = candidates.filter((m) => !restricted.has(m) && !muted.has(m) && PUSH_AT_UNREAD(watchers.includes(m) && !members.includes(m) ? officeUnread : (unread.get(m) ?? 0)));
      if (recipients.length === 0) return;
      await this.systemMessages.send({ tenantId: context.tenantId }, {
        schoolId, source: 'messages.new', dedupeKey: `${conversationId}:${seq}`, category: 'general', recipients,
        title: senderLabel.slice(0, 120), pushTitle: 'New message', body: 'New message', link: `/messages/${conversationId}`, channels: ['push'], ...(studentId ? { studentId } : {}),
      });
    } catch (err) {
      this.logger.warn({ action: 'conversations.notify_failed', conversationId, seq, error: err instanceof Error ? err.message : 'unknown' });
    }
  }

  /**
   * #2372 — a draft's bytes are copied under the conversation, where the scanner checks the copy again and tags it to
   * be kept with the conversation. The draft's own bytes are tagged as a draft and go after 7 days, sent or not.
   */
  private async copyDrafts(drafts: AttachmentEntity[], schoolId: string, conversationId: string, context: RequestContext): Promise<AttachmentEntity[]> {
    return Promise.all(drafts.map(async (d) => {
      const storageKey = AcademicFileStorageService.documentKey(context.tenantId, 'messages', schoolId, conversationId, d.attachmentId, ...(d.storageKey.endsWith('/original') ? ['original'] : []));
      await this.storage.copy(context.jwtToken, d.storageKey, storageKey, 'documents');
      return { ...d, storageKey };
    }));
  }

  /** A draft file joins the conversation as a sent file of its own (same id, the copied bytes), and the draft is marked sent so it is used once. */
  private bindDrafts(drafts: AttachmentEntity[], schoolId: string, conversationId: string, at: string): TransactItem[] {
    return drafts.flatMap((d): TransactItem[] => [
      {
        Put: {
          TableName: this.ddb.getTableName(),
          Item: { ...d, entityKey: EntityKeyBuilder.conversationAttachment(schoolId, conversationId, d.attachmentId), entityType: 'CONV_ATT', attState: 'sent', ttl: expiresAt(at) },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
      {
        Update: {
          TableName: this.ddb.getTableName(),
          Key: { tenantId: d.tenantId, entityKey: d.entityKey },
          UpdateExpression: 'SET attState = :sent, conversationId = :conv',
          ConditionExpression: 'attState = :pending',
          ExpressionAttributeValues: { ':sent': 'sent', ':pending': 'pending', ':conv': conversationId },
        },
      },
    ]);
  }

  private link(tenantId: string, party: string, schoolId: string, conversationId: string, lastReadSeq: number, at: string): LinkEntity {
    return { tenantId, entityKey: EntityKeyBuilder.conversationLink(party, schoolId, conversationId), entityType: 'MY_CONV', party, schoolId, conversationId, lastReadSeq, ttl: expiresAt(at) };
  }

  private messageRow(tenantId: string, schoolId: string, conversationId: string, seq: number, sender: string, text: string, at: string, replyToSeq?: number, sentBy?: string, attached?: AttachmentEntity[]): MessageEntity {
    return {
      tenantId, entityKey: EntityKeyBuilder.conversationMessage(schoolId, conversationId, seq), entityType: 'CONV_MSG', conversationId, seq, sender, text,
      ...(replyToSeq ? { replyToSeq } : {}), ...(sentBy ? { sentBy } : {}),
      ...(attached?.length ? { attachments: attached.map(attachmentDto) } : {}), sentAt: at, ttl: expiresAt(at),
    };
  }

  private marker(tenantId: string, schoolId: string, party: string, clientMessageId: string, conversationId: string, seq: number, at: string): ClientMarker {
    return { tenantId, entityKey: EntityKeyBuilder.conversationClient(schoolId, party, clientMessageId), entityType: 'CONV_CLIENT', conversationId, seq, ttl: Math.floor(Date.parse(at) / 1000) + 7 * 86_400 };
  }
}

/** The staff member's name, role and photo when they are current staff at the school (the rule `staffLabel` applies). */
function staffCard(staff: StaffResponse & { status?: string }, schoolId: string): { name: string; role?: string; photoUrl?: string } | undefined {
  const atSchool = staff.primarySchoolId === schoolId || (staff.schoolAssignments ?? []).some((a) => a.schoolId === schoolId);
  if (!atSchool || GONE_STATUSES.has((staff.employmentStatus ?? staff.status ?? '').toLowerCase())) return undefined;
  return { name: `${staff.firstName} ${staff.lastSurname}`.trim(), ...(staff.role ? { role: staff.role } : {}), ...(staff.photoUrl ? { photoUrl: staff.photoUrl } : {}) };
}

function add(items: Map<string, ConversationRecipientDto>, r: ConversationRecipientDto): void {
  const key = `${partyKey(r.party)}#${r.about?.studentId ?? ''}`;
  if (!items.has(key)) items.set(key, r);
}

function nameMatches(name: string, q: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(q) || lower.split(/\s+/).some((w) => w.startsWith(q));
}

function recipientSortKey(r: ConversationRecipientDto): string {
  return [r.name.toLowerCase(), (r.about?.name ?? '').toLowerCase(), partyKey(r.party), r.about?.studentId ?? ''].join('\u0000');
}

function parseRecipientCursor(cursor: string): string {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { k?: unknown };
    if (typeof v.k === 'string') return v.k;
  } catch { /* fall through */ }
  throw new BadRequestException({ code: 'CONVERSATION_CURSOR_INVALID', message: 'cursor is not valid' });
}

function parseCursor(cursor: string): { at: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { at?: unknown; id?: unknown };
    if (typeof v.at === 'string' && typeof v.id === 'string') return { at: v.at, id: v.id };
  } catch { /* fall through */ }
  throw new BadRequestException({ code: 'CONVERSATION_CURSOR_INVALID', message: 'cursor is not valid' });
}

function isOfficeConversation(c: ConversationEntity): boolean {
  return c.members.some((m) => m.party === officeParty(c.schoolId));
}

/** The guardian in a conversation that holds only a guardian and the school office. */
function officeGuardian(c: ConversationEntity): string | undefined {
  if (c.members.length !== 2 || !isOfficeConversation(c)) return undefined;
  return c.members.find((m) => m.party.startsWith('guardian:'))?.party;
}

/** Rows never assigned or closed carry no version: that is version 0. */
function versionCondition(version: number): string {
  return version === 0 ? '(attribute_not_exists(officeVersion) OR officeVersion = :ov)' : 'officeVersion = :ov';
}

function officeDto(c: ConversationEntity): ConversationOfficeDto {
  const closed = c.officeState === 'closed';
  return {
    state: closed ? 'closed' : 'open',
    ...(c.assignee ? { assignee: { party: partyOf(c.assignee.party), ...(c.assignee.label ? { label: c.assignee.label } : {}) } } : {}),
    ...(c.assignee && c.assignedBy && !isAccountParty(c.assignedBy) ? { assignedBy: partyOf(c.assignedBy) } : {}),
    ...(c.assignee && c.assignedAt ? { assignedAt: c.assignedAt } : {}),
    ...(closed && c.closedAt ? { closedAt: c.closedAt } : {}),
    ...(closed && c.closedBy && !isAccountParty(c.closedBy) ? { closedBy: partyOf(c.closedBy) } : {}),
    version: c.officeVersion ?? 0,
  };
}

function summary(c: ConversationEntity, unread: number, viewer: string, officeView = false): ConversationSummaryDto {
  const readOnly = c.members.some((m) => m.party === viewer && m.readOnly);
  return {
    conversationId: c.conversationId, schoolId: c.schoolId, kind: c.kind, ...(c.title ? { title: c.title } : {}), ...(c.studentId ? { studentId: c.studentId } : {}), ...(readOnly ? { readOnly } : {}),
    members: c.members.map((m) => ({ party: partyOf(m.party), ...(m.label ? { label: m.label } : {}), ...(m.readOnly ? { readOnly: true } : {}) })),
    lastSeq: c.lastSeq, lastMessageAt: c.lastMessageAt, lastMessagePreview: c.lastMessagePreview, unread, createdAt: c.createdAt,
    ...lastSenderDto(c, viewer),
    ...(officeView && isOfficeConversation(c) ? { office: officeDto(c) } : {}),
  };
}

/** Never a party or an id: a member's name is the one the viewer already sees in `members`. */
function lastSenderDto(c: ConversationEntity, viewer: string): Pick<ConversationSummaryDto, 'lastSender'> {
  const last = c.lastSender;
  if (!last || last.seq !== c.lastSeq) return {};
  if (last.party === viewer || last.by === viewer) return { lastSender: { kind: 'you' } };
  if (last.party === officeParty(c.schoolId)) return { lastSender: { kind: 'office' } };
  const name = c.members.find((m) => m.party === last.party)?.label;
  return { lastSender: { kind: 'member', ...(name ? { name } : {}) } };
}

/** A group of school staff only: no child, no family, no school office. */
function isColleagueGroup(c: ConversationEntity): boolean {
  return c.kind === 'group' && !c.studentId && !c.supervised && c.members.every((m) => m.party.startsWith('staff:') && !m.readOnly);
}

function attachmentDto(a: AttachmentEntity): MessageAttachmentDto {
  return { attachmentId: a.attachmentId, fileName: a.fileName, fileType: a.fileType, fileSize: a.fileSize, ...(thumbnailOf(a) ? { thumbnail: true } : {}) };
}

/** Where the scanner writes an image's 96px copy; none for a PDF or a file stored before thumbnails (#2372). */
function thumbnailOf(a: Pick<AttachmentEntity, 'fileType' | 'storageKey'>): string | undefined {
  return a.fileType === 'application/pdf' ? undefined : thumbnailKey(a.storageKey);
}

function toMessage(m: MessageEntity, staffView = false): ConversationMessageDto {
  return { seq: m.seq, sender: partyOf(m.sender), text: m.text, ...(m.replyToSeq ? { replyToSeq: m.replyToSeq } : {}), ...(staffView && m.sentBy && !isAccountParty(m.sentBy) ? { sentBy: partyOf(m.sentBy) } : {}), ...(m.attachments?.length ? { attachments: m.attachments } : {}), ...(m.event ? { event: m.event } : {}), sentAt: m.sentAt };
}
