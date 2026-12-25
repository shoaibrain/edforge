import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import type { ClassworkDueItemDto, ClassworkDueListDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { ClassworkItem } from '../common/entities/classwork.entity';
import type { Student } from '../common/entities/student.entity';
import { ChildTeachersService } from '../messaging/conversations/child-teachers.service';

export const CLASSWORK_DUE_MAX_DAYS = 42;

/**
 * #2679 — due work by date across a student's classrooms, for the student or
 * their guardian. The class stream's visibility rules: published work of a
 * classroom the student is enrolled in today. A guardian marked
 * contact-restricted on a child gets nothing about that child.
 */
@Injectable()
export class ClassworkDueService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly childTeachers: ChildTeachersService,
  ) {}

  async due(schoolId: string, from: string, to: string, context: RequestContext): Promise<ClassworkDueListDto> {
    if (!(await academicFlagOn('acadFamilyDueWork', context.tenantId))) {
      throw new NotFoundException({ code: 'CLASSWORK_DUE_DISABLED', message: 'Not found' });
    }
    if (!schoolId) throw new BadRequestException('schoolId is required');
    assertRange(from, to);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'student') {
      throw new ForbiddenException({ code: 'CLASSWORK_DUE_FAMILY_ONLY', message: 'This list is for students and their guardians' });
    }
    const guardian = (scope.role ?? context.role) === 'Parent';
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context));
    const items: ClassworkDueItemDto[] = [];
    for (const studentId of scope.studentIds ?? []) {
      if (guardian && (await this.restricted(client, studentId, context))) continue;
      for (const section of await this.childTeachers.sectionsOn(studentId, schoolId, today, context)) {
        const sectionId = section.sectionId;
        const work = await queryEveryPage<ClassworkItem>(async (startKey, pageSize) => {
          const r = await this.dynamoDb.queryGSI<ClassworkItem>(
            client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `CLASSWORK#${sectionId}#`, 'begins_with',
            undefined, undefined, undefined, pageSize, true, startKey,
          );
          return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
        }, 100);
        for (const w of work) {
          const dueDate = w.dueDate?.slice(0, 10);
          if (w.entityType !== 'CLASSWORK' || w.status !== 'published' || !dueDate || dueDate < from || dueDate > to) continue;
          items.push({
            dueDate,
            classworkItemId: w.itemId,
            sectionId,
            title: w.title,
            className: section.courseName || section.sectionName || section.sectionNumber,
            ...(guardian && { studentId }),
          });
        }
      }
    }
    return { items: items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.className.localeCompare(b.className) || a.title.localeCompare(b.title)) };
  }

  private async restricted(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, studentId: string, context: RequestContext): Promise<boolean> {
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    const mine = (student?.guardians ?? []).filter((g) => g.userId === context.userId);
    return mine.length === 0 || mine.some((g) => g.contactRestricted);
  }
}

function assertRange(from: string, to: string): void {
  const day = (d: string) => {
    const t = /^\d{4}-\d{2}-\d{2}$/.test(d ?? '') ? Date.parse(`${d}T00:00:00Z`) : NaN;
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d ? t : NaN;
  };
  const days = (day(to) - day(from)) / 86_400_000 + 1;
  if (!(days >= 1 && days <= CLASSWORK_DUE_MAX_DAYS)) {
    throw new BadRequestException({
      code: 'CLASSWORK_DUE_RANGE_INVALID',
      message: `from and to must be YYYY-MM-DD, to on or after from, at most ${CLASSWORK_DUE_MAX_DAYS} days`,
      meta: { maxDays: CLASSWORK_DUE_MAX_DAYS },
    });
  }
}
