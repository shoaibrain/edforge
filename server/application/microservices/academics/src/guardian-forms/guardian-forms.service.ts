import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, encodeKey, forEachQueryPage, localIsoDate, queryEveryPage } from '@app/common-utils';
import type {
  CreateGuardianFormDto,
  GuardianFormListDto,
  GuardianFormListQueryDto,
  GuardianFormQuestion,
  GuardianFormResponseDto,
  GuardianFormResponsesListDto,
  GuardianFormResponsesQueryDto,
  GuardianFormStatus,
  GuardianFormStudentResponseDto,
  SubmitGuardianFormResponseDto,
  UpdateGuardianFormDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { onlyOwnClassrooms, teacherNoticesOn } from '../common/teacher-class-audience';

export interface GuardianFormEntity extends BaseEntity {
  entityType: 'GUARDIAN_FORM';
  gsi1pk: string;
  gsi1sk: string;
  formId: string;
  schoolId: string;
  title: string;
  body?: string;
  dueDate: string;
  questions: GuardianFormQuestion[];
  requiresSignature: boolean;
  gradeLevels?: string[];
  sectionIds?: string[];
  status: GuardianFormStatus;
  isActive: boolean;
}

export interface FormResponseEntity extends BaseEntity {
  entityType: 'FORM_RESPONSE';
  formId: string;
  schoolId: string;
  studentId: string;
  answers: Record<string, boolean | string>;
  signature?: { name: string; signedAt: string; signedBy: string };
  submittedBy: string;
  submittedAt: string;
}

/** Roles that write forms, and read every response. */
const MANAGER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff']);
const LIST_BACK_DAYS = 90;
const MAX_PAGES = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Students a form can still be waiting on. */
const ROSTER_STATUSES = new Set(['active', 'suspended']);

type Caller =
  | { kind: 'manager' | 'teacher' | 'staff'; scope: DataScope }
  | { kind: 'family'; scope: DataScope; guardian: boolean; studentIds: string[] };

type Reach = Map<string, { grade?: string; sections: Set<string> }>;

/**
 * #1778 — guardian forms. A manager writes a form (questions, an optional
 * typed-name signature, a due date, optionally only for some grades or
 * classrooms) and publishes it; a guardian answers once per linked child and
 * may change the answer until the due date; staff see who answered and who
 * has not. A form, or a student the caller may not see or the form is not
 * for, is 404. Off (404) until `acadGuardianForms` is on. With
 * `acadTeacherNotices` (#2423) a teacher also writes forms for their own
 * classrooms only, and edits and closes their own.
 */
@Injectable()
export class GuardianFormsService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly audit: AcademicAuditService,
  ) {}

  async create(schoolId: string, dto: CreateGuardianFormDto, context: RequestContext): Promise<GuardianFormResponseDto> {
    await this.assertOn(context);
    const author = await this.requireAuthor(schoolId, context);
    if (author.kind === 'teacher') assertTeacherAudience(dto, author.scope);
    if (dto.publish && dto.dueDate < (await this.today(context))) throw pastDue('publish');
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();
    const formId = randomUUID();
    const row: GuardianFormEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.guardianForm(schoolId, formId),
      entityType: 'GUARDIAN_FORM',
      gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      gsi1sk: formSort(`${dto.dueDate}#${formId}`),
      formId,
      schoolId,
      title: dto.title,
      ...(dto.body && { body: dto.body }),
      dueDate: dto.dueDate,
      questions: dto.questions,
      requiresSignature: dto.requiresSignature,
      ...(dto.gradeLevels && { gradeLevels: dto.gradeLevels }),
      ...(dto.sectionIds && { sectionIds: dto.sectionIds }),
      status: dto.publish ? 'published' : 'draft',
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }], [{
      schoolId, action: 'FORM_CREATED', target: { type: 'guardian_form', id: formId }, after: summary(row),
    }]);
    return toDto(row);
  }

  async update(schoolId: string, formId: string, dto: UpdateGuardianFormDto, context: RequestContext): Promise<GuardianFormResponseDto> {
    await this.assertOn(context);
    const author = await this.requireAuthor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const form = await this.load(client, schoolId, formId, context);
    if (author.kind === 'teacher' && form.createdBy !== context.userId) {
      if (form.status === 'draft') throw formNotFound(formId);
      throw new ForbiddenException({ code: 'FORM_TEACHER_OWN_ONLY', message: 'A teacher edits only the forms they wrote', meta: { formId } });
    }
    if (form.status !== 'draft' && (dto.questions !== undefined || dto.requiresSignature !== undefined)) {
      throw new ConflictException({ code: 'FORM_QUESTIONS_LOCKED', message: 'Questions and the signature cannot change once a form is published', meta: { formId } });
    }
    if (form.status === 'closed' && dto.action !== undefined) throw statusConflict(formId, form.status, dto.action === 'publish' ? 'published' : 'closed');
    let status = form.status;
    if (dto.action === 'publish') {
      if (status !== 'draft') throw statusConflict(formId, status, 'published');
      status = 'published';
    } else if (dto.action === 'close') {
      if (status !== 'published') throw statusConflict(formId, status, 'closed');
      status = 'closed';
    }
    const now = new Date().toISOString();
    const next: GuardianFormEntity = { ...form, status, updatedAt: now, updatedBy: context.userId, version: form.version + 1 };
    if (dto.title !== undefined) next.title = dto.title;
    if (dto.body !== undefined) setOrDrop(next, 'body', dto.body);
    if (dto.dueDate !== undefined) next.dueDate = dto.dueDate;
    if (dto.questions !== undefined) next.questions = dto.questions;
    if (dto.requiresSignature !== undefined) next.requiresSignature = dto.requiresSignature;
    if (dto.gradeLevels !== undefined) setOrDrop(next, 'gradeLevels', dto.gradeLevels);
    if (dto.sectionIds !== undefined) setOrDrop(next, 'sectionIds', dto.sectionIds);
    if (next.questions.length === 0 && !next.requiresSignature) {
      throw new BadRequestException({ code: 'FORM_EMPTY', message: 'A form needs a question or a signature' });
    }
    if (status === 'published' && next.dueDate < (await this.today(context))) throw pastDue('publish');
    // Closing or rewording stays open to a teacher who no longer teaches the classroom; reaching anyone new does not.
    if (author.kind === 'teacher' && (dto.action === 'publish' || dto.gradeLevels !== undefined || dto.sectionIds !== undefined)) {
      assertTeacherAudience(next, author.scope);
    }
    next.gsi1sk = formSort(`${next.dueDate}#${formId}`);
    const action = dto.action === 'publish' ? 'FORM_PUBLISHED' : dto.action === 'close' ? 'FORM_CLOSED' : 'FORM_UPDATED';
    try {
      await this.audit.commit(client, context, [{
        Put: {
          TableName: this.dynamoDb.getTableName(),
          Item: next,
          ConditionExpression: 'attribute_exists(entityKey) AND #version = :v',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':v': dto.version },
        },
      }], [{ schoolId, action, target: { type: 'guardian_form', id: formId }, before: summary(form), after: summary(next) }]);
    } catch (error) {
      throw changed(error, 'FORM_CHANGED', { formId });
    }
    return toDto(next);
  }

  /** Forms due from `from` (90 days back by default), soonest first. Families see published or closed forms meant for a linked child. */
  async list(query: GuardianFormListQueryDto, context: RequestContext): Promise<GuardianFormListDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(query.schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const today = await this.today(context);
    const from = query.from ?? addDays(today, -LIST_BACK_DAYS);
    const rows: GuardianFormEntity[] = [];
    let pages = 0;
    let partial = false as boolean;
    await forEachQueryPage<GuardianFormEntity>(async (startKey, pageSize) => {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues: {
          ':pk': GSIKeyBuilder.schoolScope(context.tenantId, query.schoolId),
          ':lo': formSort(from),
          ':hi': formSort('~'),
        },
        Limit: pageSize,
        ExclusiveStartKey: startKey,
      }));
      return { items: (r.Items ?? []) as GuardianFormEntity[], lastEvaluatedKey: r.LastEvaluatedKey };
    }, (page) => {
      rows.push(...page);
      if (++pages < MAX_PAGES) return true;
      partial = true;
      return false;
    }, 200);
    const live = rows.filter((f) => f.entityType === 'GUARDIAN_FORM' && f.isActive !== false && f.schoolId === query.schoolId);
    const partialFlag = partial ? { partial: true } : {};
    if (caller.kind !== 'family') {
      const ownDrafts = caller.kind === 'teacher' && await teacherNoticesOn(context.tenantId);
      const shownToStaff = (f: GuardianFormEntity) => caller.kind === 'manager' || f.status !== 'draft' || (ownDrafts && f.createdBy === context.userId);
      return { items: live.filter(shownToStaff).map((f) => toDto(f)), ...partialFlag };
    }
    const shown = live.filter((f) => f.status !== 'draft');
    const reach = shown.some((f) => f.gradeLevels || f.sectionIds) ? await this.reachOf(client, caller.studentIds, query.schoolId, context, today) : undefined;
    const withChildren = shown
      .map((f) => ({ form: f, children: audienceOf(f, caller.studentIds, reach) }))
      .filter((x) => x.children.length > 0);
    const submitted = await this.submittedAt(client, withChildren.flatMap((x) => x.children.map((s) => EntityKeyBuilder.formResponse(query.schoolId, x.form.formId, s))), context);
    return {
      items: withChildren.map((x) => toDto(x.form, x.children.map((s) => childOf(s, submitted.get(EntityKeyBuilder.formResponse(query.schoolId, x.form.formId, s)))))),
      ...partialFlag,
    };
  }

  async get(schoolId: string, formId: string, context: RequestContext): Promise<GuardianFormResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const form = await this.load(client, schoolId, formId, context);
    if (caller.kind === 'manager') return toDto(form);
    if (form.status === 'draft' && !(caller.kind === 'teacher' && form.createdBy === context.userId && await teacherNoticesOn(context.tenantId))) {
      throw formNotFound(formId);
    }
    if (caller.kind !== 'family') return toDto(form);
    const children = await this.familyAudience(client, caller, form, context);
    if (children.length === 0) throw formNotFound(formId);
    const submitted = await this.submittedAt(client, children.map((s) => EntityKeyBuilder.formResponse(schoolId, formId, s)), context);
    return toDto(form, children.map((s) => childOf(s, submitted.get(EntityKeyBuilder.formResponse(schoolId, formId, s)))));
  }

  /** A guardian answers for a linked child the form is for, while it is published and not past due; again to change the answer. */
  async submit(schoolId: string, formId: string, studentId: string, dto: SubmitGuardianFormResponseDto, context: RequestContext): Promise<GuardianFormStudentResponseDto> {
    await this.assertOn(context);
    if (!UUID.test(studentId)) throw studentNotFound(studentId);
    const caller = await this.callerFor(schoolId, context);
    if (!(caller.kind === 'family' && caller.guardian)) {
      throw new ForbiddenException({ code: 'FORM_GUARDIANS_ONLY', message: 'A guardian answers a form for their own child' });
    }
    if (!caller.studentIds.includes(studentId)) throw studentNotFound(studentId);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const form = await this.load(client, schoolId, formId, context);
    if (form.status === 'draft') throw formNotFound(formId);
    if ((await this.familyAudience(client, { ...caller, studentIds: [studentId] }, form, context)).length === 0) throw studentNotFound(studentId);
    if (form.status !== 'published') throw new ConflictException({ code: 'FORM_NOT_OPEN', message: 'This form is closed', meta: { formId } });
    const today = await this.today(context);
    if (form.dueDate < today) throw pastDue('answer');

    const answers = validAnswers(form.questions, dto.answers);
    if (dto.signatureName && !form.requiresSignature) {
      throw new BadRequestException({ code: 'FORM_SIGNATURE_NOT_ASKED', message: 'This form does not ask for a signature' });
    }
    if (form.requiresSignature && !dto.signatureName) {
      throw new BadRequestException({ code: 'FORM_SIGNATURE_REQUIRED', message: 'Type your full name to sign this form' });
    }
    const entityKey = EntityKeyBuilder.formResponse(schoolId, formId, studentId);
    const earlier = await this.dynamoDb.getItem<FormResponseEntity>(client, context.tenantId, entityKey, true);
    if (earlier && earlier.version !== dto.version) {
      throw dto.version
        ? new ConflictException({ code: 'FORM_RESPONSE_CHANGED', message: 'This answer changed meanwhile; read it again and retry', meta: { formId, studentId } })
        : new ConflictException({ code: 'FORM_RESPONSE_EXISTS', message: 'This form is already answered for this student; send its version to change it', meta: { formId, studentId } });
    }
    if (!earlier && dto.version) throw new ConflictException({ code: 'FORM_RESPONSE_CHANGED', message: 'There is no earlier answer to change', meta: { formId, studentId } });
    const now = new Date().toISOString();
    const row: FormResponseEntity = {
      tenantId: context.tenantId,
      entityKey,
      entityType: 'FORM_RESPONSE',
      formId,
      schoolId,
      studentId,
      answers,
      ...(dto.signatureName && { signature: { name: dto.signatureName, signedAt: now, signedBy: context.userId } }),
      submittedBy: context.userId,
      submittedAt: now,
      createdAt: earlier?.createdAt ?? now,
      createdBy: earlier?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (dto.version ?? 0) + 1,
    };
    const table = this.dynamoDb.getTableName();
    try {
      await this.audit.commit(client, context, [
        {
          // The form is still open and not past due when the answer lands.
          ConditionCheck: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: form.entityKey },
            ConditionExpression: '#status = :published AND dueDate >= :today AND #version = :fv',
            ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
            ExpressionAttributeValues: { ':published': 'published', ':today': today, ':fv': form.version },
          },
        },
        dto.version
          ? {
            Put: {
              TableName: table,
              Item: row,
              ConditionExpression: 'attribute_exists(entityKey) AND #version = :v',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':v': dto.version },
            },
          }
          : { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ], [{
        schoolId, action: 'FORM_RESPONSE_SUBMITTED', target: { type: 'guardian_form', id: formId },
        // Answers are a family's words about a child and stay out of the audit trail.
        after: { studentId, signed: !!row.signature, changed: !!dto.version },
      }]);
    } catch (error) {
      const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({ code: 'FORM_CHANGED', message: 'This form changed meanwhile; read it again and retry', meta: { formId } });
      }
      throw changed(error, dto.version ? 'FORM_RESPONSE_CHANGED' : 'FORM_RESPONSE_EXISTS', { formId, studentId },
        dto.version ? 'This answer changed meanwhile; read it again and retry' : 'This form is already answered for this student; send its version to change it');
    }
    return responseDto(row);
  }

  async getResponse(schoolId: string, formId: string, studentId: string, context: RequestContext): Promise<GuardianFormStudentResponseDto> {
    await this.assertOn(context);
    if (!UUID.test(studentId)) throw studentNotFound(studentId);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const form = await this.load(client, schoolId, formId, context);
    if (caller.kind === 'family') {
      if (form.status === 'draft' || !caller.studentIds.includes(studentId)) throw studentNotFound(studentId);
      if ((await this.familyAudience(client, { ...caller, studentIds: [studentId] }, form, context)).length === 0) throw studentNotFound(studentId);
    } else {
      await this.requireResponseReader(caller, formId);
      if (!(await this.dataScope.checkStudentInScope(caller.scope, studentId, context))) throw studentNotFound(studentId);
      if (!(await this.studentInAudience(client, form, studentId, context))) throw studentNotFound(studentId);
    }
    const row = await this.dynamoDb.getItem<FormResponseEntity>(client, context.tenantId, EntityKeyBuilder.formResponse(schoolId, formId, studentId));
    if (!row || row.entityType !== 'FORM_RESPONSE') {
      throw new NotFoundException({ code: 'FORM_RESPONSE_NOT_FOUND', message: 'No answer yet for this student', meta: { formId, studentId } });
    }
    return responseDto(row);
  }

  /** Staff: the answers in (paged by the table), or the students the form is for with no answer yet (worked out on read). Teachers see their own students. */
  async listResponses(schoolId: string, formId: string, query: GuardianFormResponsesQueryDto, context: RequestContext): Promise<GuardianFormResponsesListDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    if (caller.kind === 'family') throw formNotFound(formId);
    await this.requireResponseReader(caller, formId);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const form = await this.load(client, schoolId, formId, context);
    const ownStudents = caller.kind === 'teacher' ? new Set(caller.scope.studentIds ?? []) : undefined;
    const prefix = EntityKeyBuilder.formResponsePrefix(schoolId, formId);

    if (query.state === 'answered') {
      const startKey = decodeKey(query.cursor, { expected: { tenantId: context.tenantId }, keys: ['tenantId', 'entityKey'] });
      if (startKey && !String(startKey.entityKey).startsWith(prefix)) throw invalidCursor();
      const r = await this.dynamoDb.query<FormResponseEntity>(client, context.tenantId, prefix, undefined, undefined, undefined, query.limit, startKey);
      const items = r.items
        .filter((row) => row.entityType === 'FORM_RESPONSE' && (!ownStudents || ownStudents.has(row.studentId)))
        .map(responseDto);
      return { state: 'answered', items, ...(r.lastEvaluatedKey && { nextCursor: r.lastEvaluatedKey }) };
    }

    const after = query.cursor ? String(decodeKey(query.cursor, { expected: { s: 'missing' }, keys: ['a', 's'] })!.a) : '';
    const answered = new Set((await queryEveryPage<FormResponseEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<FormResponseEntity>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })).map((row) => row.studentId));
    const roster = await this.roster(client, form, context);
    const missing = roster.filter((id) => !answered.has(id) && (!ownStudents || ownStudents.has(id))).sort();
    const rest = missing.filter((id) => id > after);
    const page = rest.slice(0, query.limit);
    return {
      state: 'missing',
      missingStudentIds: page,
      missingTotal: missing.length,
      ...(rest.length > page.length && { nextCursor: encodeKey({ a: page[page.length - 1], s: 'missing' }) }),
    };
  }

  /**
   * #2421 — for the form writers' "remind who has not answered": the open form
   * and the current students it is for with no answer yet. A draft, closed or
   * past-due form is 409.
   */
  async unanswered(schoolId: string, formId: string, context: RequestContext): Promise<{ form: GuardianFormEntity; today: string; students: Student[] }> {
    await this.assertOn(context);
    if ((await this.callerFor(schoolId, context)).kind !== 'manager') {
      throw new ForbiddenException({ code: 'FORM_MANAGERS_ONLY', message: 'Only school leaders and office staff write guardian forms' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const form = await this.load(client, schoolId, formId, context);
    const today = await this.today(context);
    if (form.status !== 'published' || form.dueDate < today) {
      throw new ConflictException({ code: 'FORM_NOT_OPEN', message: 'Only a published form that is not past due can be reminded', meta: { formId } });
    }
    const answered = new Set((await queryEveryPage<FormResponseEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<FormResponseEntity>(client, context.tenantId, EntityKeyBuilder.formResponsePrefix(schoolId, formId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })).map((row) => row.studentId));
    const students = (await this.rosterStudents(client, form, context)).filter((s) => !answered.has(s.studentId));
    return { form, today, students };
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadGuardianForms', context.tenantId))) {
      throw new NotFoundException({ code: 'FORMS_DISABLED', message: 'Guardian forms are not turned on for this school' });
    }
  }

  private async callerFor(schoolId: string, context: RequestContext): Promise<Caller> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (scope.type === 'student' || role === 'Parent' || role === 'Student') {
      return { kind: 'family', scope, guardian: role === 'Parent', studentIds: scope.studentIds ?? [] };
    }
    if (role && MANAGER_ROLES.has(role)) return { kind: 'manager', scope };
    if (role === 'Teacher') return { kind: 'teacher', scope };
    return { kind: 'staff', scope };
  }

  /** Managers write forms; a teacher too, for their own classrooms, while `acadTeacherNotices` is on. */
  private async requireAuthor(schoolId: string, context: RequestContext): Promise<Caller> {
    const caller = await this.callerFor(schoolId, context);
    if (caller.kind === 'manager') return caller;
    if (caller.kind === 'teacher' && caller.scope.type === 'section' && await teacherNoticesOn(context.tenantId)) return caller;
    throw new ForbiddenException({ code: 'FORM_MANAGERS_ONLY', message: 'Only school leaders and office staff write guardian forms' });
  }

  private async requireResponseReader(caller: Caller, formId: string): Promise<void> {
    if (caller.kind !== 'manager' && caller.kind !== 'teacher') {
      throw new ForbiddenException({ code: 'FORM_RESPONSES_NOT_ALLOWED', message: 'School leaders, office staff and teachers read answers', meta: { formId } });
    }
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, formId: string, context: RequestContext): Promise<GuardianFormEntity> {
    if (!UUID.test(formId)) throw formNotFound(formId);
    const form = await this.dynamoDb.getItem<GuardianFormEntity>(client, context.tenantId, EntityKeyBuilder.guardianForm(schoolId, formId), true);
    if (!form || form.isActive === false || form.entityType !== 'GUARDIAN_FORM' || form.schoolId !== schoolId) throw formNotFound(formId);
    return form;
  }

  /** The family's students this form is for. */
  private async familyAudience(client: DynamoDBDocumentClient, caller: Extract<Caller, { kind: 'family' }>, form: GuardianFormEntity, context: RequestContext): Promise<string[]> {
    const reach = form.gradeLevels || form.sectionIds ? await this.reachOf(client, caller.studentIds, form.schoolId, context, await this.today(context)) : undefined;
    return audienceOf(form, caller.studentIds, reach);
  }

  /** A student of this school the form is for. */
  private async studentInAudience(client: DynamoDBDocumentClient, form: GuardianFormEntity, studentId: string, context: RequestContext): Promise<boolean> {
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.gsi1pk !== GSIKeyBuilder.schoolScope(context.tenantId, form.schoolId)) return false;
    if (!form.gradeLevels && !form.sectionIds) return true;
    const reach = await this.reachOf(client, [studentId], form.schoolId, context, await this.today(context));
    return audienceOf(form, [studentId], reach).length > 0;
  }

  /** Each student's grade and current classrooms at this school. */
  private async reachOf(client: DynamoDBDocumentClient, studentIds: string[], schoolId: string, context: RequestContext, today: string): Promise<Reach> {
    const reach: Reach = new Map();
    for (const studentId of studentIds) {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      const sections = new Set<string>();
      // GSI2's key is the bare student id, shared across tenants, so the tenant is filtered too.
      const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
        const r = await this.dynamoDb.queryGSI<SectionEnrollment>(
          client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
          'isActive = :live AND tenantId = :tenantId', { ':live': true, ':tenantId': context.tenantId },
          undefined, pageSize, true, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }, 100);
      for (const e of rows) {
        const began = (e.beginDate ?? e.enrolledAt)?.slice(0, 10);
        if (e.schoolId === schoolId && !e.endDate && (!began || began <= today)) sections.add(e.sectionId);
      }
      reach.set(studentId, { grade: student && student.status !== 'inactive' ? student.currentGradeLevel : undefined, sections });
    }
    return reach;
  }

  /** Every current student of the school the form is for. */
  private async roster(client: DynamoDBDocumentClient, form: GuardianFormEntity, context: RequestContext): Promise<string[]> {
    return (await this.rosterStudents(client, form, context)).map((s) => s.studentId);
  }

  private async rosterStudents(client: DynamoDBDocumentClient, form: GuardianFormEntity, context: RequestContext): Promise<Student[]> {
    const students = await queryEveryPage<Student>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, form.schoolId), 'STUDENT#', 'begins_with',
        undefined, undefined, undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const current = students.filter((s) => s.entityType === 'STUDENT' && ROSTER_STATUSES.has(s.status) && !s.mergedIntoStudentId && !s.isTestRecord);
    if (!form.gradeLevels && !form.sectionIds) return current;
    const inSections = await this.sectionMembers(client, form.schoolId, form.sectionIds ?? [], context);
    const grades = new Set(form.gradeLevels ?? []);
    return current.filter((s) => grades.has(s.currentGradeLevel) || inSections.has(s.studentId));
  }

  private async sectionMembers(client: DynamoDBDocumentClient, schoolId: string, sectionIds: string[], context: RequestContext): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const sectionId of sectionIds) {
      const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
        const r = await this.dynamoDb.queryGSI<SectionEnrollment>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
          undefined, undefined, undefined, pageSize, true, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      });
      for (const row of rows) if (row.isActive && !row.endDate) ids.add(row.studentId);
    }
    return ids;
  }

  private async submittedAt(client: DynamoDBDocumentClient, keys: string[], context: RequestContext): Promise<Map<string, string>> {
    if (keys.length === 0) return new Map();
    const rows = await this.dynamoDb.batchGetItems<FormResponseEntity>(client, keys.map((entityKey) => ({ tenantId: context.tenantId, entityKey })));
    return new Map(rows.filter((r) => r.entityType === 'FORM_RESPONSE').map((r) => [r.entityKey, r.submittedAt]));
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }
}

