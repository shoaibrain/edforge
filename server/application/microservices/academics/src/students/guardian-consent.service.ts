import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type {
  GuardianConsentEventResponseDto,
  GuardianConsentListDto,
  GuardianConsentMethod,
  GuardianConsentResponseDto,
  GuardianConsentStatus,
  GuardianConsentType,
  RecordGuardianConsentDto,
  RecordGuardianConsentResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

interface ConsentFields {
  studentId: string;
  guardianId: string;
  schoolId: string;
  consentType: GuardianConsentType;
  status: GuardianConsentStatus;
  noticeVersion: string;
  method: GuardianConsentMethod;
  recordedAt: string;
  recordedBy: string;
}

/** The consent in force. `version` guards the read-modify-write; `lastEventId` names the event that set it. */
export interface GuardianConsentEntity extends BaseEntity, ConsentFields {
  entityType: 'GUARDIAN_CONSENT';
  lastEventId: string;
}

/**
 * One change, written once with `attribute_not_exists` and never updated or
 * deleted by this service. No ttl: the rows are the school's evidence of what
 * a guardian agreed to and when, so they live as long as the student's records
 * (tenant offboarding removes the partition). They grow only by staff action.
 */
export interface GuardianConsentEventEntity extends Omit<BaseEntity, 'updatedAt' | 'updatedBy' | 'version'>, ConsentFields {
  entityType: 'GUARDIAN_CONSENT_EVENT';
  eventId: string;
  previousStatus?: GuardianConsentStatus;
}

const pick = (e: ConsentFields): GuardianConsentResponseDto => ({
  studentId: e.studentId,
  guardianId: e.guardianId,
  schoolId: e.schoolId,
  consentType: e.consentType,
  status: e.status,
  noticeVersion: e.noticeVersion,
  method: e.method,
  recordedAt: e.recordedAt,
  recordedBy: e.recordedBy,
});

const eventDto = (e: GuardianConsentEventEntity): GuardianConsentEventResponseDto => ({
  ...pick(e),
  eventId: e.eventId,
  ...(e.previousStatus && { previousStatus: e.previousStatus }),
});

const isConditionFailure = (error: unknown): boolean => {
  const name = (error as { name?: string })?.name;
  return name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException';
};

/**
 * #1976 — guardian consent records. The school (controller) records, per
 * guardian of a student and per consent type, whether the guardian granted or
 * withdrew consent and which notice version they saw. Staff with
 * students:edit record it; anyone with students:view in scope reads it, except
 * that a parent sees only their own guardian rows and a student sees none.
 *
 * Personal data kept is the minimum: ids, the type, the status, the notice
 * version, how it was received, the server time and the recording user's id.
 * No name, phone, e-mail, note or IP address is stored on these rows.
 */
@Injectable()
export class GuardianConsentService {
  private readonly logger = new Logger(GuardianConsentService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
  ) {}

  async list(schoolId: string, studentId: string, context: RequestContext, guardianId?: string): Promise<GuardianConsentListDto> {
    const scope = await this.inScope(schoolId, studentId, context);
    if (scope.role === 'Student') return { consents: [], history: [] };
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    let visible: (g: string) => boolean = () => true;
    if (scope.role === 'Parent') {
      const own = new Set((await this.student(client, studentId, context)).guardians
        .filter((g) => g.userId && g.userId === context.userId)
        .map((g) => g.guardianId));
      visible = (g) => own.has(g);
    }
    const keep = <T extends ConsentFields>(rows: T[]) =>
      rows.filter((r) => r.schoolId === schoolId && visible(r.guardianId) && (!guardianId || r.guardianId === guardianId));
    const consents = keep(await this.all<GuardianConsentEntity>(client, context, EntityKeyBuilder.guardianConsentPrefix(studentId)))
      .sort((a, b) => a.guardianId.localeCompare(b.guardianId) || a.consentType.localeCompare(b.consentType));
    const history = keep(await this.all<GuardianConsentEventEntity>(client, context, EntityKeyBuilder.guardianConsentEventPrefix(studentId)))
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || b.eventId.localeCompare(a.eventId));
    return { consents: consents.map(pick), history: history.map(eventDto) };
  }

  async record(
    schoolId: string,
    studentId: string,
    guardianId: string,
    body: RecordGuardianConsentDto,
    context: RequestContext,
  ): Promise<RecordGuardianConsentResponseDto> {
    const scope = await this.inScope(schoolId, studentId, context);
    if (scope.role === 'Parent' || scope.role === 'Student') {
      throw new ForbiddenException({ code: 'CONSENT_RECORD_NOT_ALLOWED', message: 'Only school staff record guardian consent' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const student = await this.student(client, studentId, context);
    if (!student.guardians.some((g) => g.guardianId === guardianId)) {
      throw new NotFoundException({ code: 'GUARDIAN_NOT_FOUND', message: 'This student has no such guardian', meta: { guardianId } });
    }

    const key = EntityKeyBuilder.guardianConsent(studentId, guardianId, body.consentType);
    const current = await this.dynamoDb.getItem<GuardianConsentEntity>(client, context.tenantId, key, true);
    if (current && current.schoolId !== schoolId) {
      throw new ConflictException({ code: 'CONSENT_RECORDED_AT_OTHER_SCHOOL', message: 'This consent was recorded at another school', meta: { consentType: body.consentType } });
    }
    if (body.status === 'withdrawn' && current?.status !== 'granted') {
      throw new ConflictException({ code: 'CONSENT_NOT_GRANTED', message: 'There is no granted consent to withdraw', meta: { consentType: body.consentType } });
    }
    const noticeVersion = body.status === 'granted' ? body.noticeVersion! : current!.noticeVersion;
    if (current && current.status === body.status && current.noticeVersion === noticeVersion) {
      return { consent: pick(current), changed: false };
    }

    const table = this.dynamoDb.getTableName();
    const now = new Date().toISOString();
    const eventId = randomUUID();
    const fields: ConsentFields = {
      studentId, guardianId, schoolId,
      consentType: body.consentType,
      status: body.status,
      noticeVersion,
      method: body.method,
      recordedAt: now,
      recordedBy: context.userId,
    };
    const event: GuardianConsentEventEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.guardianConsentEvent(studentId, guardianId, body.consentType, now, eventId),
      entityType: 'GUARDIAN_CONSENT_EVENT',
      ...fields,
      eventId,
      ...(current && { previousStatus: current.status }),
      createdAt: now,
      createdBy: context.userId,
    };
    const next: GuardianConsentEntity = {
      tenantId: context.tenantId,
      entityKey: key,
      entityType: 'GUARDIAN_CONSENT',
      ...fields,
      lastEventId: eventId,
      createdAt: current?.createdAt ?? now,
      createdBy: current?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (current?.version ?? 0) + 1,
    };
    const items: TransactItem[] = [
      { Put: { TableName: table, Item: event, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      current
        ? { Put: { TableName: table, Item: next, ConditionExpression: '#version = :v', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':v': current.version } } }
        : { Put: { TableName: table, Item: next, ConditionExpression: 'attribute_not_exists(entityKey)' } },
    ];
    try {
      await this.audit.commit(client, context, items, [{
        schoolId,
        action: body.status === 'granted' ? 'guardian_consent.granted' : 'guardian_consent.withdrawn',
        target: { type: 'guardian_consent', id: eventId },
        ...(current && { before: { status: current.status, noticeVersion: current.noticeVersion } }),
        after: { studentId, guardianId, consentType: body.consentType, status: body.status, noticeVersion, method: body.method },
      }]);
    } catch (error) {
      if (isConditionFailure(error)) {
        throw new ConflictException({ code: 'CONSENT_CHANGED', message: 'The consent changed meanwhile; read it again and retry', meta: { consentType: body.consentType } });
      }
      throw error;
    }
    this.logger.log(`guardian consent ${body.status}: studentId=${studentId} guardianId=${guardianId} type=${body.consentType} version=${noticeVersion}`);
    return { consent: pick(next), changed: true };
  }

  private async inScope(schoolId: string, studentId: string, context: RequestContext): Promise<DataScope> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
    }
    return scope;
  }

  private async student(client: DynamoDBDocumentClient, studentId: string, context: RequestContext): Promise<Pick<Student, 'guardians'>> {
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true);
    if (!student) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student', meta: { studentId } });
    return { guardians: student.guardians ?? [] };
  }

  private all<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }
}
