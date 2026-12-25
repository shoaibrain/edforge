/**
 * A stored copy of one school day's attendance rows, so that a year can be read
 * without reading every row (`acadAttendanceDaySheets`). It holds what the rows
 * say, never a total, so counting rules stay where they are.
 *
 * Every write of a school-day row first changes that date's mark
 * (`DynamoDBClientService`). A sheet is used only while the mark it was built
 * from is unchanged; anything else is read from the rows.
 *
 * Raise `SHEET_FORMAT` when the stored fields change, and when redeploying after
 * a rollback to code that did not write marks.
 */
import { gunzipSync, gzipSync } from 'zlib';
import { Logger } from '@nestjs/common';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn } from '@app/common-utils';
import { EntityKeyBuilder } from '../entities/base.entity';
import type { SchoolAttendance } from '../entities/school-attendance.entity';

export type DayReader = (date: string) => Promise<SchoolAttendance[]>;

export const SHEET_FORMAT = 1;
/** Longer than the longest function run (300 s), so no write is still in flight. */
export const QUIET_MS = 15 * 60_000;
const RECHECK_AFTER_MS = 30 * 24 * 60 * 60_000;
const RECHECKS_PER_READ = 5;
const MAX_DATA_BYTES = 380_000;

interface DayMark { entityKey: string; seq: number; markToken: string; changedAt: string }
interface DaySheet {
  entityKey: string; date: string; format: number; markSeq: number; markToken: string; builtAt: string; data: Uint8Array;
}

/** The per-row fields a sheet keeps; with `date`, `schoolId` and `entityType` they are `SCHOOL_DAY_FIELDS` less the name. */
const KEPT = ['studentId', 'status', 'halfDay', 'dayWeight', 'derivedFrom', 'academicYearId', 'isActive', 'isTestRecord'] as const;

export function encodeSheet(rows: readonly SchoolAttendance[]): string {
  const sorted = [...rows].sort((a, b) => a.studentId.localeCompare(b.studentId));
  return JSON.stringify(sorted.map((row) => KEPT.map((field) => row[field as keyof SchoolAttendance] ?? null)));
}

export function decodeSheet(json: string, schoolId: string, date: string): SchoolAttendance[] {
  return (JSON.parse(json) as unknown[][]).map((values) => {
    const row: Record<string, unknown> = { entityType: 'SCHOOL_ATTENDANCE', schoolId, date };
    for (let i = 0; i < KEPT.length; i++) if (values[i] !== null) row[KEPT[i]] = values[i];
    return row as unknown as SchoolAttendance;
  });
}

async function queryAll<T>(client: DynamoDBDocumentClient, input: ConstructorParameters<typeof QueryCommand>[0]): Promise<T[]> {
  const items: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({ ...input, ExclusiveStartKey: startKey }));
    items.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return items;
}

/**
 * The reader for the given dates: the school's sheets where they are current,
 * else `readRows`. With the switch off, or when the sheets or marks cannot be
 * read, it is `readRows` itself.
 */
export async function openSchoolDays(args: {
  tableName: () => string;
  client: DynamoDBDocumentClient;
  context: { tenantId: string };
  schoolId: string;
  dates: readonly string[];
  readRows: DayReader;
  logger: Logger;
}): Promise<DayReader> {
  const { client, context, schoolId, dates, readRows, logger } = args;
  if (dates.length === 0 || !(await academicFlagOn('acadAttendanceDaySheets', context.tenantId))) return readRows;
  const { tenantId } = context;
  const tableName = args.tableName();

  const ordered = [...dates].sort();
  const from = ordered[0];
  const to = ordered[ordered.length - 1];
  const range = (key: (date: string) => string) => ({
    TableName: tableName,
    KeyConditionExpression: 'tenantId = :tenantId AND entityKey BETWEEN :from AND :to',
    ExpressionAttributeValues: { ':tenantId': tenantId, ':from': key(from), ':to': key(to) },
    ConsistentRead: true,
  });
  let marks: Map<string, DayMark>;
  let sheets: Map<string, DaySheet>;
  const readAt = Date.now();
  try {
    // Marks first: a write that lands after this makes the sheet built from here stale.
    const found = await queryAll<DayMark>(client, range(EntityKeyBuilder.attendanceDayMark));
    marks = new Map(found.map((m) => [m.entityKey, m]));
    const stored = await queryAll<DaySheet>(client, range((date) => EntityKeyBuilder.attendanceDaySheet(schoolId, date)));
    sheets = new Map(stored.map((s) => [s.date, s]));
  } catch (err) {
    logger.warn(`attendance day sheets unavailable for ${schoolId}: ${(err as Error).message}`);
    return readRows;
  }

  let rechecks = 0;
  return async (date) => {
    const mark = marks.get(EntityKeyBuilder.attendanceDayMark(date));
    const sheet = sheets.get(date);
    const markSeq = mark?.seq ?? 0;
    const markToken = mark?.markToken ?? '';
    const current = !!sheet && sheet.format === SHEET_FORMAT && sheet.markSeq === markSeq && sheet.markToken === markToken;
    let kept: string | undefined;
    if (current) {
      try {
        kept = gunzipSync(sheet.data).toString();
      } catch (err) {
        logger.error(`attendance day sheet unreadable: school=${schoolId} date=${date}: ${(err as Error).message}`);
      }
    }
    if (kept !== undefined) {
      const due = readAt - Date.parse(sheet!.builtAt) > RECHECK_AFTER_MS && rechecks < RECHECKS_PER_READ;
      if (!due) return decodeSheet(kept, schoolId, date);
      rechecks++;
    }

    const rows = await readRows(date);
    const quiet = !mark || readAt - Date.parse(mark.changedAt) >= QUIET_MS;
    if (!quiet || rows.length === 0) return rows;
    const encoded = encodeSheet(rows);
    if (kept !== undefined && kept !== encoded) {
      logger.error(`attendance day sheet drift: school=${schoolId} date=${date}; rebuilt from the rows`);
    }
    const data = gzipSync(encoded);
    if (data.length > MAX_DATA_BYTES) return rows;
    try {
      await client.send(new PutCommand({
        TableName: tableName,
        Item: {
          tenantId, entityKey: EntityKeyBuilder.attendanceDaySheet(schoolId, date), entityType: 'ATTENDANCE_DAY_SHEET',
          schoolId, date, format: SHEET_FORMAT, markSeq, markToken, builtAt: new Date(readAt).toISOString(), data,
        },
      }));
    } catch (err) {
      logger.warn(`attendance day sheet not saved: school=${schoolId} date=${date}: ${(err as Error).message}`);
    }
    return rows;
  };
}
