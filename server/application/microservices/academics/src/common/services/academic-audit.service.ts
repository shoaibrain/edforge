import { Injectable } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicAuditRow, auditAlreadyRecorded, auditPut, type AcademicAuditEvent } from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import { GSIKeyBuilder, type RequestContext } from '../entities/base.entity';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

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
}
