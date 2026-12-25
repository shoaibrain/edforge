/**
 * Flag `acadScoreSharing`: a teacher shares one gradebook assignment with its
 * classroom; students and their families then see their own score on it before
 * the term grade is final. One row per shared assignment; grades are not written.
 */
import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import type { ScoreShareDto, ScoreShareListDto, SharedScoreDto, SharedScoreListDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Grade } from '../common/entities/grade.entity';

interface ScoreShareRow extends ScoreShareDto {
  tenantId: string;
  entityKey: string;
  entityType: 'SCORE_SHARE';
  schoolId: string;
  sharedBy: string;
}

const sectionPrefix = (schoolId: string, sectionId: string) => `SCORE_SHARE#${schoolId}#${sectionId}#`;
const shareKey = (schoolId: string, sectionId: string, assignmentId: string) => `${sectionPrefix(schoolId, sectionId)}${assignmentId}`;
const toDto = ({ sectionId, assignmentId, sharedAt }: ScoreShareRow): ScoreShareDto => ({ sectionId, assignmentId, sharedAt });

@Injectable()
export class ScoreSharesService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
  ) {}

  async setShared(sectionId: string, assignmentId: string, schoolId: string, shared: boolean, context: RequestContext): Promise<ScoreShareListDto> {
    await this.assertOn(context);
    await this.assertStaffOfSection(sectionId, schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section) throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: 'This classroom does not exist at this school' });

    const entityKey = shareKey(schoolId, sectionId, assignmentId);
    const existing = await this.dynamoDBClient.getItem<ScoreShareRow>(client, context.tenantId, entityKey, true);
    // Sharing again keeps the first date; unsharing what is not shared does nothing.
    if (shared === !!existing) return { items: existing ? [toDto(existing)] : [] };

    const TableName = this.dynamoDBClient.getTableName();
    const row: ScoreShareRow = {
      tenantId: context.tenantId, entityKey, entityType: 'SCORE_SHARE', schoolId, sectionId, assignmentId,
      sharedAt: new Date().toISOString(), sharedBy: context.userId,
    };
    await this.audit.commit(client, context, [
      shared ? { Put: { TableName, Item: row } } : { Delete: { TableName, Key: { tenantId: context.tenantId, entityKey } } },
    ], [{ schoolId, action: shared ? 'SCORE_SHARED' : 'SCORE_UNSHARED', target: { type: 'ScoreShare', id: `${sectionId}#${assignmentId}` } }]);
    return { items: shared ? [toDto(row)] : [] };
  }

  async listForSection(sectionId: string, schoolId: string, context: RequestContext): Promise<ScoreShareListDto> {
    await this.assertOn(context);
    await this.assertStaffOfSection(sectionId, schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<ScoreShareRow>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.query<ScoreShareRow>(
        client, context.tenantId, sectionPrefix(schoolId, sectionId), undefined, undefined, undefined, limit, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    return { items: rows.map(toDto) };
  }

  /** The student's scores on shared assignments, newest first: theirs only, for them, their family and staff who see them. */
  async listForStudent(studentId: string, schoolId: string, academicYearId: string, context: RequestContext): Promise<SharedScoreListDto> {
    await this.assertOn(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const grades = await queryEveryPage<Grade>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<Grade>(
        client, 'GSI2', studentId, `GRADE#${academicYearId}#`, 'begins_with',
        'tenantId = :tenantId', { ':tenantId': context.tenantId }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });

    const scored = grades
      .filter((grade) => grade.schoolId === schoolId && grade.sectionId)
      .flatMap((grade) => (grade.assignments ?? []).filter((a) => !a.isDropped)
        .map((assignment) => ({ grade, assignment, key: shareKey(schoolId, grade.sectionId!, assignment.assignmentId) })));
    const keys = [...new Set(scored.map((s) => s.key))];
    const shares = keys.length
      ? await this.dynamoDBClient.batchGetItems<ScoreShareRow>(client, keys.map((entityKey) => ({ tenantId: context.tenantId, entityKey })))
      : [];
    const sharedAt = new Map(shares.map((s) => [s.entityKey, s.sharedAt]));

    const items: SharedScoreDto[] = scored.filter((s) => sharedAt.has(s.key)).map(({ grade, assignment: a, key }) => ({
      sectionId: grade.sectionId!,
      assignmentId: a.assignmentId,
      sharedAt: sharedAt.get(key)!,
      courseId: grade.courseId,
      ...(grade.courseName && { courseName: grade.courseName }),
      termId: grade.termId,
      name: a.assignmentName,
      ...((a.gradedAt ?? a.dueDate) && { date: a.gradedAt ?? a.dueDate }),
      ...(a.earnedPoints !== undefined && a.earnedPoints !== null && { earnedPoints: a.earnedPoints }),
      possiblePoints: a.possiblePoints,
      ...(a.percentage !== undefined && a.percentage !== null && { percentage: a.percentage }),
      ...(a.isMissing && { isMissing: true as const }),
      ...(a.isExcused && { isExcused: true as const }),
    }));
    items.sort((a, b) => (b.date ?? b.sharedAt).localeCompare(a.date ?? a.sharedAt));
    return { items };
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadScoreSharing', context.tenantId))) {
      throw new NotFoundException({ code: 'SCORE_SHARING_DISABLED', message: 'Sharing scores is not turned on for this school', meta: { flag: 'acadScoreSharing' } });
    }
  }

  /** The share list and the act of sharing are staff work on their own classroom: never a student's or a guardian's. */
  private async assertStaffOfSection(sectionId: string, schoolId: string, context: RequestContext): Promise<void> {
    const scope: DataScope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student' || !this.dataScope.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException('You do not have access to this section');
    }
  }
}
