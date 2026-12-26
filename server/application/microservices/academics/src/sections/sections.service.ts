/**
 * Sections Service - Course section management
 *
 * Manages sections (class instances) of courses. A section represents
 * a specific offering with a teacher, room, and enrollment cap.
 *
 * ARCHITECTURE: Uses application-level tenant isolation.
 * All queries use tenantId from JWT context as partition key.
 *
 * Ed-Fi Alignment:
 * - CourseSection -> Ed-Fi Section entity
 * - sectionNumber -> Ed-Fi sectionIdentifier
 * - primaryTeacherId -> Ed-Fi StaffSectionAssociation
 */

import {
  academicFlagOn, decodeKey, encodeKey, gsiItemKey, gsiKeyNames, localIsoDate, matchesSearch, queryEveryPage, queryMatches, searchTerm,
} from '@app/common-utils';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import {
  ENDED_EMPLOYMENT,
  IdentityClientService,
  type ClassPeriodResponse,
  type LocationResponse,
  type StaffResponse,
} from '../common/services/identity-client.service';
import {
  Course,
  CourseSection,
  createSectionEntity,
} from '../common/entities/course.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  CreateSectionDto,
  UpdateSectionDto,
  SectionResponseDto,
  sectionMeetings,
  validateScheduleSlot,
} from '@aibrains/shared-types';
import type { BulkCreateSectionsByGradeDto, BulkCreateSectionsByGradeResponseDto, SchoolHoursConfig, SectionRuleIssue } from '@aibrains/shared-types';
import { sectionEntityToDto } from '../common/mappers/section.mapper';
import { DataScopeService } from '../common/services/data-scope.service';
import { SectionRulesService, effectiveDateIssue, sectionRuleException } from './section-rules.service';
import { assertCourseOpen, assertSectionOpen } from '../common/section-state';
import { classTeachers, type ClassTeacherItem } from './class-teachers';
import { periodFitsShiftBell, periodsOutsideGradeBell } from './period-hours';
import { applyMeetingChange, applyStaffChange, currentStaff, meetingIssues, resolveStaff, teacherIdsOf, teachingRoleOnDate } from './section-staff';
import { schoolDay } from '../common/services/school-day';

@Injectable()
export class SectionsService {
  private readonly logger = new Logger(SectionsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly sectionRules: SectionRulesService,
  ) {}

