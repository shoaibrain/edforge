import { ForbiddenException, Injectable, Logger, NotFoundException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { queryEveryPage, decodeKey } from '@app/common-utils';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import { blockMatches, guardianRecordBlocked, recordAccessRef } from '../common/record-access';

/** Only these may close or reopen a record, or read who did. */
const DECIDERS = new Set(['TenantAdmin', 'Principal']);

export interface RecordAccessChange {
  guardianId: string;
  guardianName: string;
  blocked: boolean;
  reason: string;
  changedBy: string;
  /** As they were when the change was made; the name is absent if it could not be read. */
  changedByName?: string;
  changedByRole: string;
  changedAt: string;
}

export interface RecordAccessView {
  blockedGuardianIds: string[];
  history: RecordAccessChange[];
}

/** "Can't see this child's record": set per adult per child, separate from "No contact". */
@Injectable()
export class RecordAccessService {
  private readonly logger = new Logger(RecordAccessService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identity: IdentityClientService,
  ) {}

  async view(schoolId: string, studentId: string, context: RequestContext): Promise<RecordAccessView> {
    const { client, student } = await this.open(schoolId, studentId, context);
    return this.toView(client, student, context);
  }

  async set(
    schoolId: string,
    studentId: string,
    guardianId: string,
    change: { blocked: boolean; reason: string },
    context: RequestContext,
  ): Promise<RecordAccessView> {
    const { client, student, role } = await this.open(schoolId, studentId, context);
    const guardian = student.guardians?.find((g) => g.guardianId === guardianId);
    if (!guardian) {
      throw new NotFoundException({ code: 'GUARDIAN_NOT_FOUND', message: 'This student has no such guardian', meta: { guardianId } });
    }
    if (guardianRecordBlocked(student, guardian) === change.blocked) return this.toView(client, student, context);

    const current = student.recordAccessBlocks ?? [];
    const next = change.blocked
      ? [...current, recordAccessRef(guardian)]
      : current.filter((b) => !blockMatches(b, guardian));
    const now = new Date().toISOString();
    const table = this.ddb.getTableName();
    const changedByName = await this.identity.displayNameOf(context.userId, context);
    const row = {
      tenantId: context.tenantId,
      entityKey: `${historyPrefix(studentId)}${now}#${randomUUID()}`,
      entityType: 'RECORD_ACCESS_CHANGE',
      studentId,
      schoolId,
      guardianId,
      guardianName: nameOf(guardian),
      blocked: change.blocked,
      reason: change.reason,
      changedBy: context.userId,
      ...(changedByName && { changedByName }),
      changedByRole: role,
      changedAt: now,
    };
    try {
      await this.audit.commit(client, context, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(studentId) },
            UpdateExpression: 'SET recordAccessBlocks = :blocks, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
            ConditionExpression: student.version === undefined ? 'attribute_not_exists(#version)' : '#version = :observed',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: {
              ':blocks': next, ':now': now, ':by': context.userId, ':zero': 0, ':inc': 1,
              ...(student.version !== undefined && { ':observed': student.version }),
            },
          },
        },
        { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ], [{
        schoolId,
        action: change.blocked ? 'STUDENT_RECORD_ACCESS_CLOSED' : 'STUDENT_RECORD_ACCESS_REOPENED',
        target: { type: 'Student', id: studentId },
        after: { guardianId, blocked: change.blocked },
        reason: change.reason,
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'STUDENT_VERSION_CONFLICT', message: 'The student record changed. Open it again and retry.' });
      }
      throw error;
    }
    if (guardian.userId) this.dataScope.invalidateScope(guardian.userId, schoolId);
    this.logger.log(`record access ${change.blocked ? 'closed' : 'reopened'}: studentId=${studentId} guardianId=${guardianId} by=${context.userId}`);
    return this.toView(client, { ...student, recordAccessBlocks: next }, context);
  }

  private async open(schoolId: string, studentId: string, context: RequestContext) {
    const role = context.role === 'TenantAdmin'
      ? context.role
      : (await this.dataScope.resolveScope(context.userId, schoolId, context)).role;
    if (!role || !DECIDERS.has(role)) {
      throw new ForbiddenException({ code: 'RECORD_ACCESS_NOT_ALLOWED', message: 'Only the principal or an organization admin can do this' });
    }
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const student = await this.ddb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true);
    if (!student || student.primarySchoolId !== schoolId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school', meta: { studentId } });
    }
    return { client, student, role };
  }

  private async toView(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, student: Student, context: RequestContext): Promise<RecordAccessView> {
    const rows = await queryEveryPage<RecordAccessChange & { entityKey: string }>(async (startKey, pageSize) => {
      const page = await this.ddb.query<RecordAccessChange & { entityKey: string }>(
        client, context.tenantId, historyPrefix(student.studentId), undefined, undefined, undefined, pageSize, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    }, 100);
    return {
      blockedGuardianIds: (student.guardians ?? []).filter((g) => guardianRecordBlocked(student, g)).map((g) => g.guardianId),
      history: rows
        .sort((a, b) => b.entityKey.localeCompare(a.entityKey))
        .map(({ guardianId, guardianName, blocked, reason, changedBy, changedByName, changedByRole, changedAt }) => ({
          guardianId, guardianName, blocked, reason, changedBy, ...(changedByName && { changedByName }), changedByRole, changedAt,
        })),
    };
  }
}

const historyPrefix = (studentId: string): string => `RECORD_ACCESS#${studentId}#`;
const nameOf = (g: Guardian): string => `${g.firstName ?? ''} ${g.lastName ?? ''}`.trim();
