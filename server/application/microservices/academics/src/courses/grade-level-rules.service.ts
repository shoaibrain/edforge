import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { flag, VERSION_CONFLICT } from '@app/common-utils';
import {
  getArchetypeCurriculum,
  type GradeLevelRulesResponseDto,
  type SetLocalSubjectReplacementDto,
  type UnplacedStudentsGradeDto,
  type UnplacedStudentsResponseDto,
} from '@aibrains/shared-types';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Course, CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { isEnrolled, readYearEnrollments } from '../enrollment/enrollment-counts';
import { curriculumSettingsKey, type CurriculumSettings } from '../common/entities/curriculum-settings.entity';

/**
 * ACAD-2.B08 (#1256.1, #1256.2, ADR-10) — the tenant archetype's curriculum
 * rules, with the school's local-subject replacement layered on top.
 */
@Injectable()
export class GradeLevelRulesService {
  private readonly logger = new Logger(GradeLevelRulesService.name);
  private _tenantMetadataReader?: TenantMetadataReaderService;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly dataScope: DataScopeService,
  ) {}

  async getRules(schoolId: string, context: RequestContext): Promise<GradeLevelRulesResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [archetype, settings] = await Promise.all([
      resolveArchetypeOrDegrade(this.tenantMetadataReader(), context.tenantId, this.logger, 'serving no curriculum rules'),
      this.dynamoDBClient.getItem<CurriculumSettings>(client, context.tenantId, curriculumSettingsKey(schoolId)),
    ]);
    const curriculum = getArchetypeCurriculum(archetype);
    return {
      schoolId,
      archetype: curriculum?.archetype ?? null,
      version: curriculum?.version ?? null,
      ...(curriculum?.curriculumRef && { curriculumRef: curriculum.curriculumRef }),
      requirementLabels: curriculum?.requirementLabels ?? {},
      bands: curriculum?.bands ?? [],
      localSubjectReplacement: {
        replacedBy: settings?.localSubjectReplacement ?? null,
        version: settings?.version ?? 0,
        ...(settings && { updatedAt: settings.updatedAt, updatedBy: settings.updatedBy }),
      },
    };
  }

  /**
   * Records or clears what the school teaches in place of the local subject.
   * The setting and its audit row commit together; a stale `expectedVersion`
   * is a 409 and writes nothing. With the academics `versionCheck` flag on, a
   * change to a saved setting must carry the version it read: without one the
   * write would be conditioned only on the version just read here, so a stale
   * client could overwrite a newer setting.
   */
  async setLocalSubjectReplacement(
    schoolId: string,
    dto: SetLocalSubjectReplacementDto,
    context: RequestContext,
  ): Promise<GradeLevelRulesResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const key = curriculumSettingsKey(schoolId);
    const existing = await this.dynamoDBClient.getItem<CurriculumSettings>(client, context.tenantId, key, true);
    const current = existing?.version ?? 0;
    if (dto.expectedVersion !== undefined && dto.expectedVersion !== current) {
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'The curriculum settings changed. Refresh and retry.' });
    }
    if (existing && dto.expectedVersion === undefined && (await flag('academics', 'versionCheck')) === 'on') {
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'Send the version read with the curriculum settings (expectedVersion).' });
    }

    const replacedBy = dto.replacedBy;
    if (replacedBy && 'courseId' in replacedBy) {
      const course = await this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, replacedBy.courseId));
      if (!course || course.isActive === false || course.archived === true) {
        throw new BadRequestException({
          code: 'LOCAL_SUBJECT_COURSE_NOT_FOUND',
          message: 'The replacing course is not an active, unarchived course of this school.',
          meta: { courseId: replacedBy.courseId },
        });
      }
    }

    const now = new Date().toISOString();
    const row: CurriculumSettings = {
      tenantId: context.tenantId,
      entityKey: key,
      entityType: 'CURRICULUM_SETTINGS',
      schoolId,
      localSubjectReplacement: replacedBy,
      createdAt: existing?.createdAt ?? now,
      createdBy: existing?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: current + 1,
    };
    try {
      await this.audit.commit(client, context, [{
        Put: {
          TableName: this.dynamoDBClient.getTableName(),
          Item: row,
          ConditionExpression: existing ? 'version = :version' : 'attribute_not_exists(entityKey)',
          ...(existing && { ExpressionAttributeValues: { ':version': current } }),
        },
      }], [{
        schoolId,
        action: replacedBy ? 'CURRICULUM_LOCAL_SUBJECT_REPLACED' : 'CURRICULUM_LOCAL_SUBJECT_RESTORED',
        target: { type: 'CURRICULUM_SETTINGS', id: schoolId },
        before: { localSubjectReplacement: existing?.localSubjectReplacement ?? null },
        after: { localSubjectReplacement: replacedBy },
      }]);
    } catch (error) {
      const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (cancelled.name === 'TransactionCanceledException' && cancelled.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({ code: VERSION_CONFLICT, message: 'The curriculum settings changed. Refresh and retry.' });
      }
      throw error;
    }
    this.logger.log(`local subject replacement set schoolId=${schoolId} kind=${replacedBy ? Object.keys(replacedBy)[0] : 'none'}`);
    return this.getRules(schoolId, context);
  }

  /**
   * ACAD-2.B10 (#1256.4) — per grade, the students enrolled for the year
   * (CORE-12.B01) who have no active StudentSectionAssociation in an active
   * section of that year, within the caller's data scope.
   */
  async unplacedStudents(schoolId: string, academicYearId: string, context: RequestContext): Promise<UnplacedStudentsResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const partition = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const readAll = <T>(prefix: string) => queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(
        client, 'GSI1', partition, prefix, 'begins_with', 'academicYearId = :yearId AND isActive = :isActive',
        { ':yearId': academicYearId, ':isActive': true }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const [enrollments, sections, seats] = await Promise.all([
      readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId),
      readAll<CourseSection>('SECTION#'),
      readAll<SectionEnrollment>('SEC_ENROLL#'),
    ]);

    const activeSections = new Set(sections.map((s) => s.sectionId));
    const placed = new Set(seats.filter((s) => activeSections.has(s.sectionId)).map((s) => s.studentId));
    const enrolled = this.dataScope.filterByStudentScope(scope, enrollments.filter((e) => isEnrolled(e.status)));
    const byGrade = new Map<string, UnplacedStudentsGradeDto>();
    for (const e of enrolled) {
      let grade = byGrade.get(e.gradeLevel);
      if (!grade) byGrade.set(e.gradeLevel, (grade = { gradeLevel: e.gradeLevel, enrolledCount: 0, unplacedCount: 0, students: [] }));
      grade.enrolledCount++;
      if (placed.has(e.studentId)) continue;
      grade.unplacedCount++;
      grade.students.push({ studentId: e.studentId, ...(e.studentName && { studentName: e.studentName }) });
    }
    this.logger.debug(`unplacedStudents: schoolId=${schoolId} grades=${byGrade.size} scope=${scope.type}`);
    return { academicYearId, grades: [...byGrade.values()] };
  }

  private tenantMetadataReader(): TenantMetadataReaderService {
    if (!this._tenantMetadataReader) this._tenantMetadataReader = new TenantMetadataReaderService();
    return this._tenantMetadataReader;
  }
}