  /**
   * Create a new section for a course
   *
   * Validates:
   * - Course exists and is active
   * - School exists in Identity service
   * - Primary teacher exists in Identity service
   * - Section number is unique within the course
   */
  async createSection(
    dto: CreateSectionDto,
    context: RequestContext,
    fixed?: { sectionId: string },
  ): Promise<SectionResponseDto> {
    this.logger.debug(`createSection: entry, schoolId=${dto.schoolId}, courseId=${dto.courseId}, sectionNumber=${dto.sectionNumber}, primaryTeacherId=${dto.primaryTeacherId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Every section is a classroom tied to a course (the Zod schema requires
    // courseId; re-assert defensively so it narrows to string for the lookup +
    // key building below).
    if (!dto.courseId) {
      throw new BadRequestException('courseId is required');
    }

    const resolvedStaff = resolveStaff(dto);
    const newInputIssues: SectionRuleIssue[] = [...resolvedStaff.issues];
    if (dto.meetings) {
      newInputIssues.push(...meetingIssues(dto.meetings, await this.sectionRules.schoolDays(dto.schoolId, context)));
    }
    if (newInputIssues.length === 0 && dto.staff) dto.coTeacherIds = teacherIdsOf(resolvedStaff.staff).coTeacherIds;

    // Validate course exists and is active
    const course = await this.dynamoDBClient.getItem<Course>(
      client,
      context.tenantId,
      EntityKeyBuilder.course(dto.schoolId, dto.courseId),
    );
    if (!course) {
      throw new NotFoundException(`Course ${dto.courseId} not found`);
    }
    if (!course.isActive) {
      throw new BadRequestException(`Course ${dto.courseId} is inactive and cannot have new sections`);
    }
    await assertCourseOpen(course, 'sections.create', context.tenantId);
    const gradeLevel = sectionGradeLevel(dto.gradeLevel, course);

    // Parallel Identity validation — Group 1: school, academic year, primary teacher
    const identityCtx = { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId };

    const [schoolExists, years, teacher] = await Promise.all([
      this.identityClient.validateSchoolExists(dto.schoolId, identityCtx),
      dto.academicYearId
        ? this.identityClient.getAcademicYears(dto.schoolId, identityCtx)
        : Promise.resolve(null),
      (dto.primaryTeacherId ? this.identityClient.getStaff(dto.primaryTeacherId, identityCtx).catch(() => null) : Promise.resolve(null)),
    ]);

    if (!schoolExists) {
      throw new NotFoundException(`School ${dto.schoolId} not found`);
    }
    if (dto.primaryTeacherId && !teacher) {
      throw new NotFoundException(`Teacher ${dto.primaryTeacherId} not found`);
    }
    if (dto.primaryTeacherId && teacher) assertCanTeach(dto.primaryTeacherId, teacher);
    if (dto.academicYearId && years) {
      const year = years.find(y => y.yearId === dto.academicYearId);
      if (!year) {
        throw new BadRequestException(`Academic year ${dto.academicYearId} not found for school ${dto.schoolId}`);
      }
      if (year.status !== 'active' && year.status !== 'planning') {
        throw new BadRequestException(`Academic year ${dto.academicYearId} is ${year.status} and cannot accept new sections`);
      }
    }

    // Parallel Identity lookups — Group 2: optional fields + co-teachers
    const conditionalPromises: Promise<any>[] = [];

    // Class period (optional)
    const periodPromiseIdx = dto.classPeriodId ? conditionalPromises.push(
      this.requireClassPeriod(dto.schoolId, dto.classPeriodId, identityCtx),
    ) - 1 : -1;

    // Location (optional)
    const locationPromiseIdx = dto.locationId ? conditionalPromises.push(
      this.requireLocation(dto.schoolId, dto.locationId, identityCtx),
    ) - 1 : -1;

    // Meeting periods other than the top-level one (#2573)
    conditionalPromises.push(
      this.requireMeetingPeriods(dto.schoolId, dto.meetings, [dto.classPeriodId], identityCtx),
    );

    // Co-teachers (optional)
    const coTeacherStartIdx = conditionalPromises.length;
    if (dto.coTeacherIds && dto.coTeacherIds.length > 0) {
      for (const coTeacherId of dto.coTeacherIds) {
        conditionalPromises.push(
          this.identityClient.getStaffIfExists(coTeacherId, identityCtx),
        );
      }
    }

    const conditionalResults = conditionalPromises.length > 0
      ? await Promise.all(conditionalPromises)
      : [];

    // Extract results
    const resolvedPeriod = periodPromiseIdx >= 0 ? conditionalResults[periodPromiseIdx] as ClassPeriodResponse : null;
    const periodName: string | undefined = resolvedPeriod?.classPeriodName;
    const locationRoomNumber: string | undefined = locationPromiseIdx >= 0
      ? (conditionalResults[locationPromiseIdx] as LocationResponse).roomNumber
      : undefined;

    if (dto.coTeacherIds && dto.coTeacherIds.length > 0) {
      for (let i = 0; i < dto.coTeacherIds.length; i++) {
        const coTeacher = conditionalResults[coTeacherStartIdx + i] as StaffResponse | null;
        if (!coTeacher) {
          throw new NotFoundException(`Co-teacher ${dto.coTeacherIds[i]} not found`);
        }
        assertCanTeach(dto.coTeacherIds[i], coTeacher);
      }
    }

    // #1752 / #1763: every period the classroom meets in must sit in its own bell's hours, else the school's.
    const periodIds = [...new Set([
      ...(dto.classPeriodId ? [dto.classPeriodId] : []),
      ...(dto.meetings ?? []).map((m) => m.classPeriodId),
    ])];
    if (periodIds.length > 0) {
      const { names, periods } = await this.sectionRules.periodDetails(dto.schoolId, context);
      const byId = new Map<string, { startTime?: string; endTime?: string }>(periods.map((p) => [p.periodId, p]));
      if (resolvedPeriod?.startTime && dto.classPeriodId) byId.set(dto.classPeriodId, resolvedPeriod);
      const timed = periodIds.filter((id) => byId.get(id)?.startTime && byId.get(id)?.endTime);
      const bells = await this.identityClient.listBellSchedules(dto.schoolId, identityCtx);
      const today = await schoolDay(this.identityClient, context);
      const schoolConfig = timed.length > 0 ? await this.identityClient.getSchoolConfiguration(dto.schoolId, identityCtx) : null;
      if (schoolConfig?.startTime && schoolConfig?.endTime) {
        const hoursConfig: SchoolHoursConfig = {
          startTime: schoolConfig.startTime,
          endTime: schoolConfig.endTime,
          schoolDays: schoolConfig.schoolDays || [1, 2, 3, 4, 5],
          periodDuration: schoolConfig.periodDuration || 45,
        };
        for (const id of timed) {
          const p = byId.get(id) as { startTime: string; endTime: string };
          const slotError = validateScheduleSlot({ startTime: p.startTime, endTime: p.endTime, dayOfWeek: 1, schoolConfig: hoursConfig });
          if (slotError && !periodFitsShiftBell({ periodId: id, startTime: p.startTime, endTime: p.endTime }, bells, today)) {
            throw new BadRequestException({
              code: 'SECTION_PERIOD_OUTSIDE_HOURS',
              message: `${names.get(id) ?? 'A class period'} falls outside school hours: ${slotError}`,
              meta: { fields: ['classPeriodId'], classPeriodId: id, periodName: names.get(id), startTime: schoolConfig.startTime, endTime: schoolConfig.endTime },
            });
          }
        }
      }
      const outside = periodsOutsideGradeBell(periodIds, gradeLevel ? [gradeLevel] : course.gradeLevels ?? [], bells, today);
      if (outside) {
        const named = outside.periodIds.map((id) => names.get(id) ?? id);
        throw new BadRequestException({
          code: 'SECTION_PERIOD_OUTSIDE_BELL',
          message: `${named.join(', ')} ${named.length === 1 ? 'is' : 'are'} not in the ${outside.bellName ?? 'bell'} this grade follows, so the class would never be timed.`,
          meta: { fields: ['classPeriodId'], classPeriodIds: outside.periodIds, ...(outside.bellName && { bellScheduleName: outside.bellName }) },
        });
      }
    }

    await this.sectionRules.assertSave(client, context, dto.schoolId, {
      courseId: dto.courseId,
      academicYearId: dto.academicYearId,
      termId: dto.termId,
      sectionNumber: dto.sectionNumber,
      staff: resolvedStaff.staff,
      locationId: dto.locationId,
      roomId: dto.roomId,
      meetings: dto.meetings ?? (dto.classPeriodId ? (await this.sectionRules.schoolDays(dto.schoolId, context))
        .map((dayOfWeek) => ({ dayOfWeek, classPeriodId: dto.classPeriodId as string })) : []),
    }, newInputIssues, resolvedStaff.legacyDuplicates, 'sections.create');

    const now = new Date().toISOString();
    const sectionId = fixed?.sectionId ?? uuid();
    const primaryTeacherName = teacher ? [teacher.firstName, teacher.lastSurname].filter(Boolean).join(' ') : undefined;

    const section = createSectionEntity(
      context.tenantId,
      sectionId,
      dto.schoolId,
      {
        courseId: dto.courseId,
        academicYearId: dto.academicYearId,
        termId: dto.termId,
        courseCode: course.courseCode,
        courseName: course.courseName,
        subjectArea: course.subjectArea,
        sectionNumber: dto.sectionNumber,
        sectionName: dto.sectionName,
        ...(gradeLevel ? { gradeLevel } : {}),
        primaryTeacherId: dto.primaryTeacherId,
        primaryTeacherName,
        coTeacherIds: dto.coTeacherIds,
        roomId: dto.roomId,
        locationId: dto.locationId,
        classPeriodId: dto.classPeriodId,
        periodName,
        locationRoomNumber,
        courseOfferingId: dto.courseOfferingId,
        maxEnrollment: dto.maxEnrollment,
        ...(dto.staff && { staff: resolvedStaff.staff }),
        ...(dto.meetings && { meetings: dto.meetings }),
        ...(dto.educationalEnvironment && { educationalEnvironment: dto.educationalEnvironment }),
        ...(dto.instructionLanguage && { instructionLanguage: dto.instructionLanguage }),
        ...(dto.keepsDailyRegister !== undefined && { keepsDailyRegister: dto.keepsDailyRegister }),
        currentEnrollment: 0,
        isActive: true,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      },
    );

    if (fixed) await this.dynamoDBClient.putItem(client, section, 'attribute_not_exists(entityKey)');
    else await this.dynamoDBClient.putItem(client, section);
    this.logger.debug(`createSection: section persisted, sectionId=${sectionId}, courseId=${dto.courseId}, schoolId=${dto.schoolId}`);

    this.logger.log(
      `Section created: ${course.courseCode}-${dto.sectionNumber} (${sectionId})`,
    );

    this.eventsService.publishSectionCreated(
      context.tenantId,
      sectionId,
      dto.courseId,
      dto.schoolId,
      dto.sectionNumber,
    ).catch(err => this.logger.error('Failed to publish SectionCreated event', err));

    return sectionEntityToDto(section);
  }

  /** #2573 — identity answers 404 with null; any other lookup failure passes through. */
  private async requireClassPeriod(
    schoolId: string,
    classPeriodId: string,
    context: Parameters<IdentityClientService['getClassPeriod']>[2],
  ): Promise<ClassPeriodResponse> {
    const period = await this.identityClient.getClassPeriod(schoolId, classPeriodId, context);
    if (!period) {
      throw new NotFoundException({ code: 'CLASS_PERIOD_NOT_FOUND', message: `Class period ${classPeriodId} not found` });
    }
    return period;
  }

  /** #2573 — every period a meeting names, except those in `checked`, must exist; each is read once. */
  private async requireMeetingPeriods(
    schoolId: string,
    meetings: ReadonlyArray<{ classPeriodId: string }> | undefined,
    checked: ReadonlyArray<string | undefined>,
    context: Parameters<IdentityClientService['getClassPeriod']>[2],
  ): Promise<void> {
    const ids = new Set((meetings ?? []).map((m) => m.classPeriodId).filter((id) => id && !checked.includes(id)));
    await Promise.all([...ids].map((id) => this.requireClassPeriod(schoolId, id, context)));
  }

  private async requireLocation(
    schoolId: string,
    locationId: string,
    context: Parameters<IdentityClientService['getLocation']>[2],
  ): Promise<LocationResponse> {
    const location = await this.identityClient.getLocation(schoolId, locationId, context);
    if (!location) {
      throw new NotFoundException({ code: 'LOCATION_NOT_FOUND', message: `Location ${locationId} not found` });
    }
    return location;
  }

  /**
   * Creates `count` classrooms (A, B, C, ...) of a grade from the one course
   * that carries it, each through createSection so every rule still applies.
   * Letters already used for the course and year are returned as `existing`.
   */
  async bulkCreateByGrade(
    dto: BulkCreateSectionsByGradeDto,
    context: RequestContext,
  ): Promise<BulkCreateSectionsByGradeResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const candidates = dto.courseId
      ? [await this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(dto.schoolId, dto.courseId))]
      : await queryEveryPage<Course>(async (startKey, limit) => {
        const page = await this.dynamoDBClient.queryGSI<Course>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId), 'COURSE#', 'begins_with',
          'entityType = :entityType AND contains(gradeLevels, :gradeLevel) AND (attribute_not_exists(isActive) OR isActive = :live) AND (attribute_not_exists(archived) OR archived = :notArchived)',
          { ':entityType': 'COURSE', ':gradeLevel': dto.gradeLevel, ':live': true, ':notArchived': false },
          undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      });
    const courses = candidates.filter((c): c is Course => !!c && c.isActive !== false && (c.gradeLevels ?? []).includes(dto.gradeLevel));
    if (courses.length === 0) {
      throw new NotFoundException({
        code: 'BULK_SECTIONS_COURSE_NOT_FOUND',
        message: `No active course carries grade ${dto.gradeLevel}`,
        meta: { gradeLevel: dto.gradeLevel, ...(dto.courseId && { courseId: dto.courseId }) },
      });
    }
    if (courses.length > 1) {
      throw new ConflictException({
        code: 'BULK_SECTIONS_COURSE_AMBIGUOUS',
        message: `More than one course carries grade ${dto.gradeLevel}; send courseId`,
        meta: { gradeLevel: dto.gradeLevel, courseIds: courses.map((c) => c.courseId) },
      });
    }
    const course = courses[0];
    const taken = await this.listSections(dto.schoolId, context, 500, undefined, { courseId: course.courseId, academicYearId: dto.academicYearId });
    const byNumber = new Map(taken.items.map((s) => [s.sectionNumber.trim().toUpperCase(), s]));
    const out: BulkCreateSectionsByGradeResponseDto = { courseId: course.courseId, gradeLevel: dto.gradeLevel, created: [], existing: [] };
    for (let i = 0; i < dto.count; i++) {
      const sectionNumber = String.fromCharCode(65 + i);
      const found = byNumber.get(sectionNumber);
      if (found) {
        out.existing.push({ sectionId: found.sectionId, sectionNumber });
        continue;
      }
      const made = await this.createSection({
        courseId: course.courseId,
        schoolId: dto.schoolId,
        academicYearId: dto.academicYearId,
        sectionNumber,
        gradeLevel: dto.gradeLevel,
        maxEnrollment: dto.maxEnrollment,
        ...(dto.primaryTeacherId && { primaryTeacherId: dto.primaryTeacherId }),
      }, context);
      out.created.push({ sectionId: made.sectionId, sectionNumber });
    }
    return out;
  }

  /**
   * Get a section by ID
   */
  async getSection(
    sectionId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<SectionResponseDto> {
    this.logger.debug(`getSection: entry, sectionId=${sectionId}, schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const section = await this.dynamoDBClient.getItem<CourseSection>(
      client,
      context.tenantId,
      EntityKeyBuilder.section(schoolId, sectionId),
    );

    // A legacy homeroom Section row (no courseId, old SECTION#HOMEROOM# key) must
    // not surface as a classroom — mirror the list/count paths' attribute_exists(courseId)
    // guard so the by-id read is defended uniformly and 404s instead of returning
    // a courseless DTO.
    if (!section || !section.courseId) {
      this.logger.debug(`getSection: not found or legacy-courseless, sectionId=${sectionId}`);
      throw new NotFoundException(`Section ${sectionId} not found`);
    }

    this.logger.debug(`getSection: found, sectionId=${sectionId}, courseId=${section.courseId}`);
    return sectionEntityToDto(section);
  }

  /**
   * The open classrooms of a school year, for placing imported students by
   * grade and section name. Not scoped to the caller: the import's own
   * enrollment applies the caller's scope to each classroom it joins.
   */
  async openClassroomsInYear(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
  ): Promise<Array<Pick<CourseSection, 'sectionId' | 'gradeLevel' | 'sectionName' | 'sectionNumber'>>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const sections = await queryEveryPage<CourseSection>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
        'attribute_exists(courseId) AND isActive = :live AND academicYearId = :year',
        { ':live': true, ':year': academicYearId },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return sections
      .filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && s.status !== 'closed')
      .map((s) => ({ sectionId: s.sectionId, gradeLevel: s.gradeLevel, sectionName: s.sectionName, sectionNumber: s.sectionNumber }));
  }

  /**
   * #2376: who is class teacher of which classes in a school year (the current
   * one unless named), as of today, or for another year as of the day nearest
   * today inside it. School-wide on purpose: staff read it about colleagues,
   * so a Teacher's section scope does not narrow it. Off (404) until
   * `acadClassTeacherRead` is on.
   */
  async listClassTeachers(
    schoolId: string,
    context: RequestContext,
    filters: { academicYearId?: string; staffId?: string } = {},
  ): Promise<{ academicYearId: string | null; items: ClassTeacherItem[] }> {
    if (!(await academicFlagOn('acadClassTeacherRead', context.tenantId))) {
      throw new NotFoundException({ code: 'CLASS_TEACHER_READ_DISABLED', message: 'The class teacher list is not turned on for this school', meta: { flag: 'acadClassTeacherRead' } });
    }
    const currentYearId = (await this.identityClient.getCurrentAcademicYear(schoolId, context))?.yearId;
    const academicYearId = filters.academicYearId ?? currentYearId;
    if (!academicYearId) return { academicYearId: null, items: [] };
    let date = localIsoDate(await this.identityClient.getTenantTimezone(context));
    if (academicYearId !== currentYearId) {
      const year = await this.identityClient.getAcademicYear(schoolId, academicYearId, context);
      if (!year?.startDate || !year.endDate) {
        throw new BadRequestException({ code: 'ACADEMIC_YEAR_DATES_MISSING', message: 'That school year has no start and end date', meta: { fields: ['academicYearId'] } });
      }
      const [start, end] = [year.startDate.slice(0, 10), year.endDate.slice(0, 10)];
      date = date < start ? start : date > end ? end : date;
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<CourseSection>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
        'attribute_exists(courseId) AND isActive = :live AND academicYearId = :year',
        { ':live': true, ':year': academicYearId },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const sections = rows.filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && s.status !== 'closed');
    const courseIds = [...new Set(sections.filter((s) => !s.gradeLevel).map((s) => s.courseId!))];
    const courses = courseIds.length
      ? await this.dynamoDBClient.batchGetItems<Course>(
        client,
        courseIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.course(schoolId, id) })),
      )
      : [];
    const items = classTeachers(sections, new Map(courses.map((c) => [c.courseId, c.gradeLevels ?? []])), date);
    return { academicYearId, items: filters.staffId ? items.filter((i) => i.staffId === filters.staffId) : items };
  }

  /**
   * #1628 R4B-1: the open classrooms the caller teaches on `date`, by the shared
   * `teachingRoleOnDate` rule, within the caller's scope. A caller with no staff
   * record (an admin who teaches nothing) gets none. Not paged: one teacher's
   * classrooms.
   */
  async listTaughtSections(
    schoolId: string,
    requestedDate: string | undefined,
    context: RequestContext,
    academicYearId?: string,
  ): Promise<PaginatedResult<SectionResponseDto>> {
    const date = requestedDate ?? localIsoDate(await this.identityClient.getTenantTimezone(context));
    const { staffId } = await this.identityClient.getOwnStaffId(context.userId, context);
    if (!staffId) return { items: [], hasMore: false, total: 0 };
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [scope, sections] = await Promise.all([
      this.dataScopeService.resolveScope(context.userId, schoolId, context),
      queryEveryPage<CourseSection>(async (startKey, pageSize) => {
        const r = await this.dynamoDBClient.queryGSI<CourseSection>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
          `attribute_exists(courseId) AND isActive = :live${academicYearId ? ' AND academicYearId = :year' : ''}`,
          { ':live': true, ...(academicYearId && { ':year': academicYearId }) },
          undefined, pageSize, true, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }),
    ]);
    const items = sections
      .filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && s.status !== 'closed')
      .filter((s) => scope.type !== 'section' || this.dataScopeService.isSectionInScope(scope, s.sectionId))
      .flatMap((s) => {
        const teachingRole = teachingRoleOnDate(s, staffId, date);
        return teachingRole ? [{ ...sectionEntityToDto(s), teachingRole }] : [];
      });
    return { items, hasMore: false, total: items.length };
  }

  /**
   * List sections for a school, optionally filtered by courseId
   */
  async listSections(
    schoolId: string,
    context: RequestContext,
    limit: number = 50,
    cursor?: string,
    filters?: {
      courseId?: string;
      teacherId?: string;
      academicYearId?: string;
      isActive?: boolean;
      /** ACAD-3.B06: open (default for no row status) or closed. */
      status?: 'open' | 'closed';
      /** Section, course or teacher name, or course code; case- and diacritic-insensitive. */
      search?: string;
    },
  ): Promise<PaginatedResult<SectionResponseDto>> {
    this.logger.debug(`listSections: entry, schoolId=${schoolId}, limit=${limit}, hasCursor=${!!cursor}, filters=${JSON.stringify(filters || {})}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    let exclusiveStartKey: Record<string, any> | undefined;
    if (cursor) {
      try {
        exclusiveStartKey = JSON.parse(Buffer.from(cursor, 'base64').toString());
      } catch {
        // Invalid cursor, ignore
      }
    }

    const filterParts: string[] = [];
    const expressionValues: Record<string, any> = {};

    // Exclude legacy homeroom Section rows (written before the attendance
    // realignment with no courseId — keyed under the old SECTION#HOMEROOM#
    // sentinel). Every real classroom carries a courseId, so this transitional
    // guard keeps orphaned homeroom rows out of every section list/count even
    // before the one-time data cleanup runs. Applies to all three query paths
    // below since they share filterParts.
    filterParts.push('attribute_exists(courseId)');

    if (filters?.courseId) {
      filterParts.push('courseId = :courseId');
      expressionValues[':courseId'] = filters.courseId;
    }

    if (filters?.teacherId) {
      filterParts.push('primaryTeacherId = :teacherId');
      expressionValues[':teacherId'] = filters.teacherId;
    }

    if (filters?.academicYearId) {
      filterParts.push('academicYearId = :academicYearId');
      expressionValues[':academicYearId'] = filters.academicYearId;
    }

    if (filters?.isActive !== undefined) {
      filterParts.push('isActive = :isActive');
      expressionValues[':isActive'] = filters.isActive;
    } else {
      filterParts.push('(attribute_not_exists(isActive) OR isActive <> :deleted)');
      expressionValues[':deleted'] = false;
    }

    const expressionNames: Record<string, string> | undefined = filters?.status ? { '#status': 'status' } : undefined;
    if (filters?.status) {
      filterParts.push(filters.status === 'closed' ? '#status = :closed' : '(attribute_not_exists(#status) OR #status <> :closed)');
      expressionValues[':closed'] = 'closed';
    }

    // When no schoolId but teacherId is provided, query base table across all schools
    if (!schoolId && filters?.teacherId) {
      const result = await this.dynamoDBClient.query<CourseSection>(
        client,
        context.tenantId,
        'SECTION#',
        filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
        Object.keys(expressionValues).length > 0 ? expressionValues : undefined,
        expressionNames,
        limit,
      );
      this.logger.debug(`listSections: cross-school teacher query, resultCount=${result.items.length}, hasMore=${result.hasMore}`);
      return {
        items: result.items.map(sectionEntityToDto),
        lastEvaluatedKey: result.lastEvaluatedKey,
        hasMore: result.hasMore,
      };
    }

    // Resolve data scope for row-level security (Teacher → their sections only)
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);

    const term = searchTerm(filters?.search);
    // #1807: a teacher's classes are filtered in memory, so the page is filled with matches;
    // a Limit-sized read of the school would come back empty with hasMore.
    const scoped = scope.type === 'section';
    if (term || scoped) {
      const page = await queryMatches<CourseSection>({
        read: async (startKey, pageSize) => {
          const r = await this.dynamoDBClient.queryGSI<CourseSection>(
            client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
            filterParts.join(' AND '),
            Object.keys(expressionValues).length > 0 ? expressionValues : undefined,
            expressionNames, pageSize, true, startKey,
          );
          return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
        },
        keyOf: (s) => gsiItemKey('GSI1', s),
        match: (s) =>
          (scope.type !== 'section' || this.dataScopeService.isSectionInScope(scope, s.sectionId)) &&
          (!term || matchesSearch(term, s.sectionName, s.sectionNumber, s.courseName, s.courseCode, s.primaryTeacherName)),
        limit,
        startKey: decodeKey(cursor, {
          expected: { tenantId: context.tenantId, gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId) },
          keys: gsiKeyNames('GSI1'),
        }),
      });
      return {
        items: page.items.map(sectionEntityToDto),
        lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
        hasMore: page.hasMore,
        ...(page.partial ? { partial: true } : {}),
        ...(scoped && !term && !cursor && !page.hasMore ? { total: page.items.length } : {}),
      };
    }

    // Dense page: DDB applies Limit before the FilterExpression, so a plain
    // queryGSI over a partition full of soft-deleted section tombstones returns
    // a near-empty page + hasMore=true. queryGSIFilled drains until the page is
    // filled (or the partition is exhausted).
    // Authoritative total — first page only (client reads pages[0].total).
    // A filtered Query counts after the Limit, so item count understates the
    // match count; a COUNT pass over the same key + filter is cheap and correct.
    const countTotal = async (): Promise<number | undefined> => {
      if (cursor) return undefined;
      try {
        return await this.dynamoDBClient.countGSI(
          client,
          'GSI1',
          GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
          'SECTION#',
          'begins_with',
          filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
          Object.keys(expressionValues).length > 0 ? expressionValues : undefined,
          expressionNames,
        );
      } catch (err) {
        this.logger.warn(
          `listSections: authoritative total unavailable for schoolId=${schoolId} — ${(err as Error).message}; continuing without total`,
        );
        return undefined;
      }
    };
    const [result, total] = await Promise.all([
      this.dynamoDBClient.queryGSIFilled<CourseSection>(
        client,
        'GSI1',
        GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        'SECTION#',
        'begins_with',
        filterParts.length > 0 ? filterParts.join(' AND ') : undefined,
        Object.keys(expressionValues).length > 0 ? expressionValues : undefined,
        expressionNames,
        limit,
        true,
        exclusiveStartKey,
      ),
      countTotal(),
    ]);

    this.logger.debug(`listSections: resultCount=${result.items.length}, hasMore=${result.hasMore}, total=${total ?? 'n/a'}`);
    return {
      items: result.items.map(sectionEntityToDto),
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      total,
    };
  }

  /**
   * Update a section
   */
  async updateSection(
    sectionId: string,
    schoolId: string,
    dto: UpdateSectionDto,
    context: RequestContext,
  ): Promise<SectionResponseDto> {
    this.logger.debug(`updateSection: entry, sectionId=${sectionId}, schoolId=${schoolId}, updatedFields=${Object.keys(dto).join(',')}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.section(schoolId, sectionId);

    const existing = await this.dynamoDBClient.getItem<CourseSection>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!existing) {
      throw new NotFoundException(`Section ${sectionId} not found`);
    }
    if (dto.expectedVersion === undefined) {
      this.logger.warn(`updateSection: no expectedVersion, sectionId=${sectionId}; last write wins`);
    } else if (dto.expectedVersion !== (existing.version ?? 0)) {
      throw sectionVersionConflict(sectionId, existing.version ?? 0);
    }

    await assertSectionOpen(this.dynamoDBClient, context, schoolId, sectionId, 'sections.update', existing);
    const effectiveDate = dto.effectiveDate ?? (await schoolDay(this.identityClient, context));
    const storedStaff = currentStaff(existing);
    const resolvedStaff = resolveStaff(dto, storedStaff);
    const newInputIssues: SectionRuleIssue[] = [...resolvedStaff.issues, ...effectiveDateIssue(dto.effectiveDate)];
    if (dto.meetings) {
      newInputIssues.push(...meetingIssues(dto.meetings, await this.sectionRules.schoolDays(schoolId, context)));
    }
    if (newInputIssues.length) throw sectionRuleException(newInputIssues[0]);
    const staffChange = applyStaffChange(storedStaff, resolvedStaff.staff, existing.staffHistory ?? [], effectiveDate);
    const meetingChange = applyMeetingChange(existing, dto, effectiveDate);
    const nextTeachers = teacherIdsOf(staffChange.staff);
    if (staffChange.changed) dto.primaryTeacherId = nextTeachers.primaryTeacherId;
    if (dto.staff) {
      const added = staffChange.staff.filter((s) => !storedStaff.some((o) => o.staffId === s.staffId));
      const identityCtx = { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId };
      const found = await Promise.all(added.map((s) => this.identityClient.getStaffIfExists(s.staffId, identityCtx)));
      const missing = added.find((_, i) => !found[i]);
      if (missing) throw new NotFoundException(`Staff member ${missing.staffId} not found`);
      added.forEach((s, i) => assertCanTeach(s.staffId, found[i]!));
    }
    const timetableTouched = staffChange.changed || meetingChange.changed || (dto.locationId !== undefined && dto.locationId !== existing.locationId)
      || (dto.roomId !== undefined && dto.roomId !== existing.roomId);

    // Resolve teacher name if teacher changed
    let newTeacherName: string | undefined;
    if (dto.primaryTeacherId && dto.primaryTeacherId !== existing.primaryTeacherId) {
      let teacher;
      try {
        teacher = await this.identityClient.getStaff(
          dto.primaryTeacherId,
          { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId },
        );
      } catch {
        throw new NotFoundException(`Teacher ${dto.primaryTeacherId} not found`);
      }
      assertCanTeach(dto.primaryTeacherId, teacher);
      newTeacherName = `${teacher.firstName} ${teacher.lastSurname}`;
    }

    // Resolve period name when period changes
    let newPeriodName: string | undefined;
    if (dto.classPeriodId && dto.classPeriodId !== existing.classPeriodId) {
      const period = await this.requireClassPeriod(
        schoolId, dto.classPeriodId,
        { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId },
      );
      newPeriodName = period.classPeriodName;
    }
    // #2573 — and every period a meeting newly names.
    await this.requireMeetingPeriods(
      schoolId, dto.meetings,
      [dto.classPeriodId, existing.classPeriodId, ...(existing.meetings ?? []).map((m) => m.classPeriodId)],
      { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId },
    );

    // Resolve location room number when location changes
    let newLocationRoomNumber: string | undefined;
    if (dto.locationId && dto.locationId !== existing.locationId) {
      const location = await this.requireLocation(
        schoolId, dto.locationId,
        { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId },
      );
      newLocationRoomNumber = location.roomNumber;
    }

    const numberChanged = !!dto.sectionNumber && dto.sectionNumber !== existing.sectionNumber;
    if (numberChanged || timetableTouched) {
      const schoolDays = timetableTouched ? await this.sectionRules.schoolDays(schoolId, context) : [];
      await this.sectionRules.assertSave(client, context, schoolId, {
        sectionId,
        courseId: existing.courseId,
        academicYearId: existing.academicYearId,
        termId: dto.termId ?? existing.termId,
        sectionNumber: numberChanged ? dto.sectionNumber : undefined,
        staff: staffChange.staff,
        locationId: dto.locationId ?? existing.locationId,
        roomId: dto.roomId ?? existing.roomId,
        meetings: timetableTouched ? sectionMeetings(meetingChange, schoolDays) : [],
      }, [], resolvedStaff.legacyDuplicates, 'sections.update');
    }

    // Capacity can't shrink below the students already assigned.
    if (dto.maxEnrollment !== undefined && dto.maxEnrollment < existing.currentEnrollment) {
      throw new BadRequestException(
        `Cannot set capacity to ${dto.maxEnrollment}; ${existing.currentEnrollment} students are already assigned`,
      );
    }

    const now = new Date().toISOString();
    const updateParts: string[] = [
      'updatedAt = :updatedAt',
      'updatedBy = :updatedBy',
      'version = if_not_exists(version, :zero) + :inc',
    ];
    const expressionValues: Record<string, any> = {
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
      ':zero': 0,
      ...(existing.version !== undefined && { ':currentVersion': existing.version }),
    };

    const updateableFields: Array<{ key: keyof UpdateSectionDto; reserved?: boolean }> = [
      { key: 'sectionNumber' },
      { key: 'sectionName' },
      { key: 'roomId' },
      { key: 'locationId' },
      { key: 'courseOfferingId' },
      { key: 'maxEnrollment' },
      { key: 'termId' },
      { key: 'educationalEnvironment' },
      { key: 'instructionLanguage' },
      { key: 'keepsDailyRegister' },
    ];

    if (dto.gradeLevel !== undefined) {
      const course = existing.courseId
        ? await this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, existing.courseId))
        : null;
      updateParts.push('gradeLevel = :gradeLevel');
      expressionValues[':gradeLevel'] = sectionGradeLevel(dto.gradeLevel, course);
    }

    for (const field of updateableFields) {
      const value = dto[field.key];
      if (value !== undefined) {
        const attrName = field.key as string;
        updateParts.push(`${attrName} = :${attrName}`);
        expressionValues[`:${attrName}`] = value;
      }
    }

    if (staffChange.changed) {
      Object.assign(expressionValues, {
        ':staff': staffChange.staff,
        ':staffHistory': staffChange.staffHistory,
        ':primaryTeacherId': nextTeachers.primaryTeacherId,
        ':coTeacherIds': nextTeachers.coTeacherIds,
      });
      updateParts.push('staff = :staff', 'staffHistory = :staffHistory', 'primaryTeacherId = :primaryTeacherId', 'coTeacherIds = :coTeacherIds');
    }
    if (meetingChange.changed) {
      Object.assign(expressionValues, {
        ':meetings': meetingChange.meetings,
        ':meetingsBeginDate': meetingChange.meetingsBeginDate,
        ':meetingHistory': meetingChange.meetingHistory,
      });
      updateParts.push('meetings = :meetings', 'meetingsBeginDate = :meetingsBeginDate', 'meetingHistory = :meetingHistory');
      if (meetingChange.classPeriodId !== undefined) {
        expressionValues[':classPeriodId'] = meetingChange.classPeriodId;
        updateParts.push('classPeriodId = :classPeriodId');
      }
    }

    // Denormalize teacher name when teacher changes
    if (newTeacherName) {
      updateParts.push('primaryTeacherName = :primaryTeacherName');
      expressionValues[':primaryTeacherName'] = newTeacherName;
    }

    // Denormalize period name when period changes
    if (newPeriodName) {
      updateParts.push('periodName = :periodName');
      expressionValues[':periodName'] = newPeriodName;
    }

    // Denormalize location room number when location changes
    if (newLocationRoomNumber) {
      updateParts.push('locationRoomNumber = :locationRoomNumber');
      expressionValues[':locationRoomNumber'] = newLocationRoomNumber;
    }

    // Update GSI1SK if sectionNumber changed. Guard on courseId so a legacy
    // courseless row never rebuilds the key as `SECTION#undefined#...` (every
    // real classroom has a courseId; this matches the uniqueness-check guard above).
    if (dto.sectionNumber && existing.courseId) {
      updateParts.push('gsi1sk = :gsi1sk');
      expressionValues[':gsi1sk'] = `SECTION#${existing.courseId}#${dto.sectionNumber}`;
    }

    let updated: CourseSection;
    try {
      updated = await this.dynamoDBClient.updateItem<CourseSection>(
        client,
        context.tenantId,
        entityKey,
        `SET ${updateParts.join(', ')}`,
        expressionValues,
        existing.version !== undefined ? 'version = :currentVersion' : 'attribute_not_exists(version)',
      );
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') throw sectionVersionConflict(sectionId);
      throw err;
    }

    this.logger.debug(`updateSection: persisted, sectionId=${sectionId}, newVersion=${(existing.version || 0) + 1}`);
    this.logger.log(`Section updated: ${sectionId}`);

    this.eventsService.publishSectionUpdated(
      context.tenantId,
      sectionId,
      existing.courseId,
      schoolId,
      Object.keys(dto),
    ).catch(err => this.logger.error('Failed to publish SectionUpdated event', err));

    return sectionEntityToDto(updated);
  }

  /**
   * Soft-delete a section (set isActive=false)
   */
  async deleteSection(
    sectionId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    this.logger.debug(`deleteSection: entry, sectionId=${sectionId}, schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.section(schoolId, sectionId);

    const existing = await this.dynamoDBClient.getItem<CourseSection>(
      client,
      context.tenantId,
      entityKey,
    );

    if (!existing) {
      throw new NotFoundException(`Section ${sectionId} not found`);
    }

    if (existing.currentEnrollment > 0) {
      this.logger.debug(`deleteSection: blocked, sectionId=${sectionId}, currentEnrollment=${existing.currentEnrollment}`);
      throw new BadRequestException(
        `Cannot delete section with ${existing.currentEnrollment} enrolled students. Remove all enrollments first.`,
      );
    }

    const now = new Date().toISOString();

    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      entityKey,
      'SET isActive = :isActive, updatedAt = :updatedAt, updatedBy = :updatedBy, version = version + :inc',
      {
        ':isActive': false,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
      },
    );

    this.logger.debug(`deleteSection: soft-deleted, sectionId=${sectionId}, courseId=${existing.courseId}, schoolId=${schoolId}`);
    this.logger.log(`Section soft-deleted: ${sectionId}`);

    this.eventsService.publishSectionDeleted(
      context.tenantId,
      sectionId,
      existing.courseId,
      schoolId,
    ).catch(err => this.logger.error('Failed to publish SectionDeleted event', err));
  }

  /**
   * Propagate teacher name changes to all sections assigned to a teacher.
   * Called when a staff member's name is updated in the Identity service.
   * Best-effort — failures are logged but don't block.
   */
  async propagateTeacherName(
    teacherId: string,
    teacherName: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<number> {
    this.logger.debug(`propagateTeacherName: entry, teacherId=${teacherId}, schoolId=${schoolId}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Query all sections in this school
    const result = await this.dynamoDBClient.queryGSI<CourseSection>(
      client,
      'GSI1',
      GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      'SECTION#',
      'begins_with',
      'primaryTeacherId = :teacherId',
      { ':teacherId': teacherId },
      undefined,
      500,
    );

    this.logger.debug(`propagateTeacherName: sectionsFound=${result.items.length}, teacherId=${teacherId}, schoolId=${schoolId}`);

    const now = new Date().toISOString();
    let updated = 0;

    for (const section of result.items) {
      try {
        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          EntityKeyBuilder.section(schoolId, section.sectionId),
          'SET primaryTeacherName = :name, updatedAt = :updatedAt',
          {
            ':name': teacherName,
            ':updatedAt': now,
          },
        );
        updated++;
      } catch (err: any) {
        this.logger.error(`Failed to propagate teacher name to section ${section.sectionId}`, err);
      }
    }

    this.logger.debug(`propagateTeacherName: completed, updatedCount=${updated}, totalSections=${result.items.length}, teacherId=${teacherId}`);
    this.logger.log(`Propagated teacher name to ${updated} sections for teacher ${teacherId}`);
    return updated;
  }
}

