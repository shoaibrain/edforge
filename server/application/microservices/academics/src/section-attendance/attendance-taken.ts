/**
 * #1666 (ATT-S2.03) — the "attendance taken" marker is a projection of the
 * classroom's saved marks, never of the last request's payload: the roster
 * size is the as-of-date roster (#1664 `rosterOn`), the recorded count is the
 * marks of roster students read strongly consistently. A one-row correction
 * keeps 9/9; clearing the last mark deletes the marker, so every surface that
 * reads it (overview, timetable, backlog) shows not-taken. `takenBy`/`takenAt`
 * stay those of the first save.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { EntityKeyBuilder, GSIKeyBuilder } from '../common/entities/base.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { rosterOn } from '../sections/roster-as-of';

export interface TakenCounts {
  totalStudents: number;
  studentsRecorded: number;
}

/** The classroom-day's as-of roster and how many of its students have a saved mark; what the taken marker must say. */
export async function takenStateFor(
  ddb: Pick<DynamoDBClientService, 'query' | 'queryGSI'>,
  client: DynamoDBDocumentClient,
  ids: { tenantId: string; schoolId: string; sectionId: string; date: string },
): Promise<{ roster: Set<string>; recorded: number }> {
  const { tenantId, schoolId, sectionId, date } = ids;
  const marks = await queryEveryPage<SectionAttendance>(async (startKey, limit) => {
    const page = await ddb.query<SectionAttendance>(
      client, tenantId, `SEC_ATTEND#${date}#${sectionId}#`, undefined, undefined, undefined, limit, startKey, true,
    );
    return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
  });
  const roster = await rosterOn(ddb, client, tenantId, schoolId, sectionId, date);
  return { roster, recorded: new Set(marks.filter((m) => roster.has(m.studentId)).map((m) => m.studentId)).size };
}

export async function refreshAttendanceTaken(
  ddb: Pick<DynamoDBClientService, 'query' | 'queryGSI' | 'updateItem' | 'deleteItem'>,
  client: DynamoDBDocumentClient,
  ids: { tenantId: string; userId: string; schoolId: string; sectionId: string; date: string },
  now: string = new Date().toISOString(),
): Promise<TakenCounts | null> {
  const { tenantId, userId, schoolId, sectionId, date } = ids;
  const { roster, recorded } = await takenStateFor(ddb, client, { tenantId, schoolId, sectionId, date });
  const key = EntityKeyBuilder.sectionAttendanceTaken(date, sectionId);

  if (recorded === 0) {
    await ddb.deleteItem(client, tenantId, key);
    return null;
  }
  await ddb.updateItem(
    client, tenantId, key,
    'SET entityType = :type, sectionId = :section, schoolId = :school, #date = :date, gsi3pk = :gsi3pk, gsi3sk = :gsi3sk, '
      + 'totalStudents = :total, studentsRecorded = :recorded, takenBy = if_not_exists(takenBy, :by), takenAt = if_not_exists(takenAt, :now), '
      + 'createdAt = if_not_exists(createdAt, :now), createdBy = if_not_exists(createdBy, :by), updatedAt = :now, updatedBy = :by, '
      + '#version = if_not_exists(#version, :zero) + :one',
    {
      ':type': 'SECTION_ATTENDANCE_TAKEN', ':section': sectionId, ':school': schoolId, ':date': date,
      ':gsi3pk': GSIKeyBuilder.attendanceDate(tenantId, schoolId, date), ':gsi3sk': `SEC_ATTEND_TAKEN#${sectionId}`,
      ':total': roster.size, ':recorded': recorded, ':by': userId, ':now': now, ':zero': 0, ':one': 1,
    },
    undefined,
    { '#date': 'date', '#version': 'version' },
  );
  return { totalStudents: roster.size, studentsRecorded: recorded };
}
