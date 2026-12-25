/**
 * The school's own transport rules, one row per school. A rule that was never
 * set is null and changes nothing. Behind `acadTransportRules`.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { GRADE_LEVEL_DESCRIPTOR_CATALOG, schoolGradeToCanonical, transportRulesShape, type TransportRules } from '@aibrains/shared-types';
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

/** The rules in force: none while the switch is off. */
export async function savedRules(dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, context: Pick<RequestContext, 'tenantId'>, schoolId: string): Promise<Partial<TransportRules>> {
  if (!(await academicFlagOn('acadTransportRules', context.tenantId))) return {};
  const row = await dynamoDb.getItem<TransportRulesRow>(client, context.tenantId, transportRulesKey(schoolId), true);
  return row?.rules ?? {};
}

export async function afternoonCutoff(dynamoDb: DynamoDBClientService, client: DynamoDBDocumentClient, context: Pick<RequestContext, 'tenantId'>, schoolId: string): Promise<string | undefined> {
  return (await savedRules(dynamoDb, client, context, schoolId)).afternoonChangeCutoff ?? undefined;
}

const GRADE_ORDER = GRADE_LEVEL_DESCRIPTOR_CATALOG.entries.map((e) => e.codeShort);

/**
 * Whether a child's grade is high enough to walk home. A grade that cannot be
 * placed is not. Several local codes share the ECD and PPC bands, so inside
 * those bands only the rule's own code passes.
 */
export function gradeMayWalkHome(grade: string | undefined, from: string | null | undefined): boolean {
  if (!from) return true;
  const own = GRADE_ORDER.indexOf(schoolGradeToCanonical(grade));
  const least = GRADE_ORDER.indexOf(schoolGradeToCanonical(from));
  if (own < 0 || least < 0) return false;
  if (own !== least) return own > least;
  return !['ECD', 'PPC'].includes(GRADE_ORDER[own]) || grade === from;
}
