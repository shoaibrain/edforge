import { BadRequestException, Injectable } from '@nestjs/common';
import type { LedgerAuditPage, LedgerAuditQuery } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import type { LedgerAuditEntity } from '../common/entities/finance-ledger-audit.entity';
import { LEDGER_AUDIT_GSI_PREFIX, ledgerAuditKeyPrefix } from '../common/entities/finance-ledger-audit.builder';
import { ledgerAuditEntityToDto } from '../common/mappers/ledger-audit.mapper';
import { FinanceErrors } from '../common/errors/finance-errors';

const DEFAULT_LIMIT = 50;

/**
 * Reads the ledger audit rows (FIN-4.7). One subject's history comes from the
 * subject-prefixed sort key, oldest first; the school feed from GSI1, newest
 * first. Rows from another school are never returned.
 */
@Injectable()
export class LedgerAuditService {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async list(schoolId: string, query: LedgerAuditQuery, context: RequestContext): Promise<LedgerAuditPage> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const limit = query.limit ?? DEFAULT_LIMIT;
    const bySubject = Boolean(query.entityType && query.entityId);
    const startKey = this.startKeyFor(schoolId, query, bySubject, context);

    const page = await this.withCursorErrorsAs400(() => bySubject
      ? this.dynamoDBClient.query<LedgerAuditEntity>(
          client,
          context.tenantId,
          ledgerAuditKeyPrefix(query.entityType!, query.entityId!),
          'schoolId = :schoolId',
          { ':schoolId': schoolId },
          undefined,
          limit,
          startKey,
        )
      : this.dynamoDBClient.queryGSI<LedgerAuditEntity>(
          client,
          'GSI1',
          GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
          LEDGER_AUDIT_GSI_PREFIX,
          'begins_with',
          undefined,
          undefined,
          undefined,
          limit,
          false,
          startKey,
        ));

    return {
      items: page.items.map(ledgerAuditEntityToDto),
      ...(page.lastEvaluatedKey ? { lastEvaluatedKey: page.lastEvaluatedKey } : {}),
      hasMore: page.hasMore,
    };
  }

  /**
   * A cursor is only valid for the query that produced it: same tenant, and
   * the same subject (by sort-key prefix) or the same school feed. Anything
   * else is refused as 400 INVALID_CURSOR instead of reaching DynamoDB.
   */
  private startKeyFor(
    schoolId: string,
    query: LedgerAuditQuery,
    bySubject: boolean,
    context: RequestContext,
  ): Record<string, any> | undefined {
    if (!query.cursor) return undefined;
    const key = decodeCursor(query.cursor);
    const fits = key && key.tenantId === context.tenantId && (bySubject
      ? typeof key.entityKey === 'string'
        && key.entityKey.startsWith(ledgerAuditKeyPrefix(query.entityType!, query.entityId!))
      : key.gsi1pk === GSIKeyBuilder.schoolScope(context.tenantId, schoolId)
        && typeof key.gsi1sk === 'string'
        && key.gsi1sk.startsWith(LEDGER_AUDIT_GSI_PREFIX));
    if (!fits) throw this.invalidCursor();
    return key;
  }

  private async withCursorErrorsAs400<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error: any) {
      if (error?.name === 'ValidationException' && /starting key|ExclusiveStartKey/i.test(error?.message ?? '')) {
        throw this.invalidCursor();
      }
      throw error;
    }
  }

  private invalidCursor(): BadRequestException {
    return new BadRequestException({
      code: FinanceErrors.INVALID_CURSOR,
      message: 'This page cursor does not belong to this list; start again from the first page',
    });
  }
}
