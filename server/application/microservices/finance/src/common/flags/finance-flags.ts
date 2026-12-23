import { allOnApplies, runtimeFlags } from '@app/common-utils';

/**
 * Finance feature switches read at request time from the finance service's
 * runtime-flag parameter (the service already holds `ssm:GetParameter` on its
 * own parameter only). A tenant key `<flag>@tenant:<tenantId>` wins over the
 * global key, so a switch can go on for the test school first. Only `on`
 * (or `enforce`) switches a feature on; missing, unknown or failed reads are off.
 * `acadSchoolSearch` keeps the school search's one name across identity,
 * academics and finance (#2401).
 * A tenant listed in the parameter's `acadAllOn@tenants` key (a test tenant,
 * #2394) reads every switch on unless its own tenant key says otherwise, but
 * only where a tag reader confirms the tenant is `internal-*` (see allOnApplies).
 */
export const FINANCE_FLAGS = ['finApprovalsRead', 'finCheques', 'finHostelProration', 'acadSchoolSearch'] as const;

export type FinanceFlag = (typeof FINANCE_FLAGS)[number];

export function financeTenantFlagKey(key: FinanceFlag, tenantId: string): string {
  return `${key}@tenant:${tenantId}`;
}

/** Pass the tenant from the verified token, never a header. */
export async function financeFlagOn(key: FinanceFlag, tenantId: string): Promise<boolean> {
  const flags = await runtimeFlags().forService('finance');
  const tenantValue = tenantId ? flags[financeTenantFlagKey(key, tenantId)] : undefined;
  if (!(typeof tenantValue === 'string' && tenantValue) && (await allOnApplies(flags, tenantId, key))) return true;
  const raw = typeof tenantValue === 'string' && tenantValue ? tenantValue : flags[key];
  return raw === 'on' || raw === 'enforce';
}
