#!/usr/bin/env tsx
/**
 * CF-02 Backfill Script — fix CalendarDate rows wrongly marked as weekend
 *
 * Scans every school in a tenant (or a single SCHOOL_ID) for an academic year
 * (or every academic year), resolves the school's configured `schoolDays`
 * (falling back to tenant archetype defaults, refusing to guess Mon–Fri when
 * both are absent unless ALLOW_DEFAULT_WEEK=true), and reports or fixes any
 * CalendarDate row whose `isWeekend` disagrees with `schoolDays`.
 *
 * Safety guardrails (Item 13):
 * - Preserves holidays, blocks, and exam windows: only plain auto-generated
 *   Weekend rows are restored to instructional days; non-plain rows only have
 *   `isWeekend` corrected.
 * - Uses conditional PutCommand (`attribute_not_exists(updatedAt) OR updatedAt = :expectedUpdatedAt`)
 *   so concurrent operator edits are never overwritten; conflicts are skipped
 *   and reported in `skippedConcurrentDates`.
 * - Writes a CALENDAR audit row per school when APPLY=true and at least one
 *   row was updated.
 * - Refuses to mutate a school when neither `SCHOOL#CONFIG.schoolDays` nor
 *   `METADATA.archetype` is configured (unless `ALLOW_DEFAULT_WEEK=true`),
 *   preventing silent Sun–Fri → Mon–Fri corruption on missing metadata.
 *
 * Usage:
 *   TABLE_NAME=edforge-identity-basic TENANT_ID=<uuid> npx tsx scripts/backfill/calendar-date-weekends.ts
 *   TABLE_NAME=edforge-identity-basic TENANT_ID=<uuid> APPLY=true npx tsx scripts/backfill/calendar-date-weekends.ts
 */

import { randomUUID } from 'node:crypto';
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

export type DayName = (typeof DAY_NAMES)[number];

const DEFAULT_DAYS: DayName[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];

export interface CalendarDateRow {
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
  schoolDaysSource: 'school_config' | 'tenant_archetype' | 'default_override' | 'unresolved';
  scanned: number;
  corrected: number;
  correctedDates: string[];
  skippedConcurrent: number;
  skippedConcurrentDates: string[];
  skippedReason?: string;
  auditWritten: boolean;
  dryRun: boolean;
}

