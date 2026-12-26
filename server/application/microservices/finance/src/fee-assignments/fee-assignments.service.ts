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
  createFeeAssignmentPeriodEntity,
  createStudentFeeAssignmentEntity,
  feeAssignmentChainId,
  studentFeeAssignmentGsi2sk,
  type StudentFeeAssignmentEntity,
} from '../common/entities/student-fee-assignment.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { withConcurrencyLimit } from '../bulk-ops/util/concurrency-limit';
import { isOptInFee } from '../fee-structures/fee-applicability';
import { FeeAssignmentResolver } from './fee-assignment.resolver';
import { isStudentAtSchool } from '../common/utils/student-school';

export type AssignmentListStatus = 'active' | 'ended' | 'all';

/** #1947 — the periods academics sends for students' stays in a residence. */
export interface ResidentialFeePeriodsInput {
  feeType?: 'hostel' | 'transport';
  checkFeeStructureIds: string[];
  periods: Array<{ residencyId: string; studentId: string; feeStructureId: string; effectiveFrom: string; effectiveTo?: string }>;
}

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
    const rows = (await this.resolver.readChain(client, schoolId, feeAssignmentChainId(fee), context))
      .filter((r): r is StudentFeeAssignmentEntity => r.entityType === 'FEE_ASSIGNMENT');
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

  /**
   * #1947 — a residence's hostel fee follows the student's stays. Academics
   * sends the exact period each stay is billed for (an ended stay carries its
   * last day); each period is written as given, so a resend changes nothing.
   * Every fee named must be this school's opt-in hostel fee; a fee being
   * checked or opened must also be live. Nothing is written if any check fails.
   */
  async applyStayPeriods(
    schoolId: string,
    dto: ResidentialFeePeriodsInput,
    context: RequestContext,
  ): Promise<{ changed: number; unchanged: number }> {
    const feeType = dto.feeType ?? 'hostel';
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const mustBeLive = new Set([...dto.checkFeeStructureIds, ...dto.periods.filter(p => !p.effectiveTo).map(p => p.feeStructureId)]);
    const fees = new Map<string, FeeStructureEntity>();
    for (const id of new Set([...dto.checkFeeStructureIds, ...dto.periods.map(p => p.feeStructureId)])) {
      const fee = await this.dynamoDBClient.getItem<FeeStructureEntity>(client, context.tenantId, EntityKeyBuilder.feeStructure(schoolId, id));
      const problem = !fee || fee.deletedAt ? 'not_found'
        : fee.feeType !== feeType ? `not_${feeType}`
          : !isOptInFee(fee) ? 'not_opt_in'
            : mustBeLive.has(id) && fee.isActive === false ? 'inactive'
              : undefined;
      if (problem) {
        throw new BadRequestException({
          code: feeType === 'transport' ? FinanceErrors.TRANSPORT_FEE_INVALID : FinanceErrors.HOSTEL_FEE_INVALID,
          message: `Fee structure ${id} cannot bill a ${feeType === 'transport' ? 'rider' : 'stay'} (${problem}); link an active opt-in ${feeType} fee of this school.`,
          feeStructureId: id,
          reason: problem,
        });
      }
      fees.set(id, fee!);
    }
    const opening = [...new Set(dto.periods.filter(p => !p.effectiveTo).map(p => p.studentId))];
    if (opening.length) {
      const inSchool = await this.studentsInSchool(schoolId, opening, context);
      const missing = opening.filter(id => !inSchool.has(id));
      if (missing.length) {
        throw new BadRequestException({
          code: FinanceErrors.STUDENT_NOT_IN_SCHOOL,
          message: 'A stay names a student this school does not have',
          studentIds: missing,
        });
      }
    }
    let changed = 0;
    for (const p of dto.periods) {
      const outcome = await this.setPeriod(client, schoolId, feeAssignmentChainId(fees.get(p.feeStructureId)!), p, context);
      if (outcome === 'changed') changed += 1;
    }
    this.logger.log({ action: 'fee_assignment.residential', schoolId, periods: dto.periods.length, changed });
    return { changed, unchanged: dto.periods.length - changed };
  }

  /**
   * Writes one stay's period. Periods of one fee and student never overlap and
   * none is lost: a closed period that ends before the other begins is kept as
   * an earlier period, whichever arrives first. An overlapping period from
   * another source that starts earlier than the row's is stale and dropped.
   */
  private async setPeriod(
    client: DynamoDBDocumentClient,
    schoolId: string,
    chainId: string,
    p: ResidentialFeePeriodsInput['periods'][number],
    context: RequestContext,
  ): Promise<'changed' | 'unchanged'> {
    const entityKey = EntityKeyBuilder.feeAssignment(schoolId, chainId, p.studentId);
    const existing = await this.dynamoDBClient.getItem<StudentFeeAssignmentEntity>(
      client, context.tenantId, entityKey, { consistentRead: true },
    );
    const status = p.effectiveTo ? 'ended' : 'active';
    const live = existing && existing.isActive !== false ? existing : undefined;
    const otherSource = !!live && live.residencyId !== p.residencyId;
    if (live && otherSource && live.effectiveFrom > p.effectiveFrom) {
      // An earlier stay arriving after a later period: kept beside it when it ends first, else stale.
      return p.effectiveTo && p.effectiveTo < live.effectiveFrom
        ? this.keepEarlierPeriod(client, schoolId, chainId, live, { ...p, effectiveTo: p.effectiveTo }, context)
        : 'unchanged';
    }
    if (
      live
      && live.status === status
      && live.effectiveFrom === p.effectiveFrom
      && (live.effectiveTo ?? null) === (p.effectiveTo ?? null)
      && live.residencyId === p.residencyId
    ) {
      return 'unchanged';
    }
    const keep = live && otherSource && live.effectiveTo && live.effectiveTo < p.effectiveFrom ? live : undefined;
    const now = new Date().toISOString();
    const audit = buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
      action: p.effectiveTo ? 'fee_assignment.ended' : 'fee_assignment.assigned',
      subjectType: 'FEE_ASSIGNMENT',
      subjectId: chainId,
      schoolId,
      studentId: p.studentId,
      refs: { residencyId: p.residencyId, ...(keep ? { keptPeriodFrom: keep.effectiveFrom } : {}) },
      ...(existing ? { before: { status: existing.status, effectiveFrom: existing.effectiveFrom, effectiveTo: existing.effectiveTo ?? null } } : {}),
      after: { status, effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo ?? null },
    }, context);
    if (!existing) {
      const entity = createStudentFeeAssignmentEntity(
        context.tenantId, schoolId, chainId, p.studentId, { effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo }, context.userId, now,
      );
      await this.dynamoDBClient.putItemWithAudit(client, { ...entity, status, residencyId: p.residencyId }, audit, 'attribute_not_exists(entityKey)');
      return 'changed';
    }
    const values: Record<string, unknown> = {
      ':from': p.effectiveFrom, ':status': status, ':true': true, ':now': now, ':user': context.userId, ':one': 1, ':current': existing.version,
      ':stay': p.residencyId,
    };
    let update = 'SET effectiveFrom = :from, #status = :status, isActive = :true, residencyId = :stay, updatedAt = :now, updatedBy = :user, #v = #v + :one';
    if (keep) update += ', earlierPeriods = :true';
    if (p.effectiveTo) {
      update += ', effectiveTo = :to';
      values[':to'] = p.effectiveTo;
    } else {
      update += ' REMOVE effectiveTo';
    }
    await this.dynamoDBClient.transactWrite(client, [
      ...(keep ? [this.periodPut(schoolId, chainId, keep, context, now)] : []),
      {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey },
          UpdateExpression: update,
          ConditionExpression: '#v = :current',
          ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
          ExpressionAttributeValues: values,
        },
      },
      audit,
    ]);
    return 'changed';
  }

  /** Keeps a closed period that ends before the assignment's current one begins, beside it. */
  private async keepEarlierPeriod(
    client: DynamoDBDocumentClient,
    schoolId: string,
    chainId: string,
    current: StudentFeeAssignmentEntity,
    p: { residencyId: string; studentId: string; effectiveFrom: string; effectiveTo: string },
    context: RequestContext,
  ): Promise<'changed' | 'unchanged'> {
    const kept = await this.dynamoDBClient.getItem<{ effectiveTo?: string; residencyId?: string }>(
      client, context.tenantId, EntityKeyBuilder.feeAssignmentPeriod(schoolId, chainId, p.studentId, p.effectiveFrom), { consistentRead: true },
    );
    if (kept && kept.effectiveTo === p.effectiveTo && kept.residencyId === p.residencyId && current.earlierPeriods) return 'unchanged';
    const now = new Date().toISOString();
    await this.dynamoDBClient.transactWrite(client, [
      this.periodPut(schoolId, chainId, { ...p, residencyId: p.residencyId }, context, now),
      {
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: current.entityKey },
          UpdateExpression: 'SET earlierPeriods = :true, updatedAt = :now, updatedBy = :user, #v = #v + :one',
          ConditionExpression: '#v = :current',
          ExpressionAttributeNames: { '#v': 'version' },
          ExpressionAttributeValues: { ':true': true, ':now': now, ':user': context.userId, ':one': 1, ':current': current.version },
        },
      },
      buildAuditPut(this.dynamoDBClient.getTableName(), context.tenantId, {
        action: 'fee_assignment.ended',
        subjectType: 'FEE_ASSIGNMENT',
        subjectId: chainId,
        schoolId,
        studentId: p.studentId,
        reason: 'earlier period kept',
        refs: { residencyId: p.residencyId },
        after: { status: 'ended', effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo },
      }, context),
    ]);
    return 'changed';
  }

  private periodPut(
    schoolId: string,
    chainId: string,
    period: { studentId: string; effectiveFrom: string; effectiveTo?: string; residencyId?: string },
    context: RequestContext,
    now: string,
  ) {
    return {
      Put: {
        TableName: this.dynamoDBClient.getTableName(),
        Item: createFeeAssignmentPeriodEntity(
          context.tenantId, schoolId, chainId, period.studentId,
          { effectiveFrom: period.effectiveFrom, effectiveTo: period.effectiveTo!, residencyId: period.residencyId }, context.userId, now,
        ),
      },
    };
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
      if (isStudentAtSchool(info, schoolId)) confirmed.add(studentId);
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
    // #1947 — a closed period that ends before the new one begins is kept, so a late invoice dated in it still bills.
    const keep = existing.isActive !== false && existing.effectiveTo && existing.effectiveTo < effectiveFrom ? existing : undefined;
    if (keep) update += ', earlierPeriods = :true';
    // A hand assignment is no longer a residential stay's period.
    if (effectiveTo) {
      update += ', effectiveTo = :to REMOVE residencyId';
      values[':to'] = effectiveTo;
    } else {
      update += ' REMOVE effectiveTo, residencyId';
    }
    if (keep) {
      await this.dynamoDBClient.transactWrite(client, [
        this.periodPut(schoolId, chainId, keep as typeof keep & { effectiveTo: string }, context, now),
        {
          Update: {
            TableName: this.dynamoDBClient.getTableName(),
            Key: { tenantId: context.tenantId, entityKey },
            UpdateExpression: update,
            ConditionExpression: '#v = :current',
            ExpressionAttributeNames: { '#status': 'status', '#v': 'version' },
            ExpressionAttributeValues: values,
          },
        },
        audit({ status: existing.status, effectiveFrom: existing.effectiveFrom, effectiveTo: existing.effectiveTo ?? null }),
      ]);
      return 'changed';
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
