/**
 * A whole class in one save (POST /academics/sections?mode=add-class).
 *
 * One classroom per subject of the copied class, with that subject's teacher.
 * The daily-register classroom takes the chosen class teacher, never the copied
 * class's one. The timetable and co-teachers are not copied.
 *
 * All classrooms are written in one transaction with a `CLASS#` item for the
 * grade and letter: it stops two people adding the same class at once and
 * answers a repeat of the same request.
 * Behind the academics flag `acadAddClass`.
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { v4 as uuid } from 'uuid';
import { academicFlagOn } from '@app/common-utils';
import type { AddClassDto, AddClassResult } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService, type StaffResponse } from '../common/services/identity-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { Course, CourseSection, EntityKeyBuilder, RequestContext, createSectionEntity } from '../common/entities';
import { sectionEntityToDto } from '../common/mappers/section.mapper';
import { assertCourseOpen } from '../common/section-state';
import { SectionRulesService, sectionRuleException } from './section-rules.service';
import { assertCanTeach } from './sections.service';
import { gradeOf, sectionLetter } from './class-teachers';
import { staffOnDate } from './section-staff';
import { schoolDay } from '../common/services/school-day';

/** A DynamoDB transaction takes 100 items; one is the class item. */
export const ADD_CLASS_MAX_SUBJECTS = 99;

interface ClassItem {
  tenantId: string;
  entityKey: string;
  entityType: 'CLASS_ADD';
  requestId: string;
  bodyHash: string;
  result: Omit<AddClassResult, 'replayed'>;
  createdAt: string;
  createdBy: string;
}

/** "B" → "C", "7B" → "7C", "Science 7 B" → "Science 7 C": the last standing occurrence of the letter. */
export function renameLetter(value: string, from: string, to: string): string {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...value.matchAll(new RegExp(`(?<!\\p{L})${escaped}(?![\\p{L}\\p{N}])`, 'giu'))];
  const last = matches[matches.length - 1];
  if (!last) return value;
  return `${value.slice(0, last.index)}${to}${value.slice(last.index! + last[0].length)}`;
}

@Injectable()
export class SectionAddClassService {
  private readonly logger = new Logger(SectionAddClassService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly sectionRules: SectionRulesService,
    private readonly events: AcademicsEventsService,
  ) {}

  async addClass(dto: AddClassDto, context: RequestContext): Promise<AddClassResult> {
    if (!(await academicFlagOn('acadAddClass', context.tenantId))) {
      throw new NotFoundException({ code: 'ADD_CLASS_DISABLED', message: 'Not found' });
    }
    await this.assertAdminOrPrincipal(dto.schoolId, context);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const letter = dto.sectionLetter.toUpperCase();
    const from = dto.copyFromSectionLetter.toUpperCase();
    const classKey = `CLASS#${dto.schoolId}#${dto.academicYearId}#${dto.gradeLevel}#${letter}`;
    const bodyHash = createHash('sha256').update(JSON.stringify([
      dto.gradeLevel, letter, from, dto.classTeacherId ?? null, dto.maxEnrollment, dto.locationId ?? null,
    ])).digest('hex');

    const readClassItem = () => this.dynamoDBClient.getItem<ClassItem>(client, context.tenantId, classKey, true);
    const seen = await readClassItem();
    if (seen?.requestId === dto.requestId) return this.replay(seen, bodyHash);

    const identity = { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId };
    const [schoolExists, years, classTeacher, location, yearRows] = await Promise.all([
      this.identityClient.validateSchoolExists(dto.schoolId, identity),
      this.identityClient.getAcademicYears(dto.schoolId, identity),
      dto.classTeacherId ? this.identityClient.getStaffIfExists(dto.classTeacherId, identity) : Promise.resolve(null),
      dto.locationId ? this.identityClient.getLocation(dto.schoolId, dto.locationId, identity) : Promise.resolve(null),
      this.sectionRules.yearSections(client, context, dto.schoolId, dto.academicYearId),
    ]);
    if (!schoolExists) throw new NotFoundException(`School ${dto.schoolId} not found`);
    const year = years.find((y) => y.yearId === dto.academicYearId);
    if (!year) throw new BadRequestException(`Academic year ${dto.academicYearId} not found for school ${dto.schoolId}`);
    if (year.status !== 'active' && year.status !== 'planning') {
      throw new BadRequestException(`Academic year ${dto.academicYearId} is ${year.status} and cannot accept new sections`);
    }
    if (dto.classTeacherId) {
      if (!classTeacher) throw new NotFoundException(`Teacher ${dto.classTeacherId} not found`);
      assertCanTeach(dto.classTeacherId, classTeacher);
    }
    if (dto.locationId && !location) {
      throw new NotFoundException({ code: 'LOCATION_NOT_FOUND', message: `Location ${dto.locationId} not found` });
    }

    const courses = new Map<string, Course>();
    await Promise.all([...new Set(yearRows.map((s) => s.courseId!))].map(async (courseId) => {
      const course = await this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(dto.schoolId, courseId));
      if (course) courses.set(courseId, course);
    }));
    const letterOf = (s: CourseSection) => {
      const grade = gradeOf(s, courses.get(s.courseId!)?.gradeLevels ?? []);
      return grade === dto.gradeLevel ? sectionLetter(s.sectionNumber ?? '', grade, s.courseName) : undefined;
    };