export interface BackfillOptions {
  tableName: string;
  tenantId: string;
  schoolId?: string;
  academicYearId?: string;
  dryRun: boolean;
  allowDefaultWeek?: boolean;
  nowIso?: string;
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
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  tableName: string,
  tenantId: string,
  prefix: string,
  filterExpression?: string,
  expressionAttributeValues?: Record<string, unknown>,
): Promise<T[]> {
  const out: T[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = (await doc.send(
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
    )) as { Items?: T[]; LastEvaluatedKey?: Record<string, unknown> };
    out.push(...(res.Items ?? []));
    exclusiveStartKey = res.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return out;
}

export async function runBackfill(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  options: BackfillOptions,
): Promise<{ dryRun: boolean; schoolsProcessed: number; reports: SchoolBackfillSummary[] }> {
  const { tableName, tenantId, schoolId: onlySchoolId, academicYearId: onlyYearId, dryRun } = options;
  const allowDefaultWeek = options.allowDefaultWeek === true;
  const nowIso = options.nowIso ?? new Date().toISOString();

  const tenantMeta = (await doc.send(
    new GetCommand({ TableName: tableName, Key: { tenantId, entityKey: 'METADATA' } }),
  )) as { Item?: Record<string, unknown> };
  const archetypeKey = (tenantMeta.Item?.archetype as string | undefined)?.toUpperCase() as
    | keyof typeof ARCHETYPE_SCHOOL_DAYS
    | undefined;
  const archetypeDays =
    archetypeKey && archetypeKey in ARCHETYPE_SCHOOL_DAYS
      ? numericDaysToNames(ARCHETYPE_SCHOOL_DAYS[archetypeKey])
      : undefined;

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

  for (const schoolId of schoolIds) {
    const cfg = (await doc.send(
      new GetCommand({
        TableName: tableName,
        Key: { tenantId, entityKey: `SCHOOL#${schoolId}#CONFIG` },
      }),
    )) as { Item?: { schoolDays?: number[] } };
    const configDays = numericDaysToNames(cfg.Item?.schoolDays);

    let schoolDays: DayName[] | undefined;
    let schoolDaysSource: SchoolBackfillSummary['schoolDaysSource'];

    if (configDays) {
      schoolDays = configDays;
      schoolDaysSource = 'school_config';
    } else if (archetypeDays) {
      schoolDays = archetypeDays;
      schoolDaysSource = 'tenant_archetype';
    } else if (allowDefaultWeek) {
      schoolDays = DEFAULT_DAYS;
      schoolDaysSource = 'default_override';
    } else {
      reports.push({
        schoolId,
        schoolDays: [],
        schoolDaysSource: 'unresolved',
        scanned: 0,
        corrected: 0,
        correctedDates: [],
        skippedConcurrent: 0,
        skippedConcurrentDates: [],
        skippedReason:
          'MISSING_SCHOOL_DAYS_AND_ARCHETYPE: neither SCHOOL#CONFIG.schoolDays nor METADATA.archetype is set; refusing to guess Mon-Fri (pass ALLOW_DEFAULT_WEEK=true to force).',
        auditWritten: false,
        dryRun,
      });
      continue;
    }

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
    const skippedConcurrentDates: string[] = [];

    for (const row of rows) {
      const next = computeCorrectedRow(row, schoolDays, nowIso);
      if (!next) continue;

      if (dryRun) {
        correctedDates.push(row.date);
        continue;
      }

      const condition = row.updatedAt
        ? {
            ConditionExpression: 'attribute_not_exists(updatedAt) OR updatedAt = :expectedUpdatedAt',
            ExpressionAttributeValues: { ':expectedUpdatedAt': row.updatedAt },
          }
        : {
            ConditionExpression: 'attribute_not_exists(updatedAt)',
          };

      try {
        await doc.send(
          new PutCommand({
            TableName: tableName,
            Item: next,
            ...condition,
          }),
        );
        correctedDates.push(row.date);
      } catch (err: any) {
        if (err?.name === 'ConditionalCheckFailedException') {
          skippedConcurrentDates.push(row.date);
          continue;
        }
        throw err;
      }
    }

    correctedDates.sort();
    skippedConcurrentDates.sort();

    let auditWritten = false;
    if (!dryRun && correctedDates.length > 0) {
      const auditId = randomUUID();
      await doc.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            tenantId,
            entityKey: `SCHOOL#${schoolId}#AUDIT#${nowIso}#${auditId}`,
            entityType: 'AUDIT',
            auditId,
            schoolId,
            targetEntity: 'CALENDAR',
            targetEntityId: onlyYearId ?? schoolId,
            action: 'update',
            severity: 'high',
            actorUserId: 'BACKFILL_CF02',
            changes: [
              { field: 'backfill', oldValue: null, newValue: 'wrong_weekends' },
              { field: 'schoolDays', oldValue: null, newValue: schoolDays },
              { field: 'schoolDaysSource', oldValue: null, newValue: schoolDaysSource },
              { field: 'correctedCount', oldValue: 0, newValue: correctedDates.length },
              { field: 'skippedConcurrentCount', oldValue: 0, newValue: skippedConcurrentDates.length },
            ],
            createdAt: nowIso,
            updatedAt: nowIso,
            createdBy: 'BACKFILL_CF02',
            updatedBy: 'BACKFILL_CF02',
            version: 1,
          },
        }),
      );
      auditWritten = true;
    }

    reports.push({
      schoolId,
      schoolDays,
      schoolDaysSource,
      scanned: rows.length,
      corrected: correctedDates.length,
      correctedDates,
      skippedConcurrent: skippedConcurrentDates.length,
      skippedConcurrentDates,
      auditWritten,
      dryRun,
    });
  }

  return { dryRun, schoolsProcessed: reports.length, reports };
}

async function run(): Promise<void> {
  const tableName = process.env.TABLE_NAME;
  const tenantId = process.env.TENANT_ID;
  const schoolId = process.env.SCHOOL_ID;
  const academicYearId = process.env.ACADEMIC_YEAR_ID;
  const dryRun = process.env.APPLY !== 'true';
  const allowDefaultWeek = process.env.ALLOW_DEFAULT_WEEK === 'true';

  if (!tableName || !tenantId) {
    console.error('TABLE_NAME and TENANT_ID environment variables are required.');
    process.exit(1);
  }

  const raw = new DynamoDBClient(
    process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {},
  );
  const doc = DynamoDBDocumentClient.from(raw);

  const summary = await runBackfill(doc, {
    tableName,
    tenantId,
    schoolId,
    academicYearId,
    dryRun,
    allowDefaultWeek,
  });

  console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