/** Checks each answer against its question; unknown ids, wrong types and a missing required answer are 400. */
export function validAnswers(questions: GuardianFormQuestion[], given: Record<string, boolean | string>): Record<string, boolean | string> {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const entries: Array<[string, boolean | string]> = [];
  for (const [id, value] of Object.entries(given)) {
    const q = byId.get(id);
    if (!q) throw badAnswer('FORM_ANSWER_UNKNOWN', 'This form has no such question', id);
    const ok = q.type === 'yes_no' ? typeof value === 'boolean'
      : q.type === 'choice' ? typeof value === 'string' && (q.options ?? []).includes(value)
        : typeof value === 'string';
    if (!ok) throw badAnswer('FORM_ANSWER_INVALID', q.type === 'yes_no' ? 'Answer yes or no' : q.type === 'choice' ? 'Pick one of the options' : 'Answer in words', id);
    entries.push([id, value]);
  }
  for (const q of questions) {
    if (q.required && !entries.some(([id]) => id === q.id)) throw badAnswer('FORM_ANSWER_REQUIRED', 'This question needs an answer', q.id);
  }
  return Object.fromEntries(entries);
}

/** A teacher's form is for one or more of their own classrooms and nobody else. */
function assertTeacherAudience(filters: Pick<GuardianFormEntity, 'gradeLevels' | 'sectionIds'>, scope: DataScope): void {
  if (!onlyOwnClassrooms(filters, scope)) {
    throw new ForbiddenException({ code: 'FORM_TEACHER_OWN_CLASSES_ONLY', message: 'A teacher sends forms only to the families of their own classrooms' });
  }
}

