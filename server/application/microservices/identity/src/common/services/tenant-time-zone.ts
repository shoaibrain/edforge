import type { DynamoDBClientService } from './dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../entities/base.entity';
import type { Tenant } from '../entities/tenant.entity';
import {
  ARCHETYPE_DEFAULTS,
  COUNTRY_DEFAULTS,
  type RegionalSettings,
  type WorkspaceSettings,
} from '../entities/workspace-settings.entity';

/**
 * The tenant's time zone from WorkspaceSettings; when the setting is unset,
 * the archetype's default, then the country's (archetype wins, as when the
 * workspace defaults are created), else UTC.
 */
export async function tenantTimeZone(dynamoDBClient: DynamoDBClientService, context: RequestContext): Promise<string> {
  const client = await dynamoDBClient.getClient(context.tenantId, context.jwtToken);
  const settings = await dynamoDBClient.getItem<WorkspaceSettings>(client, context.tenantId, EntityKeyBuilder.workspaceSettings());
  const regional: Partial<RegionalSettings> | undefined =
    typeof settings?.regional === 'string' ? JSON.parse(settings.regional) : settings?.regional;
  if (regional?.defaultTimezone) return regional.defaultTimezone;
  const tenant = await dynamoDBClient.getItem<Tenant>(client, context.tenantId, EntityKeyBuilder.tenantMetadata());
  const country = (tenant?.country || tenant?.address?.country)?.toUpperCase();
  return (tenant?.archetype && ARCHETYPE_DEFAULTS[tenant.archetype]?.defaultTimezone)
    || (country && COUNTRY_DEFAULTS[country]?.defaultTimezone)
    || 'UTC';
}
