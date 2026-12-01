#!/usr/bin/env tsx
/**
 * CF-02 Backfill Script — fix CalendarDate rows wrongly marked as weekend
 *
 * Scans every school in a tenant (or a single SCHOOL_ID) for an academic year
 * (or every academic year), resolves the school's configured `schoolDays`
 * (falling back to tenant archetype defaults, then Mon–Fri), and reports or
 * fixes any CalendarDate row whose `isWeekend` disagrees with `schoolDays`.
 *
 * Preserves holidays, blocks, and exam windows: only plain auto-generated
 * Weekend rows are restored to instructional days; non-plain rows only have
 * `isWeekend` corrected.
 *
 * Usage:
 *   TABLE_NAME=edforge-identity-basic TENANT_ID=<uuid> npx tsx scripts/backfill/calendar-date-weekends.ts
 *   TABLE_NAME=edforge-identity-basic TENANT_ID=<uuid> APPLY=true npx tsx scripts/backfill/calendar-date-weekends.ts
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ARCHETYPE_SCHOOL_DAYS } from '@aibrains/shared-types';

const DAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

type DayName = (typeof DAY_NAMES)[number];

const DEFAULT_DAYS: DayName[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];

interface CalendarDateRow {
  tenantId: string;
  entityKey: string;
  entityType: string;
  schoolId: string;
  academicYearId: string;
  date: string;
  isWeekend: boolean;
  isInstructionalDay: boolean;
  isHoliday: boolean;
  blockId?: string;
  calendarEvents: Array<{ eventType: string; description?: string; isAllDay: boolean }>;
  updatedAt?: string;
  updatedBy?: string;
}

export interface SchoolBackfillSummary {
  schoolId: string;
  schoolDays: DayName[];
  scanned: number;
  corrected: number;
  correctedDates: string[];
  dryRun: boolean;
}

export function dayNameOf(dateStr: string): DayName {
  return DAY_NAMES[new Date(`${dateStr}T12:00:00Z`).getUTCDay()];
}

export function numericDaysToNames(days?: readonly number[]): DayName[] | undefined {
  if (!days || days.length === 0) return undefined;
  const set = new Set<DayName>();
  for (const d of days) {
    if (Number.isInteger(d) && d >= 0 && d <= 6) set.add(DAY_NAMES[d]);
  }
  return set.size > 0 ? [...set] : undefined;
}

export function computeCorrectedRow(
  row: CalendarDateRow,
  schoolDays: readonly DayName[],
  nowIso: string,
): CalendarDateRow | null {
  const expectedWeekend = !schoolDays.includes(dayNameOf(row.date));
  if (row.isWeekend === expectedWeekend) return null;

  const updated: CalendarDateRow = {
    ...row,
    isWeekend: expectedWeekend,
    updatedAt: nowIso,
    updatedBy: row.updatedBy === 'SYSTEM' ? 'SYSTEM' : 'BACKFILL_CF02',
  };

  const isPlainWeekend =
    !row.blockId &&
    !row.isHoliday &&
    row.calendarEvents.length === 1 &&
    row.calendarEvents[0].eventType === 'non_instructional_day' &&
    row.calendarEvents[0].description === 'Weekend';

  const isPlainInstructional =
    !row.blockId &&
    !row.isHoliday &&
    row.calendarEvents.length === 1 &&
    row.calendarEvents[0].eventType === 'instructional_day';

  if (!expectedWeekend && isPlainWeekend) {
    updated.isInstructionalDay = true;
    updated.calendarEvents = [{ eventType: 'instructional_day', isAllDay: true }];
  } else if (expectedWeekend && isPlainInstructional) {
    updated.isInstructionalDay = false;
    updated.calendarEvents = [
      { eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true },
    ];
  }

  return updated;
}

async function queryAll<T>(
  doc: DynamoDBDocumentClient,
  tableName: string,
  tenantId: string,
  prefix: string,
  filterExpression?: string,
  expressionAttributeValues?: Record<string, unknown>,
): Promise<T[]> {
  const out: T[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await doc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ...(filterExpression ? { FilterExpression: filterExpression } : {}),
        ExpressionAttributeValues: {
          ':t': tenantId,
          ':p': prefix,
          ...(expressionAttributeValues ?? {}),
        },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    out.push(...((res.Items ?? []) as T[]));
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return out;
}

async function run(): Promise<void> {
  const tableName = process.env.TABLE_NAME;
  const tenantId = process.env.TENANT_ID;
  const onlySchoolId = process.env.SCHOOL_ID;
  const onlyYearId = process.env.ACADEMIC_YEAR_ID;
  const dryRun = process.env.APPLY !== 'true';

  if (!tableName || !tenantId) {
    console.error('TABLE_NAME and TENANT_ID environment variables are required.');
    process.exit(1);
  }

  const raw = new DynamoDBClient(
    process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {},
  );
  const doc = DynamoDBDocumentClient.from(raw);

  const tenantMeta = await doc.send(
    new GetCommand({ TableName: tableName, Key: { tenantId, entityKey: 'METADATA' } }),
  );
  const archetypeKey = (tenantMeta.Item?.archetype as string | undefined)?.toUpperCase() as
    | keyof typeof ARCHETYPE_SCHOOL_DAYS
    | undefined;
  const archetypeDays =
    (archetypeKey && numericDaysToNames(ARCHETYPE_SCHOOL_DAYS[archetypeKey])) || DEFAULT_DAYS;

  const schoolIds: string[] = onlySchoolId
    ? [onlySchoolId]
    : (
        await queryAll<{ schoolId: string; entityType: string }>(
          doc,
          tableName,
          tenantId,
          'SCHOOL#',
          'entityType = :et',
          { ':et': 'SCHOOL' },
        )
      ).map((s) => s.schoolId);

  const reports: SchoolBackfillSummary[] = [];
  const nowIso = new Date().toISOString();

  for (const schoolId of schoolIds) {
    const cfg = await doc.send(
      new GetCommand({
        TableName: tableName,
        Key: { tenantId, entityKey: `SCHOOL#${schoolId}#CONFIG` },
      }),
    );
    const schoolDays = numericDaysToNames(cfg.Item?.schoolDays) ?? archetypeDays;

    const filter = onlyYearId
      ? 'entityType = :et AND academicYearId = :ay'
      : 'entityType = :et';
    const values = onlyYearId
      ? { ':et': 'CALENDARDATE', ':ay': onlyYearId }
      : { ':et': 'CALENDARDATE' };

    const rows = await queryAll<CalendarDateRow>(
      doc,
      tableName,
      tenantId,
      `SCHOOL#${schoolId}#DATE#`,
      filter,
      values,
    );

    const correctedDates: string[] = [];
    for (const row of rows) {
      const next = computeCorrectedRow(row, schoolDays, nowIso);
      if (!next) continue;
      correctedDates.push(row.date);
      if (!dryRun) {
        await doc.send(new PutCommand({ TableName: tableName, Item: next }));
      }
    }
    correctedDates.sort();
    reports.push({
      schoolId,
      schoolDays,
      scanned: rows.length,
      corrected: correctedDates.length,
      correctedDates,
      dryRun,
    });
  }

  console.log(JSON.stringify({ dryRun, schoolsProcessed: reports.length, reports }, null, 2));
}

if (require.main === module) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
