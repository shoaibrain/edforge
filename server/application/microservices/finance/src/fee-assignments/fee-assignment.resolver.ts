import { Injectable } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import {
  assignmentCovers,
  feeAssignmentChainId,
  type FeeAssignmentPeriodEntity,
  type StudentFeeAssignmentEntity,
} from '../common/entities/student-fee-assignment.entity';
import { isOptInFee } from '../fee-structures/fee-applicability';
import type { StayWindowMemo, StayWindowsByChain } from './hostel-stay-billing';
import type { StayWindow } from './hostel-stay-share';

/** Student id → the requested opt-in fee ids assigned to them on the run's billing date. */
export type FeeAssignmentMemo = Map<string, ReadonlySet<string>>;

export const NO_ASSIGNED_FEES: ReadonlySet<string> = new Set();

interface OptInFee {
  feeStructureId: string;
  versionParentId?: string;
  assignmentMode?: 'grade' | 'opt_in';
}

/** Chain id → the requested opt-in fee ids stored under it. */
function feesByChain(fees: readonly OptInFee[]): Map<string, string[]> {
  const byChain = new Map<string, string[]>();
  for (const fee of fees) {
    if (!isOptInFee(fee)) continue;
    const chainId = feeAssignmentChainId(fee);
    byChain.set(chainId, [...(byChain.get(chainId) ?? []), fee.feeStructureId]);
  }
  return byChain;
}

/**
 * #1589 — which requested opt-in fees a student is assigned on a billing date.
 * Read-only; every invoicing path asks it before deciding what to bill.
 */
