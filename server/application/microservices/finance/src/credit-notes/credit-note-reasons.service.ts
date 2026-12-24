import { ConflictException, Injectable } from '@nestjs/common';
import { creditNoteCreateTypeEnum } from '@aibrains/shared-types';
import type { CreditNoteCreateType, CreditNoteReasonsResponse, SetCreditNoteReasonLabelsDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { BaseEntity, RequestContext } from '../common/entities/base.entity';

interface CreditNoteReasonsEntity extends BaseEntity {
  entityType: 'CREDIT_NOTE_REASONS';
  schoolId: string;
  labels: Partial<Record<CreditNoteCreateType, string>>;
}

const reasonsKey = (schoolId: string) => `CREDIT_NOTE_REASONS#${schoolId}`;

/** #2364 — the reasons a credit note is issued for, in the school's own words. One row per school. */
@Injectable()
export class CreditNoteReasonsService {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async list(schoolId: string, context: RequestContext): Promise<CreditNoteReasonsResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.getItem<CreditNoteReasonsEntity>(client, context.tenantId, reasonsKey(schoolId));
    return view(row?.labels ?? {});
  }

  async set(schoolId: string, dto: SetCreditNoteReasonLabelsDto, context: RequestContext): Promise<CreditNoteReasonsResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.getItem<CreditNoteReasonsEntity>(client, context.tenantId, reasonsKey(schoolId));
    const labels: Partial<Record<CreditNoteCreateType, string>> = { ...(row?.labels ?? {}) };
    for (const [code, label] of Object.entries(dto.labels) as Array<[CreditNoteCreateType, string | null | undefined]>) {
      if (label === undefined) continue;
      if (label === null) delete labels[code];
      else labels[code] = label;
    }
    const now = new Date().toISOString();
    const next: CreditNoteReasonsEntity = {
      tenantId: context.tenantId,
      entityKey: reasonsKey(schoolId),
      entityType: 'CREDIT_NOTE_REASONS',
      schoolId,
      labels,
      createdAt: row?.createdAt ?? now,
      createdBy: row?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (row?.version ?? 0) + 1,
    };
    if (row) {
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        next.entityKey,
        'SET labels = :labels, updatedAt = :now, updatedBy = :by, version = :next',
        { ':labels': labels, ':now': now, ':by': context.userId, ':next': next.version, ':read': row.version },
        'version = :read',
      );
    } else {
      try {
        await this.dynamoDBClient.putItem(client, next, 'attribute_not_exists(entityKey)');
      } catch (error) {
        if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') {
          throw new ConflictException('Record was modified by another request. Please retry.');
        }
        throw error;
      }
    }
    return view(labels);
  }
}

function view(labels: Partial<Record<CreditNoteCreateType, string>>): CreditNoteReasonsResponse {
  return { items: creditNoteCreateTypeEnum.options.map((code) => ({ code, label: labels[code] ?? null })) };
}
