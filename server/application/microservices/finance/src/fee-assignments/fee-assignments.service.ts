import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { localIsoDate } from '@app/common-utils';
import { STUDENT_FEE_ASSIGNMENT_GROUP_MAX } from '@aibrains/shared-types';
import type {
  BulkStudentFeeAssignmentDto,
  BulkStudentFeeAssignmentResult,
  StudentFeeAssignment,
  StudentFeeAssignmentFailureCode,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { buildAuditPut } from '../common/entities/finance-ledger-audit.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { FeeStructureEntity } from '../common/entities/fee-structure.entity';
import {
  createStudentFeeAssignmentEntity,
  feeAssignmentChainId,
  studentFeeAssignmentGsi2sk,
  type StudentFeeAssignmentEntity,
} from '../common/entities/student-fee-assignment.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { withConcurrencyLimit } from '../bulk-ops/util/concurrency-limit';
import { isOptInFee } from '../fee-structures/fee-applicability';
import { FeeAssignmentResolver } from './fee-assignment.resolver';

export type AssignmentListStatus = 'active' | 'ended' | 'all';

const WRITE_CONCURRENCY = 5;
const LOOKUP_CONCURRENCY = 10;

export function studentFeeAssignmentToDto(entity: StudentFeeAssignmentEntity): StudentFeeAssignment {
  return {
    schoolId: entity.schoolId,
    feeStructureId: entity.feeStructureId,
    studentId: entity.studentId,
    effectiveFrom: entity.effectiveFrom,
    ...(entity.effectiveTo ? { effectiveTo: entity.effectiveTo } : {}),
    status: entity.status,
    version: entity.version,
    createdAt: entity.createdAt,
    createdBy: entity.createdBy,
    updatedAt: entity.updatedAt,
    updatedBy: entity.updatedBy,
  };
}

function listed(rows: StudentFeeAssignmentEntity[], status: AssignmentListStatus): StudentFeeAssignment[] {
  return rows
    .filter(r => r.isActive !== false && (status === 'all' || r.status === status))
    .map(studentFeeAssignmentToDto);
}

type Outcome = 'changed' | 'unchanged' | StudentFeeAssignmentFailureCode;

/**
 * #1589 — assign students to an opt-in fee structure and end those
 * assignments. Every change writes its ledger audit row in the same
 * transaction; a request that changes nothing writes nothing.
 */
@Injectable()
export class FeeAssignmentsService {
  private readonly logger = new Logger(FeeAssignmentsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly resolver: FeeAssignmentResolver,
  ) {}

  async listForFee(
    schoolId: string,
    feeStructureId: string,
    status: AssignmentListStatus,
    context: RequestContext,
  ): Promise<{ items: StudentFeeAssignment[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const fee = await this.loadFee(client, schoolId, feeStructureId, context);
    const rows = await this.resolver.readChain(client, schoolId, feeAssignmentChainId(fee), context);
    return { items: listed(rows, status) };
  }

  async listForStudent(
    schoolId: string,
    studentId: string,
    status: AssignmentListStatus,
    context: RequestContext,
  ): Promise<{ items: StudentFeeAssignment[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows: StudentFeeAssignmentEntity[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<StudentFeeAssignmentEntity>(
        client,
        'GSI2',
        GSIKeyBuilder.studentScope(context.tenantId, studentId),
        studentFeeAssignmentGsi2sk(schoolId, ''),
        'begins_with',
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        decodeCursor(cursor),
      );
      rows.push(...page.items.filter(r => r.entityType === 'FEE_ASSIGNMENT' && r.schoolId === schoolId));
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return { items: listed(rows, status) };
  }

  async bulk(
    schoolId: string,
    feeStructureId: string,
    dto: BulkStudentFeeAssignmentDto,
    context: RequestContext,
  ): Promise<BulkStudentFeeAssignmentResult> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const fee = await this.loadFee(client, schoolId, feeStructureId, context);
    const chainId = feeAssignmentChainId(fee);
    const outcomes = new Map<string, Outcome>();
    let studentIds: string[];

    if (dto.action === 'assign') {
      if (!isOptInFee(fee)) {
        throw new BadRequestException({
          code: FinanceErrors.FEE_NOT_OPT_IN,
          message: `Fee structure "${fee.name}" bills by grade; only an opt-in fee takes student assignments.`,
          feeStructureId,
        });
      }
      studentIds = await this.targetStudents(schoolId, dto, dto.effectiveFrom, context);
      const inSchool = dto.groupId ? new Set(studentIds) : await this.studentsInSchool(schoolId, studentIds, context);
      await withConcurrencyLimit(studentIds, WRITE_CONCURRENCY, async (studentId) => {
        outcomes.set(
          studentId,
          inSchool.has(studentId)
            ? await this.assignOne(client, schoolId, chainId, studentId, dto.effectiveFrom!, dto.effectiveTo, context)
            : FinanceErrors.STUDENT_NOT_IN_SCHOOL as Outcome,
        );
      });
    } else {
      const endDate = dto.effectiveTo ?? await this.schoolToday(context);
      studentIds = await this.targetStudents(schoolId, dto, undefined, context);
      await withConcurrencyLimit(studentIds, WRITE_CONCURRENCY, async (studentId) => {
        outcomes.set(studentId, await this.endOne(client, schoolId, chainId, studentId, endDate, context));
      });
    }

    const result: BulkStudentFeeAssignmentResult = { action: dto.action, changed: [], unchanged: [], failed: [] };
    for (const studentId of studentIds) {
      const outcome = outcomes.get(studentId)!;
      if (outcome === 'changed') result.changed.push(studentId);
      else if (outcome === 'unchanged') result.unchanged.push(studentId);
      else result.failed.push({ studentId, code: outcome });
    }
    this.logger.log({
      action: 'fee_assignment.bulk',
      schoolId,
      feeStructureId: chainId,
      op: dto.action,
      ...(dto.groupId && { groupId: dto.groupId }),
      changed: result.changed.length,
      unchanged: result.unchanged.length,
      failed: result.failed.length,
    });
    return result;
  }

  /**
   * #1948 — the students a bulk call names: its `studentIds`, or the saved
   * group's students read from academics on `asOf` (the school's today when
   * absent). An empty group changes nothing.
   */
  private async targetStudents(schoolId: string, dto: BulkStudentFeeAssignmentDto, asOf: string | undefined, context: RequestContext): Promise<string[]> {
    if (!dto.groupId) return dto.studentIds ?? [];
    const group = await this.identityClient.getGroupStudentIds(dto.groupId, schoolId, asOf, context);
    if (group.kind === 'not_found') {
      throw new NotFoundException({ code: FinanceErrors.FEE_GROUP_NOT_FOUND, message: `Group ${dto.groupId} not found`, groupId: dto.groupId });
    }
    if (group.studentIds.length > STUDENT_FEE_ASSIGNMENT_GROUP_MAX) {
      throw new BadRequestException({
        code: FinanceErrors.FEE_GROUP_TOO_LARGE,
        message: `The group has ${group.studentIds.length} students; one call covers at most ${STUDENT_FEE_ASSIGNMENT_GROUP_MAX}`,
        groupId: dto.groupId,
      });
    }
    return [...new Set(group.studentIds)];
  }

  /** DELETE: ends one student's assignment today. Ending an ended assignment changes nothing. */
  async end(
    schoolId: string,
    feeStructureId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<StudentFeeAssignment> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const fee = await this.loadFee(client, schoolId, feeStructureId, context);
    const chainId = feeAssignmentChainId(fee);
    const outcome = await this.endOne(client, schoolId, chainId, studentId, await this.schoolToday(context), context);
    if (outcome === FinanceErrors.FEE_ASSIGNMENT_NOT_FOUND) {
      throw new NotFoundException({
        code: FinanceErrors.FEE_ASSIGNMENT_NOT_FOUND,
        message: `Student ${studentId} is not assigned to this fee`,
      });
    }
    const row = await this.dynamoDBClient.getItem<StudentFeeAssignmentEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.feeAssignment(schoolId, chainId, studentId),
      { consistentRead: true },
    );
    return studentFeeAssignmentToDto(row!);
  }

  private async loadFee(
    client: DynamoDBDocumentClient,
    schoolId: string,
    feeStructureId: string,
    context: RequestContext,
  ): Promise<FeeStructureEntity> {
    const fee = await this.dynamoDBClient.getItem<FeeStructureEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.feeStructure(schoolId, feeStructureId),
    );
    if (!fee || fee.deletedAt) {
      throw new NotFoundException(`Fee structure ${feeStructureId} not found`);
    }
    return fee;
  }

  /**
   * The requested students academics confirms at this school. A lookup that
   * fails (not a 404) refuses the whole request before anything is written.
   */
  private async studentsInSchool(schoolId: string, studentIds: string[], context: RequestContext): Promise<Set<string>> {
    const confirmed = new Set<string>();
    const lookupContext = { ...context, schoolId };
    await withConcurrencyLimit(studentIds, LOOKUP_CONCURRENCY, async (studentId) => {
      const info = await this.identityClient.getStudentInfo(studentId, lookupContext, { strict: true });
      if (info && (!info.schoolId || info.schoolId === schoolId)) confirmed.add(studentId);
    });
    return confirmed;
  }

  private async assignOne(
    client: DynamoDBDocumentClient,
    schoolId: string,
    chainId: string,
    studentId: string,
    effectiveFrom: string,
    effectiveTo: string | undefined,
    context: RequestContext,
  ): Promise<Outcome> {
    const entityKey = EntityKeyBuilder.feeAssignment(schoolId, chainId, studentId);
    const existing = await this.dynamoDBClient.getItem<StudentFeeAssignmentEntity>(
      client, context.tenantId, entityKey, { consistentRead: true },
    );
    const now = new Date().toISOString();
    const audit = (before: Record<string, unknown> | undefined) => buildAuditPut(
      this.dynamoDBClient.getTableName(),
      context.tenantId,
      {
        action: 'fee_assignment.assigned',
        subjectType: 'FEE_ASSIGNMENT',
        subjectId: chainId,
        schoolId,
        studentId,
        ...(before ? { before } : {}),
        after: { status: 'active', effectiveFrom, effectiveTo: effectiveTo ?? null },
      },
      context,
    );

    if (!existing) {
      const entity = createStudentFeeAssignmentEntity(
        context.tenantId, schoolId, chainId, studentId, { effectiveFrom, effectiveTo }, context.userId, now,
      );
      await this.dynamoDBClient.putItemWithAudit(client, entity, audit(undefined), 'attribute_not_exists(entityKey)');
      return 'changed';
    }

    if (
      existing.isActive !== false
      && existing.status === 'active'
      && existing.effectiveFrom === effectiveFrom
      && (existing.effectiveTo ?? null) === (effectiveTo ?? null)
    ) {
      return 'unchanged';
    }

    const values: Record<string, unknown> = {
      ':from': effectiveFrom,
      ':active': 'active',
      ':true': true,
      ':now': now,
      ':user': context.userId,
      ':one': 1,
      ':current': existing.version,
    };
    let update = 'SET effectiveFrom = :from, #status = :active, isActive = :true, updatedAt = :now, updatedBy = :user, #v = #v + :one';
    if (effectiveTo) {
      update += ', effectiveTo = :to';
      values[':to'] = effectiveTo;
    } else {
      update += ' REMOVE effectiveTo';
    }
    await this.dynamoDBClient.updateItemWithAudit(
      client,
      context.tenantId,
      entityKey,
      update,
      values,
      '#v = :current',
      { '#status': 'status', '#v': 'version' },
      audit({ status: existing.status, effectiveFrom: existing.effectiveFrom, effectiveTo: existing.effectiveTo ?? null }),
    );
    return 'changed';
  }

  private async endOne(
    client: DynamoDBDocumentClient,
    schoolId: string,
    chainId: string,
    studentId: string,
    endDate: string,
    context: RequestContext,
  ): Promise<Outcome> {
    const entityKey = EntityKeyBuilder.feeAssignment(schoolId, chainId, studentId);
    const existing = await this.dynamoDBClient.getItem<StudentFeeAssignmentEntity>(
      client, context.tenantId, entityKey, { consistentRead: true },
    );
    if (!existing || existing.isActive === false) return FinanceErrors.FEE_ASSIGNMENT_NOT_FOUND as Outcome;
    if (existing.status === 'ended' && existing.effectiveTo && existing.effectiveTo <= endDate) return 'unchanged';

    // Ending never lengthens an assignment: an earlier planned end stays.
    const effectiveTo = existing.effectiveTo && existing.effectiveTo < endDate ? existing.effectiveTo : endDate;
    await this.dynamoDBClient.updateItemWithAudit(
      client,
      context.tenantId,
      entityKey,
      'SET effectiveTo = :to, #status = :ended, updatedAt = :now, updatedBy = :user, #v = #v + :one',
      {
        ':to': effectiveTo,
        ':ended': 'ended',
        ':now': new Date().toISOString(),
        ':user': context.userId,
        ':one': 1,
        ':current': existing.version,
      },
      '#v = :current',
      { '#status': 'status', '#v': 'version' },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'fee_assignment.ended',
        subjectType: 'FEE_ASSIGNMENT',
        subjectId: chainId,
        schoolId,
        studentId,
        before: { status: existing.status, effectiveTo: existing.effectiveTo ?? null },
        after: { status: 'ended', effectiveTo },
      }, context),
    );
    return 'changed';
  }

  private async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }
}