function audienceOf(f: GuardianFormEntity, studentIds: string[], reach: Reach | undefined): string[] {
  if (!f.gradeLevels && !f.sectionIds) return studentIds;
  if (!reach) return [];
  return studentIds.filter((id) => {
    const r = reach.get(id);
    return !!r && ((!!r.grade && (f.gradeLevels ?? []).includes(r.grade)) || (f.sectionIds ?? []).some((s) => r.sections.has(s)));
  });
}

function childOf(studentId: string, submittedAt: string | undefined): { studentId: string; submittedAt?: string } {
  return { studentId, ...(submittedAt && { submittedAt }) };
}

function toDto(f: GuardianFormEntity, children?: Array<{ studentId: string; submittedAt?: string }>): GuardianFormResponseDto {
  return {
    formId: f.formId,
    schoolId: f.schoolId,
    title: f.title,
    ...(f.body && { body: f.body }),
    dueDate: f.dueDate,
    questions: f.questions,
    requiresSignature: f.requiresSignature,
    ...(f.gradeLevels && { gradeLevels: f.gradeLevels }),
    ...(f.sectionIds && { sectionIds: f.sectionIds }),
    status: f.status,
    ...(children && { children }),
    createdBy: f.createdBy,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    version: f.version,
  };
}

function responseDto(r: FormResponseEntity): GuardianFormStudentResponseDto {
  return {
    formId: r.formId,
    studentId: r.studentId,
    answers: r.answers,
    ...(r.signature && { signature: r.signature }),
    submittedBy: r.submittedBy,
    submittedAt: r.submittedAt,
    version: r.version,
  };
}

