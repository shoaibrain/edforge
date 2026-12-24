/**
 * Year rollover: offer a grade's courses again in another session (#2382).
 *
 * Only CourseOffering rows are written. Course is year-independent and is never
 * duplicated; sections, and with them teachers, are not touched. A course that
 * spans several grades gets one offering, shared by those grades.
 * Behind the academics flag `acadRolloverOfferings`.
 */
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { v5 as uuidv5 } from 'uuid';
import { academicFlag, decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService, type AcademicSessionResponse } from '../common/services/identity-client.service';
import { CourseOffering, createCourseOfferingEntity } from '../common/entities/course-offering.entity';
import { Course } from '../common/entities/course.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type {
  CopiedCourseOfferingDto,
  CopyCourseOfferingsDto,
  CopyCourseOfferingsResponseDto,
  CopyOfferingSkipReason,
} from './course-offering-copy.dto';

const OFFERING_COPY_NAMESPACE = 'b6f0f3a4-2f1e-4d53-9a86-6c1d0c7e5b21';

@Injectable()
export class CourseOfferingCopyService {
  private readonly logger = new Logger(CourseOfferingCopyService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  async copy(dto: CopyCourseOfferingsDto, context: RequestContext): Promise<CopyCourseOfferingsResponseDto> {
    if ((await academicFlag('acadRolloverOfferings', context.tenantId)) !== 'enforce') {
      throw new NotFoundException({ code: 'ROLLOVER_OFFERINGS_OFF', message: 'Not found' });
    }

    const [, toSession] = await Promise.all([
      this.session(dto.schoolId, dto.fromSessionId, context),
      this.session(dto.schoolId, dto.toSessionId, context),
    ]);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const offerings = await queryEveryPage<CourseOffering>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<CourseOffering>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId), 'COURSE#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'COURSE_OFFERING' }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });

    const inTarget = new Set(offerings.filter((o) => o.academicSessionId === dto.toSessionId).map((o) => o.courseId));
    const source = [...new Map(
      offerings.filter((o) => o.academicSessionId === dto.fromSessionId).map((o) => [o.courseId, o]),
    ).values()];

    const courses = await Promise.all(source.map((o) => this.dynamoDBClient.getItem<Course>(
      client, context.tenantId, EntityKeyBuilder.course(dto.schoolId, o.courseId),
    )));

    const result: CopyCourseOfferingsResponseDto = {
      dryRun: dto.dryRun,
      fromSessionId: dto.fromSessionId,
      toSessionId: dto.toSessionId,
      gradeLevel: dto.gradeLevel,
      created: [],
      skipped: [],
    };

    for (let i = 0; i < source.length; i++) {
      const offering = source[i];
      const course = courses[i];
      // A missing course has no grade to match, so it is reported rather than dropped.
      if (course && !course.gradeLevels?.includes(dto.gradeLevel)) continue;

      const skip = (reason: CopyOfferingSkipReason) => result.skipped.push({
        sourceCourseOfferingId: offering.courseOfferingId,
        courseId: offering.courseId,
        courseCode: course?.courseCode ?? offering.courseCode,
        reason,
      });

      if (!course) { skip('COURSE_NOT_FOUND'); continue; }
      if (inTarget.has(course.courseId)) { skip('ALREADY_OFFERED'); continue; }
      if (course.isActive === false) { skip('COURSE_INACTIVE'); continue; }
      if (course.archived === true) { skip('COURSE_ARCHIVED'); continue; }
      if (course.academicYearId && course.academicYearId !== toSession.academicYearId) { skip('COURSE_OTHER_YEAR'); continue; }

      const item: CopiedCourseOfferingDto = {
        sourceCourseOfferingId: offering.courseOfferingId,
        courseId: course.courseId,
        courseCode: course.courseCode,
        courseName: course.courseName,
        localCourseCode: offering.localCourseCode,
        localCourseTitle: offering.localCourseTitle,
      };

      if (!dto.dryRun) {
        // Derived from the target, so two concurrent copies write one row.
        const courseOfferingId = uuidv5(
          [context.tenantId, dto.schoolId, dto.toSessionId, course.courseId].join('|'),
          OFFERING_COPY_NAMESPACE,
        );
        const now = new Date().toISOString();
        try {
          await this.dynamoDBClient.putItem(
            client,
            createCourseOfferingEntity(context.tenantId, dto.schoolId, courseOfferingId, {
              courseId: course.courseId,
              academicSessionId: dto.toSessionId,
              localCourseCode: offering.localCourseCode,
              localCourseTitle: offering.localCourseTitle,
              courseName: course.courseName,
              courseCode: course.courseCode,
              sessionName: toSession.sessionName,
              createdAt: now,
              createdBy: context.userId,
              updatedAt: now,
              updatedBy: context.userId,
              version: 1,
            }),
            'attribute_not_exists(entityKey)',
          );
        } catch (error) {
          if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') throw error;
          skip('ALREADY_OFFERED');
          continue;
        }
        item.courseOfferingId = courseOfferingId;
      }
      result.created.push(item);
    }

    this.logger.log(
      `copy offerings school=${dto.schoolId} ${dto.fromSessionId}->${dto.toSessionId} dryRun=${dto.dryRun}: ` +
      `created=${result.created.length} skipped=${result.skipped.length}`,
    );
    return result;
  }

  private async session(schoolId: string, sessionId: string, context: RequestContext): Promise<AcademicSessionResponse> {
    const session = await this.identityClient.getAcademicSession(schoolId, sessionId, context);
    if (!session) {
      throw new NotFoundException({ code: 'ACADEMIC_SESSION_NOT_FOUND', message: `Academic session ${sessionId} not found` });
    }
    return session;
  }
}
