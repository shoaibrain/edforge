/**
 * #2380 — score sheets: submit, check and lock each paper's marks per
 * classroom and part, change requests after checking, and each mark's
 * per-version history. Behind `acadScoreSheets` (off: every route is 404
 * SCORE_SHEETS_DISABLED and score writes behave as before).
 *
 * The states never write a mark. A mark write is refused while a sheet it
 * touches is not `entering`; after `checked` it changes only through an
 * approved change request, and a `locked` sheet takes no change at all.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import {
  SCORE_SHEET_HISTORY_MAX,
  SCORE_SHEET_UNASSIGNED_SECTION,
  type CreateScoreChangeRequestDto,
  type DecideScoreChangeRequestDto,
  type ExamScoreHistoryEntryDto,
  type ExamScoreHistoryResponseDto,
  type ExamScoreSource,
  type ScoreChangeRequestListResponseDto,
  type ScoreChangeRequestResponseDto,
  type ScoreChangeRequestStatus,
  type ScoreSheetAction,
  type ScoreSheetListResponseDto,
  type ScoreSheetResponseDto,
  type ScoreSheetState,
  type ScoreSheetTransitionDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope } from '../../common/services/data-scope.service';
import { AcademicAuditService } from '../../common/services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../../common/entities/base.entity';
import type { Exam } from '../../common/entities/exam.entity';
import type { ExamCourse } from '../../common/entities/exam-course.entity';
import { createExamScoreEntity, type ExamScore } from '../../common/entities/exam-score.entity';
import type { CourseSection } from '../../common/entities/course.entity';
import type { Course } from '../../common/entities/course.entity';
import type { SectionEnrollment } from '../../common/entities/section-enrollment.entity';
import type { Enrollment } from '../../common/entities/enrollment.entity';
import { acceptsScoreWrites, isExamTombstoned } from '../exam-state-machine';
import { examScoreIdFor } from '../exam-score-id';
import {
  ScoreSheetKeys,
  type ExamScoreHistoryEntity,
  type ScoreChangeRequestEntity,
  type ScoreMarkSnapshot,
  type ScoreSheetEntity,
} from './score-sheet.entity';
import {
  SCORE_SHEET_TRANSITIONS,
  changedParts,
  enteredFor,
  isSelfCheck,
  isUnassigned,
  markOf,
  partLabel,
  partsOf,
  roleMay,
  scoreVersionConflict,
  sheetId,
  type Mark,
  type SheetPermission,
} from './score-sheet.rules';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { staffOnDate, teachingRoleOnDate } from '../../sections/section-staff';
import { schoolDay } from '../../common/services/school-day';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const ACTIVE_ENROLLMENT = new Set(['active', 'enrolled']);

export async function scoreSheetsOn(tenantId: string): Promise<boolean> {
  return academicFlagOn('acadScoreSheets', tenantId);
}

interface PaperSection {
  sectionId: string;
  sectionName?: string;
  studentIds: Set<string>;
  teachers?: Array<{ staffId: string; name?: string }>;
}

/**
 * The sheets of one exam as loaded for a write: the stored sheet rows and the
 * classrooms of each paper's course with their students.
 */
export class ScoreSheetGate {
  constructor(
    private readonly sheets: Map<string, ScoreSheetEntity>,
    private readonly sectionsByCourse: Map<string, PaperSection[]>,
  ) {}

  /** The classrooms of the course the student is in, or `unassigned`. */
  sectionsOf(courseId: string, studentId: string): string[] {
    const ids = (this.sectionsByCourse.get(courseId) ?? []).filter((s) => s.studentIds.has(studentId)).map((s) => s.sectionId);
    return ids.length > 0 ? ids : [SCORE_SHEET_UNASSIGNED_SECTION];
  }

  sheet(examCourseId: string, sectionId: string, part: string): ScoreSheetEntity | undefined {
    return this.sheets.get(sheetId(examCourseId, sectionId, part));
  }

  state(examCourseId: string, sectionId: string, part: string): ScoreSheetState {
    return this.sheet(examCourseId, sectionId, part)?.state ?? 'entering';
  }

  /**
   * Refuses a direct mark write that touches a sheet not in `entering`. A
   * write that changes nothing passes while any part of the student's sheets
   * is still entering.
   */
  assertWritable(examCourse: ExamCourse, studentId: string, before: Mark | undefined | null, after: Mark | null): void {
    const sections = this.sectionsOf(examCourse.courseId, studentId);
    const touched = changedParts(examCourse, before, after);
    const parts = touched.length > 0 ? touched : partsOf(examCourse);
    const closed = sections.flatMap((sectionId) => parts.map((part) => ({ sectionId, part, state: this.state(examCourse.examCourseId, sectionId, part) })))
      .filter((s) => s.state !== 'entering');
    const refused = touched.length > 0 ? closed : closed.length === sections.length * parts.length ? closed : [];
    if (refused.length === 0) return;
    const first = refused[0];
    const sheet = this.sheet(examCourse.examCourseId, first.sectionId, first.part);
    throw new ConflictException({
      code: 'SCORE_SHEET_NOT_OPEN',
      message: first.state === 'checked'
        ? 'This sheet has been checked; ask for a change request instead'
        : first.state === 'locked'
          ? 'This sheet is locked; its marks cannot change'
          : 'This sheet has been sent for checking; ask a checker to return it first',
      meta: {
        examCourseId: examCourse.examCourseId,
        sheets: refused.map((s) => ({ sectionId: s.sectionId, part: s.part, state: s.state })),
        state: first.state,
        version: sheet?.version ?? 0,
        updatedBy: sheet?.updatedBy ?? null,
        updatedAt: sheet?.updatedAt ?? null,
        changeRequestRequired: first.state === 'checked',
      },
    });
  }
}

function teachersOf(section: CourseSection, date: string): Array<{ staffId: string; name?: string }> {
  return [...new Set(staffOnDate(section, date).map((m) => m.staffId))]
    .filter((id) => ['primary', 'co'].includes(teachingRoleOnDate(section, id, date) ?? ''))
    .map((staffId) => ({ staffId, ...(staffId === section.primaryTeacherId && section.primaryTeacherName && { name: section.primaryTeacherName }) }));
}

function disabled(): NotFoundException {
  return new NotFoundException({ code: 'SCORE_SHEETS_DISABLED', message: 'Score sheets are not turned on for this school', meta: { flag: 'acadScoreSheets' } });
}

