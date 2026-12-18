import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { RequestContext } from '../entities/base.entity';
import { FinanceErrors } from '../errors/finance-errors';

/**
 * The currency a new money row is written in: always the school's own. A row
 * in a guessed currency cannot be corrected later, so an unreadable setting
 * refuses the write (503, retry) instead of falling back to any default.
 */
export async function resolveTenantCurrency(
  identityClient: { getTenantCurrency(context: RequestContext): Promise<string | null> },
  requested: string | undefined,
  context: RequestContext,
): Promise<string> {
  const currency = await identityClient.getTenantCurrency(context);
  if (!currency) {
    throw new ServiceUnavailableException({
      code: FinanceErrors.TENANT_CURRENCY_UNKNOWN,
      message: "The school's currency could not be read, so nothing was saved. Try again.",
    });
  }
  if (requested && requested !== currency) {
    throw new BadRequestException({
      code: FinanceErrors.TENANT_CURRENCY_MISMATCH,
      message: `Currency mismatch: tenant is configured for ${currency} but received ${requested}`,
    });
  }
  return currency;
}