/** #1720 — the classroom changed since the editor read it. */
/** Only a person still employed can be newly given a classroom; one already on it is left as the school set it. */
export function assertCanTeach(staffId: string, staff: Pick<StaffResponse, 'employmentStatus'>): void {
  if (!ENDED_EMPLOYMENT.has(staff.employmentStatus)) return;
  throw new ConflictException({
    code: 'STAFF_EMPLOYMENT_ENDED',
    message: 'This staff member has left and cannot be given a classroom',
    staffId,
    employmentStatus: staff.employmentStatus,
  });
}

function sectionVersionConflict(sectionId: string, currentVersion?: number): ConflictException {
  return new ConflictException({
    code: 'SECTION_VERSION_CONFLICT',
    message: 'Someone else changed this classroom since you opened it. Reload it and make your change again.',
    meta: { sectionId, ...(currentVersion !== undefined && { currentVersion }) },
  });
}

/**
 * #1758 — a classroom's grade must be one of its course's grades. With none
 * sent, a single-grade course gives its grade; a multi-grade one leaves it unset.
 */
export function sectionGradeLevel(requested: string | undefined, course: Pick<Course, 'gradeLevels'> | null): string | undefined {
  const grades = course?.gradeLevels ?? [];
  if (requested === undefined) return grades.length === 1 ? grades[0] : undefined;
  const match = grades.find((g) => g.toLowerCase() === requested.trim().toLowerCase());
  if (!match) {
    throw new BadRequestException({
      code: 'SECTION_GRADE_NOT_IN_COURSE',
      message: `Grade ${requested} is not one of the course's grades (${grades.join(', ') || 'none'})`,
      meta: { fields: ['gradeLevel'], gradeLevels: grades },
    });
  }
  return match;
}