function conditionFailed(error: unknown): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | null;
  return e?.name === 'ConditionalCheckFailedException' || !!e?.CancellationReasons?.some((r) => r?.Code === 'ConditionalCheckFailed');
}

const snapshot = (m: ScoreMarkSnapshot): ScoreMarkSnapshot => ({
  ...(m.notTaking ? { notTaking: true } : { rawScore: m.rawScore ?? 0 }),
  ...(!m.notTaking && m.componentScores && { componentScores: m.componentScores }),
});

const newest = (rows: ExamScore[]): ExamScore | undefined =>
  [...rows].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || (b.version ?? 0) - (a.version ?? 0))[0];

@Injectable()
export class ScoreSheetsService {
  private readonly logger = new Logger(ScoreSheetsService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
  ) {}

  // ==========================================================================
  // For ExamScoresService
  // ==========================================================================

  /** The exam's sheets and the classrooms of the given papers, for gating mark writes. */
  async gate(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, exam: Exam, examCourses: ExamCourse[]): Promise<ScoreSheetGate> {
    const [sheets, sectionsByCourse] = await Promise.all([
      this.sheetRows(client, context, exam.examId),
      this.paperSections(client, context, schoolId, exam.academicYearId, new Set(examCourses.map((ec) => ec.courseId))),
    ]);
    return new ScoreSheetGate(sheets, sectionsByCourse);
  }

