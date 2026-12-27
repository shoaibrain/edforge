import type { DynamoDBClientService } from './dynamodb-client.service';
import type { CalendarSystem } from '../../invoices/invoice-totals';
import type { BillingMonthsEntity } from '../entities/billing-months.entity';
import { EntityKeyBuilder, type RequestContext } from '../entities/base.entity';
import { financeFlagOn } from '../flags/finance-flags';

export interface BilledMonths {
  calendarSystem: CalendarSystem;
  months: ReadonlySet<number>;
}

/**
 * The months the school bills, or undefined for every month: the switch is
 * off, none are saved, or they were saved for another calendar.
 */
export async function readBilledMonths(
  dynamoDBClient: DynamoDBClientService,
  tenantSettings: { getCalendarSystem(context: RequestContext): Promise<CalendarSystem> },
  schoolId: string,
  context: RequestContext,
): Promise<BilledMonths | undefined> {
  if (!(await financeFlagOn('finBilledMonths', context.tenantId))) return undefined;
  const client = await dynamoDBClient.getClient(context.tenantId, context.jwtToken);
  const row = await dynamoDBClient.getItem<BillingMonthsEntity>(client, context.tenantId, EntityKeyBuilder.billingMonths(schoolId));
  if (!row) return undefined;
  const calendarSystem = await tenantSettings.getCalendarSystem(context);
  return row.calendarSystem === calendarSystem ? { calendarSystem, months: new Set(row.months) } : undefined;
}
