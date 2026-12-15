import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type {
  AcademicRepairResultDto,
  RepairDuplicatesDto,
  RepairExamScoreDuplicatesDto,
  RepairExamScoreStudentsDto,
  RepairGradeMismatchDto,
  RepairSectionCountersDto,
  RepairTakenMarkersDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { examScoreStudentGsi2pk, type ExamScore } from '../common/entities/exam-score.entity';
import { newestExamScore } from '../exams/exam-scores.service';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { refreshAttendanceTaken, takenStateFor } from '../section-attendance/attendance-taken';
import type { SectionAttendanceTaken } from '../common/entities/section-attendance-taken.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { StudentsService } from '../students/students.service';
import { StudentMergeService } from '../students/student-merge.service';

type Item = AcademicRepairResultDto['items'][number];
type Kind = AcademicRepairResultDto['repair'];
const INTERNAL_TAGS = new Set(['internal-dev', 'internal-dev-rehearsal']);
const PLACEHOLDER_STUDENT = 'unknown';

const result = (repair: Kind, schoolId: string, dryRun: boolean, items: Item[], unresolved = 0): AcademicRepairResultDto => ({
  repair,
  schoolId,
  dryRun,
  items,
  unresolved,
  counts: {
    planned: items.filter((i) => i.status === 'planned').length,
    applied: items.filter((i) => i.status === 'applied').length,
    skipped: items.filter((i) => i.status === 'skipped').length,
  },
});

const refusal = (error: unknown): string => {
  if (error instanceof HttpException) {
    const body = error.getResponse() as { code?: string } | string;
    return (typeof body === 'object' && body.code) || error.name;
  }
  return (error as { name?: string })?.name === 'TransactionCanceledException' ? 'changed' : 'failed';
};

/**
 * ACAD-10.B03 — owner-approved repairs of the drift the reports and the
 * nightly reconciliation (ACAD-10.B02) find:
 *
 *   section-counters     a classroom's `currentEnrollment` set to its active
 *                        roster, conditional on the stored value
 *   grade-mismatch       the chosen members outside their course's grades
 *                        (the ACAD-3.B08 report) dropped `added_by_mistake`
 *                        through the audited drop
 *   duplicates           the chosen pairs of an ACAD-5.B05 candidate group
 *                        merged through the ACAD-5.B06 merge (its flag holds)
 *   exam-score-students  scores stored before ACAD-7.B09 with the placeholder
 *                        student, re-pointed at their enrollment's student
 *   taken-markers        attendance taken markers rebuilt from the saved marks
 *                        of roster students (#1666), for a window of 31 days
 *   exam-score-duplicates  live score rows sharing one (paper, enrollment),
 *                        written before the B10 upsert: the newest stays and
 *                        the others are soft-deleted
 *
 * TenantAdmin only. A dry run unless `apply` and `confirm`; an apply only on
 * a tenant tagged internal-dev or internal-dev-rehearsal. Each change commits
 * with its audit row; an apply touches only what the current plan still
 * names, so a second apply changes nothing.
 */
@Injectable()
export class AcademicRepairsService {
  private readonly logger = new Logger(AcademicRepairsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly tenantMetadata: TenantMetadataReaderService,
    private readonly sectionEnrollment: SectionEnrollmentService,
    private readonly students: StudentsService,
    private readonly studentMerge: StudentMergeService,
  ) {}

  async sectionCounters(dto: RepairSectionCountersDto, context: RequestContext): Promise<AcademicRepairResultDto> {
    const apply = await this.begin(dto, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const chosen = dto.sectionIds && new Set(dto.sectionIds);
    const sections = (await this.gsi<CourseSection>(client, GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId), 'SECTION#', 'entityType = :t AND isActive = :true', { ':t': 'SECTION', ':true': true }))
      .filter((s) => !chosen || chosen.has(s.sectionId));
    const items: Item[] = [];
    for (const section of sections) {
      const roster = await this.gsi<SectionEnrollment>(client, GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId), `SEC_ENROLL#${section.sectionId}#`, 'isActive = :true', { ':true': true });
      const from = section.currentEnrollment ?? 0;
      if (from === roster.length) continue;
      const item: Item = { key: { sectionId: section.sectionId }, from, to: roster.length, status: 'planned' };
      items.push(item);
      if (!apply) continue;
      try {
        await this.audit.commit(client, context, [{
          Update: {
            TableName: this.dynamoDBClient.getTableName(),
            Key: { tenantId: context.tenantId, entityKey: section.entityKey },
            UpdateExpression: 'SET currentEnrollment = :to, updatedAt = :now, updatedBy = :by',
            ConditionExpression: 'currentEnrollment = :from',
            ExpressionAttributeValues: { ':to': roster.length, ':from': from, ':now': new Date().toISOString(), ':by': context.userId },
          },
        }], [{
          schoolId: dto.schoolId,
          action: 'SECTION_COUNTER_REPAIRED',
          target: { type: 'Section', id: section.entityKey },
          before: { currentEnrollment: from },
          after: { currentEnrollment: roster.length },
          reason: 'ACAD-10.B03 counter repair',
        }]);
        item.status = 'applied';
      } catch (error) {
        Object.assign(item, { status: 'skipped', reason: refusal(error) });
      }
    }
    if (apply) this.notPlanned(items, dto.sectionIds, (id) => ({ sectionId: id }), 'sectionId');
    return this.finish('section-counters', dto.schoolId, apply, items);
  }

  /**
   * #1666: taken markers over a window of at most 31 days rebuilt from the
   * saved marks of roster students, by the one rule the save path uses
   * (`takenStateFor`). A dry run lists the classroom-days whose marker says
   * something else, or that have marks and no marker, or a marker and no marks.
   */
  async takenMarkers(dto: RepairTakenMarkersDto, context: RequestContext): Promise<AcademicRepairResultDto> {
    const days = (Date.parse(`${dto.to}T00:00:00Z`) - Date.parse(`${dto.from}T00:00:00Z`)) / 86_400_000;
    if (!(days >= 0) || days > 30) {
      throw new BadRequestException({ code: 'REPAIR_RANGE_INVALID', message: 'from must not be after to, and the window is at most 31 days' });
    }
    const apply = await this.begin(dto, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const items: Item[] = [];
    for (let i = 0; i <= days; i++) {
      const date = new Date(Date.parse(`${dto.from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
      const sectionIds = new Set<string>();
      const markers = new Map<string, SectionAttendanceTaken>();
      for (const m of await this.prefix<SectionAttendanceTaken>(client, context.tenantId, `SEC_ATTEND_TAKEN#${date}#`)) {
        if (m.schoolId !== dto.schoolId) continue;
        markers.set(m.sectionId, m);
        sectionIds.add(m.sectionId);
      }
      for (const m of await this.prefix<SectionAttendance>(client, context.tenantId, `SEC_ATTEND#${date}#`)) {
        if (m.schoolId === dto.schoolId) sectionIds.add(m.sectionId);
      }
      for (const sectionId of sectionIds) {
        const { recorded } = await takenStateFor(this.dynamoDBClient, client, { tenantId: context.tenantId, schoolId: dto.schoolId, sectionId, date });
        const from = markers.get(sectionId)?.studentsRecorded ?? null;
        const to = recorded > 0 ? recorded : null;
        if (from === to) continue;
        const item: Item = { key: { sectionId, date }, from, to, status: 'planned' };
        items.push(item);
        if (!apply) continue;
        try {
          await refreshAttendanceTaken(this.dynamoDBClient, client, { tenantId: context.tenantId, userId: context.userId, schoolId: dto.schoolId, sectionId, date });
          item.status = 'applied';
        } catch (error) {
          Object.assign(item, { status: 'skipped', reason: refusal(error) });
        }
      }
    }
    return this.finish('taken-markers', dto.schoolId, apply, items);
  }

  private prefix<T>(client: DynamoDBDocumentClient, tenantId: string, skPrefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.query<T>(client, tenantId, skPrefix, undefined, undefined, undefined, limit, startKey, true);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  async gradeMismatch(dto: RepairGradeMismatchDto, context: RequestContext): Promise<AcademicRepairResultDto> {
    const apply = await this.begin(dto, context, true);
    const report = await this.sectionEnrollment.gradeMismatchReport(dto.schoolId, dto.academicYearId, context);
    const chosen = new Set((dto.items ?? []).map((i) => `${i.sectionId}|${i.studentId}`));
    const items: Item[] = report.sections.flatMap((s) => s.students.map((st) => ({
      key: { sectionId: s.sectionId, studentId: st.studentId },
      from: st.gradeLevel ?? null,
      to: s.courseGrades,
      status: 'planned' as const,
    })));
    if (apply) {
      const planned = new Set(items.map((i) => `${i.key.sectionId}|${i.key.studentId}`));
      for (const item of items) {
        if (!chosen.has(`${item.key.sectionId}|${item.key.studentId}`)) {
          Object.assign(item, { status: 'skipped', reason: 'not_chosen' });
          continue;
        }
        try {
          await this.sectionEnrollment.dropStudent(item.key.sectionId, dto.schoolId, item.key.studentId, context, { reason: 'added_by_mistake' });
          item.status = 'applied';
        } catch (error) {
          Object.assign(item, { status: 'skipped', reason: refusal(error) });
        }
      }
      for (const c of dto.items ?? []) {
        if (!planned.has(`${c.sectionId}|${c.studentId}`)) items.push({ key: { sectionId: c.sectionId, studentId: c.studentId }, status: 'skipped', reason: 'not_planned' });
      }
    }
    return this.finish('grade-mismatch', dto.schoolId, apply, items);
  }

  async duplicates(dto: RepairDuplicatesDto, context: RequestContext): Promise<AcademicRepairResultDto> {
    const apply = await this.begin(dto, context, true);
    const groups = [];
    let cursor: string | undefined;
    do {
      const page = await this.students.findDuplicateCandidates(dto.schoolId, context, 100, cursor);
      groups.push(...page.items);
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    const groupOf = new Map(groups.flatMap((g, i) => g.students.map((s) => [s.studentId, i] as const)));
    const items: Item[] = groups.flatMap((g) => g.pairs.map((p) => ({
      key: { studentId: p.studentIds[0], otherStudentId: p.studentIds[1] },
      from: p.confidence,
      to: p.reasonCodes,
      status: 'planned' as const,
    })));
    if (apply) {
      for (const item of items) Object.assign(item, { status: 'skipped', reason: 'not_chosen' });
      for (const choice of dto.items ?? []) {
        const { survivorStudentId: survivor, duplicateStudentId: duplicate } = choice;
        const g = groupOf.get(survivor);
        const item: Item = { key: { survivorStudentId: survivor, duplicateStudentId: duplicate }, status: 'skipped' };
        items.push(item);
        if (g === undefined || g !== groupOf.get(duplicate) || survivor === duplicate) {
          item.reason = 'not_planned';
          continue;
        }
        try {
          await this.studentMerge.merge(survivor, { schoolId: dto.schoolId, duplicateStudentId: duplicate, reason: dto.reason ?? 'ACAD-10.B03 duplicate repair' }, context);
          item.status = 'applied';
        } catch (error) {
          item.reason = refusal(error);
        }
      }
    }
    return this.finish('duplicates', dto.schoolId, apply, items);
  }

  async examScoreStudents(dto: RepairExamScoreStudentsDto, context: RequestContext): Promise<AcademicRepairResultDto> {
    const apply = await this.begin(dto, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const chosen = dto.examScoreIds && new Set(dto.examScoreIds);
    const scores = (await this.gsi<ExamScore>(client, `tenant#${context.tenantId}#school#${dto.schoolId}`, 'exam-score#', 'studentId = :unknown', { ':unknown': PLACEHOLDER_STUDENT }))
      .filter((s) => !chosen || chosen.has(s.examScoreId));
    const enrollments = new Map((await this.gsi<Enrollment>(client, GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId), 'ENROLLMENT#', 'entityType = :t', { ':t': 'ENROLLMENT' }))
      .map((e) => [e.enrollmentId, e]));
    const items: Item[] = [];
    let unresolved = 0;
    for (const score of scores) {
      const enrollment = enrollments.get(score.enrollmentId);
      if (!enrollment?.studentId) {
        unresolved++;
        continue;
      }
      const item: Item = { key: { examScoreId: score.examScoreId, examId: score.examId }, from: PLACEHOLDER_STUDENT, to: enrollment.studentId, status: 'planned' };
      items.push(item);
      if (!apply) continue;
      const entityKey = EntityKeyBuilder.examScore(score.examId, score.examScoreId);
      try {
        await this.audit.commit(client, context, [{
          Update: {
            TableName: this.dynamoDBClient.getTableName(),
            Key: { tenantId: context.tenantId, entityKey },
            UpdateExpression: 'SET studentId = :sid, gsi2pk = :gsi2pk, updatedAt = :now, updatedBy = :by',
            ConditionExpression: 'studentId = :unknown AND enrollmentId = :enrollment',
            ExpressionAttributeValues: {
              ':sid': enrollment.studentId, ':gsi2pk': examScoreStudentGsi2pk(enrollment.studentId), ':unknown': PLACEHOLDER_STUDENT,
              ':enrollment': score.enrollmentId, ':now': new Date().toISOString(), ':by': context.userId,
            },
          },
        }], [{
          schoolId: dto.schoolId,
          action: 'EXAM_SCORE_STUDENT_REPAIRED',
          target: { type: 'StudentAssessment', id: entityKey },
          before: { studentId: PLACEHOLDER_STUDENT },
          after: { studentId: enrollment.studentId },
          reason: 'ACAD-10.B03 placeholder student repair (S7 finding)',
        }]);
        item.status = 'applied';
      } catch (error) {
        Object.assign(item, { status: 'skipped', reason: refusal(error) });
      }
    }
    if (apply) this.notPlanned(items, dto.examScoreIds, (id) => ({ examScoreId: id }), 'examScoreId');
    return this.finish('exam-score-students', dto.schoolId, apply, items, unresolved);
  }

  async examScoreDuplicates(dto: RepairExamScoreDuplicatesDto, context: RequestContext): Promise<AcademicRepairResultDto> {
    const apply = await this.begin(dto, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const scores = (await this.gsi<ExamScore>(client, `tenant#${context.tenantId}#school#${dto.schoolId}`, dto.examId ? `exam-score#${dto.examId}#` : 'exam-score#', 'attribute_not_exists(isActive) OR isActive = :true', { ':true': true }));
    const groups = new Map<string, ExamScore[]>();
    for (const score of scores) {
      const key = `${score.examId}#${score.examCourseId}#${score.enrollmentId}`;
      groups.set(key, [...(groups.get(key) ?? []), score]);
    }
    const items: Item[] = [];
    for (const rows of groups.values()) {
      if (rows.length < 2) continue;
      const keep = newestExamScore(rows)!;
      for (const row of rows) {
        if (row === keep) continue;
        const item: Item = {
          key: { examScoreId: row.examScoreId, examId: row.examId, examCourseId: row.examCourseId, enrollmentId: row.enrollmentId },
          from: row.rawScore,
          to: { keptExamScoreId: keep.examScoreId, rawScore: keep.rawScore },
          status: 'planned',
        };
        items.push(item);
        if (!apply) continue;
        const entityKey = EntityKeyBuilder.examScore(row.examId, row.examScoreId);
        const now = new Date().toISOString();
        try {
          await this.audit.commit(client, context, [{
            Update: {
              TableName: this.dynamoDBClient.getTableName(),
              Key: { tenantId: context.tenantId, entityKey },
              UpdateExpression: 'SET isActive = :false, deletedAt = :now, deletedBy = :by, updatedAt = :now, updatedBy = :by, version = version + :inc',
              ConditionExpression: 'version = :v AND (attribute_not_exists(isActive) OR isActive = :true)',
              ExpressionAttributeValues: { ':false': false, ':true': true, ':now': now, ':by': context.userId, ':inc': 1, ':v': row.version },
            },
          }], [{
            schoolId: dto.schoolId,
            action: 'EXAM_SCORE_DUPLICATE_REMOVED',
            target: { type: 'StudentAssessment', id: entityKey },
            before: { isActive: true, rawScore: row.rawScore },
            after: { isActive: false, keptExamScoreId: keep.examScoreId },
            reason: 'B10 duplicate exam score repair',
          }]);
          item.status = 'applied';
        } catch (error) {
          Object.assign(item, { status: 'skipped', reason: refusal(error) });
        }
      }
    }
    return this.finish('exam-score-duplicates', dto.schoolId, apply, items);
  }

  /** TenantAdmin at the school; `apply` needs `confirm` (and, where asked, chosen items) and an internal-dev tenant. */
  private async begin(dto: { schoolId: string; apply?: boolean; confirm?: boolean; items?: unknown[] }, context: RequestContext, needsItems = false): Promise<boolean> {
    if (context.role !== 'TenantAdmin') {
      throw new ForbiddenException({ code: 'REPAIR_TENANT_ADMIN_ONLY', message: 'Repairs are run by a tenant administrator' });
    }
    await this.dataScope.resolveScope(context.userId, dto.schoolId, context);
    if (!dto.apply) return false;
    if (dto.confirm !== true) {
      throw new BadRequestException({ code: 'REPAIR_CONFIRM_REQUIRED', message: 'An apply needs confirm: true; run a dry run first' });
    }
    if (needsItems && !dto.items?.length) {
      throw new BadRequestException({ code: 'REPAIR_ITEMS_REQUIRED', message: 'Name the items to repair, chosen from a dry run' });
    }
    const tag = (await this.tenantMetadata.getTenantMetadata(context.tenantId).catch(() => undefined))?.tenantTag;
    if (!tag || !INTERNAL_TAGS.has(tag)) {
      throw new ConflictException({ code: 'REPAIR_TENANT_NOT_INTERNAL', message: 'Repairs apply only on internal-dev tenants; a dry run is allowed', meta: { tenantTag: tag ?? null } });
    }
    return true;
  }

  /** A chosen id the plan does not name is reported, as grade-mismatch and duplicates do, never dropped silently. */
  private notPlanned(items: Item[], chosen: string[] | undefined, key: (id: string) => Item['key'], field: string): void {
    const planned = new Set(items.map((i) => (i.key as Record<string, unknown>)[field]));
    for (const id of new Set(chosen ?? [])) if (!planned.has(id)) items.push({ key: key(id), status: 'skipped', reason: 'not_planned' });
  }

  private finish(repair: Kind, schoolId: string, apply: boolean, items: Item[], unresolved = 0): AcademicRepairResultDto {
    const out = result(repair, schoolId, !apply, items, unresolved);
    this.logger.log({ action: 'academic_repair', repair, apply, ...out.counts, unresolved });
    return out;
  }

  private gsi<T>(client: DynamoDBDocumentClient, pk: string, skPrefix: string, filter: string, values: Record<string, unknown>): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(client, 'GSI1', pk, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}
