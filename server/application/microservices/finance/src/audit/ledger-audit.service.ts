import { Injectable } from '@nestjs/common';
import type { LedgerAuditPage, LedgerAuditQuery } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { GSIKeyBuilder, RequestContext, decodeCursor } from '../common/entities/base.entity';
import {
  LEDGER_AUDIT_GSI_PREFIX,
  LedgerAuditEntity,
  ledgerAuditKeyPrefix,
} from '../common/entities/finance-ledger-audit.entity';
import { ledgerAuditEntityToDto } from '../common/mappers/ledger-audit.mapper';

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
    const startKey = decodeCursor(query.cursor);

    const page = query.entityType && query.entityId
      ? await this.dynamoDBClient.query<LedgerAuditEntity>(
          client,
          context.tenantId,
          ledgerAuditKeyPrefix(query.entityType, query.entityId),
          'schoolId = :schoolId',
          { ':schoolId': schoolId },
          undefined,
          limit,
          startKey,
        )
      : await this.dynamoDBClient.queryGSI<LedgerAuditEntity>(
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
        );

    return {
      items: page.items.map(ledgerAuditEntityToDto),
      ...(page.lastEvaluatedKey ? { lastEvaluatedKey: page.lastEvaluatedKey } : {}),
      hasMore: page.hasMore,
    };
  }
}
