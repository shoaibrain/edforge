/**
 * #1628 R4B-3: `GET /academics/attendance` — a day's records, optionally only
 * some statuses (absent, late, …), one classroom's or the caller's classrooms,
 * paged, with the guardian to call, only a saved group's students (#1948), or
 * only one student's marks.
 * Leaders see the school; a teacher's scope (DataScopeService) keeps them to
 * their own students.
 */
import { BadRequestException } from '@nestjs/common';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import {
  attendanceStatusSchema,
  type AttendanceListItemDto,
  type AttendanceListQueryDto,
  type AttendanceResponseDto,
} from '@aibrains/shared-types';
import { GSIKeyBuilder, type PaginatedResult, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SchoolAttendance } from '../common/entities/school-attendance.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { DataScopeService } from '../common/services/data-scope.service';
import { filterByWorkScope } from '../common/services/work-scope';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { IdentityClientService } from '../common/services/identity-client.service';
import { attendanceEntityToDto } from '../common/mappers/attendance.mapper';
import { teachesOnDate } from '../sections/section-staff';
import { guardianContacts } from './guardian-contact';
import type { PeopleGroupsService } from '../people-tags/people-groups.service';

export interface AttendanceListDeps {
  dynamoDBClient: DynamoDBClientService;
  dataScope: DataScopeService;
  identityClient: IdentityClientService;
  /** #1948 — resolves `groupId`; absent where the module does not provide it. */
  peopleGroups?: Pick<PeopleGroupsService, 'resolveGroupStudentIds'>;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function parseStatuses(raw: string | undefined): string[] {
  if (!raw) return [];
  const statuses = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
  const unknown = statuses.filter((s) => !attendanceStatusSchema.safeParse(s).success);
  if (unknown.length) {
    throw new BadRequestException({ code: 'INVALID_STATUS', message: `Unknown attendance status: ${unknown.join(', ')}`, meta: { fields: ['status'] } });
  }
  return statuses;
}

export function sectionRecordToDto(r: SectionAttendance): AttendanceResponseDto {
  return {
    attendanceId: r.sectionAttendanceId,
    studentId: r.studentId,
    studentName: r.studentName,
    schoolId: r.schoolId,
    academicYearId: r.academicYearId,
    date: r.date,
    dayOfWeek: r.dayOfWeek,
    status: r.status,
    attendanceType: 'period',
    checkInTime: r.checkInTime,
    checkOutTime: r.checkOutTime,
    sectionId: r.sectionId,
    courseName: r.courseName,
    excuseReason: r.reason,
    ...(r.excused && { excused: true }),
    notes: r.note,
    parentNotified: r.parentNotified ?? false,
    parentNotifiedAt: r.parentNotifiedAt,
    locationVerified: false,
    createdAt: r.createdAt!,
    updatedAt: r.updatedAt!,
    createdBy: r.createdBy,
    updatedBy: r.updatedBy,
  };
}

export async function listAttendance(
  deps: AttendanceListDeps,
  query: AttendanceListQueryDto,
  context: RequestContext,
): Promise<PaginatedResult<AttendanceListItemDto>> {
  const { schoolId, date } = query;
  if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId is required', meta: {} });
  if (!date || !ISO_DAY.test(date)) {
    throw new BadRequestException({ code: 'INVALID_DATE', message: 'date must be YYYY-MM-DD', meta: { fields: ['date'] } });
  }
  if (query.teacher !== undefined && query.teacher !== 'me') {
    throw new BadRequestException({ code: 'INVALID_TEACHER', message: "teacher must be 'me'", meta: { fields: ['teacher'] } });
  }
  if (query.teacher && query.sectionId) {
    throw new BadRequestException({ code: 'TEACHER_OR_SECTION', message: 'Send teacher or sectionId, not both', meta: { fields: ['teacher', 'sectionId'] } });
  }
  const statuses = parseStatuses(query.status);
  const includes = new Set((query.include ?? '').split(',').map((v) => v.trim()).filter(Boolean));
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 200);
  const startKey = query.cursor ? decodeKey(query.cursor) : undefined;
  if (query.cursor && !startKey) {
    throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'cursor is not valid', meta: { fields: ['cursor'] } });
  }

  const { dynamoDBClient: ddb, dataScope } = deps;
  const client = await ddb.getClient(context.tenantId, context.jwtToken);
  const scope = await dataScope.resolveScope(context.userId, schoolId, context);
  let groupMembers: Set<string> | undefined;
  if (query.groupId) {
    if (!deps.peopleGroups) throw new BadRequestException({ code: 'GROUP_FILTER_UNAVAILABLE', message: 'groupId is not supported here', meta: { fields: ['groupId'] } });
    groupMembers = new Set(await deps.peopleGroups.resolveGroupStudentIds(schoolId, query.groupId, context, date));
    if (groupMembers.size === 0) return { items: [], hasMore: false };
  }

  const values: Record<string, unknown> = {};
  const names: Record<string, string> = {};
  const filters: string[] = [];
  const { studentId } = query;
  if (statuses.length) {
    names['#status'] = 'status';
    filters.push(`#status IN (${statuses.map((s, i) => { values[`:st${i}`] = s; return `:st${i}`; }).join(', ')})`);
  }

  const bySection = query.sectionId || query.teacher === 'me';
  let sectionIds: string[] | undefined;
  if (query.sectionId) {
    sectionIds = dataScope.isSectionInScope(scope, query.sectionId) ? [query.sectionId] : [];
  } else if (query.teacher === 'me') {
    sectionIds = await taughtSectionIds(deps, client, schoolId, date, context);
    sectionIds = sectionIds.filter((id) => dataScope.isSectionInScope(scope, id));
  }
  if (sectionIds && sectionIds.length === 0) return { items: [], hasMore: false };
  // One student's row has a whole sort key, except across several classrooms, where it is filtered.
  const oneSection = sectionIds?.length === 1 ? sectionIds[0] : undefined;
  const byWholeKey = !!studentId && (!bySection || !!oneSection);
  if (studentId && !byWholeKey) {
    values[':studentId'] = studentId;
    filters.push('studentId = :studentId');
  }
  if (sectionIds && sectionIds.length > 1) {
    filters.push(`sectionId IN (${sectionIds.map((id, i) => { values[`:sec${i}`] = id; return `:sec${i}`; }).join(', ')})`);
  }

  const pk = GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date);
  const prefix = bySection ? (oneSection ? `SEC_ATTEND#${oneSection}#` : 'SEC_ATTEND#') : 'SCH_ATTEND#';
  const sk = byWholeKey ? `${prefix}${studentId}` : prefix;
  const skOperator = byWholeKey ? 'eq' : 'begins_with';
  const filter = filters.length ? filters.join(' AND ') : undefined;
  type Row = SchoolAttendance | SectionAttendance;
  const page = filter
    ? await ddb.queryGSIFilled<Row>(client, 'GSI3', pk, sk, skOperator, filter, values, Object.keys(names).length ? names : undefined, limit, true, startKey)
    : await ddb.queryGSI<Row>(client, 'GSI3', pk, sk, skOperator, undefined, undefined, undefined, limit, true, startKey);

  // A group narrows after the read, so a page can come back short while `hasMore` is still true.
  const live = page.items.filter((r) => (r as { isActive?: boolean }).isActive !== false && (!groupMembers || groupMembers.has(r.studentId)));
  const scoped = filterByWorkScope(dataScope, scope, live, context.userId);
  const items: AttendanceListItemDto[] = scoped.map((r) =>
    bySection ? sectionRecordToDto(r as SectionAttendance) : attendanceEntityToDto(r as SchoolAttendance),
  );
  if (scope.type === 'student') for (const item of items) delete item.notes;

  if (includes.has('guardianContact') && items.length) {
    const contacts = await guardianContacts(ddb, client, context.tenantId, items.map((i) => i.studentId));
    for (const item of items) item.guardianContact = contacts.get(item.studentId) ?? null;
  }

  return {
    items,
    lastEvaluatedKey: page.lastEvaluatedKey,
    hasMore: page.hasMore,
    ...(page.partial ? { partial: true } : {}),
  };
}

async function taughtSectionIds(
  deps: AttendanceListDeps,
  client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
  schoolId: string,
  date: string,
  context: RequestContext,
): Promise<string[]> {
  const { staffId } = await deps.identityClient.getOwnStaffId(context.userId, context);
  if (!staffId) return [];
  const sections = await queryEveryPage<CourseSection>(async (startKey, pageSize) => {
    const r = await deps.dynamoDBClient.queryGSI<CourseSection>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
      'isActive = :live', { ':live': true }, undefined, pageSize, true, startKey,
    );
    return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
  });
  return sections
    .filter((s) => (s.entityType ?? 'SECTION') === 'SECTION' && teachesOnDate(s, staffId, date))
    .map((s) => s.sectionId);
}