    if (yearRows.some((s) => letterOf(s) === letter)) throw this.classExists(dto.gradeLevel, letter);

    const sources = yearRows
      .filter((s) => s.status !== 'closed' && letterOf(s) === from)
      .sort((a, b) => (a.courseName ?? '').localeCompare(b.courseName ?? ''));
    if (sources.length === 0) {
      throw new NotFoundException({
        code: 'CLASS_TO_COPY_NOT_FOUND',
        message: `No open classroom of grade ${dto.gradeLevel} section ${from} this year`,
        meta: { gradeLevel: dto.gradeLevel, sectionLetter: from },
      });
    }
    if (sources.length > ADD_CLASS_MAX_SUBJECTS) {
      throw new ConflictException({ code: 'CLASS_TOO_MANY_SUBJECTS', message: `More than ${ADD_CLASS_MAX_SUBJECTS} classrooms in one class.` });
    }
    for (const source of sources) {
      const course = courses.get(source.courseId!);
      if (!course || course.isActive === false) {
        throw new ConflictException({
          code: 'CLASS_COURSE_INACTIVE',
          message: `${source.courseName ?? 'A subject'} is no longer offered, so the class cannot be copied.`,
          meta: { courseId: source.courseId },
        });
      }
      await assertCourseOpen(course, 'sections.add-class', context.tenantId);
    }

    const today = await schoolDay(this.identityClient, context);
    const teacherOfRecord = (s: CourseSection) =>
      staffOnDate(s, today).find((a) => a.classroomPosition === 'TeacherOfRecord')?.staffId;
    const staff = new Map<string, StaffResponse>();
    await Promise.all([...new Set(sources.map(teacherOfRecord).filter((id): id is string => !!id))].map(async (id) => {
      const person = await this.identityClient.getStaffIfExists(id, identity);
      if (!person) return;
      try {
        assertCanTeach(id, person);
        staff.set(id, person);
      } catch (err) {
        if (!(err instanceof ConflictException)) throw err;
      }
    }));
    if (dto.classTeacherId && classTeacher) staff.set(dto.classTeacherId, classTeacher);

    const register = sources.find((s) => s.keepsDailyRegister === true)
      ?? (dto.classTeacherId
        ? sources.find((s) => teacherOfRecord(s) === dto.classTeacherId) ?? sources[0]
        : undefined);

