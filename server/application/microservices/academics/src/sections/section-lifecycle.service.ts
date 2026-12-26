/**
 * Section Lifecycle Service — close and reopen a classroom (ACAD-3.B06,
 * #1246.6, ADR-06, ADR-07). Closing is a lifecycle `status`, apart from
 * `isActive` (soft delete): a closed classroom keeps its history, is listed
 * as Closed, and refuses writes through the ACAD-3.B10 lock.
 *
 * Close validates everything first, then marks the classroom closed with its
 * audit row, then moves the listed students (one 3.B03 move each) and ends
 * every other membership on the last day in audited batches. A close that
 * stops part-way is finished by sending it again: the classroom stays closed
 * with its first reason, and only what is left is moved or ended.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { CloseSectionDto, CloseSectionResponseDto, ReopenSectionDto, SectionResponseDto } from '@aibrains/shared-types';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { CourseSection } from '../common/entities/course.entity';
import { SectionEnrollment, sectionEnrollmentKey } from '../common/entities/section-enrollment.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { sectionEntityToDto } from '../common/mappers/section.mapper';
import { SectionEnrollmentService } from './section-enrollment.service';
import { effectiveDateIssue } from './section-rules.service';

/** Students ended per transaction: one association update and one audit row each, plus the counter (limit 100). */
const END_BATCH = 40;

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

@Injectable()
export class SectionLifecycleService {
  private readonly logger = new Logger(SectionLifecycleService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly enrollment: SectionEnrollmentService,
  ) {}

