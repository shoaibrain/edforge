import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import {
  DIARY_RANGE_MAX_DAYS,
  type DiaryEntryResponseDto,
  type DiaryListDto,
  type DiaryQueryDto,
  type SaveDiaryEntryDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { authorStamp, type AuthorStamp } from '../common/author-stamp';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { sectionEnrollmentKey, type SectionEnrollment } from '../common/entities/section-enrollment.entity';

export interface DiaryEntryEntity extends BaseEntity, AuthorStamp {
  entityType: 'DIARY_ENTRY';
  schoolId: string;
  sectionId: string;
  date: string;
  note: string;
  homework?: string;
  isActive: boolean;
}

/** School leaders who write any classroom's diary; a Teacher writes the classrooms in their own scope. */
const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
/** How far from today a note may be written: a missed week back, a week ahead. */
const WRITE_BACK_DAYS = 7;
const WRITE_AHEAD_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * #1779 — the class daily diary. One note (and optional homework) per
 * classroom per date. A Teacher of the classroom or a school leader writes it;
 * the classroom's staff and the families of its enrolled students read it.
 * A classroom the caller may not read is 403, as for classwork.
 * Off (404) until `acadDiary` is on.
 */
@Injectable()
export class DiaryService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly audit: AcademicAuditService,
  ) {}

  async list(sectionId: string, query: DiaryQueryDto, context: RequestContext): Promise<DiaryListDto> {
    await this.assertOn(context);
    const days = (Date.parse(query.to) - Date.parse(query.from)) / DAY_MS + 1;
    if (days > DIARY_RANGE_MAX_DAYS) {
      throw new BadRequestException({ code: 'DIARY_RANGE_TOO_LONG', message: `Ask for at most ${DIARY_RANGE_MAX_DAYS} days at a time`, meta: { days } });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const scope = await this.dataScope.resolveScope(context.userId, query.schoolId, context);
    if (!(await this.readable(client, scope, query.schoolId, sectionId, context))) throw outOfScope();

    const prefix = `DIARY#${query.schoolId}#${sectionId}#`;
    const items: DiaryEntryEntity[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        KeyConditionExpression: 'tenantId = :t AND entityKey BETWEEN :from AND :to',
        FilterExpression: 'isActive = :live',
        ExpressionAttributeValues: { ':t': context.tenantId, ':from': `${prefix}${query.from}`, ':to': `${prefix}${query.to}`, ':live': true },
        ExclusiveStartKey: startKey,
      }));
      items.push(...((r.Items ?? []) as DiaryEntryEntity[]));
      startKey = r.LastEvaluatedKey;
    } while (startKey);
    return { items: items.filter((e) => e.entityType === 'DIARY_ENTRY').sort((a, b) => a.date.localeCompare(b.date)).map(toDto) };
  }

  async save(schoolId: string, sectionId: string, date: string, dto: SaveDiaryEntryDto, context: RequestContext): Promise<DiaryEntryResponseDto> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    await this.assertWriter(client, schoolId, sectionId, context);
    await this.assertWritableDate(date, context);

    const key = EntityKeyBuilder.diaryEntry(schoolId, sectionId, date);
    const existing = await this.dynamoDb.getItem<DiaryEntryEntity>(client, context.tenantId, key, true);
    const live = existing?.isActive === true ? existing : undefined;
    if (live && dto.version === undefined) {
      throw new ConflictException({ code: 'DIARY_ENTRY_EXISTS', message: 'This day already has a note; send the version you read to change it', meta: { version: live.version } });
    }
    if (dto.version !== undefined && (!live || live.version !== dto.version)) throw changed(live?.version);

    // A note keeps the name of who first wrote it, as `createdBy` does.
    const author: AuthorStamp = live
      ? { ...(live.authorName && { authorName: live.authorName }), ...(live.authorRole && { authorRole: live.authorRole }) }
      : await authorStamp(this.identityClient, context, async () =>
        (await this.dataScope.resolveScope(context.userId, schoolId, context)).role ?? context.role);
    const now = new Date().toISOString();
    const row: DiaryEntryEntity = {
      ...author,
      tenantId: context.tenantId,
      entityKey: key,
      entityType: 'DIARY_ENTRY',
      schoolId,
      sectionId,
      date,
      note: dto.note,
      ...(dto.homework && { homework: dto.homework }),
      isActive: true,
      createdAt: live?.createdAt ?? now,
      createdBy: live?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (existing?.version ?? 0) + 1,
    };
    const condition = existing
      ? { ConditionExpression: '#version = :was', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':was': existing.version } }
      : { ConditionExpression: 'attribute_not_exists(entityKey)' };
    try {
      await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ...condition } }], [{
        schoolId,
        action: 'DIARY_NOTE_SAVED',
        target: { type: 'diary_entry', id: `${sectionId}#${date}` },
        ...(live && { before: { note: live.note, homework: live.homework ?? null } }),
        after: { note: row.note, homework: row.homework ?? null },
      }]);
    } catch (error) {
      throw conditionFailed(error) ? changed() : error;
    }
    return toDto(row);
  }

  async remove(schoolId: string, sectionId: string, date: string, context: RequestContext): Promise<void> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    await this.assertWriter(client, schoolId, sectionId, context);
    const key = EntityKeyBuilder.diaryEntry(schoolId, sectionId, date);
    const existing = await this.dynamoDb.getItem<DiaryEntryEntity>(client, context.tenantId, key, true);
    if (!existing || existing.isActive !== true) {
      throw new NotFoundException({ code: 'DIARY_ENTRY_NOT_FOUND', message: 'No note for this classroom on this day' });
    }
    const now = new Date().toISOString();
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDb.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: key },
          UpdateExpression: 'SET isActive = :off, updatedAt = :now, updatedBy = :by, #version = #version + :one',
          ConditionExpression: '#version = :was AND isActive = :on',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':off': false, ':on': true, ':now': now, ':by': context.userId, ':one': 1, ':was': existing.version },
        },
      }], [{ schoolId, action: 'DIARY_NOTE_REMOVED', target: { type: 'diary_entry', id: `${sectionId}#${date}` }, before: { note: existing.note, homework: existing.homework ?? null } }]);
    } catch (error) {
      throw conditionFailed(error) ? changed() : error;
    }
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadDiary', context.tenantId))) {
      throw new NotFoundException({ code: 'DIARY_DISABLED', message: 'The class diary is not turned on for this school' });
    }
  }

  /** Staff read a classroom in their scope; a family reads one a linked student is actively enrolled in. */
  private async readable(client: DynamoDBDocumentClient, scope: DataScope, schoolId: string, sectionId: string, context: RequestContext): Promise<boolean> {
    if (scope.type !== 'student') return this.dataScope.isSectionInScope(scope, sectionId) && (await this.sectionAt(client, schoolId, sectionId, context));
    const enrollments = await Promise.all((scope.studentIds ?? []).map((studentId) =>
      this.dynamoDb.getItem<SectionEnrollment>(client, context.tenantId, sectionEnrollmentKey(schoolId, sectionId, studentId))));
    return enrollments.some((e) => e?.isActive === true);
  }

  /** A Teacher of the classroom, or a school leader at this school. */
  private async assertWriter(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    const teacher = role === 'Teacher' && scope.type === 'section' && this.dataScope.isSectionInScope(scope, sectionId);
    const leader = !!role && LEADER_ROLES.has(role) && scope.type === 'school';
    if (!teacher && !leader) {
      throw new ForbiddenException({ code: 'DIARY_WRITE_NOT_ALLOWED', message: 'Only a teacher of this classroom or a school leader writes its diary' });
    }
    if (!(await this.sectionAt(client, schoolId, sectionId, context))) throw outOfScope();
  }

  private async sectionAt(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, context: RequestContext): Promise<boolean> {
    const section = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    return !!section && section.isActive !== false && (section.entityType ?? 'SECTION') === 'SECTION';
  }

  private async assertWritableDate(date: string, context: RequestContext): Promise<void> {
    const today = localIsoDate(await this.identityClient.getTenantTimezone(context));
    const offset = (Date.parse(date) - Date.parse(today)) / DAY_MS;
    if (offset < -WRITE_BACK_DAYS || offset > WRITE_AHEAD_DAYS) {
      throw new BadRequestException({ code: 'DIARY_DATE_OUT_OF_RANGE', message: `Write a note for a day from ${WRITE_BACK_DAYS} days ago to ${WRITE_AHEAD_DAYS} days ahead`, meta: { date, today } });
    }
  }
}

function toDto(e: DiaryEntryEntity): DiaryEntryResponseDto {
  return {
    sectionId: e.sectionId,
    date: e.date,
    note: e.note,
    ...(e.homework && { homework: e.homework }),
    updatedAt: e.updatedAt,
    updatedBy: e.updatedBy,
    version: e.version,
  };
}

function outOfScope(): ForbiddenException {
  return new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
}

function changed(version?: number): ConflictException {
  return new ConflictException({ code: 'DIARY_ENTRY_CHANGED', message: 'This note was changed by someone else; reload it', ...(version !== undefined && { meta: { version } }) });
}

function conditionFailed(error: unknown): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'ConditionalCheckFailedException' || !!e?.CancellationReasons?.some((r) => r?.Code === 'ConditionalCheckFailed');
}
