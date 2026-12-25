/**
 * A stored copy of one school day's attendance rows, so that a year can be read
 * without reading every row (`acadAttendanceDaySheets`). It holds what the rows
 * say, never a total, so counting rules stay where they are.
 *
 * Every write of a school-day row first changes that date's mark
 * (`DynamoDBClientService`). A sheet is used only while the mark it was built
 * from is unchanged; anything else is read from the rows. The stored shape is
 * in `attendance-day-sheet.format.ts`.
 */
import { Logger } from '@nestjs/common';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn } from '@app/common-utils';
import type { SchoolAttendance } from '../entities/school-attendance.entity';
import {
  dayMarkKey, daySheetKey, decodeSheet, encodeSheet, isCurrent, isQuiet, sheetContent, sheetItem,
  type DayMark, type DaySheet,
} from './attendance-day-sheet.format';

export type DayReader = (date: string) => Promise<SchoolAttendance[]>;

const RECHECK_AFTER_MS = 30 * 24 * 60 * 60_000;
const RECHECKS_PER_READ = 5;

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
    const found = await queryAll<DayMark>(client, range(dayMarkKey));
    marks = new Map(found.map((m) => [m.entityKey, m]));
    const stored = await queryAll<DaySheet>(client, range((date) => daySheetKey(schoolId, date)));
    sheets = new Map(stored.map((s) => [s.date, s]));
  } catch (err) {
    logger.warn(`attendance day sheets unavailable for ${schoolId}: ${(err as Error).message}`);
    return readRows;
  }

  let rechecks = 0;
  return async (date) => {
    const mark = marks.get(dayMarkKey(date));
    const sheet = sheets.get(date);
    let kept: string | undefined;
    if (isCurrent(sheet, mark)) {
      kept = sheetContent(sheet);
      if (kept === undefined) logger.error(`attendance day sheet unreadable: school=${schoolId} date=${date}`);
      else if (readAt - Date.parse(sheet.builtAt) <= RECHECK_AFTER_MS || rechecks >= RECHECKS_PER_READ) {
        return decodeSheet(kept, schoolId, date);
      } else rechecks++;
    }

    const rows = await readRows(date);
    if (!isQuiet(mark, readAt) || rows.length === 0) return rows;
    const encoded = encodeSheet(rows);
    if (kept !== undefined && kept !== encoded) {
      logger.error(`attendance day sheet drift: school=${schoolId} date=${date}; rebuilt from the rows`);
    }
    const item = sheetItem({ tenantId, schoolId, date, encoded, mark, builtAt: readAt });
    if (!item) return rows;
    try {
      await client.send(new PutCommand({ TableName: tableName, Item: item }));
    } catch (err) {
      logger.warn(`attendance day sheet not saved: school=${schoolId} date=${date}: ${(err as Error).message}`);
    }
    return rows;
  };
}
