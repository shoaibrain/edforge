/**
 * Courses Service - Course catalog management
 *
 * Manages the course catalog for schools. A course represents a subject
 * offering (e.g., "Algebra 1", "US History") independent of any specific
 * academic year or section.
 *
 * ARCHITECTURE: Uses application-level tenant isolation.
 * All queries use tenantId from JWT context as partition key.
 * School validation goes through CourseRulesService (Identity service).
 *
 * Ed-Fi Alignment:
 * - Course -> Ed-Fi Course entity
 * - courseCode -> Ed-Fi CourseCode
 * - subjectArea -> Ed-Fi AcademicSubjectDescriptor
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage, academicFlag, academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { StandardAlignmentService } from '../standards/standard-alignment.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import {
  TenantMetadataReaderService,
} from '../common/services/tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import { deriveSubjectAreaFromAcademicSubject } from './subject-area-mapper';
import { CourseRulesService } from './course-rules.service';
import {
  Course,
  CourseSection,
  createCourseEntity,
} from '../common/entities/course.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateCourseDto,
  UpdateCourseDto,
  CourseResponseDto,
  type CourseRuleIssue,
  type CourseWriteResponseDto,
  getArchetypeDefaults,
  allowedCreditTypes,
  defaultCreditType,
  deriveCourseRequirement,
  type CurriculumRef,
} from '@aibrains/shared-types';
import { courseEntityToDto } from '../common/mappers/course.mapper';

@Injectable()
export class CoursesService {
  private readonly logger = new Logger(CoursesService.name);
  private _tenantMetadataReader?: TenantMetadataReaderService;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly courseRules: CourseRulesService,
    private readonly audit: AcademicAuditService,
    private readonly alignment: StandardAlignmentService,
  ) {}

  /** Credit-type defaulting is ACAD-2.B02 rule 5 behaviour, so it ships with that rule's flag. */
  private async courseRulesOn(tenantId: string): Promise<boolean> {
    const mode = await academicFlag('acadCourseRules', tenantId);
    return mode === 'warn' || mode === 'enforce';
  }

  /**
   * Create a new course in the catalog
   *
   * Validates the school exists, then the course rules (code free, grades
   * offered, no prerequisite overlap, type and credit agree).
   */
  async createCourse(
    dto: CreateCourseDto,
    context: RequestContext,
  ): Promise<CourseWriteResponseDto> {
    this.logger.debug(`createCourse: entry, schoolId=${dto.schoolId}, courseCode=${dto.courseCode}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const school = await this.courseRules.fetchSchoolOrThrow(dto.schoolId, context);
    const warnings = await this.courseRules.assertValid({ mode: 'create', schoolId: dto.schoolId, draft: dto, school }, context);
    await this.alignment.checkCopiedCourseStandards(dto.standards, 'courses.create', context.tenantId);
    await this.alignment.check(client, dto.schoolId, dto.learningStandardIds, context, { field: 'learningStandardIds', route: 'courses.create' });

    // Validate prerequisites exist if provided
    if (dto.prerequisites?.length) {
      await this.validatePrerequisites(client, context.tenantId, dto.schoolId, dto.prerequisites);
    }

    // GB2.4 — default the curriculum from the governance profile when the
    // operator omits it (PABSON→CDC_NCF_2076, GENERIC→CCSS). An explicit DTO
    // value always wins; an unresolvable archetype leaves it unset.
    const resolvedCurriculumRef =
      dto.curriculumRef ?? (await this.resolveCurriculumDefault(context.tenantId));

    // Phase 2 — when the granular `academicSubject` is supplied, the coarse
    // Ed-Fi `subjectArea` rollup is DERIVED from it (authoritative), not trusted
    // from the client. This keeps the two in lockstep: a course tagged
    // `academicSubject: 'optional_mathematics'` always rolls up to `mathematics`,
    // regardless of what coarse value the form/import sent. Without a granular
    // subject, the operator-chosen coarse value is persisted as-is (back-compat).
    const resolvedSubjectArea = dto.academicSubject
      ? deriveSubjectAreaFromAcademicSubject(dto.academicSubject)
      : dto.subjectArea;
    // Fail loud rather than silently persist `subjectArea: undefined`. The map is
    // a total Record<AcademicSubjectDescriptor, SubjectArea>, so the Zod pipe makes
    // this unreachable from the HTTP path — but internal callers (the Phase 3
    // catalog picker, backfills) construct the DTO in code, bypassing the pipe.
    if (dto.academicSubject && !resolvedSubjectArea) {
      throw new BadRequestException(
        `Unable to derive subjectArea from academicSubject '${dto.academicSubject}'`,
      );
    }
    // EITHER-OR invariant: `subjectArea` is optional in the schema (it can be
    // derived from `academicSubject`), but a course must always end up with a
    // Core Ed-Fi rollup. Enforced here rather than in the zod schema because a
    // .refine would break `updateCourseSchema = createCourseSchema.partial()`.
    if (!resolvedSubjectArea) {
      throw new BadRequestException(
        'A course requires either subjectArea (Ed-Fi rollup) or academicSubject (granular).',
      );
    }

    const now = new Date().toISOString();
    const courseId = uuid();

    const course = createCourseEntity(
      context.tenantId,
      courseId,
      dto.schoolId,
      {
        courseCode: dto.courseCode,
        courseName: dto.courseName,
        departmentId: dto.departmentId,
        departmentName: dto.departmentName,
        description: dto.description,
        objectives: dto.objectives,
        gradeLevels: dto.gradeLevels,
        credits: dto.credits,
        creditType: dto.creditType ?? ((await this.courseRulesOn(context.tenantId)) ? defaultCreditType(dto.courseType) : undefined),
        subjectArea: resolvedSubjectArea,
        courseType: dto.courseType,
        requirement: dto.requirement ?? deriveCourseRequirement(dto),
        // Sprint A.2.1 — Course extension fields (pass-through from DTO).
        // Zod schema enforces enum membership at the controller pipe;
        // service layer just persists what the operator wrote.
        academicSubject: dto.academicSubject,
        stateSubjectCode: dto.stateSubjectCode,
        curriculumRef: resolvedCurriculumRef,
        prerequisites: dto.prerequisites,
        corequisites: dto.corequisites,
        typicalDuration: dto.typicalDuration,
        periodsPerWeek: dto.periodsPerWeek,
        isActive: true,
        academicYearId: dto.academicYearId,
        standards: dto.standards as Course['standards'],
        ...(dto.learningStandardIds?.length && { learningStandardIds: [...new Set(dto.learningStandardIds)] }),
        textbooks: dto.textbooks as Course['textbooks'],
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      },
    );

    await this.dynamoDBClient.putItem(client, course);
    this.logger.debug(`createCourse: courseId=${courseId}, schoolId=${dto.schoolId} persisted`);

    this.logger.log(`Course created: ${course.courseCode} - ${course.courseName} (${courseId})`);

    // Non-blocking event publish
    this.eventsService.publishCourseCreated(
      context.tenantId,
      courseId,
      dto.schoolId,
      dto.courseCode,
      dto.courseName,
    ).catch(err => this.logger.error('Failed to publish CourseCreated event', err));

    return withWarnings(courseEntityToDto(course), warnings);
  }

  /** The stored course entity; the validate dry run needs the raw row. */
  async getCourseEntity(courseId: string, schoolId: string, context: RequestContext): Promise<Course> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const course = await this.dynamoDBClient.getItem<Course>(
      client,
      context.tenantId,
      EntityKeyBuilder.course(schoolId, courseId),
    );
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    return course;
  }

  /**
   * Get a course by ID
   */
  async getCourse(
    courseId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<CourseResponseDto> {
    this.logger.debug(`getCourse: entry, courseId=${courseId}, schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const course = await this.dynamoDBClient.getItem<Course>(
      client,
      context.tenantId,
      EntityKeyBuilder.course(schoolId, courseId),
    );

    if (!course) {
      throw new NotFoundException(`Course ${courseId} not found`);
    }

    this.logger.debug(`getCourse: found courseId=${courseId}`);
    return courseEntityToDto(course);
  }

  /**
   * List courses for a school
   *
   * Uses GSI1 (school-scoped) for efficient querying.
   */
  async listCourses(
    schoolId: string,
    context: RequestContext,
    limit: number = 50,
    cursor?: string,
    filters?: {
      subjectArea?: string;
      courseType?: string;
      isActive?: boolean;
      departmentId?: string;
      searchTerm?: string;
      gradeLevel?: string;
      academicSubject?: string;
      curriculumRef?: string;
      /** ACAD-2.B07: archived courses are left out unless asked for. */
      archived?: 'true' | 'any';
    },
  ): Promise<PaginatedResult<CourseResponseDto>> {
    this.logger.debug(`listCourses: entry, schoolId=${schoolId}, limit=${limit}, hasCursor=${!!cursor}, hasFilters=${!!filters}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const partition = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const exclusiveStartKey = decodeKey(cursor, { expected: { gsi1pk: partition } });

    // Build filter expressions
    // Course offerings share the COURSE# sort-key prefix on GSI1.
    const filterParts: string[] = ['entityType = :entityType'];
    const expressionValues: Record<string, any> = { ':entityType': 'COURSE' };
    const expressionNames: Record<string, string> = {};

    const equal = { subjectArea: filters?.subjectArea, courseType: filters?.courseType, departmentId: filters?.departmentId,
      academicSubject: filters?.academicSubject, curriculumRef: filters?.curriculumRef };
    for (const [field, value] of Object.entries(equal)) {
      if (!value) continue;
      filterParts.push(`${field} = :${field}`);
      expressionValues[`:${field}`] = value;
    }

    if (filters?.gradeLevel) {
      filterParts.push('contains(gradeLevels, :gradeLevel)');
      expressionValues[':gradeLevel'] = filters.gradeLevel;
    }

    // #1751: a deleted course (isActive false) is left out unless asked for.
    if (filters?.isActive === false) {
      filterParts.push('isActive = :isActive');
      expressionValues[':isActive'] = false;
    } else {
      filterParts.push('(attribute_not_exists(isActive) OR isActive = :isActive)');
      expressionValues[':isActive'] = true;
    }

    if (filters?.archived === 'true') {
      filterParts.push('archived = :archived');
      expressionValues[':archived'] = true;
    } else if (filters?.archived !== 'any') {
      filterParts.push('(attribute_not_exists(archived) OR archived = :archived)');
      expressionValues[':archived'] = false;
    }

    if (filters?.searchTerm) {
      filterParts.push('(contains(courseName, :search) OR contains(courseCode, :search))');
      expressionValues[':search'] = filters.searchTerm;
    }

    // A filtered page is filled across reads, so a selective filter never
    // returns a short or empty page while later rows still match.
    const result = await this.dynamoDBClient.queryGSIFilled<Course>(
      client,
      'GSI1',
      partition,
      'COURSE#',
      'begins_with',
      filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
      Object.keys(expressionValues).length > 0 ? expressionValues : undefined,
      Object.keys(expressionNames).length > 0 ? expressionNames : undefined,
      limit,
      true,
      exclusiveStartKey,
    );

    // Authoritative total — only on the first page (the client reads
    // `pages[0].total`). A filtered Query applies its FilterExpression after the
    // Limit, so `result.items.length` can understate the true match count; a
    // `Select: 'COUNT'` pass over the same key + filter is cheap and correct.
    let total: number | undefined;
    if (!cursor) {
      // Best-effort: a transient COUNT failure must not fail the whole list when
      // the page query already succeeded. Degrade to no-total, not a 5xx.
      try {
        total = await this.dynamoDBClient.countGSI(
          client,
          'GSI1',
          partition,
          'COURSE#',
          'begins_with',
          filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
          Object.keys(expressionValues).length > 0 ? expressionValues : undefined,
          Object.keys(expressionNames).length > 0 ? expressionNames : undefined,
        );
      } catch (err) {
        this.logger.warn(
          `listCourses: authoritative total unavailable for schoolId=${schoolId} — ${(err as Error).message}; continuing without total`,
        );
      }
    }

    this.logger.debug(`listCourses: resultCount=${result.items.length}, hasMore=${result.hasMore}, total=${total ?? 'n/a'}`);
    return {
      items: result.items.map(courseEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      ...(result.partial && { partial: true }),
      total,
    };
  }

  /**
   * Update an existing course
   */
  async updateCourse(
    courseId: string,
    schoolId: string,
    dto: UpdateCourseDto,
    context: RequestContext,
  ): Promise<CourseWriteResponseDto> {
    this.logger.debug(`updateCourse: entry, courseId=${courseId}, schoolId=${schoolId}, updatedFields=${Object.keys(dto).join(',')}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.course(schoolId, courseId);

    // Verify course exists
    const existing = await this.dynamoDBClient.getItem<Course>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!existing) {
      throw new NotFoundException(`Course ${courseId} not found`);
    }

    if (dto.prerequisites?.includes(courseId)) {
      throw new BadRequestException({
        code: 'COURSE_PREREQ_CYCLE',
        message: 'A course cannot be a prerequisite of itself.',
        meta: { cycle: [existing.courseCode, existing.courseCode] },
      });
    }

    const warnings = await this.courseRules.assertValid({ mode: 'update', schoolId, draft: dto, existing }, context);
    await this.alignment.checkCopiedCourseStandards(dto.standards, 'courses.update', context.tenantId);
    await this.alignment.check(client, schoolId, dto.learningStandardIds, context, { field: 'learningStandardIds', route: 'courses.update' }, existing.learningStandardIds);

    if (dto.prerequisites?.length) {
      await this.validatePrerequisites(client, context.tenantId, schoolId, dto.prerequisites);
    }

    // With acadCourseRules on, a new course type without a credit type keeps
    // the stored credit type only when it still agrees; otherwise it moves to
    // the new type's default. Off, stored rows are left as they were.
    const patch: UpdateCourseDto =
      dto.courseType && dto.creditType === undefined && existing.creditType &&
      !allowedCreditTypes(dto.courseType).includes(existing.creditType) &&
      (await this.courseRulesOn(context.tenantId))
        ? { ...dto, creditType: defaultCreditType(dto.courseType) }
        : dto;

    // Build update expression
    const now = new Date().toISOString();
    const updateParts: string[] = ['updatedAt = :updatedAt', 'updatedBy = :updatedBy', 'version = version + :inc'];
    const expressionValues: Record<string, any> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
      ':currentVersion': existing.version,
    };
    const expressionNames: Record<string, string> = {};

    const updateableFields: Array<{ key: keyof UpdateCourseDto; attr?: string; reserved?: boolean }> = [
      { key: 'courseName' },
      { key: 'departmentId' },
      { key: 'departmentName' },
      { key: 'description' },
      { key: 'objectives' },
      { key: 'gradeLevels' },
      { key: 'credits' },
      { key: 'creditType' },
      { key: 'subjectArea' },
      { key: 'courseType' },
      { key: 'requirement' },
      // Sprint A.2.1 — Course extension fields (PATCH support).
      { key: 'academicSubject' },
      { key: 'stateSubjectCode' },
      { key: 'curriculumRef' },
      { key: 'prerequisites' },
      { key: 'corequisites' },
      { key: 'typicalDuration' },
      { key: 'periodsPerWeek' },
      { key: 'academicYearId' },
      { key: 'standards', reserved: true },
      { key: 'learningStandardIds' },
      { key: 'textbooks' },
    ];

    for (const field of updateableFields) {
      const value = patch[field.key];
      if (value !== undefined) {
        const attrName = field.attr || (field.key as string);
        if (field.reserved) {
          const placeholder = `#${attrName}`;
          expressionNames[placeholder] = attrName;
          updateParts.push(`${placeholder} = :${attrName}`);
        } else {
          updateParts.push(`${attrName} = :${attrName}`);
        }
        expressionValues[`:${attrName}`] = value;
      }
    }

    // Phase 2 — when academicSubject is (re)set on a PATCH, re-derive the
    // authoritative subjectArea rollup so the two never drift (mirrors
    // createCourse). This overrides any client-supplied subjectArea in the same
    // PATCH. Without this, PATCH {academicSubject:'nepali'} would leave a stale
    // subjectArea behind.
    if (dto.academicSubject !== undefined) {
      const derived = deriveSubjectAreaFromAcademicSubject(dto.academicSubject);
      if (!derived) {
        throw new BadRequestException(
          `Unable to derive subjectArea from academicSubject '${dto.academicSubject}'`,
        );
      }
      expressionValues[':subjectArea'] = derived;
      if (!updateParts.includes('subjectArea = :subjectArea')) {
        updateParts.push('subjectArea = :subjectArea');
      }
    }

    // Update GSI1SK if courseName changed
    if (dto.courseName) {
      const departmentId = dto.departmentId || existing.departmentId || 'general';
      updateParts.push('gsi1sk = :gsi1sk');
      expressionValues[':gsi1sk'] = `COURSE#${departmentId}#${dto.courseName.toUpperCase()}`;
    }

    const transitions: CourseTransition[] = [];
    const activation = dto.isActive !== undefined && dto.isActive !== (existing.isActive !== false);
    if (activation) {
      if (dto.isActive === false) await this.assertNoActiveSections(context, schoolId, courseId);
      updateParts.push('isActive = :isActive');
      expressionValues[':isActive'] = dto.isActive;
      transitions.push(activationTransition(existing, dto.isActive === true));
    }

    const archiving = dto.archived !== undefined && dto.archived !== (existing.archived === true);
    if (archiving) {
      await this.assertArchiveEnabled(courseId, context.tenantId);
      if (dto.archived) await this.assertNoActiveSections(context, schoolId, courseId);
      updateParts.push('archived = :archived', 'archivedAt = :archivedAt', 'archivedBy = :archivedBy');
      expressionValues[':archived'] = dto.archived;
      expressionValues[':archivedAt'] = dto.archived ? now : null;
      expressionValues[':archivedBy'] = dto.archived ? context.userId : null;
      transitions.push({
        action: dto.archived ? 'COURSE_ARCHIVED' : 'COURSE_UNARCHIVED',
        before: { archived: existing.archived === true },
        after: { archived: dto.archived === true },
      });
    }

    const names = Object.keys(expressionNames).length > 0 ? expressionNames : undefined;
    const updated = transitions.length > 0
      ? await this.commitAudited(client, context, existing, transitions, {
        UpdateExpression: `SET ${updateParts.join(', ')}`,
        ExpressionAttributeValues: expressionValues,
        ExpressionAttributeNames: names,
        ConditionExpression: 'version = :currentVersion',
      })
      : await this.dynamoDBClient.updateItem<Course>(
        client,
        context.tenantId,
        entityKey,
        `SET ${updateParts.join(', ')}`,
        expressionValues,
        'version = :currentVersion', // Optimistic locking
        names,
      );
    this.logger.debug(`updateCourse: courseId=${courseId} updated, newVersion=${updated.version}`);

    this.logger.log(`Course updated: ${courseId}`);

    // Non-blocking event
    this.eventsService.publishCourseUpdated(
      context.tenantId,
      courseId,
      schoolId,
      Object.keys(patch),
    ).catch(err => this.logger.error('Failed to publish CourseUpdated event', err));

    // Propagate course name changes to denormalized sections before returning
    // so Lambda does not freeze the execution environment mid-propagation (#1528).
    if (dto.courseName) {
      try {
        await this.propagateCourseNameToSections(
          client,
          context.tenantId,
          schoolId,
          courseId,
          dto.courseName,
          existing.courseCode,
          context.userId,
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to propagate course name to sections for course ${courseId}`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }

    return withWarnings(courseEntityToDto(updated), warnings);
  }

  /**
   * Soft-delete a course (set isActive=false)
   *
   * Does not physically remove the record to maintain referential integrity
   * with historical sections, grades, and transcripts.
   */
  async deleteCourse(
    courseId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    this.logger.debug(`deleteCourse: entry, courseId=${courseId}, schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.course(schoolId, courseId);

    const existing = await this.dynamoDBClient.getItem<Course>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!existing) {
      throw new NotFoundException(`Course ${courseId} not found`);
    }

    await this.assertNoActiveSections(context, schoolId, courseId);
    if (existing.isActive !== false) {
      await this.commitAudited(client, context, existing, [activationTransition(existing, false)], {
        UpdateExpression: 'SET isActive = :isActive, updatedAt = :updatedAt, updatedBy = :updatedBy, version = version + :inc',
        ExpressionAttributeValues: {
          ':isActive': false,
          ':updatedAt': new Date().toISOString(),
          ':updatedBy': context.userId,
          ':inc': 1,
          ':currentVersion': existing.version,
        },
        ConditionExpression: 'version = :currentVersion',
      });
    }

    this.logger.debug(`deleteCourse: courseId=${courseId}, schoolId=${schoolId} soft-deleted`);
    this.logger.log(`Course soft-deleted: ${courseId}`);

    this.eventsService.publishCourseDeleted(
      context.tenantId,
      courseId,
      schoolId,
    ).catch(err => this.logger.error('Failed to publish CourseDeleted event', err));
  }

  /** A course with an active classroom cannot be deactivated; counts every active section. */
  private async assertNoActiveSections(context: RequestContext, schoolId: string, courseId: string): Promise<void> {
    const sectionCount = await this.courseRules.countActiveSections(courseId, schoolId, context);
    this.logger.debug(`assertNoActiveSections: courseId=${courseId}, activeSections=${sectionCount}`);
    if (sectionCount > 0) {
      throw new BadRequestException({
        code: 'COURSE_HAS_ACTIVE_SECTIONS',
        message: `This course has ${sectionCount} active section${sectionCount === 1 ? '' : 's'}. Deactivate them first.`,
        meta: { sectionCount },
      });
    }
  }

  /**
   * ACAD-2.B07 (#1254.4, POL-A6 recommended default) — archiving is a
   * separate state from inactive and test records. Until the decision is
   * signed and `acadCourseArchive` is on, no course can change it.
   */
  private async assertArchiveEnabled(courseId: string, tenantId: string): Promise<void> {
    if (await academicFlagOn('acadCourseArchive', tenantId)) return;
    this.logger.warn(`updateCourse: archive change refused, acadCourseArchive off, courseId=${courseId}`);
    throw new BadRequestException({
      code: 'COURSE_ARCHIVE_NOT_ENABLED',
      message: 'Archiving courses is not enabled yet.',
    });
  }

  /**
   * ACAD-1.B07 (#1254.1), ACAD-2.B07 (#1254.4) — activation, deactivation,
   * archive and unarchive write the course and one academic audit row per
   * transition in one transaction (ACAD-1.B13). A changed version is a 409,
   * and nothing is written.
   */
  private async commitAudited(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    existing: Course,
    transitions: CourseTransition[],
    update: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown>; ExpressionAttributeNames?: Record<string, string>; ConditionExpression: string },
  ): Promise<Course> {
    const entityKey = EntityKeyBuilder.course(existing.schoolId, existing.courseId);
    try {
      await this.audit.commit(client, context, [{
        Update: { TableName: this.dynamoDBClient.getTableName(), Key: { tenantId: context.tenantId, entityKey }, ...update },
      }], transitions.map((t) => ({
        schoolId: existing.schoolId,
        target: { type: 'COURSE', id: existing.courseId },
        ...t,
      })));
    } catch (error) {
      const cancelled = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (cancelled.name === 'TransactionCanceledException' && cancelled.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({ code: 'VERSION_CONFLICT', message: 'The course changed. Refresh and retry.' });
      }
      throw error;
    }
    const saved = await this.dynamoDBClient.getItem<Course>(client, context.tenantId, entityKey, true);
    if (!saved) throw new NotFoundException(`Course ${existing.courseId} not found`);
    return saved;
  }

  /**
   * GB2.4 — the archetype's `primaryCurriculumRef` (PABSON→CDC_NCF_2076,
   * GENERIC→CCSS), or `undefined` when the archetype can't be resolved (so we
   * never force a curriculum on an anomalous tenant — the operator can set it).
   */
  private async resolveCurriculumDefault(
    tenantId: string,
  ): Promise<CurriculumRef | undefined> {
    const archetype = await this.resolveTenantArchetype(tenantId);
    if (!archetype) return undefined;
    try {
      return getArchetypeDefaults(archetype).primaryCurriculumRef;
    } catch (err) {
      this.logger.warn(
        `resolveCurriculumDefault: unknown archetype=${archetype}; leaving curriculumRef unset. err=${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return undefined;
    }
  }

  private resolveTenantArchetype(tenantId: string): Promise<string | undefined> {
    return resolveArchetypeOrDegrade(
      this.getTenantMetadataReader(),
      tenantId,
      this.logger,
      'leaving curriculumRef unset',
    );
  }

  private getTenantMetadataReader(): TenantMetadataReaderService {
    if (!this._tenantMetadataReader) {
      this._tenantMetadataReader = new TenantMetadataReaderService();
    }
    return this._tenantMetadataReader;
  }

  /**
   * Validate that all prerequisite course IDs exist within the same school.
   */
  private async validatePrerequisites(
    client: any,
    tenantId: string,
    schoolId: string,
    prerequisiteIds: string[],
  ): Promise<void> {
    const keys = prerequisiteIds.map(id => ({
      tenantId,
      entityKey: EntityKeyBuilder.course(schoolId, id),
    }));

    const courses = await this.dynamoDBClient.batchGetItems<Course>(client, keys);
    const foundIds = new Set(courses.map(c => c.courseId));

    const missing = prerequisiteIds.filter(id => !foundIds.has(id));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Prerequisite courses not found: ${missing.join(', ')}`,
      );
    }
  }

  /**
   * Propagate updated course name to every denormalized section across all
   * GSI1 pages (#1528). Awaited by `updateCourse` so Lambda does not freeze
   * mid-propagation; per-section failures are logged and isolated so remaining
   * sections still update.
   */
  private async propagateCourseNameToSections(
    client: DynamoDBDocumentClient,
    tenantId: string,
    schoolId: string,
    courseId: string,
    courseName: string,
    courseCode: string,
    userId: string,
  ): Promise<void> {
    const sections = await queryEveryPage<CourseSection>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<CourseSection>(
        client,
        'GSI1',
        GSIKeyBuilder.schoolScope(tenantId, schoolId),
        `SECTION#${courseId}#`,
        'begins_with',
        undefined,
        undefined,
        undefined,
        limit,
        true,
        startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });

    const now = new Date().toISOString();
    let updatedCount = 0;
    let failedCount = 0;

    for (const section of sections) {
      try {
        await this.dynamoDBClient.updateItem(
          client,
          tenantId,
          EntityKeyBuilder.section(schoolId, section.sectionId),
          'SET courseName = :courseName, courseCode = :courseCode, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
          {
            ':courseName': courseName,
            ':courseCode': courseCode,
            ':updatedAt': now,
            ':updatedBy': userId,
            ':zero': 0,
            ':inc': 1,
          },
          undefined,
          { '#version': 'version' },
        );
        updatedCount++;
      } catch (err: unknown) {
        failedCount++;
        this.logger.error(
          `Failed to propagate course name to section ${section.sectionId} for course ${courseId}`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }

    if (failedCount > 0) {
      this.logger.warn(
        `Propagated course name to ${updatedCount}/${sections.length} sections (${failedCount} failed) for course ${courseId}`,
      );
    } else {
      this.logger.log(
        `Propagated course name to ${updatedCount} sections for course ${courseId}`,
      );
    }
  }
}

function withWarnings(course: CourseResponseDto, warnings: CourseRuleIssue[]): CourseWriteResponseDto {
  return warnings.length > 0 ? { ...course, warnings } : course;
}

interface CourseTransition {
  action: 'COURSE_ACTIVATED' | 'COURSE_DEACTIVATED' | 'COURSE_ARCHIVED' | 'COURSE_UNARCHIVED';
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

function activationTransition(existing: Course, isActive: boolean): CourseTransition {
  return {
    action: isActive ? 'COURSE_ACTIVATED' : 'COURSE_DEACTIVATED',
    before: { isActive: existing.isActive !== false },
    after: { isActive },
  };
}
