import { ForbiddenException, Injectable } from '@nestjs/common';
import { FINANCE_FLAGS, financeFlagOn, type FinanceFlag } from '../common/flags/finance-flags';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import type { RequestContext } from '../common/entities/base.entity';

/**
 * The finance switches the app reads to decide which screens to show. A
 * switch is exposed only once it is listed here; a listed key that is not
 * (yet) a FINANCE_FLAGS entry reads false, so the answer keeps its shape
 * whichever switch pull requests have merged.
 */
export const EXPOSED_FINANCE_SWITCHES = ['finRemindSend', 'finDeliveryStatus', 'finCounterMethods', 'finCounterCard', 'finVaryingFees'] as const;

export interface MyFinanceSwitches {
  /** Each exposed `fin*` switch, true only at `on`/`enforce` for the caller's tenant. */
  switches: Record<string, boolean>;
}

const FAMILY_ROLES: readonly string[] = ['Parent', 'Student'];

function isFinanceFlag(key: string): key is FinanceFlag {
  return (FINANCE_FLAGS as readonly string[]).includes(key);
}

@Injectable()
export class FinanceSwitchesService {
  constructor(private readonly identityClient: IdentityClientService) {}

  /**
   * Staff of the tenant only: TenantAdmin, or a user holding any role other
   * than Parent or Student at the school they are working in. Families and
   * users with no role there are refused; the switches name staff screens.
   */
  async assertStaffReader(schoolId: string | undefined, context: RequestContext): Promise<void> {
    if (context.role === 'TenantAdmin') return;
    if (typeof schoolId === 'string' && schoolId.length > 0) {
      const roles = await this.identityClient.getSchoolRoles(context.userId, schoolId, context);
      if (roles.some((role) => !FAMILY_ROLES.includes(role))) return;
    }
    throw new ForbiddenException({
      code: FinanceErrors.SWITCHES_STAFF_ONLY,
      message: 'Finance switches are read by school staff only',
    });
  }

  /** On/off per exposed switch for the caller's own tenant: never the raw value, never another tenant's key. */
  async switchesFor(tenantId: string): Promise<MyFinanceSwitches> {
    const values = await Promise.all(
      EXPOSED_FINANCE_SWITCHES.map((k) => (isFinanceFlag(k) ? financeFlagOn(k, tenantId) : Promise.resolve(false))),
    );
    const switches: Record<string, boolean> = {};
    EXPOSED_FINANCE_SWITCHES.forEach((k, i) => { switches[k] = values[i]; });
    return { switches };
  }
}
