import { ConflictException, Injectable, Logger } from '@nestjs/common';
import type { BillingMonthsResponse, SaveBillingMonthsDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { createBillingMonthsEntity, type BillingMonthsEntity } from '../common/entities/billing-months.entity';
import { financeFlagOn } from '../common/flags/finance-flags';
import { FinanceErrors } from '../common/errors/finance-errors';

const ALL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

function changedByAnother(): ConflictException {
  return new ConflictException({
    code: FinanceErrors.CONCURRENT_UPDATE,
    message: 'The billed months were changed by someone else. Reload and save again.',
  });
}

@Injectable()
export class BillingMonthsService {
  private readonly logger = new Logger(BillingMonthsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly tenantSettings: TenantSettingsService,
  ) {}

  async get(schoolId: string, context: RequestContext): Promise<BillingMonthsResponse> {
    const switchOn = await financeFlagOn('finBilledMonths', context.tenantId);
    const calendarSystem = await this.tenantSettings.getCalendarSystem(context);
    const row = await this.read(schoolId, context);
    const applies = switchOn && row?.calendarSystem === calendarSystem;
    return {
      schoolId,
      switchOn,
      calendarSystem,
      months: applies ? row.months : ALL_MONTHS,
      version: row?.version ?? 0,
    };
  }

  /** Callers sit behind FinanceFlagGuard('finBilledMonths'). */
  async save(schoolId: string, dto: SaveBillingMonthsDto, context: RequestContext): Promise<BillingMonthsResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.billingMonths(schoolId);
    const existing = await this.read(schoolId, context);
    if (dto.version !== undefined && dto.version !== (existing?.version ?? 0)) throw changedByAnother();
    // Refuses when settings cannot be read, so months are never saved under a guessed calendar.
    const settings = await this.tenantSettings.getSettings(context);
    const calendarSystem = settings.regional.defaultCalendarSystem === 'bikram_sambat' ? 'bikram_sambat' : 'gregorian';
    const months = [...dto.months].sort((a, b) => a - b);
    let version = 1;
    try {
      if (existing) {
        const saved = await this.dynamoDBClient.updateItem<BillingMonthsEntity>(
          client,
          context.tenantId,
          entityKey,
          'SET months = :months, calendarSystem = :calendar, updatedAt = :now, updatedBy = :userId, #v = #v + :one',
          {
            ':months': months,
            ':calendar': calendarSystem,
            ':now': new Date().toISOString(),
            ':userId': context.userId,
            ':one': 1,
            ':currentVersion': existing.version,
          },
          '#v = :currentVersion',
          { '#v': 'version' },
        );
        version = saved.version;
      } else {
        await this.dynamoDBClient.putItem(
          client,
          createBillingMonthsEntity(context.tenantId, schoolId, calendarSystem, months, context.userId),
          'attribute_not_exists(entityKey)',
        );
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') throw changedByAnother();
      throw err;
    }
    this.logger.log({
      action: 'billing_months.saved',
      tenantId: context.tenantId,
      schoolId,
      userId: context.userId,
      calendarSystem,
      before: existing?.months ?? null,
      after: months,
    });
    return { schoolId, switchOn: true, calendarSystem, months, version };
  }

  private async read(schoolId: string, context: RequestContext) {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return this.dynamoDBClient.getItem<BillingMonthsEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.billingMonths(schoolId),
      { consistentRead: true },
    );
  }
}
