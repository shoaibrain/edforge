import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import type {
  AbsenceTemplateDto,
  AbsenceTextSendDto,
  GuardianMessageRecipientDto,
  MessageConsentDto,
  MessageConsentListDto,
  RecordMessageConsentDto,
  SendAbsenceTextDto,
  UpdateAbsenceTemplateDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import type { SchoolAttendance } from '../common/entities/school-attendance.entity';
import { normalisePhone } from '../students/contacts/contact-match';
import { conditionFailedAt, countOutcomes, formatAbsenceDate, renderAbsenceText, requireMessaging, sendIdFor } from './messaging-common';
import { insufficient, SmsWalletService } from './sms-wallet.service';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { absenceWhatsappItem } from './absence-whatsapp';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import { IdentityClientService } from '../common/services/identity-client.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { AttendancePolicyResolverService } from '../attendance/attendance-policy-resolver.service';
import { AbsenceRegister } from './absence-register';
import { absenceAccess, absenceQueueRolesOn, officeStaffAt, type AbsenceAccess } from './absence-access';
import { guardianRecordBlocked } from '../common/record-access';
import { loadContactBlock } from './contact-block';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export interface AbsenceTextSendEntity extends BaseEntity, Omit<AbsenceTextSendDto, 'dryRun'> {
  entityType: 'MESSAGE_SEND';
  kind: 'guardian_absence';
  requestId?: string;
}

export interface AbsenceTemplateEntity extends BaseEntity, Omit<AbsenceTemplateDto, 'templateVersion'> {
  entityType: 'ABSENCE_TEMPLATE';
}

export interface MessageConsentEntity extends BaseEntity, Omit<MessageConsentDto, 'coversCurrentPhone'> {
  entityType: 'MESSAGE_CONSENT';
  schoolId: string;
  /** A one-way digest of the digits the consent was given for: the number itself is not copied. */
  phoneDigest?: string;
}

function phoneDigest(tenantId: string, phone: string | undefined): string | undefined {
  const digits = normalisePhone(phone);
  return digits && createHash('sha256').update(`${tenantId}\u0000${digits}`).digest('hex');
}

function sendDto(e: AbsenceTextSendEntity, dryRun = false): AbsenceTextSendDto {
  return {
    sendId: e.sendId, schoolId: e.schoolId, date: e.date, template: e.template, recipients: e.recipients, counts: e.counts, dryRun,
    ...(!dryRun && { sentAt: e.sentAt, sentBy: e.sentBy }),
  };
}

function templateDto(e: AbsenceTemplateEntity): AbsenceTemplateDto {
  return { schoolId: e.schoolId, language: e.language, body: e.body, templateVersion: e.version, approvedBy: e.approvedBy, approvedAt: e.approvedAt };
}

function consentDto(e: MessageConsentEntity, guardian: Guardian | undefined, tenantId: string): MessageConsentDto {
  return {
    studentId: e.studentId, guardianId: e.guardianId, channel: e.channel, status: e.status,
    coversCurrentPhone: !!e.phoneDigest && e.phoneDigest === phoneDigest(tenantId, guardian?.phone),
    evidence: e.evidence, recordedAt: e.recordedAt, recordedBy: e.recordedBy,
  };
}

/**
 * ACAD-9.B02 (#1251.2) — a text to the guardians of students absent on a
 * day. Under the POL-A2 recommended default a text goes only to a student's
 * primary guardian (StudentParentAssociation) who is not under a contact
 * restriction (CORE-11.B07), has a phone, and has a recorded SMS consent
 * given for that same number, using the school's saved (approved) template;
 * the student must be recorded absent at the school that day. Every student
 * gets an outcome, including the held-back ones and why. There is no SMS
 * delivery service in the platform yet, so an eligible text is recorded
 * `not_sent` (`channel_unavailable`), never claimed sent.
 */
@Injectable()
export class AbsenceTextsService {
  private readonly logger = new Logger(AbsenceTextsService.name);
  /** Replaceable in tests; lazily initialised so module wiring stays unchanged. */
  tenantMetadata?: Pick<TenantMetadataReaderService, 'getArchetype'>;

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly wallet: SmsWalletService,
    @Optional() private readonly identityClient?: IdentityClientService,
  ) {}

  /** Replaceable in tests; built on first use from the injected identity client. */
  register?: Pick<AbsenceRegister, 'finalFor'>;

  private absenceRegister(): Pick<AbsenceRegister, 'finalFor'> {
    if (this.register) return this.register;
    const identity = this.identityClient;
    if (!identity) throw new Error('AbsenceTextsService needs IdentityClientService to read the register');
    const calendar = new SchoolCalendarService(identity, this.metadataReader() as TenantMetadataReaderService);
    const policy = new AttendancePolicyResolverService(identity, this.metadataReader() as TenantMetadataReaderService);
    return (this.register = new AbsenceRegister(this.dynamoDb, {
      schoolWeek: (schoolId, context) => calendar.schoolWeek(schoolId, context.tenantId, context),
      mode: async (schoolId, context) => (await policy.resolveEffectivePolicy(schoolId, context)).effectiveMode,
    }));
  }

  /** #2373: with acadAbsenceQueueRoles on, the caller's absence-note access at the school (403 when none); undefined when off. */
  private async access(schoolId: string, context: RequestContext, need: 'send' | 'read'): Promise<AbsenceAccess | undefined> {
    if (!(await absenceQueueRolesOn(context))) return undefined;
    const access = await absenceAccess(await this.dataScope.resolveScope(context.userId, schoolId, context), () => officeStaffAt(this.identityClient, schoolId, context));
    if (!access || (need === 'send' && !access.send)) {
      throw new ForbiddenException({ code: 'ABSENCE_NOTE_NOT_ALLOWED', message: need === 'send' ? 'Only the school office sends absence notes' : 'You cannot read the school\'s absence notes' });
    }
    return access;
  }

  private metadataReader(): Pick<TenantMetadataReaderService, 'getArchetype'> {
    return (this.tenantMetadata ??= new TenantMetadataReaderService());
  }

  async send(dto: SendAbsenceTextDto, context: RequestContext, now = new Date()): Promise<AbsenceTextSendDto> {
    const dryRun = dto.dryRun === true;
    if (!dryRun) await requireMessaging('acadAbsenceTexts', context.tenantId, 'ABSENCE_TEXTS_DISABLED', 'Texting guardians of absent students');
    const { schoolId, date } = dto;
    const studentIds = [...new Set(dto.studentIds)];
    const rolesOn = (await this.access(schoolId, context, 'send')) !== undefined;
    await this.inScope(schoolId, studentIds, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const template = await this.templateRow(client, schoolId, context);
    if (!template) {
      throw new ConflictException({ code: 'ABSENCE_TEMPLATE_REQUIRED', message: 'The school has no approved absence text yet', meta: { schoolId } });
    }
    const sendId = sendIdFor(context.tenantId, schoolId, 'guardian_absence', dto.requestId);
    if (!dryRun && dto.requestId) {
      const earlier = await this.load(client, schoolId, sendId, context);
      if (earlier) return sendDto(earlier);
    }

    const key = (entityKey: string) => ({ tenantId: context.tenantId, entityKey });
    const students = new Map((await this.dynamoDb.batchGetItems<Student>(client, studentIds.map((id) => key(EntityKeyBuilder.student(id)))))
      .map((s) => [s.studentId, s]));
    const missing = studentIds.filter((id) => !students.has(id));
    if (missing.length) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Some students were not found', meta: { studentIds: missing } });
    const absent = new Set((await this.dynamoDb.batchGetItems<SchoolAttendance>(client, studentIds.map((id) => key(EntityKeyBuilder.schoolAttendance(date, id)))))
      .filter((a) => a.schoolId === schoolId && a.status === 'absent').map((a) => a.studentId));
    const final = rolesOn ? await this.absenceRegister().finalFor(client, schoolId, date, [...absent], context) : undefined;
    const block = await loadContactBlock(this.dynamoDb, context.tenantId);
    const primaries = studentIds.map((id) => [id, students.get(id)!.guardians?.find((g) => g.isPrimary)] as const);
    const consentKeys = primaries.filter(([, g]) => g).map(([id, g]) => key(EntityKeyBuilder.messageConsent(id, g!.guardianId, 'sms')));
    const consents = new Map((await this.dynamoDb.batchGetItems<MessageConsentEntity>(client, consentKeys)).map((c) => [`${c.studentId}#${c.guardianId}`, c]));

    const recipients: GuardianMessageRecipientDto[] = primaries.map(([studentId, g]) => {
      const out = (r: Omit<GuardianMessageRecipientDto, 'studentId' | 'channel'>): GuardianMessageRecipientDto => ({ studentId, ...(g && { guardianId: g.guardianId }), channel: 'sms', ...r });
      if (!absent.has(studentId)) return out({ status: 'suppressed', reason: 'not_absent' });
      if (final && !final.has(studentId)) return out({ status: 'suppressed', reason: 'register_not_final' });
      if (!g) return out({ status: 'suppressed', reason: 'no_primary_guardian' });
      if (block.person(g) || guardianRecordBlocked(students.get(studentId), g)) return out({ status: 'suppressed', reason: 'contact_restricted' });
      const digest = phoneDigest(context.tenantId, g.phone);
      if (!digest) return out({ status: 'suppressed', reason: 'no_phone' });
      const consent = consents.get(`${studentId}#${g.guardianId}`);
      if (!consent) return out({ status: 'suppressed', reason: 'no_consent' });
      if (consent.status !== 'granted') return out({ status: 'suppressed', reason: 'consent_withdrawn' });
      if (consent.phoneDigest !== digest) return out({ status: 'suppressed', reason: 'consent_phone_changed' });
      return out({ status: 'not_sent', reason: 'channel_unavailable' });
    });

    const sentAt = now.toISOString();
    const entity: AbsenceTextSendEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.messageSend(schoolId, sendId),
      entityType: 'MESSAGE_SEND',
      kind: 'guardian_absence',
      sendId, schoolId, date,
      template: { language: template.language, templateVersion: template.version },
      recipients, counts: countOutcomes(recipients), sentAt, sentBy: context.userId,
      ...(dto.requestId && { requestId: dto.requestId }),
      createdAt: sentAt, createdBy: context.userId, updatedAt: sentAt, updatedBy: context.userId, version: 1,
    };
    if (dryRun) return sendDto(entity, true);

    const archetype = await resolveArchetypeOrDegrade(this.metadataReader(), context.tenantId, this.logger, 'absence text date falls back to ISO');
    const displayDate = formatAbsenceDate(date, archetype);

    // #1933: once a provider can take texts, the prepaid wallet pays for every part of every text in this same transaction.
    const texts = recipients
      .filter((r) => r.status === 'not_sent' && r.reason === 'channel_unavailable')
      .map((r) => renderAbsenceText(template.body, students.get(r.studentId)!, displayDate));
    const charge = await this.wallet.planCharge(client, context, { sendId, schoolId, texts }, now);

    // #1798 — an opted-in send also queues each absent student's family on the WhatsApp tap queue, from the outbox, in the same transaction. The item holds ids only; the handler renders each child's text, so no child name sits in an outbox row.
    const families = dto.whatsapp && (await academicFlagOn('acadWhatsappQueue', context.tenantId))
      ? [...absent].filter((id) => students.get(id)?.guardians?.length && (!final || final.has(id)))
      : [];
    const whatsapp: TransactItem[] = families.length
      ? [new AcademicsOutbox(this.dynamoDb).transactPut(absenceWhatsappItem(context.tenantId, {
        schoolId, sendId, date, ...(displayDate !== date && { displayDate }), body: template.body, studentIds: families,
      }, now))]
      : [];

    const put: TransactItem = { Put: { TableName: this.dynamoDb.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } };
    try {
      await this.audit.commit(client, context, [put, ...(charge?.items ?? []), ...whatsapp], [{
        schoolId,
        action: 'ABSENCE_TEXT_SENT',
        target: { type: 'MessageSend', id: sendId },
        after: {
          date, studentCount: studentIds.length, templateVersion: template.version, counts: entity.counts,
          ...(charge && { smsCharge: { messages: charge.messages, segments: charge.segments, amountPaisa: charge.amountPaisa } }),
        },
        mutationId: `message-send:${sendId}`,
      }]);
    } catch (error) {
      if (dto.requestId && conditionFailedAt(error, 0)) {
        const earlier = await this.load(client, schoolId, sendId, context);
        if (earlier) return sendDto(earlier);
      }
      if (charge && conditionFailedAt(error, 1)) throw insufficient(charge.amountPaisa);
      throw error;
    }
    this.logger.log(`absence text send: schoolId=${schoolId} sendId=${sendId} date=${date} students=${studentIds.length} notSent=${entity.counts.notSent} suppressed=${entity.counts.suppressed}`);
    return sendDto(entity);
  }

  async get(schoolId: string, sendId: string, context: RequestContext): Promise<AbsenceTextSendDto> {
    const access = await this.access(schoolId, context, 'read');
    if (!access) await this.dataScope.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const row = await this.load(client, schoolId, sendId, context);
    if (!row) throw new NotFoundException({ code: 'MESSAGE_SEND_NOT_FOUND', message: 'No such message at the school', meta: { sendId } });
    const own = access?.students;
    if (!own) return sendDto(row);
    const recipients = row.recipients.filter((r) => own.has(r.studentId));
    return sendDto({ ...row, recipients, counts: countOutcomes(recipients) });
  }

  async template(schoolId: string, context: RequestContext): Promise<AbsenceTemplateDto> {
    const access = await this.access(schoolId, context, 'read');
    if (access?.students) throw new ForbiddenException({ code: 'ABSENCE_NOTE_NOT_ALLOWED', message: 'You cannot read the school\'s absence text' });
    if (!access) await this.dataScope.resolveScope(context.userId, schoolId, context);
    const row = await this.templateRow(await this.dynamoDb.getClient(context.tenantId, context.jwtToken), schoolId, context);
    if (!row) throw new NotFoundException({ code: 'ABSENCE_TEMPLATE_NOT_FOUND', message: 'The school has no absence text yet', meta: { schoolId } });
    return templateDto(row);
  }

  async saveTemplate(schoolId: string, dto: UpdateAbsenceTemplateDto, context: RequestContext): Promise<AbsenceTemplateDto> {
    await requireMessaging('acadAbsenceTexts', context.tenantId, 'ABSENCE_TEXTS_DISABLED', 'Texting guardians of absent students');
    await this.dataScope.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const existing = await this.templateRow(client, schoolId, context);
    const now = new Date().toISOString();
    const row: AbsenceTemplateEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.absenceTemplate(schoolId),
      entityType: 'ABSENCE_TEMPLATE',
      schoolId, language: dto.language, body: dto.body, approvedBy: context.userId, approvedAt: now,
      createdAt: existing?.createdAt ?? now, createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now, updatedBy: context.userId, version: (existing?.version ?? 0) + 1,
    };
    await this.commitVersioned(client, context, row, existing?.version, 'ABSENCE_TEMPLATE_CHANGED', {
      schoolId,
      action: 'ABSENCE_TEMPLATE_APPROVED',
      target: { type: 'AbsenceTemplate', id: schoolId },
      before: existing ? { language: existing.language, body: existing.body } : undefined,
      after: { language: dto.language, body: dto.body },
    });
    return templateDto(row);
  }

  async consents(schoolId: string, studentId: string, context: RequestContext): Promise<MessageConsentListDto> {
    const student = await this.studentInScope(schoolId, studentId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<MessageConsentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<MessageConsentEntity>(client, context.tenantId, EntityKeyBuilder.messageConsentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    // Consent is kept per student, not per school. The student's current school sees all of it; a school the student left sees only what it recorded.
    const current = context.role === 'TenantAdmin' || !student.primarySchoolId || student.primarySchoolId === schoolId;
    const visible = current ? rows : rows.filter((c) => c.schoolId === schoolId);
    return { items: visible.map((c) => consentDto(c, student.guardians?.find((g) => g.guardianId === c.guardianId), context.tenantId)) };
  }

  async recordConsent(dto: RecordMessageConsentDto, context: RequestContext): Promise<MessageConsentDto> {
    await requireMessaging('acadAbsenceTexts', context.tenantId, 'ABSENCE_TEXTS_DISABLED', 'Texting guardians of absent students');
    const student = await this.studentInScope(dto.schoolId, dto.studentId, context);
    // Consent counts at every school, so only the student's current school records it.
    if (context.role !== 'TenantAdmin' && student.primarySchoolId && student.primarySchoolId !== dto.schoolId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_AT_SCHOOL', message: 'The student no longer attends this school', meta: { studentId: dto.studentId } });
    }
    const guardian = student.guardians?.find((g) => g.guardianId === dto.guardianId);
    if (!guardian) throw new NotFoundException({ code: 'GUARDIAN_NOT_FOUND', message: 'No such guardian on this student', meta: { guardianId: dto.guardianId } });
    const digest = phoneDigest(context.tenantId, guardian.phone);
    if (dto.status === 'granted' && !digest) {
      throw new ConflictException({ code: 'GUARDIAN_PHONE_REQUIRED', message: 'Consent to texts needs a phone number on the guardian', meta: { guardianId: dto.guardianId } });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const keyOf = EntityKeyBuilder.messageConsent(dto.studentId, dto.guardianId, dto.channel);
    const existing = await this.dynamoDb.getItem<MessageConsentEntity>(client, context.tenantId, keyOf);
    const now = new Date().toISOString();
    const row: MessageConsentEntity = {
      tenantId: context.tenantId,
      entityKey: keyOf,
      entityType: 'MESSAGE_CONSENT',
      schoolId: dto.schoolId, studentId: dto.studentId, guardianId: dto.guardianId, channel: dto.channel, status: dto.status,
      ...(digest && { phoneDigest: digest }),
      evidence: dto.evidence, recordedAt: now, recordedBy: context.userId,
      createdAt: existing?.createdAt ?? now, createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now, updatedBy: context.userId, version: (existing?.version ?? 0) + 1,
    };
    await this.commitVersioned(client, context, row, existing?.version, 'MESSAGE_CONSENT_CHANGED', {
      schoolId: dto.schoolId,
      action: 'MESSAGE_CONSENT_RECORDED',
      target: { type: 'MessageConsent', id: `${dto.studentId}#${dto.guardianId}#${dto.channel}` },
      before: existing ? { status: existing.status, method: existing.evidence.method } : undefined,
      after: { status: dto.status, method: dto.evidence.method },
    });
    this.logger.log(`message consent recorded: schoolId=${dto.schoolId} studentId=${dto.studentId} channel=${dto.channel} status=${dto.status}`);
    return consentDto(row, guardian, context.tenantId);
  }

  private async commitVersioned(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    row: BaseEntity,
    readVersion: number | undefined,
    conflictCode: string,
    event: Parameters<AcademicAuditService['commit']>[3][number],
  ): Promise<void> {
    const table = this.dynamoDb.getTableName();
    const put: TransactItem = readVersion === undefined
      ? { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }
      : { Put: { TableName: table, Item: row, ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': readVersion } } };
    try {
      await this.audit.commit(client, context, [put], [event]);
    } catch (error) {
      if (conditionFailedAt(error, 0)) throw new ConflictException({ code: conflictCode, message: 'It changed while you were editing; reload and try again', meta: { schoolId: event.schoolId } });
      throw error;
    }
  }

  private async inScope(schoolId: string, studentIds: string[], context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const checks = await Promise.all(studentIds.map(async (id) => [id, await this.dataScope.checkStudentInScope(scope, id, context)] as const));
    const outside = checks.filter(([, ok]) => !ok).map(([id]) => id);
    if (outside.length) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'Some students are not in your scope at the school', meta: { studentIds: outside } });
    }
  }

  private async studentInScope(schoolId: string, studentId: string, context: RequestContext): Promise<Student> {
    await this.inScope(schoolId, [studentId], context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student', meta: { studentId } });
    return student;
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, sendId: string, context: RequestContext): Promise<AbsenceTextSendEntity | null> {
    const row = await this.dynamoDb.getItem<AbsenceTextSendEntity>(client, context.tenantId, EntityKeyBuilder.messageSend(schoolId, sendId));
    return row && row.kind === 'guardian_absence' ? row : null;
  }

  private templateRow(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<AbsenceTemplateEntity | null> {
    return this.dynamoDb.getItem<AbsenceTemplateEntity>(client, context.tenantId, EntityKeyBuilder.absenceTemplate(schoolId));
  }
}