  /** The history row of a score as it stands after a write. */
  historyItem(
    context: RequestContext,
    row: Pick<ExamScore, 'examId' | 'schoolId' | 'examScoreId' | 'version' | 'rawScore' | 'componentScores' | 'notTaking' | 'isActive' | 'source'>,
    action: ExamScoreHistoryEntity['action'],
    now: string,
    changeRequestId?: string,
  ): TransactItem {
    const item: ExamScoreHistoryEntity = {
      tenantId: context.tenantId,
      entityKey: ScoreSheetKeys.history(row.examId, row.examScoreId, row.version),
      entityType: 'EXAM_SCORE_HISTORY',
      examId: row.examId,
      schoolId: row.schoolId,
      examScoreId: row.examScoreId,
      scoreVersion: row.version,
      action,
      ...(row.notTaking ? { notTaking: true } : { rawScore: row.rawScore }),
      ...(!row.notTaking && row.componentScores && { componentScores: row.componentScores }),
      isActive: row.isActive !== false,
      ...(row.source && { source: row.source }),
      ...(changeRequestId && { changeRequestId }),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    return { Put: { TableName: this.ddb.getTableName(), Item: item as unknown as Record<string, unknown>, ConditionExpression: 'attribute_not_exists(entityKey)' } };
  }

  // ==========================================================================
  // Sheets
  // ==========================================================================

  async list(examId: string, schoolId: string, context: RequestContext, examCourseId?: string): Promise<ScoreSheetListResponseDto> {
    await this.assertOn(context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.loadExam(client, context, schoolId, examId);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const papers = (await this.papers(client, examId)).filter((ec) => ec.schoolId === schoolId && (!examCourseId || ec.examCourseId === examCourseId));
    const [sheets, sectionsByCourse, scores, changes] = await Promise.all([
      this.sheetRows(client, context, examId),
      this.paperSections(client, context, schoolId, exam.academicYearId, new Set(papers.map((p) => p.courseId))),
      this.liveScores(client, context, schoolId, examId),
      this.changeRows(client, context, examId),
    ]);
    const unassigned = scope.type === 'school'
      ? await this.unassignedStudents(client, context, schoolId, exam, papers, sectionsByCourse)
      : new Map<string, Set<string>>();
    await this.keepExamGrades(client, context, schoolId, exam, sectionsByCourse, sheets);

    const items: ScoreSheetResponseDto[] = [];
    for (const ec of papers) {
      const sections: PaperSection[] = [...(sectionsByCourse.get(ec.courseId) ?? [])];
      const loose = unassigned.get(ec.examCourseId);
      if (loose && loose.size > 0) sections.push({ sectionId: SCORE_SHEET_UNASSIGNED_SECTION, studentIds: loose });
      for (const section of sections) {
        const teaches = this.teaches(scope, ec.courseId, section.sectionId);
        if (scope.type !== 'school' && !teaches) continue;
        for (const part of partsOf(ec)) {
          items.push(this.sheetDto(exam, ec, section, part, sheets.get(sheetId(ec.examCourseId, section.sectionId, part)), scores, changes, scope, teaches, context.userId));
        }
      }
    }
    return { examId, examStatus: exam.status, items: await this.named(items, sectionsByCourse, schoolId, context) };
  }

  /** Adds the names people read: the classroom's teachers, who submitted and who checked. An unreadable name is left out. */
  private async named(items: ScoreSheetResponseDto[], sectionsByCourse: Map<string, PaperSection[]>, schoolId: string, context: RequestContext): Promise<ScoreSheetResponseDto[]> {
    const teachers = new Map([...sectionsByCourse.values()].flat().map((s) => [s.sectionId, s.teachers ?? []]));
    const unnamed = [...new Set(items.flatMap((i) => teachers.get(i.sectionId) ?? []).filter((t) => !t.name).map((t) => t.staffId))];
    const [staffNames, userNames] = await Promise.all([
      unnamed.length > 0 ? this.identityClient.staffNamesAtSchool(schoolId, unnamed, context) : new Map<string, string>(),
      this.userNames(items.flatMap((i) => [i.submittedBy, i.checkedBy]), context),
    ]);
    return items.map((item) => {
      const known = (teachers.get(item.sectionId) ?? []).flatMap((t) => {
        const name = t.name ?? staffNames.get(t.staffId);
        return name ? [{ staffId: t.staffId, name }] : [];
      });
      const submittedByName = userNames.get(item.submittedBy ?? '');
      const checkedByName = userNames.get(item.checkedBy ?? '');
      return { ...item, ...(known.length > 0 && { teachers: known }), ...(submittedByName && { submittedByName }), ...(checkedByName && { checkedByName }) };
    });
  }

  private async userNames(userIds: Array<string | undefined>, context: RequestContext): Promise<Map<string, string>> {
    const ids = [...new Set(userIds.filter((id): id is string => !!id))];
    const names = await Promise.all(ids.map((id) => this.identityClient.getUserDisplayName(id, context)));
    return new Map(ids.flatMap((id, i) => (names[i] ? [[id, names[i]!] as const] : [])));
  }

  async transition(
    examId: string,
    schoolId: string,
    action: ScoreSheetAction,
    dto: ScoreSheetTransitionDto,
    context: RequestContext,
  ): Promise<ScoreSheetResponseDto> {
    await this.assertOn(context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.loadExam(client, context, schoolId, examId);
    const ec = await this.loadPaper(client, context, schoolId, examId, dto.examCourseId);
    if (!partsOf(ec).includes(dto.part)) {
      throw new BadRequestException({ code: 'SCORE_SHEET_UNKNOWN_PART', message: `The paper has no part '${dto.part}'`, meta: { parts: partsOf(ec) } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const section = await this.loadSection(client, context, schoolId, exam, ec, dto.sectionId);
    const teaches = this.teaches(scope, ec.courseId, dto.sectionId);
    if (!roleMay(action, scope.role ?? context.role, teaches)) throw this.notAllowed(action);

    const key = ScoreSheetKeys.sheet(examId, ec.examCourseId, dto.sectionId, dto.part);
    const existing = await this.ddb.getItem<ScoreSheetEntity>(client, context.tenantId, key, true);
    const currentVersion = existing?.version ?? 0;
    if (currentVersion !== dto.expectedVersion) throw this.sheetConflict(existing, dto.expectedVersion);
    const from: ScoreSheetState = existing?.state ?? 'entering';
    const to = SCORE_SHEET_TRANSITIONS[from][action];
    if (!to) {
      throw new ConflictException({
        code: 'SCORE_SHEET_INVALID_TRANSITION',
        message: `A ${from} sheet cannot be sent to ${action}`,
        meta: { state: from, action, allowed: Object.keys(SCORE_SHEET_TRANSITIONS[from]) },
      });
    }
    if (isSelfCheck(action, existing?.submittedBy, context.userId)) {
      throw new ForbiddenException({
        errorCode: 'SCORE_SHEET_SELF_CHECK',
        code: 'SCORE_SHEET_SELF_CHECK',
        message: 'Someone other than the person who submitted this sheet checks or returns it',
        meta: { action, submittedBy: existing?.submittedBy ?? null },
      });
    }
    if (action === 'return' && !dto.note) {
      throw new BadRequestException({ code: 'SCORE_SHEET_NOTE_REQUIRED', message: 'Say why the sheet goes back for entering' });
    }

    const scores = await this.liveScores(client, context, schoolId, examId, ec.examCourseId);
    const progress = this.progress(section, dto.part, scores, ec.examCourseId);
    if (action === 'submit' && progress.missing > 0 && !dto.acknowledgeMissing) {
      throw new ConflictException({
        code: 'SCORE_SHEET_MARKS_MISSING',
        message: `${progress.missing} mark(s) are not entered; enter them, mark the student not taking, or acknowledge to submit with them missing (missing marks read as absent, not zero)`,
        meta: { missing: progress.missing, students: progress.students },
      });
    }
    const changes = await this.changeRows(client, context, examId);
    if (action === 'lock') {
      const pending = changes.filter((c) => c.status === 'pending' && c.examCourseId === ec.examCourseId && c.sectionIds.includes(dto.sectionId) && c.parts.includes(dto.part));
      if (pending.length > 0) {
        throw new ConflictException({ code: 'SCORE_SHEET_CHANGE_REQUESTS_PENDING', message: 'Decide the pending change requests before locking', meta: { requestIds: pending.map((c) => c.requestId) } });
      }
    }

    const now = new Date().toISOString();
    const entry = {
      action, from, to, by: context.userId, at: now,
      ...(dto.note && { note: dto.note }),
      ...(action === 'submit' && progress.missing > 0 && { missing: progress.missing }),
    };
    const next: ScoreSheetEntity = {
      ...(existing ?? {
        tenantId: context.tenantId,
        entityKey: key,
        entityType: 'EXAM_SCORE_SHEET',
        examId,
        schoolId,
        examCourseId: ec.examCourseId,
        sectionId: dto.sectionId,
        part: dto.part,
        history: [],
        createdAt: now,
        createdBy: context.userId,
      }),
      state: to,
      history: [...(existing?.history ?? []), entry].slice(-SCORE_SHEET_HISTORY_MAX),
      updatedAt: now,
      updatedBy: context.userId,
      version: currentVersion + 1,
    } as ScoreSheetEntity;
    if (action === 'submit') Object.assign(next, { submittedBy: context.userId, submittedAt: now });
    if (action === 'check') Object.assign(next, { checkedBy: context.userId, checkedAt: now });
    if (action === 'lock') Object.assign(next, { lockedBy: context.userId, lockedAt: now });
    if (action === 'return') Object.assign(next, { returnedBy: context.userId, returnedAt: now, returnNote: dto.note });

    const put: TransactItem = {
      Put: {
        TableName: this.ddb.getTableName(),
        Item: next as unknown as Record<string, unknown>,
        ...(existing
          ? { ConditionExpression: '#version = :was', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':was': existing.version } }
          : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
      },
    };
    try {
      await this.audit.commit(client, context, [put], [{
        schoolId,
        action: `SCORE_SHEET_${action.toUpperCase()}`,
        target: { type: 'score-sheet', id: `${examId}#${sheetId(ec.examCourseId, dto.sectionId, dto.part)}` },
        before: { state: from },
        after: { state: to },
        ...(dto.note && { reason: dto.note }),
      }]);
    } catch (error) {
      if (!conditionFailed(error)) throw error;
      throw this.sheetConflict(await this.ddb.getItem<ScoreSheetEntity>(client, context.tenantId, key, true), dto.expectedVersion);
    }
    this.logger.log(`score sheet ${action}: examId=${examId} examCourseId=${ec.examCourseId} part=${dto.part} ${from}->${to}`);
    return this.sheetDto(exam, ec, section, dto.part, next, scores, changes, scope, teaches, context.userId);
  }

  // ==========================================================================
  // Change requests
  // ==========================================================================

  async createChangeRequest(examId: string, schoolId: string, dto: CreateScoreChangeRequestDto, context: RequestContext): Promise<ScoreChangeRequestResponseDto> {
    await this.assertOn(context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.writableExam(client, context, schoolId, examId);
    const ec = await this.loadPaper(client, context, schoolId, examId, dto.examCourseId);
    const proposed = snapshot(dto);
    assertMarks(proposed, ec);

    const current = newest((await this.pairRows(client, context, schoolId, examId, ec.examCourseId, dto.enrollmentId)).filter((r) => r.isActive !== false));
    if ((current?.version) !== dto.expectedVersion) throw scoreVersionConflict(current, dto.expectedVersion);
    const studentId = current?.studentId ?? (await this.enrollment(client, context, schoolId, exam, dto.enrollmentId)).studentId;

    const gate = await this.gate(client, context, schoolId, exam, [ec]);
    const sectionIds = gate.sectionsOf(ec.courseId, studentId);
    const parts = changedParts(ec, current ? markOf(current) : undefined, { ...proposed, isActive: true });
    if (parts.length === 0) {
      throw new BadRequestException({ code: 'SCORE_CHANGE_NOTHING', message: 'The proposed mark is the mark already recorded' });
    }
    this.assertChecked(gate, ec.examCourseId, sectionIds, parts);

    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const teaches = sectionIds.every((s) => this.teaches(scope, ec.courseId, s));
    if (!roleMay('request_change', scope.role ?? context.role, teaches)) throw this.notAllowed('request_change');

    const pending = (await this.changeRows(client, context, examId))
      .find((c) => c.status === 'pending' && c.examCourseId === ec.examCourseId && c.enrollmentId === dto.enrollmentId);
    if (pending) {
      throw new ConflictException({ code: 'SCORE_CHANGE_REQUEST_PENDING', message: 'A change request for this mark is already waiting', meta: { requestId: pending.requestId } });
    }

    const now = new Date().toISOString();
    const requestId = randomUUID();
    const row: ScoreChangeRequestEntity = {
      tenantId: context.tenantId,
      entityKey: ScoreSheetKeys.change(examId, requestId),
      entityType: 'EXAM_SCORE_CHANGE',
      requestId,
      examId,
      schoolId,
      examCourseId: ec.examCourseId,
      enrollmentId: dto.enrollmentId,
      studentId,
      sectionIds,
      parts,
      ...(current && {
        examScoreId: current.examScoreId,
        current: { ...snapshot(markOf(current)), version: current.version },
      }),
      proposed,
      reason: dto.reason,
      status: 'pending',
      requestedBy: context.userId,
      requestedAt: now,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    await this.audit.commit(client, context, [{
      Put: { TableName: this.ddb.getTableName(), Item: row as unknown as Record<string, unknown>, ConditionExpression: 'attribute_not_exists(entityKey)' },
    }], [{
      schoolId, action: 'SCORE_CHANGE_REQUESTED', target: { type: 'score-change-request', id: requestId },
      before: current ? { ...snapshot(markOf(current)) } : { rawScore: null }, after: { ...proposed }, reason: dto.reason,
    }]);
    return changeDto(row);
  }

  async listChangeRequests(
    examId: string,
    schoolId: string,
    context: RequestContext,
    filters: { status?: ScoreChangeRequestStatus; examCourseId?: string } = {},
  ): Promise<ScoreChangeRequestListResponseDto> {
    await this.assertOn(context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.loadExam(client, context, schoolId, examId);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    let rows = (await this.changeRows(client, context, examId)).filter((c) => c.schoolId === schoolId);
    if (filters.status) rows = rows.filter((c) => c.status === filters.status);
    if (filters.examCourseId) rows = rows.filter((c) => c.examCourseId === filters.examCourseId);
    if (scope.type !== 'school') {
      const courseOf = new Map((await this.papers(client, exam.examId)).map((ec) => [ec.examCourseId, ec.courseId]));
      rows = rows.filter((c) => c.sectionIds.some((s) => this.teaches(scope, courseOf.get(c.examCourseId) ?? '', s)));
    }
    rows.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    const names = await this.userNames(rows.map((r) => r.requestedBy), context);
    return { items: rows.map((r) => ({ ...changeDto(r), ...(names.has(r.requestedBy) && { requestedByName: names.get(r.requestedBy) }) })) };
  }

  async decideChangeRequest(
    examId: string,
    schoolId: string,
    requestId: string,
    decision: 'approve' | 'reject',
    dto: DecideScoreChangeRequestDto,
    context: RequestContext,
  ): Promise<ScoreChangeRequestResponseDto> {
    await this.assertOn(context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const request = await this.ddb.getItem<ScoreChangeRequestEntity>(client, context.tenantId, ScoreSheetKeys.change(examId, requestId), true);
    if (!request || request.entityType !== 'EXAM_SCORE_CHANGE' || request.schoolId !== schoolId) {
      throw new NotFoundException({ code: 'SCORE_CHANGE_REQUEST_NOT_FOUND', message: 'No such change request in this exam', meta: { requestId } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!roleMay('decide_change', scope.role ?? context.role, false)) throw this.notAllowed('decide_change');
    const own = request.requestedBy === context.userId;
    if (own && context.role !== 'TenantAdmin') {
      throw new ForbiddenException({ errorCode: 'SCORE_CHANGE_SELF_DECISION', code: 'SCORE_CHANGE_SELF_DECISION', message: 'Someone other than the person who asked decides a change request' });
    }
    if (request.status !== 'pending') {
      throw new ConflictException({ code: 'SCORE_CHANGE_REQUEST_DECIDED', message: `This change request is already ${request.status}`, meta: { status: request.status, decidedBy: request.decidedBy ?? null, decidedAt: request.decidedAt ?? null } });
    }
    if (request.version !== dto.expectedVersion) throw this.requestConflict(request);
    if (decision === 'reject' && !dto.note) {
      throw new BadRequestException({ code: 'SCORE_CHANGE_NOTE_REQUIRED', message: 'Say why the change is rejected' });
    }

    const now = new Date().toISOString();
    const status: ScoreChangeRequestStatus = decision === 'approve' ? 'approved' : 'rejected';
    const decided: ScoreChangeRequestEntity = {
      ...request,
      status,
      decidedBy: context.userId,
      decidedAt: now,
      ...(own && { noSecondPerson: true as const }),
      ...(dto.note && { decisionNote: dto.note }),
      updatedAt: now,
      updatedBy: context.userId,
      version: request.version + 1,
    };
    const items: TransactItem[] = [{
      Put: {
        TableName: this.ddb.getTableName(),
        Item: decided as unknown as Record<string, unknown>,
        ConditionExpression: '#version = :was AND #status = :pending',
        ExpressionAttributeNames: { '#version': 'version', '#status': 'status' },
        ExpressionAttributeValues: { ':was': request.version, ':pending': 'pending' },
      },
    }];

    if (decision === 'approve') {
      const exam = await this.writableExam(client, context, schoolId, examId);
      const ec = await this.loadPaper(client, context, schoolId, examId, request.examCourseId);
      assertMarks(request.proposed, ec);
      const gate = await this.gate(client, context, schoolId, exam, [ec]);
      this.assertChecked(gate, ec.examCourseId, request.sectionIds, request.parts);
      for (const sectionId of request.sectionIds) {
        for (const part of request.parts) {
          const sheet = gate.sheet(ec.examCourseId, sectionId, part)!;
          items.push({
            ConditionCheck: {
              TableName: this.ddb.getTableName(),
              Key: { tenantId: context.tenantId, entityKey: sheet.entityKey },
              ConditionExpression: '#version = :v AND #state = :checked',
              ExpressionAttributeNames: { '#version': 'version', '#state': 'state' },
              ExpressionAttributeValues: { ':v': sheet.version, ':checked': 'checked' },
            },
          });
        }
      }
      const rows = await this.pairRows(client, context, schoolId, examId, request.examCourseId, request.enrollmentId);
      const current = newest(rows.filter((r) => r.isActive !== false));
      if (current?.version !== request.current?.version) throw scoreVersionConflict(current, request.current?.version);
      items.push(...this.scoreWrite(context, exam, ec, request, current, rows, now));
    }

    try {
      await this.audit.commit(client, context, items, [{
        schoolId,
        action: decision === 'approve' ? 'SCORE_CHANGE_APPROVED' : 'SCORE_CHANGE_REJECTED',
        target: { type: 'score-change-request', id: requestId },
        before: { status: 'pending' },
        after: { status, ...(decision === 'approve' && { ...request.proposed }), ...(own && { noSecondPerson: true }) },
        ...(dto.note && { reason: dto.note }),
      }]);
    } catch (error) {
      if (!conditionFailed(error)) throw error;
      throw new ConflictException({ code: 'SCORE_CHANGE_CONFLICT', message: 'The request, its sheet or the mark changed while deciding; reload and try again' });
    }
    this.logger.log(`score change ${status}: examId=${examId} requestId=${requestId}`);
    return changeDto(decided);
  }

  // ==========================================================================
  // History
  // ==========================================================================

  async history(examId: string, schoolId: string, examScoreId: string, context: RequestContext): Promise<ExamScoreHistoryResponseDto> {
    await this.assertOn(context);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const score = await this.ddb.getItem<ExamScore>(client, context.tenantId, EntityKeyBuilder.examScore(examId, examScoreId), true);
    if (!score || score.schoolId !== schoolId) throw new NotFoundException({ code: 'EXAM_SCORE_NOT_FOUND', message: `ExamScore ${examScoreId} not found` });
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      const ec = await this.ddb.getItem<ExamCourse>(client, context.tenantId, EntityKeyBuilder.examCourse(examId, score.examCourseId));
      const reach = (scope.sections ?? []).some((s) => s.courseId === ec?.courseId && s.studentIds.includes(score.studentId));
      if (!reach) throw new ForbiddenException({ errorCode: 'EXAM_SCORE_OUT_OF_SCOPE', message: 'Scores can be entered and read only for students in your own sections of this course' });
    }
    const rows = await queryEveryPage<ExamScoreHistoryEntity>(async (startKey, limit) => {
      const page = await this.ddb.query<ExamScoreHistoryEntity>(client, context.tenantId, ScoreSheetKeys.historyPrefix(examId, examScoreId), undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const items: ExamScoreHistoryEntryDto[] = rows
      .filter((r) => r.entityType === 'EXAM_SCORE_HISTORY')
      .sort((a, b) => a.scoreVersion - b.scoreVersion)
      .map((r) => ({
        version: r.scoreVersion,
        action: r.action,
        ...(r.notTaking ? { notTaking: true } : { rawScore: r.rawScore }),
        ...(r.componentScores && { componentScores: r.componentScores }),
        isActive: r.isActive,
        ...(r.source && { source: r.source }),
        changedBy: r.createdBy,
        changedAt: r.createdAt,
        ...(r.changeRequestId && { changeRequestId: r.changeRequestId }),
      }));
    if (!items.some((i) => i.version === score.version)) {
      // Written before history was kept: the row as it stands.
      items.push({
        version: score.version,
        action: 'before_history',
        ...(score.notTaking ? { notTaking: true } : { rawScore: score.rawScore }),
        ...(score.componentScores && { componentScores: score.componentScores }),
        isActive: score.isActive !== false,
        ...(score.source && { source: score.source }),
        changedBy: score.updatedBy,
        changedAt: score.updatedAt,
      });
    }
    return { examScoreId, items };
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await scoreSheetsOn(context.tenantId))) throw disabled();
  }

  private async loadExam(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, examId: string): Promise<Exam> {
    const exam = await this.ddb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || isExamTombstoned(exam)) {
      throw new NotFoundException({ errorCode: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found in school ${schoolId}` });
    }
    if (exam.status === 'draft') {
      throw new ConflictException({ code: 'EXAM_NOT_SCHEDULED', message: 'A draft exam has no score sheets yet', meta: { currentStatus: exam.status } });
    }
    return exam;
  }

  /** The exam, accepting mark writes (an approved change writes a mark). */
  private async writableExam(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, examId: string): Promise<Exam> {
    const exam = await this.loadExam(client, context, schoolId, examId);
    if (!acceptsScoreWrites(exam.status)) {
      throw new ConflictException({ errorCode: 'EXAM_LOCKED', code: 'EXAM_LOCKED', message: `Cannot change marks while exam.status=${exam.status}`, currentStatus: exam.status });
    }
    return exam;
  }

  private async loadPaper(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, examId: string, examCourseId: string): Promise<ExamCourse> {
    const ec = await this.ddb.getItem<ExamCourse & { isActive?: boolean }>(client, context.tenantId, EntityKeyBuilder.examCourse(examId, examCourseId));
    if (!ec || ec.schoolId !== schoolId || ec.isActive === false) {
      throw new NotFoundException({ errorCode: 'EXAM_COURSE_NOT_FOUND', message: `ExamCourse ${examCourseId} not found in exam ${examId}` });
    }
    return ec;
  }

  private async loadSection(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    exam: Exam,
    ec: ExamCourse,
    sectionId: string,
  ): Promise<PaperSection> {
    if (isUnassigned(sectionId)) {
      const loose = await this.unassignedStudents(client, context, schoolId, exam, [ec], await this.paperSections(client, context, schoolId, exam.academicYearId, new Set([ec.courseId])));
      return { sectionId, studentIds: loose.get(ec.examCourseId) ?? new Set() };
    }
    const sectionsByCourse = await this.paperSections(client, context, schoolId, exam.academicYearId, new Set([ec.courseId]));
    await this.keepExamGrades(client, context, schoolId, exam, sectionsByCourse, await this.sheetRows(client, context, exam.examId));
    const sections = sectionsByCourse.get(ec.courseId) ?? [];
    const section = sections.find((s) => s.sectionId === sectionId);
    if (!section) {
      throw new NotFoundException({ code: 'SCORE_SHEET_SECTION_NOT_FOUND', message: "The classroom is not one of this paper's course classrooms this year", meta: { sectionId } });
    }
    return section;
  }

  private teaches(scope: DataScope, courseId: string, sectionId: string): boolean {
    if (scope.type !== 'section' || isUnassigned(sectionId)) return false;
    return (scope.sections ?? []).some((s) => s.sectionId === sectionId && s.courseId === courseId);
  }

  private notAllowed(permission: SheetPermission): ForbiddenException {
    return new ForbiddenException({
      code: 'SCORE_SHEET_ROLE_NOT_ALLOWED',
      message: permission === 'lock'
        ? 'Only the principal or the admin locks a sheet'
        : permission === 'check' || permission === 'return' || permission === 'decide_change'
          ? 'Only the vice principal, the principal or the admin checks marks'
          : 'Only a teacher of this classroom for this subject, or a school leader, does this',
      meta: { action: permission },
    });
  }

  private sheetConflict(current: ScoreSheetEntity | null | undefined, expectedVersion: number): ConflictException {
    return new ConflictException({
      code: 'SCORE_SHEET_VERSION_CONFLICT',
      message: 'This sheet was changed by someone else after you read it; reload it',
      meta: {
        expectedVersion,
        currentVersion: current?.version ?? 0,
        state: current?.state ?? 'entering',
        updatedBy: current?.updatedBy ?? null,
        updatedAt: current?.updatedAt ?? null,
      },
    });
  }

  private requestConflict(current: ScoreChangeRequestEntity): ConflictException {
    return new ConflictException({
      code: 'SCORE_CHANGE_REQUEST_VERSION_CONFLICT',
      message: 'This change request changed after you read it; reload it',
      meta: { currentVersion: current.version, status: current.status, updatedBy: current.updatedBy, updatedAt: current.updatedAt },
    });
  }

  private assertChecked(gate: ScoreSheetGate, examCourseId: string, sectionIds: string[], parts: string[]): void {
    const sheets = sectionIds.flatMap((sectionId) => parts.map((part) => ({ sectionId, part, state: gate.state(examCourseId, sectionId, part) })));
    if (sheets.every((s) => s.state === 'checked')) return;
    const states = new Set(sheets.map((s) => s.state));
    throw new ConflictException({
      code: 'SCORE_CHANGE_SHEET_NOT_CHECKED',
      message: states.has('locked')
        ? 'The sheet is locked; its marks cannot change'
        : states.has('submitted')
          ? 'The sheet is being checked; ask the checker to return it instead'
          : 'The sheet is still open for entering; change the mark directly',
      meta: { sheets },
    });
  }

  /** The score write of an approved change: an update of the live (or deleted) row, or a new row. */
  private scoreWrite(
    context: RequestContext,
    exam: Exam,
    ec: ExamCourse,
    request: ScoreChangeRequestEntity,
    current: ExamScore | undefined,
    rows: ExamScore[],
    now: string,
  ): TransactItem[] {
    const table = this.ddb.getTableName();
    const p = request.proposed;
    const source: ExamScoreSource = 'change_request';
    const holder = current ?? rows.find((r) => r.examScoreId === examScoreIdFor(exam.examId, ec.examCourseId, request.enrollmentId)) ?? newest(rows);
    if (holder) {
      const set = ['rawScore = :raw', 'updatedAt = :now', 'updatedBy = :by', '#version = #version + :one', '#source = :source', 'isActive = :live'];
      const remove: string[] = [];
      const values: Record<string, unknown> = { ':raw': p.notTaking ? 0 : p.rawScore ?? 0, ':now': now, ':by': context.userId, ':one': 1, ':was': holder.version, ':source': source, ':live': true };
      if (!p.notTaking && p.componentScores) { set.push('componentScores = :cs'); values[':cs'] = p.componentScores; } else remove.push('componentScores');
      if (p.notTaking) { set.push('notTaking = :nt'); values[':nt'] = true; } else remove.push('notTaking');
      if (holder.isActive === false) remove.push('deletedAt', 'deletedBy');
      const after = { ...holder, rawScore: values[':raw'] as number, componentScores: p.notTaking ? undefined : p.componentScores, notTaking: p.notTaking === true, isActive: true, version: holder.version + 1, source };
      return [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: holder.entityKey },
            UpdateExpression: `SET ${set.join(', ')}${remove.length ? ` REMOVE ${remove.join(', ')}` : ''}`,
            ConditionExpression: '#version = :was',
            ExpressionAttributeNames: { '#version': 'version', '#source': 'source' },
            ExpressionAttributeValues: values,
          },
        },
        this.historyItem(context, after, 'change_approved', now, request.requestId),
      ];
    }
    const entity = createExamScoreEntity(context.tenantId, examScoreIdFor(exam.examId, ec.examCourseId, request.enrollmentId), exam.examId, ec.examCourseId, request.enrollmentId, request.schoolId, {
      studentId: request.studentId,
      academicYearId: exam.academicYearId,
      termId: exam.termId,
      rawScore: p.notTaking ? 0 : p.rawScore ?? 0,
      ...(!p.notTaking && p.componentScores && { componentScores: p.componentScores }),
      ...(p.notTaking && { notTaking: true }),
      status: 'entered',
      enteredBy: context.userId,
      enteredAt: now,
      source,
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });
    return [
      { Put: { TableName: table, Item: { ...entity } as Record<string, unknown>, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      this.historyItem(context, entity, 'change_approved', now, request.requestId),
    ];
  }

  private progress(section: PaperSection, part: string, scores: Map<string, ExamScore>, examCourseId: string): ScoreSheetResponseDto['progress'] {
    let entered = 0;
    let notTaking = 0;
    for (const studentId of section.studentIds) {
      const state = enteredFor(scores.get(`${examCourseId}#${studentId}`), part);
      if (state === 'entered') entered++;
      else if (state === 'notTaking') notTaking++;
    }
    const students = section.studentIds.size;
    return { students, entered, notTaking, missing: students - entered - notTaking };
  }

  private sheetDto(
    exam: Exam,
    ec: ExamCourse,
    section: PaperSection,
    part: string,
    row: ScoreSheetEntity | undefined,
    scores: Map<string, ExamScore>,
    changes: ScoreChangeRequestEntity[],
    scope: DataScope,
    teaches: boolean,
    userId: string,
  ): ScoreSheetResponseDto {
    const state = row?.state ?? 'entering';
    const role = scope.role;
    const allowed: ScoreSheetResponseDto['allowed'] = [];
    const writable = acceptsScoreWrites(exam.status);
    if (state === 'entering' && writable && roleMay('edit', role, teaches)) allowed.push('edit');
    for (const [action] of Object.entries(SCORE_SHEET_TRANSITIONS[state]) as Array<[ScoreSheetAction, ScoreSheetState]>) {
      if (roleMay(action, role, teaches) && !isSelfCheck(action, row?.submittedBy, userId)) allowed.push(action);
    }
    if (state === 'checked' && writable && roleMay('request_change', role, teaches)) allowed.push('request_change');
    return {
      examId: exam.examId,
      examCourseId: ec.examCourseId,
      courseId: ec.courseId,
      ...(ec.courseName && { courseName: ec.courseName }),
      sectionId: section.sectionId,
      ...(section.sectionName && { sectionName: section.sectionName }),
      part,
      ...(partLabel(ec, part) && { partLabel: partLabel(ec, part) }),
      state,
      version: row?.version ?? 0,
      ...(row?.submittedBy && { submittedBy: row.submittedBy, submittedAt: row.submittedAt }),
      ...(row?.checkedBy && { checkedBy: row.checkedBy, checkedAt: row.checkedAt }),
      ...(row?.lockedBy && { lockedBy: row.lockedBy, lockedAt: row.lockedAt }),
      ...(row?.returnedBy && { returnedBy: row.returnedBy, returnedAt: row.returnedAt, ...(row.returnNote && { returnNote: row.returnNote }) }),
      ...(row && { updatedBy: row.updatedBy, updatedAt: row.updatedAt }),
      progress: this.progress(section, part, scores, ec.examCourseId),
      pendingChangeRequests: changes.filter((c) => c.status === 'pending' && c.examCourseId === ec.examCourseId && c.sectionIds.includes(section.sectionId) && c.parts.includes(part)).length,
      allowed,
      history: row?.history ?? [],
    };
  }

  private async sheetRows(client: DynamoDBDocumentClient, context: RequestContext, examId: string): Promise<Map<string, ScoreSheetEntity>> {
    const rows = await this.prefix<ScoreSheetEntity>(client, context, ScoreSheetKeys.sheetPrefix(examId));
    return new Map(rows.filter((r) => r.entityType === 'EXAM_SCORE_SHEET').map((r) => [sheetId(r.examCourseId, r.sectionId, r.part), r]));
  }

  private async changeRows(client: DynamoDBDocumentClient, context: RequestContext, examId: string): Promise<ScoreChangeRequestEntity[]> {
    return (await this.prefix<ScoreChangeRequestEntity>(client, context, ScoreSheetKeys.changePrefix(examId))).filter((r) => r.entityType === 'EXAM_SCORE_CHANGE');
  }

  private prefix<T>(client: DynamoDBDocumentClient, context: RequestContext, skPrefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.ddb.query<T>(client, context.tenantId, skPrefix, undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private gsi<T>(client: DynamoDBDocumentClient, index: string, pk: string, skPrefix: string, filter?: string, values?: Record<string, unknown>, op: 'begins_with' | 'eq' = 'begins_with'): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.ddb.queryGSI<T>(client, index, pk, skPrefix, op, filter, values, undefined, limit, true, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private async papers(client: DynamoDBDocumentClient, examId: string): Promise<ExamCourse[]> {
    return (await this.gsi<ExamCourse & { isActive?: boolean }>(client, 'GSI2', `exam#${examId}`, 'course#')).filter((ec) => ec.isActive !== false);
  }

  /** The live scores of the exam (or one paper) by `{examCourseId}#{studentId}`. */
  private async liveScores(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, examId: string, examCourseId?: string): Promise<Map<string, ExamScore>> {
    const rows = await this.gsi<ExamScore>(client, 'GSI1', `tenant#${context.tenantId}#school#${schoolId}`, `exam-score#${examId}#${examCourseId ? `${examCourseId}#` : ''}`);
    const out = new Map<string, ExamScore>();
    for (const row of rows) {
      if (row.isActive === false) continue;
      const key = `${row.examCourseId}#${row.studentId}`;
      const held = out.get(key);
      out.set(key, held ? newest([held, row])! : row);
    }
    return out;
  }

  private pairRows(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, examId: string, examCourseId: string, enrollmentId: string): Promise<ExamScore[]> {
    return this.gsi<ExamScore>(client, 'GSI1', `tenant#${context.tenantId}#school#${schoolId}`, `exam-score#${examId}#${examCourseId}#${enrollmentId}`, undefined, undefined, 'eq');
  }

  private async enrollment(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, exam: Exam, enrollmentId: string): Promise<Enrollment> {
    const rows = await this.gsi<Enrollment>(client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${exam.academicYearId}#`);
    const found = rows.find((e) => e.enrollmentId === enrollmentId);
    if (!found) {
      throw new NotFoundException({ code: 'EXAM_SCORE_ENROLLMENT_NOT_FOUND', message: "The enrollment is not in this exam's school and academic year", meta: { enrollmentId } });
    }
    return found;
  }

  /** The active classrooms of each course this academic year, with their active students. */
  private async paperSections(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
    courseIds: Set<string>,
  ): Promise<Map<string, PaperSection[]>> {
    const out = new Map<string, PaperSection[]>();
    if (courseIds.size === 0) return out;
    // A classroom's GSI1 sort key starts with its course (SECTION#{courseId}#{sectionNumber}).
    const sections = (await Promise.all([...courseIds].map((courseId) => this.gsi<CourseSection>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SECTION#${courseId}#`, 'isActive = :isActive', { ':isActive': true },
    )))).flat()
      .filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && !!s.courseId && courseIds.has(s.courseId) && s.academicYearId === academicYearId);
    const rosters = await Promise.all(sections.map((s) => this.gsi<SectionEnrollment>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${s.sectionId}#`, 'isActive = :isActive', { ':isActive': true },
    )));
    const today = await schoolDay(this.identityClient, context);
    sections.forEach((s, i) => {
      const list = out.get(s.courseId!) ?? [];
      list.push({
        sectionId: s.sectionId,
        sectionName: s.sectionName ?? s.sectionNumber,
        studentIds: new Set(rosters[i].map((e) => e.studentId).filter((id): id is string => !!id)),
        teachers: teachersOf(s, today),
      });
      out.set(s.courseId!, list);
    });
    return out;
  }

  /**
   * A course can span more grades than the exam. Takes the students of other
   * grades off each classroom, and drops a classroom left with none, unless it
   * already has a sheet.
   */
  private async keepExamGrades(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    exam: Exam,
    sectionsByCourse: Map<string, PaperSection[]>,
    sheets: Map<string, ScoreSheetEntity>,
  ): Promise<void> {
    const examGrades = new Set(exam.gradeLevels ?? []);
    if (examGrades.size === 0) return;
    const active = (await this.gsi<Enrollment>(client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${exam.academicYearId}#`))
      .filter((e) => ACTIVE_ENROLLMENT.has(e.status));
    const others = new Set(active.filter((e) => !examGrades.has(e.gradeLevel)).map((e) => e.studentId));
    for (const e of active) if (examGrades.has(e.gradeLevel)) others.delete(e.studentId);
    const withSheet = new Set([...sheets.values()].map((s) => s.sectionId));
    for (const [courseId, sections] of sectionsByCourse) {
      sectionsByCourse.set(courseId, sections.flatMap((section) => {
        const studentIds = new Set([...section.studentIds].filter((id) => !others.has(id)));
        const otherGradesOnly = studentIds.size === 0 && section.studentIds.size > 0;
        return otherGradesOnly && !withSheet.has(section.sectionId) ? [] : [{ ...section, studentIds }];
      }));
    }
  }

  /**
   * Per paper, the students it expects who are in none of its course's
   * classrooms: active enrollments of the exam's year in a grade both the exam
   * and the course cover (as the exam progress counts them).
   */
  private async unassignedStudents(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    exam: Exam,
    papers: ExamCourse[],
    sectionsByCourse: Map<string, PaperSection[]>,
  ): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (papers.length === 0) return out;
    const enrollments = (await this.gsi<Enrollment>(client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${exam.academicYearId}#`))
      .filter((e) => ACTIVE_ENROLLMENT.has(e.status));
    const examGrades = new Set(exam.gradeLevels ?? []);
    const courses = new Map<string, Course | null>();
    for (const ec of papers) {
      if (!courses.has(ec.courseId)) courses.set(ec.courseId, await this.ddb.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, ec.courseId)));
      const courseGrades = new Set(courses.get(ec.courseId)?.gradeLevels ?? []);
      const sectioned = new Set((sectionsByCourse.get(ec.courseId) ?? []).flatMap((s) => [...s.studentIds]));
      out.set(ec.examCourseId, new Set(enrollments
        .filter((e) => (examGrades.size === 0 || examGrades.has(e.gradeLevel)) && (courseGrades.size === 0 || courseGrades.has(e.gradeLevel)) && !sectioned.has(e.studentId))
        .map((e) => e.studentId)));
    }
    return out;
  }
}

/** The proposed marks against the paper: within its full marks, and its components when split. */
function assertMarks(m: ScoreMarkSnapshot, ec: ExamCourse): void {
  if (m.notTaking) return;
  const raw = m.rawScore ?? 0;
  if (raw > ec.maxMarks) {
    throw new BadRequestException({ errorCode: 'SCORE_EXCEEDS_MAX', message: `rawScore (${raw}) exceeds ExamCourse.maxMarks (${ec.maxMarks})` });
  }
  if (!m.componentScores) return;
  const components = new Map((ec.components ?? []).map((c) => [c.code, c]));
  if (components.size === 0) throw new BadRequestException({ errorCode: 'COMPONENT_SCORES_NOT_ALLOWED', message: 'componentScores supplied but ExamCourse has no components defined' });
  let sum = 0;
  for (const [code, mark] of Object.entries(m.componentScores)) {
    const c = components.get(code);
    if (!c) throw new BadRequestException({ errorCode: 'UNKNOWN_COMPONENT', message: `componentScores references unknown component '${code}'` });
    if (mark > c.fullMarks) throw new BadRequestException({ errorCode: 'COMPONENT_SCORE_EXCEEDS_MAX', message: `component '${code}' mark (${mark}) exceeds its fullMarks (${c.fullMarks})` });
    sum += mark;
  }
  if (sum !== raw) throw new BadRequestException({ errorCode: 'COMPONENT_SUM_MISMATCH', message: `componentScores sum (${sum}) must equal rawScore (${raw})` });
}

function changeDto(r: ScoreChangeRequestEntity): ScoreChangeRequestResponseDto {
  return {
    requestId: r.requestId,
    examId: r.examId,
    examCourseId: r.examCourseId,
    enrollmentId: r.enrollmentId,
    studentId: r.studentId,
    sectionIds: r.sectionIds,
    parts: r.parts,
    ...(r.examScoreId && { examScoreId: r.examScoreId }),
    ...(r.current && { current: r.current }),
    proposed: r.proposed,
    reason: r.reason,
    status: r.status,
    requestedBy: r.requestedBy,
    requestedAt: r.requestedAt,
    ...(r.decidedBy && { decidedBy: r.decidedBy, decidedAt: r.decidedAt }),
    ...(r.decisionNote && { decisionNote: r.decisionNote }),
    version: r.version,
  };
}