    const now = new Date().toISOString();
    const identifiers: CourseSection[] = [...yearRows];
    const sections = sources.map((source) => {
      const course = courses.get(source.courseId!)!;
      const sectionNumber = renameLetter(source.sectionNumber, from, letter);
      const clash = this.sectionRules.identifierIssue(
        identifiers.filter((s) => s.courseId === source.courseId), { sectionNumber }, true,
      );
      if (clash.length) throw sectionRuleException(clash[0]);
      const isRegister = source === register;
      const copied = teacherOfRecord(source);
      const teacherId = isRegister ? dto.classTeacherId : copied && staff.has(copied) ? copied : undefined;
      const teacher = teacherId ? staff.get(teacherId) : undefined;
      const section = createSectionEntity(context.tenantId, uuid(), dto.schoolId, {
        courseId: source.courseId,
        academicYearId: dto.academicYearId,
        ...(source.termId && { termId: source.termId }),
        courseCode: course.courseCode,
        courseName: course.courseName,
        subjectArea: course.subjectArea,
        sectionNumber,
        ...(source.sectionName && { sectionName: renameLetter(source.sectionName, from, letter) }),
        gradeLevel: dto.gradeLevel,
        ...(teacherId && {
          primaryTeacherId: teacherId,
          primaryTeacherName: [teacher?.firstName, teacher?.lastSurname].filter(Boolean).join(' '),
        }),
        ...(dto.locationId && { locationId: dto.locationId, locationRoomNumber: location?.roomNumber }),
        ...(source.courseOfferingId && { courseOfferingId: source.courseOfferingId }),
        maxEnrollment: dto.maxEnrollment,
        ...(source.educationalEnvironment && { educationalEnvironment: source.educationalEnvironment }),
        ...(source.instructionLanguage && { instructionLanguage: source.instructionLanguage }),
        ...(isRegister ? { keepsDailyRegister: true } : source.keepsDailyRegister !== undefined && { keepsDailyRegister: false }),
        currentEnrollment: 0,
        isActive: true,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      });
      identifiers.push(section);
      return section;
    });

    const result: ClassItem['result'] = {
      gradeLevel: dto.gradeLevel,
      sectionLetter: letter,
      registerSectionId: register ? sections[sources.indexOf(register)].sectionId : null,
      sections: sections.map((s) => ({
        sectionId: s.sectionId,
        courseId: s.courseId!,
        courseName: s.courseName ?? '',
        ...(s.primaryTeacherId && { primaryTeacherId: s.primaryTeacherId }),
      })),
    };
    const classItem: ClassItem = {
      tenantId: context.tenantId, entityKey: classKey, entityType: 'CLASS_ADD',
      requestId: dto.requestId, bodyHash, result, createdAt: now, createdBy: context.userId,
    };

    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Put: {
            TableName: this.dynamoDBClient.getTableName(),
            Item: classItem,
            // An item left by a class that has since been removed is replaced, once.
            ...(seen
              ? { ConditionExpression: 'requestId = :seen', ExpressionAttributeValues: { ':seen': seen.requestId } }
              : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
          },
        },
        ...sections.map((Item) => ({
          Put: { TableName: this.dynamoDBClient.getTableName(), Item, ConditionExpression: 'attribute_not_exists(entityKey)' },
        })),
      ]);
    } catch (err) {
      if ((err as { name?: string })?.name !== 'TransactionCanceledException') throw err;
      const winner = await readClassItem();
      if (winner?.requestId === dto.requestId) return this.replay(winner, bodyHash);
      if (winner && winner.requestId !== seen?.requestId) throw this.classExists(dto.gradeLevel, letter);
      throw err;
    }

    this.logger.log(`add-class school=${dto.schoolId} year=${dto.academicYearId}: ${sections.length} classrooms`);
    for (const section of sections) {
      const made = sectionEntityToDto(section);
      this.events.publishSectionCreated(context.tenantId, made.sectionId, section.courseId!, dto.schoolId, section.sectionNumber)
        .catch((e) => this.logger.error('Failed to publish SectionCreated event', e));
    }
    return { ...result, replayed: false };
  }

  private replay(item: ClassItem, bodyHash: string): AddClassResult {
    if (item.bodyHash !== bodyHash) {
      throw new ConflictException({ code: 'REQUEST_ID_REUSED', message: 'This requestId was already used for a different class.' });
    }
    return { ...item.result, replayed: true };
  }

  private classExists(gradeLevel: string, letter: string): ConflictException {
    return new ConflictException({
      code: 'CLASS_EXISTS',
      message: `Grade ${gradeLevel} section ${letter} already exists this year`,
      meta: { gradeLevel, sectionLetter: letter },
    });
  }

  private async assertAdminOrPrincipal(schoolId: string, context: RequestContext): Promise<void> {
    if (context.role === 'TenantAdmin') return;
    const held = await this.identityClient.getUserRole(context.userId, schoolId, context);
    if (!held || !(held.roles ?? [held.role]).includes('Principal')) {
      throw new ForbiddenException('Only an administrator or the principal can add a class');
    }
  }
}
