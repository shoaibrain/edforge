/**
 * The school's own transport rules, one row per school. A rule that was never
 * set is null and changes nothing. Behind `acadTransportRules`.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { transportRulesShape, type TransportRules } from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';

export const transportRulesKey = (schoolId: string) => `TRANSPORT_RULES#${schoolId}`;

export interface TransportRulesRow {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_RULES';
  schoolId: string;
  rules: Partial<TransportRules>;
  updatedAt: string;
  updatedBy: string;
}

export const allRules = (set: Partial<TransportRules> = {}): TransportRules =>
  Object.fromEntries(Object.keys(transportRulesShape).map((key) => [key, set[key as keyof TransportRules] ?? null])) as TransportRules;

/** The cut-off in force, or undefined: switch off, or the school set none. */
export async function afternoonCutoff(dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, context: Pick<RequestContext, 'tenantId'>, schoolId: string): Promise<string | undefined> {
  if (!(await academicFlagOn('acadTransportRules', context.tenantId))) return undefined;
  const row = await dynamoDb.getItem<TransportRulesRow>(client, context.tenantId, transportRulesKey(schoolId), true);
  return row?.rules.afternoonChangeCutoff ?? undefined;
}
