import { ARCHETYPE_SCHOOL_DAYS } from '@aibrains/shared-types';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../services/dynamodb-client.service';
import { EntityKeyBuilder } from '../entities/base.entity';
import type { DayOfWeek } from '../entities/bell-schedule.entity';
import {
  DEFAULT_SCHOOL_DAY_NAMES,
  numericSchoolDaysToDayNames,
} from '../entities/calendar-date.entity';

/**
 * Resolve a school's configured school week as DayOfWeek names.
 * Precedence:
 *   1. Explicit override passed by caller (when non-empty).
 *   2. SchoolConfiguration.schoolDays stored at SCHOOL#{schoolId}#CONFIG.
 *   3. Tenant archetype default from ARCHETYPE_SCHOOL_DAYS (via METADATA row).
 *   4. Mon–Fri fallback.
 */
export async function resolveSchoolDayNames(
  dynamoDBClient: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
  explicitOverride?: readonly DayOfWeek[],
): Promise<DayOfWeek[]> {
  if (explicitOverride && explicitOverride.length > 0) {
    return [...explicitOverride];
  }

  try {
    const config = await dynamoDBClient.getItem<{ schoolDays?: number[] }>(
      client,
      tenantId,
      EntityKeyBuilder.schoolConfig(schoolId),
    );
    const fromConfig = numericSchoolDaysToDayNames(config?.schoolDays);
    if (fromConfig) {
      return fromConfig;
    }
  } catch {
    // Fall through to archetype lookup.
  }

  try {
    const tenant = await dynamoDBClient.getItem<{ archetype?: string }>(
      client,
      tenantId,
      EntityKeyBuilder.tenantMetadata(),
    );
    const archetypeKey = tenant?.archetype?.toUpperCase() as keyof typeof ARCHETYPE_SCHOOL_DAYS | undefined;
    if (archetypeKey && ARCHETYPE_SCHOOL_DAYS[archetypeKey]) {
      const fromArchetype = numericSchoolDaysToDayNames(ARCHETYPE_SCHOOL_DAYS[archetypeKey]);
      if (fromArchetype) {
        return fromArchetype;
      }
    }
  } catch {
    // Fall through to Mon–Fri default.
  }

  return [...DEFAULT_SCHOOL_DAY_NAMES];
}
