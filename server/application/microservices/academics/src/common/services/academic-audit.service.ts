import { Injectable } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicAuditRow, auditAlreadyRecorded, auditPut, type AcademicAuditEvent, academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import { GSIKeyBuilder, type RequestContext } from '../entities/base.entity';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Row = Parameters<DynamoDBClientService['putItem']>[1];

/**
 * ACAD-10.B01 (#1266.1) — `acadAuditCoverage` (default off). On, the academic
 * writes that had no audit row (marks, finalize, section and school
 * attendance, classroom and school enrollment, grading policy) commit one in
 * the same transaction; off, they write as before. A plain put or update
 * becomes a two-item transaction, so it is staged.
 */
export async function auditCoverageOn(tenantId: string): Promise<boolean> {
  return academicFlagOn('acadAuditCoverage', tenantId);
}

/** The error a plain conditional write throws, so callers keep one catch for both paths. */
function conditionalCheckFailed(): Error {
  return Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
}

/**
 * ACAD-1.B13 (ADR-07) — commits an academic change and its audit row in one
 * transaction, so a failed audit write aborts the change. The row is indexed
 * on the school's GSI1 partition by time for the S10 audit read.
 */
@Injectable()
export class AcademicAuditService {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  row(context: RequestContext, event: AcademicAuditEvent, now = new Date()) {
    // The token carries no display name, and an email does not belong in the row.
    const row = academicAuditRow({ tenantId: context.tenantId, userId: context.userId }, event, now);
    return {
      ...row,
      gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, event.schoolId),
      gsi1sk: `AUDIT#ACAD#${row.changedAt}#${row.auditId}`,
    };
  }

  /**
   * Writes `items` and one audit row per event atomically. A retry of a
   * mutation that already committed (same `mutationId`) is `already-recorded`.
   */
  async commit(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    items: TransactItem[],
    events: AcademicAuditEvent[],
  ): Promise<'committed' | 'already-recorded'> {
    const table = this.dynamoDBClient.getTableName();
    // One mutation can record several events; each needs its own deterministic row key.
    const audits = events.map((event, i) => auditPut(table, this.row(context, {
      ...event,
      ...(event.mutationId && { mutationId: `${event.mutationId}#${i}` }),
    })) as TransactItem);
    try {
      await this.dynamoDBClient.transactWrite(client, [...items, ...audits]);
      return 'committed';
    } catch (error) {
      if (audits.length > 0 && events.every(e => e.mutationId) && audits.every((_, i) => auditAlreadyRecorded(error, items.length + i))) {
        return 'already-recorded';
      }
      throw error;
    }
  }

  /**
   * ACAD-10.B01 — `items` with the audit row when `acadAuditCoverage` is on,
   * else `items` alone, as the caller wrote them before.
   */
  async transact(client: DynamoDBDocumentClient, context: RequestContext, items: TransactItem[], events: AcademicAuditEvent[]): Promise<void> {
    if (await auditCoverageOn(context.tenantId)) await this.commit(client, context, items, events);
    else await this.dynamoDBClient.transactWrite(client, items);
  }

  /** ACAD-10.B01 — `putItem`, audited when `acadAuditCoverage` is on. A failed condition throws ConditionalCheckFailedException either way. */
  async put(client: DynamoDBDocumentClient, context: RequestContext, item: Row, condition: string | undefined, event: AcademicAuditEvent): Promise<void> {
    if (!(await auditCoverageOn(context.tenantId))) return condition === undefined ? this.dynamoDBClient.putItem(client, item) : this.dynamoDBClient.putItem(client, item, condition);
    await this.single(client, context, { Put: { TableName: this.dynamoDBClient.getTableName(), Item: item, ...(condition && { ConditionExpression: condition }) } }, event);
  }

  /**
   * ACAD-10.B01 — `updateItem`, audited when `acadAuditCoverage` is on; returns
   * the item as written (read back after the transaction, which returns none).
   */
  async update<T>(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    entityKey: string,
    updateExpression: string,
    values: Record<string, unknown>,
    condition: string | undefined,
    names: Record<string, string> | undefined,
    event: AcademicAuditEvent,
  ): Promise<T> {
    if (!(await auditCoverageOn(context.tenantId))) {
      if (names) return this.dynamoDBClient.updateItem<T>(client, context.tenantId, entityKey, updateExpression, values, condition, names);
      if (condition !== undefined) return this.dynamoDBClient.updateItem<T>(client, context.tenantId, entityKey, updateExpression, values, condition);
      return this.dynamoDBClient.updateItem<T>(client, context.tenantId, entityKey, updateExpression, values);
    }
    await this.single(client, context, {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey },
        UpdateExpression: updateExpression,
        ExpressionAttributeValues: values,
        ...(names && Object.keys(names).length && { ExpressionAttributeNames: names }),
        ...(condition && { ConditionExpression: condition }),
      },
    }, event);
    return (await this.dynamoDBClient.getItem<T>(client, context.tenantId, entityKey, true)) as T;
  }

  private async single(client: DynamoDBDocumentClient, context: RequestContext, item: TransactItem, event: AcademicAuditEvent): Promise<void> {
    try {
      await this.commit(client, context, [item], [event]);
    } catch (error) {
      const reasons = (error as { name?: string; CancellationReasons?: Array<{ Code?: string }> });
      if (reasons?.name === 'TransactionCanceledException' && reasons.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
        throw conditionalCheckFailed();
      }
      throw error;
    }
  }
}