  private async roster(client: Client, context: RequestContext, schoolId: string, sectionId: string): Promise<SectionEnrollment[]> {
    return queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
        'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private async loadInScope(client: Client, context: RequestContext, schoolId: string, sectionId: string): Promise<CourseSection> {
    const section = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section || !section.courseId || section.isActive === false) {
      throw new NotFoundException({ code: 'SECTION_NOT_FOUND', message: `Section ${sectionId} not found` });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'You do not have access to this classroom' });
    }
    return section;
  }

  async close(sectionId: string, schoolId: string, dto: CloseSectionDto, context: RequestContext): Promise<CloseSectionResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let section = await this.loadInScope(client, context, schoolId, sectionId);
    const resuming = section.status === 'closed';
    const endDate = resuming ? (section.endDate as string) : dto.endDate ?? (await this.enrollment.today(context));
    if (!resuming && effectiveDateIssue(endDate).length) {
      throw new BadRequestException({ code: 'SECTION_END_DATE_INVALID', message: 'The last day can be today or an earlier date.', meta: { endDate } });
    }

    const here = await this.roster(client, context, schoolId, sectionId);
    const hereIds = new Set(here.map((e) => e.studentId));
    const moves = dto.moves ?? [];
    const listed = moves.flatMap((m) => m.studentIds);
    const twice = listed.filter((id, i) => listed.indexOf(id) !== i);
    if (twice.length) {
      throw new BadRequestException({ code: 'SECTION_CLOSE_STUDENT_LISTED_TWICE', message: 'A student is listed in more than one move.', meta: { studentIds: [...new Set(twice)] } });
    }
    const pending: Array<{ studentId: string; toSectionId: string }> = [];
    for (const move of moves) {
      if (move.toSectionId === sectionId) {
        throw new BadRequestException({ code: 'SECTION_MOVE_SAME_SECTION', message: 'A move names the classroom being closed.', meta: { toSectionId: move.toSectionId } });
      }
      const target = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, move.toSectionId));
      if (!target || target.isActive === false || target.status === 'closed'
        || target.courseId !== section.courseId || target.academicYearId !== section.academicYearId) {
        throw new BadRequestException({
          code: 'SECTION_MOVE_DIFFERENT_COURSE',
          message: 'Students move only to an open classroom of the same course and year.',
          meta: { toSectionId: move.toSectionId },
        });
      }
      const movingHere = move.studentIds.filter((id) => hereIds.has(id));
      const unknown = await this.notMovedYet(client, context, schoolId, move.toSectionId, move.studentIds.filter((id) => !hereIds.has(id)));
      if (unknown.length) {
        throw new BadRequestException({ code: 'SECTION_STUDENT_NOT_ENROLLED', message: 'A listed student is not in this classroom.', meta: { studentIds: unknown } });
      }
      if (target.currentEnrollment + movingHere.length > target.maxEnrollment) {
        throw new BadRequestException({
          code: 'SECTION_AT_CAPACITY',
          message: `The classroom has ${Math.max(0, target.maxEnrollment - target.currentEnrollment)} free seats.`,
          meta: { sectionId: move.toSectionId, seats: Math.max(0, target.maxEnrollment - target.currentEnrollment), moving: movingHere.length },
        });
      }
      pending.push(...movingHere.map((studentId) => ({ studentId, toSectionId: move.toSectionId })));
    }
    const remaining = here.filter((e) => !pending.some((p) => p.studentId === e.studentId));
    if (!dto.endRemaining && remaining.length) {
      throw new BadRequestException({
        code: 'SECTION_CLOSE_STUDENTS_REMAIN',
        message: `${remaining.length} students are still in the classroom.`,
        meta: { count: remaining.length },
      });
    }

    if (!resuming) section = await this.markClosed(client, context, section, endDate, dto);

    // ACAD-REVIEW-24 — the roster is read again once the classroom is closed:
    // a student who joined after the first read is ended too, or, when the
    // caller did not ask to end the rest, the close stops here and is resumed.
    const current = await this.roster(client, context, schoolId, sectionId);
    const joined = current.filter((e) => !hereIds.has(e.studentId));
    if (joined.length && !dto.endRemaining) {
      throw new BadRequestException({
        code: 'SECTION_CLOSE_STUDENTS_REMAIN',
        message: `${joined.length} students joined the classroom while it was closing; send the close again to move or end them.`,
        meta: { count: joined.length },
      });
    }
    const ending = current.filter((e) => !pending.some((p) => p.studentId === e.studentId));

    for (const p of pending) {
      await this.enrollment.moveStudent(sectionId, schoolId, p.studentId, { toSectionId: p.toSectionId, reason: dto.note, effectiveDate: endDate }, context, { fromClosingSection: true });
    }
    for (let i = 0; i < ending.length; i += END_BATCH) {
      await this.endBatch(client, context, schoolId, sectionId, ending.slice(i, i + END_BATCH), endDate);
    }

    const final = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    this.logger.log(`close: sectionId=${sectionId} resumed=${resuming} moved=${pending.length} ended=${ending.length}`);
    return { section: sectionEntityToDto(final ?? section), moved: pending.length, ended: ending.length };
  }

  /** Listed students no longer here: fine on a resumed close when they are already in the target. */
  private async notMovedYet(client: Client, context: RequestContext, schoolId: string, toSectionId: string, studentIds: string[]): Promise<string[]> {
    const rows = await Promise.all(studentIds.map((id) =>
      this.dynamoDBClient.getItem<SectionEnrollment>(client, context.tenantId, sectionEnrollmentKey(schoolId, toSectionId, id))));
    return studentIds.filter((_, i) => !rows[i]?.isActive);
  }

  private async markClosed(
    client: Client,
    context: RequestContext,
    section: CourseSection,
    endDate: string,
    dto: CloseSectionDto,
  ): Promise<CourseSection> {
    const now = new Date().toISOString();
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: section.entityKey },
          UpdateExpression: 'SET #status = :closed, closedAt = :now, closedBy = :by, endDate = :endDate, closeReason = :reason, updatedAt = :now, updatedBy = :by, version = version + :inc',
          ConditionExpression: 'isActive = :true AND (attribute_not_exists(#status) OR #status <> :closed)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':closed': 'closed', ':now': now, ':by': context.userId, ':endDate': endDate, ':reason': dto.reason, ':inc': 1, ':true': true },
        },
      }], [{
        schoolId: section.schoolId,
        action: 'SECTION_CLOSED',
        target: { type: 'Section', id: section.sectionId },
        before: { status: section.status ?? 'open' },
        after: { status: 'closed', endDate, closeReason: dto.reason },
        reason: dto.note ?? dto.reason,
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'SECTION_STATE_CHANGED', message: 'The classroom changed while closing; try again.' });
      }
      throw error;
    }
    return { ...section, status: 'closed', closedAt: now, closedBy: context.userId, endDate, closeReason: dto.reason };
  }

  private async endBatch(
    client: Client,
    context: RequestContext,
    schoolId: string,
    sectionId: string,
    batch: SectionEnrollment[],
    endDate: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    const table = this.dynamoDBClient.getTableName();
    const ends = batch.map((e) => this.enrollment.endAssociationItems(context, schoolId, sectionId, e.studentId, { endDate, reason: 'section_closed', now })[0]);
    const counter = {
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId) },
        UpdateExpression: 'SET currentEnrollment = currentEnrollment - :dec, updatedAt = :updatedAt',
        ConditionExpression: 'currentEnrollment >= :dec',
        ExpressionAttributeValues: { ':dec': batch.length, ':updatedAt': now },
      },
    };
    try {
      await this.audit.commit(client, context, [...ends, counter], batch.map((e) => ({
        schoolId,
        action: 'SECTION_STUDENT_DROPPED',
        target: { type: 'StudentSectionAssociation', id: sectionEnrollmentKey(schoolId, sectionId, e.studentId) },
        before: { isActive: true },
        after: { isActive: false, endDate, dropReason: 'section_closed' },
        reason: 'section_closed',
      })));
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'SECTION_ENROLLMENT_CHANGED', message: 'The roster changed while closing; send the close again to finish it.' });
      }
      throw error;
    }
  }

  async reopen(sectionId: string, schoolId: string, dto: ReopenSectionDto, context: RequestContext): Promise<SectionResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.loadInScope(client, context, schoolId, sectionId);
    if (section.status !== 'closed') {
      throw new ConflictException({ code: 'SECTION_NOT_CLOSED', message: 'The classroom is open.' });
    }
    const now = new Date().toISOString();
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: section.entityKey },
          UpdateExpression: 'SET #status = :open, updatedAt = :now, updatedBy = :by, version = version + :inc REMOVE closedAt, closedBy, endDate, closeReason',
          ConditionExpression: '#status = :closed',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':open': 'open', ':closed': 'closed', ':now': now, ':by': context.userId, ':inc': 1 },
        },
      }], [{
        schoolId,
        action: 'SECTION_REOPENED',
        target: { type: 'Section', id: sectionId },
        before: { status: 'closed', endDate: section.endDate, closeReason: section.closeReason },
        after: { status: 'open' },
        ...(dto.note && { reason: dto.note }),
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'SECTION_STATE_CHANGED', message: 'The classroom changed while reopening; try again.' });
      }
      throw error;
    }
    const reopened = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, section.entityKey);
    return sectionEntityToDto(reopened ?? section);
  }
}
