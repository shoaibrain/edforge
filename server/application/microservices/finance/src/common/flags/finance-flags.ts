import { ServiceUnavailableException } from '@nestjs/common';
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
export const FINANCE_FLAGS = ['finApprovalsRead', 'finCheques', 'finHostelProration', 'acadSchoolSearch', 'finMoneyApprovals', 'finCreditNoteReasons', 'finCreditNoteHistory', 'finBilledTwiceDecisions', 'finDraftDuplicates', 'finRemindSend', 'finOwedBySection', 'finCounterMethods', 'finMultiBillPay', 'finDeliveryStatus', 'finPageReads', 'finCounterCard', 'finPaperCheck', 'finBilledMonths', 'finVaryingFees'] as const;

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

/**
 * The three finance features that
 * are switched on by an environment variable today. The variable stays the
 * emergency off for every tenant and decides the default exactly as before;
 * under it, a tenant key `<key>@tenant:<id>` (or the global key) set to `off`
 * or `false` turns the feature off for that tenant alone. Nothing else turns
 * one on, so no tenant changes until a key is written.
 */
export const FINANCE_SWITCHES = {
  finAgreements: () => process.env.BILLING_AGREEMENTS_ENABLED !== 'false',
  finChargeAdjustments: () => process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED === 'true',
  finCounterDiscounts: () => process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED === 'true',
} as const;

export type FinanceSwitch = keyof typeof FINANCE_SWITCHES;

/** Pass the tenant from the verified token, never a header. */
export async function financeSwitchOn(key: FinanceSwitch, tenantId: string): Promise<boolean> {
  if (!FINANCE_SWITCHES[key]()) return false;
  // Money never guesses: with no good read yet, a school switched off would read as on and change prices. Refuse instead.
  const flags = await runtimeFlags().forServiceKnown('finance');
  if (!flags) throw new ServiceUnavailableException({ code: 'FINANCE_SWITCHES_UNREAD', message: 'Finance settings could not be read. Try again in a moment.' });
  const tenantValue = tenantId ? flags[`${key}@tenant:${tenantId}`] : undefined;
  const raw = typeof tenantValue === 'string' && tenantValue ? tenantValue : flags[key];
  return !(raw === 'off' || raw === 'false');
}