@Injectable()
export class FeeAssignmentResolver {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  /** One student: a batch get on the deterministic keys of the requested opt-in fees. */
  async assignedFeeIdsForStudent(
    schoolId: string,
    studentId: string,
    fees: readonly OptInFee[],
    billingDate: string,
    context: RequestContext,
  ): Promise<ReadonlySet<string>> {
    const byChain = feesByChain(fees);
    if (byChain.size === 0) return NO_ASSIGNED_FEES;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await this.dynamoDBClient.batchGetItems<StudentFeeAssignmentEntity>(
      client,
      [...byChain.keys()].map(chainId => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.feeAssignment(schoolId, chainId, studentId),
      })),
    );
    const assigned = new Set<string>();
    for (const row of rows) {
      if (row.studentId !== studentId) continue;
      if (!assignmentCovers(row, billingDate) && !(row.earlierPeriods && await this.earlierPeriodCovers(client, row, billingDate, context))) continue;
      for (const feeId of byChain.get(row.feeStructureId) ?? []) assigned.add(feeId);
    }
    return assigned;
  }

  /** A bulk run: one prefix query per requested opt-in fee, read to exhaustion. */
  async seedForFees(
    schoolId: string,
    fees: readonly OptInFee[],
    billingDate: string,
    context: RequestContext,
  ): Promise<FeeAssignmentMemo> {
    const memo: FeeAssignmentMemo = new Map();
    const byChain = feesByChain(fees);
    if (byChain.size === 0) return memo;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    for (const [chainId, feeIds] of byChain) {
      const rows = await this.readChain(client, schoolId, chainId, context);
      for (const row of rows) {
        if (!assignmentCovers(row, billingDate)) continue;
        const assigned = new Set(memo.get(row.studentId) ?? []);
        for (const feeId of feeIds) assigned.add(feeId);
        memo.set(row.studentId, assigned);
      }
    }
    return memo;
  }

  /**
   * #1947 — the stay windows of one student for the hostel fees, by fee chain:
   * the live row plus all its kept earlier periods, those an operator made by
   * hand included (they are days the student was assigned). A chain whose live
   * row an operator made by hand (no stay behind it) is left out, and keeps
   * billing by date.
   */
  async stayWindowsForStudent(
    schoolId: string,
    studentId: string,
    fees: readonly OptInFee[],
    context: RequestContext,
  ): Promise<StayWindowsByChain> {
    const byChain = feesByChain(fees);
    const out = new Map<string, StayWindow[]>();
    if (byChain.size === 0) return out;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await this.dynamoDBClient.batchGetItems<StudentFeeAssignmentEntity>(
      client,
      [...byChain.keys()].map(chainId => ({
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.feeAssignment(schoolId, chainId, studentId),
      })),
    );
    for (const row of rows) {
      if (row.studentId !== studentId || row.isActive === false || !row.residencyId) continue;
      const windows: StayWindow[] = [{ from: row.effectiveFrom, ...(row.effectiveTo ? { to: row.effectiveTo } : {}) }];
      if (row.earlierPeriods) windows.push(...(await this.earlierStayWindows(client, row, context)));
      out.set(row.feeStructureId, windows);
    }
    return out;
  }

  /** A bulk run: every student's stay windows for the hostel fees, one chain read per fee. */
  async stayWindowsForFees(
    schoolId: string,
    fees: readonly OptInFee[],
    context: RequestContext,
  ): Promise<StayWindowMemo> {
    const memo = new Map<string, Map<string, StayWindow[]>>();
    const byChain = feesByChain(fees);
    if (byChain.size === 0) return memo;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    for (const chainId of byChain.keys()) {
      const rows = await this.readChain(client, schoolId, chainId, context);
      const byStudent = new Map<string, Array<StudentFeeAssignmentEntity | FeeAssignmentPeriodEntity>>();
      for (const row of rows) byStudent.set(row.studentId, [...(byStudent.get(row.studentId) ?? []), row]);
      for (const [studentId, own] of byStudent) {
        const main = own.find((r): r is StudentFeeAssignmentEntity => r.entityType === 'FEE_ASSIGNMENT');
        if (!main || main.isActive === false || !main.residencyId) continue;
        const windows = own
          .filter(r => r.entityType === 'FEE_ASSIGNMENT' ? r === main : true)
          .map(r => ({ from: r.effectiveFrom, ...(r.effectiveTo ? { to: r.effectiveTo } : {}) }));
        const chains = memo.get(studentId) ?? new Map<string, StayWindow[]>();
        chains.set(chainId, windows);
        memo.set(studentId, chains);
      }
    }
    return memo;
  }

  private async earlierStayWindows(
    client: DynamoDBDocumentClient,
    row: StudentFeeAssignmentEntity,
    context: RequestContext,
  ): Promise<StayWindow[]> {
    const windows: StayWindow[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.query<FeeAssignmentPeriodEntity>(
        client, context.tenantId, `${row.entityKey}#`, undefined, undefined, undefined, undefined, decodeCursor(cursor),
      );
      for (const p of page.items) {
        if (p.entityType === 'FEE_ASSIGNMENT_PERIOD') windows.push({ from: p.effectiveFrom, to: p.effectiveTo });
      }
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return windows;
  }

  /** #1947 — whether one of the assignment's kept earlier periods covers the date. */
  private async earlierPeriodCovers(
    client: DynamoDBDocumentClient,
    row: StudentFeeAssignmentEntity,
    billingDate: string,
    context: RequestContext,
  ): Promise<boolean> {
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.query<FeeAssignmentPeriodEntity>(
        client, context.tenantId, `${row.entityKey}#`, undefined, undefined, undefined, undefined, decodeCursor(cursor),
      );
      if (page.items.some(p => p.entityType === 'FEE_ASSIGNMENT_PERIOD' && assignmentCovers(p, billingDate))) return true;
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return false;
  }

  /** Every assignment row stored under the fee chain, ended ones and kept earlier periods included. */
  async readChain(
    client: DynamoDBDocumentClient,
    schoolId: string,
    chainId: string,
    context: RequestContext,
  ): Promise<Array<StudentFeeAssignmentEntity | FeeAssignmentPeriodEntity>> {
    const rows: Array<StudentFeeAssignmentEntity | FeeAssignmentPeriodEntity> = [];
    let cursor: string | undefined;
    do {
      const page = await this.dynamoDBClient.query<StudentFeeAssignmentEntity | FeeAssignmentPeriodEntity>(
        client,
        context.tenantId,
        EntityKeyBuilder.feeAssignmentPrefix(schoolId, chainId),
        undefined,
        undefined,
        undefined,
        undefined,
        decodeCursor(cursor),
      );
      rows.push(...page.items);
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return rows;
  }
}