function summary(f: GuardianFormEntity): Record<string, unknown> {
  return { title: f.title, dueDate: f.dueDate, status: f.status, questions: f.questions.length, requiresSignature: f.requiresSignature };
}

function setOrDrop<T extends object, K extends keyof T>(row: T, key: K, value: T[K] | null): void {
  if (value === null) delete row[key];
  else row[key] = value;
}

function changed(error: unknown, code: string, meta: Record<string, string>, message = 'This changed meanwhile; read it again and retry'): Error {
  const name = (error as { name?: string }).name;
  if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') return new ConflictException({ code, message, meta });
  return error as Error;
}

function statusConflict(formId: string, status: GuardianFormStatus, to: string): ConflictException {
  return new ConflictException({ code: 'FORM_STATUS_CONFLICT', message: `A ${status} form cannot be ${to}`, meta: { formId, status } });
}

function pastDue(what: 'publish' | 'answer'): ConflictException {
  return new ConflictException({ code: 'FORM_PAST_DUE', message: what === 'publish' ? 'The due date has passed; set a later one to publish' : 'The due date for this form has passed' });
}

function badAnswer(code: string, message: string, questionId: string): BadRequestException {
  return new BadRequestException({ code, message, meta: { questionId } });
}

function formNotFound(formId: string): NotFoundException {
  return new NotFoundException({ code: 'FORM_NOT_FOUND', message: 'No such form at this school', meta: { formId } });
}

function studentNotFound(studentId: string): NotFoundException {
  return new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student for this form', meta: { studentId } });
}

function invalidCursor(): BadRequestException {
  return new BadRequestException({ code: 'INVALID_CURSOR', message: 'This cursor does not belong to this list' });
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function formSort(value: string): string {
  return `FORM#${value}`;
}
