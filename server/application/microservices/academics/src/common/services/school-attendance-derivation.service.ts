/**
 * School Attendance Derivation Service — Layer 2 (per-student, per-day aggregate).
 *
 * Derives a single SchoolAttendance record (Ed-Fi: StudentSchoolAttendanceEvent)
 * from a student's SectionAttendance records for a date, per the school's
 * AGGREGATION policy (the only layer that knows the policy — recording + export
 * stay policy-agnostic):
 *
 *   daily_presence       — present for the day if the student physically attended
 *                          ANY section that day (present/late/tardy/remote/
 *                          half_day/early_departure). Mirrors "did they come to
 *                          school today" (PABSON default).
 *   per_section_granular  — present if they attended >= granularPresenceThresholdPct
 *                          (default 50%) of their recorded sections. Audit-friendly.
 *
 * Either way the day collapses to present | excused | absent on SCH_ATTEND.
 * Called after section attendance is recorded/updated.
 */

import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import {
  SchoolAttendance,
  createSchoolAttendanceEntity,
} from '../entities/school-attendance.entity';
import { SectionAttendance } from '../entities/section-attendance.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  AttendanceStatus,
} from '../entities/base.entity';
import { v4 as uuid } from 'uuid';
import {
  type AttendancePolicy,
  type AttendanceCountingPolicy,
} from '@aibrains/shared-types';
import { AttendancePolicyResolverService } from '../../attendance/attendance-policy-resolver.service';
import { DayStateKeys, type DayState } from '../../attendance-day/day-state';

interface ResolvedPolicy {
  policy: AttendancePolicy;
  counting: AttendanceCountingPolicy;
}
import { countedStatus, isHalfDay } from '../../attendance/counted-day';

@Injectable()
export class SchoolAttendancDerivationService {
  private readonly logger = new Logger(SchoolAttendancDerivationService.name);

  // Per-school resolved-policy cache. Derivation runs per student/date (and N
  // times in a bulk save for one school/date), but the policy rarely changes —
  // a short TTL avoids a resolver round-trip (identity HTTP + archetype read)
  // per student. Keyed by tenant+school so one tenant's policy can't leak to another.
  private readonly policyCache = new Map<string, { value: ResolvedPolicy; at: number }>();
  private static readonly POLICY_TTL_MS = 5 * 60 * 1000;
  // Single-flight dedup: a bulk section-attendance save derives N students for
  // one school/date concurrently; without this they all miss the cache and fire
  // N identical resolver calls (identity HTTP) at once (thundering herd).
  private readonly pendingPolicy = new Map<string, Promise<ResolvedPolicy | undefined>>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly policyResolver: AttendancePolicyResolverService,
  ) {}

  /**
   * The school's effective policy for a day-state write (#1659): the cached
   * value when there is one, otherwise a fresh read. Unlike derivation it never
   * degrades to the platform default; a failed read refuses the write (503).
   */
  async requiredPolicy(schoolId: string, tenantId: string, userId: string, jwtToken: string): Promise<AttendancePolicy> {
    const cached = this.policyCache.get(`${tenantId}#${schoolId}`);
    if (cached && Date.now() - cached.at < SchoolAttendancDerivationService.POLICY_TTL_MS) return cached.value.policy;
    try {
      const resolved = await this.policyResolver.resolveEffectivePolicy(schoolId, { tenantId, userId, jwtToken } as any, { strict: true });
      return resolved.effectiveMode;
    } catch (err) {
      this.logger.warn(`requiredPolicy: failed for ${schoolId}: ${(err as Error).message}`);
      throw new ServiceUnavailableException({
        code: 'ATTENDANCE_POLICY_UNAVAILABLE',
        message: 'The school attendance policy could not be read. Try again; nothing was saved.',
      });
    }
  }

  /**
   * Resolve a school's effective aggregation policy + counting policy (cached).
   * The read is strict: on any failure it returns undefined and the derive
   * leaves the school-day row for the next save rather than writing it under a
   * default policy (#1661). Only successful reads are cached. Concurrent callers for the same school share one in-flight
   * resolution (single-flight) to avoid a thundering herd on bulk saves.
   */
  private async resolvePolicy(
    schoolId: string,
    tenantId: string,
    userId: string,
    jwtToken: string,
  ): Promise<ResolvedPolicy | undefined> {
    const cacheKey = `${tenantId}#${schoolId}`;
    const cached = this.policyCache.get(cacheKey);
    if (cached && Date.now() - cached.at < SchoolAttendancDerivationService.POLICY_TTL_MS) {
      return cached.value;
    }
    const inFlight = this.pendingPolicy.get(cacheKey);
    if (inFlight) return inFlight;

    const fetchPromise = (async (): Promise<ResolvedPolicy | undefined> => {
      try {
        const resolved = await this.policyResolver.resolveEffectivePolicy(
          schoolId,
          { tenantId, userId, jwtToken } as any,
          { strict: true },
        );
        const value: ResolvedPolicy = { policy: resolved.effectiveMode, counting: resolved.countingPolicy };
        this.policyCache.set(cacheKey, { value, at: Date.now() }); // cache successes only
        return value;
      } catch (err) {
        this.logger.error(`resolvePolicy: failed for ${schoolId}; the school-day row is left for the next save (not derived under a default): ${(err as Error).message}`);
        return undefined;
      }
    })();

    this.pendingPolicy.set(cacheKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      if (this.pendingPolicy.get(cacheKey) === fetchPromise) {
        this.pendingPolicy.delete(cacheKey);
      }
    }
  }

  /**
   * Derive school attendance from all section attendance records for a student on a date.
   * Called after recording/updating section attendance.
   *
   * @param tenantId - Tenant ID
   * @param studentId - Student ID
   * @param schoolId - School ID
   * @param date - Date (YYYY-MM-DD)
   * @param jwtToken - JWT for DynamoDB client
   * @param userId - User performing the action (for audit)
   */
  async deriveSchoolAttendance(
    tenantId: string,
    studentId: string,
    schoolId: string,
    date: string,
    jwtToken: string,
    userId: string,
  ): Promise<SchoolAttendance | null> {
    this.logger.debug(`deriveSchoolAttendance: entry, studentId=${studentId}, schoolId=${schoolId}, date=${date}`);

    // Derivation always runs: a "homeroom" is no longer a stored entity, so the
    // school-day record is always derived from per-section attendance.
    const client = await this.dynamoDBClient.getClient(tenantId, jwtToken);
    const now = new Date().toISOString();
    await this.dropDayState(client, tenantId, studentId, date);

    // 1. Every section attendance record of this student on this date, from
    //    the student's own GSI2 partition (SEC_ATTEND#{date}#…), all pages.
    //    A read of the school's date with Limit before the student filter
    //    missed the student's rows past the first 100 of the school.
    const records = await queryEveryPage<SectionAttendance>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<SectionAttendance>(
        client,
        'GSI2',
        GSIKeyBuilder.attendanceStudent(tenantId, studentId),
        `SEC_ATTEND#${date}#`,
        'begins_with',
        'schoolId = :schoolId',
        { ':schoolId': schoolId },
        undefined,
        limit,
        true,
        startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });

    this.logger.debug(`deriveSchoolAttendance: sectionCount=${records.length}, studentId=${studentId}, date=${date}`);

    if (records.length === 0) {
      // No section attendance → remove school attendance if it was derived
      await this.removeIfDerived(client, tenantId, studentId, date);
      return null;
    }

    // 2. Derive the school-day status per the school's aggregation policy.
    const resolved = await this.resolvePolicy(schoolId, tenantId, userId, jwtToken);
    if (!resolved) return null;
    const { policy, counting } = resolved;
    const derivedStatus = this.deriveStatus(records, policy, counting);
    const halfDay = derivedStatus === 'present' && isHalfDay(records.map((r) => r.status));

    // 3. Check if school attendance already exists
    const existingKey = EntityKeyBuilder.schoolAttendance(date, studentId);
    const existing = await this.dynamoDBClient.getItem<SchoolAttendance>(
      client, tenantId, existingKey,
    );

    if (existing) {
      // Provenance precedence: a directly-recorded school-day event (e.g. a
      // daily homeroom roll-call) is authoritative and must NEVER be overwritten
      // by section-derived attendance. This service only owns rows it derived
      // (derivedFrom === 'section_attendance'); anything else (including legacy
      // direct rows that predate the provenance tag, where derivedFrom is
      // absent) is left untouched.
      if (existing.derivedFrom !== 'section_attendance') {
        this.logger.debug(`deriveSchoolAttendance: existing record for ${studentId} on ${date} is direct/authoritative (derivedFrom=${existing.derivedFrom ?? 'absent'}) — skipping derivation`);
        return existing;
      }

      // Update existing — only if status changed
      if (existing.status === derivedStatus && (countedStatus(existing) === 'half_day') === halfDay) {
        return existing; // No change needed
      }

      const updateExpr = 'SET #status = :status, halfDay = :halfDay, derivedFrom = :derivedFrom, derivedAt = :derivedAt, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc';
      const conditionExpr = '#version = :expectedVersion';
      try {
        const updatedRecord = await this.dynamoDBClient.updateItem<SchoolAttendance>(
          client,
          tenantId,
          existingKey,
          updateExpr,
          {
            ':status': derivedStatus,
            ':halfDay': halfDay,
            ':derivedFrom': 'section_attendance',
            ':derivedAt': now,
            ':updatedAt': now,
            ':updatedBy': userId,
            ':inc': 1,
            ':expectedVersion': existing.version ?? 0,
          },
          conditionExpr,
          { '#status': 'status', '#version': 'version' },
        );

        this.logger.debug(`School attendance updated (derived): ${studentId} on ${date} → ${derivedStatus}`);
        return updatedRecord;
      } catch (error: any) {
        if (error.name === 'ConditionalCheckFailedException') {
          // Concurrent derivation — re-read and retry once
          this.logger.warn(`Concurrent derivation for ${studentId} on ${date}, retrying once`);
          const refreshed = await this.dynamoDBClient.getItem<SchoolAttendance>(client, tenantId, existingKey);
          // Provenance precedence holds on the retry path too: if a direct write
          // won the race, the refreshed row is now authoritative — never retag it
          // to 'section_attendance' (that would silently break the invariant for
          // all future derivations of this student/date).
          if (refreshed && refreshed.derivedFrom !== 'section_attendance') {
            return refreshed;
          }
          if (refreshed && refreshed.status === derivedStatus && (countedStatus(refreshed) === 'half_day') === halfDay) {
            return refreshed; // Another derivation already set the correct status
          }
          if (refreshed) {
            try {
              await this.dynamoDBClient.updateItem<SchoolAttendance>(
                client, tenantId, existingKey, updateExpr,
                {
                  ':status': derivedStatus,
                  ':halfDay': halfDay,
                  ':derivedFrom': 'section_attendance',
                  ':derivedAt': now,
                  ':updatedAt': now,
                  ':updatedBy': userId,
                  ':inc': 1,
                  ':expectedVersion': refreshed.version ?? 0,
                },
                conditionExpr,
                { '#status': 'status', '#version': 'version' },
              );
            } catch (retryError: any) {
              // A third concurrent writer won the retry too — leave the row as
              // is rather than escaping into the caller's fire-and-forget catch.
              // The next section save for this student/date re-derives (self-heals).
              if (retryError?.name === 'ConditionalCheckFailedException') {
                this.logger.warn(`Concurrent derivation for ${studentId} on ${date} lost the retry too; leaving as-is (re-derives on next save)`);
                return refreshed;
              }
              throw retryError;
            }
          }
          return refreshed;
        }
        throw error;
      }
    }

    // 4. Create new school attendance record
    const schoolAttendance = createSchoolAttendanceEntity(
      tenantId,
      uuid(),
      studentId,
      schoolId,
      date,
      {
        academicYearId: records[0].academicYearId || '',
        status: derivedStatus,
        halfDay,
        studentName: records[0].studentName,
        derivedFrom: 'section_attendance',
        derivedAt: now,
        recordedBy: userId,
        createdAt: now,
        createdBy: userId,
        updatedAt: now,
        updatedBy: userId,
        version: 1,
      },
    );

    await this.dynamoDBClient.putItem(client, schoolAttendance);
    this.logger.debug(`School attendance created (derived): ${studentId} on ${date} → ${derivedStatus}`);
    return schoolAttendance;
  }

  /**
   * #1657: with `acadDayState` on, the school-day row is the day-state's own
   * projection (owner, status, weight), read strongly consistently, never a
   * query over whichever section rows the index has caught up with. A direct
   * row is still never overwritten (#1660): when section roll call disagrees
   * with it, the row is flagged `DIRECT_WITH_SECTIONS` for the school-level
   * resolution, and a resolved row is left alone.
   */
  async projectDayState(
    tenantId: string,
    studentId: string,
    schoolId: string,
    date: string,
    jwtToken: string,
    userId: string,
    attempt = 0,
  ): Promise<SchoolAttendance | null> {
    const client = await this.dynamoDBClient.getClient(tenantId, jwtToken);
    const key = EntityKeyBuilder.schoolAttendance(date, studentId);
    const [day, existing] = await Promise.all([
      this.dynamoDBClient.getItem<DayState>(client, tenantId, DayStateKeys.entityKey(date, studentId), true),
      this.dynamoDBClient.getItem<SchoolAttendance>(client, tenantId, key, true),
    ]);
    const projected = day?.schoolDay;
    const now = new Date().toISOString();
    const versioned = (v: number | undefined) => ({
      cond: v === undefined ? 'attribute_exists(entityKey) AND attribute_not_exists(#version)' : '#version = :v',
      values: v === undefined ? {} : { ':v': v },
    });
    const retry = async (error: unknown): Promise<SchoolAttendance | null> => {
      const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      const lost = e?.name === 'ConditionalCheckFailedException'
        || (e?.name === 'TransactionCanceledException' && (e.CancellationReasons ?? []).some((r) => r?.Code === 'ConditionalCheckFailed'));
      if (!lost || attempt >= 2) throw error;
      return this.projectDayState(tenantId, studentId, schoolId, date, jwtToken, userId, attempt + 1);
    };

    if (existing && existing.derivedFrom !== 'section_attendance') {
      if (existing.resolution) return existing;
      const conflict = projected && projected.status !== existing.status ? projected.status : undefined;
      if ((existing.sectionDayStatus ?? undefined) === conflict) return existing;
      const v = versioned(existing.version);
      try {
        return await this.dynamoDBClient.updateItem<SchoolAttendance>(
          client, tenantId, key,
          conflict
            ? 'SET legacyConflict = :conflict, sectionDayStatus = :sds, updatedAt = :now'
            : 'REMOVE legacyConflict, sectionDayStatus SET updatedAt = :now',
          { ':now': now, ...v.values, ...(conflict && { ':conflict': 'DIRECT_WITH_SECTIONS', ':sds': conflict }) },
          v.cond,
          { '#version': 'version' },
        );
      } catch (error) {
        return retry(error);
      }
    }

    if (!projected) {
      if (!existing) return null;
      try {
        const v = versioned(existing.version);
        await this.dynamoDBClient.transactWrite(client, [{
          Delete: {
            TableName: this.dynamoDBClient.getTableName(), Key: { tenantId, entityKey: key },
            ConditionExpression: v.cond, ExpressionAttributeNames: { '#version': 'version' },
            ...(existing.version !== undefined && { ExpressionAttributeValues: v.values }),
          },
        }]);
      } catch (error) {
        return retry(error);
      }
      return null;
    }

    if (existing && existing.status === projected.status && existing.ownerSectionId === day!.ownerSectionId && existing.dayWeight === projected.weight
      && (countedStatus(existing) === 'half_day') === (projected.halfDay ?? false)) {
      return existing;
    }
    let studentName = existing?.studentName;
    if (!existing) {
      const anySection = day!.ownerSectionId ?? Object.keys(day!.sections)[0];
      studentName = (await this.dynamoDBClient.getItem<SectionAttendance>(
        client, tenantId, EntityKeyBuilder.sectionAttendance(date, anySection, studentId),
      ))?.studentName;
    }
    const academicYearId = day!.academicYearId || existing?.academicYearId;
    const row = createSchoolAttendanceEntity(tenantId, existing?.schoolAttendanceId ?? uuid(), studentId, schoolId, date, {
      ...(academicYearId && { academicYearId }),
      status: projected.status as AttendanceStatus,
      ...(projected.reason && { reason: projected.reason }),
      ...(studentName && { studentName }),
      ...(day!.ownerSectionId && { ownerSectionId: day!.ownerSectionId }),
      dayWeight: projected.weight,
      halfDay: projected.halfDay ?? false,
      derivedFrom: 'section_attendance',
      derivedAt: now,
      recordedBy: existing?.recordedBy ?? userId,
      createdAt: existing?.createdAt ?? now,
      createdBy: existing?.createdBy ?? userId,
      updatedAt: now,
      updatedBy: userId,
      version: (existing?.version ?? 0) + 1,
    } as never);
    try {
      const v = existing ? versioned(existing.version) : undefined;
      await this.dynamoDBClient.transactWrite(client, [{
        Put: {
          TableName: this.dynamoDBClient.getTableName(), Item: row,
          ConditionExpression: v ? v.cond : 'attribute_not_exists(entityKey)',
          ...(v && { ExpressionAttributeNames: { '#version': 'version' } }),
          ...(v && existing!.version !== undefined && { ExpressionAttributeValues: v.values }),
        },
      }]);
    } catch (error) {
      return retry(error);
    }
    return row;
  }

  /**
   * Derive the school-day status (present | excused | absent) from a student's
   * section-attendance records, per the school's aggregation policy.
   *
   * "Attended" = physically at school in that section: any status EXCEPT `absent`
   * and `excused` (i.e. present/late/tardy/remote/half_day/early_departure all
   * count as having shown up). This is intentionally distinct from the counting
   * policy's `attendingCategories` (which weights the attendance RATE, not the
   * binary did-they-come-to-school decision).
   *
   *   daily_presence       — present if attended >= 1 section.
   *   per_section_granular — present if attended >= thresholdPct of recorded sections.
   *
   * Deliberate per_section_granular semantics (pinned by spec): excused sections
   * count toward the DENOMINATOR (so an approved-leave-dominant day can pull a
   * single-present student below threshold and collapse to 'excused'), and
   * half_day/early_departure count as a full attended section in this binary
   * (fractional weighting is the attendance RATE's job, not the day-status's).
   *
   * When not present: excused if every non-attended record is excused (and none
   * are plain absences); otherwise absent.
   */
  private deriveStatus(
    records: SectionAttendance[],
    policy: AttendancePolicy,
    counting: AttendanceCountingPolicy,
  ): AttendanceStatus {
    const NON_ATTENDING = new Set<string>(['absent', 'excused']);
    const total = records.length;
    const attended = records.filter(r => !NON_ATTENDING.has(r.status)).length;
    const absent = records.filter(r => r.status === 'absent').length;
    const excused = records.filter(r => r.status === 'excused').length;

    const present =
      policy === 'daily_presence'
        ? attended >= 1
        : total > 0 && (attended / total) * 100 >= counting.granularPresenceThresholdPct;

    if (present) return 'present';
    // Not present for the day. Treat as excused only when there's no plain
    // absence and at least one approved (excused) absence; otherwise absent.
    if (excused > 0 && absent === 0) return 'excused';
    return 'absent';
  }

  /**
   * #1661: this path runs when the roll call is on the legacy path, so a
   * day-state left from a time `acadDayState` was on no longer describes the
   * marks. Dropping it makes the next day-state save re-seed from the marks
   * instead of trusting it. Conditioned on the version read, so a day-state
   * save that lands meanwhile is kept.
   */
  private async dropDayState(client: any, tenantId: string, studentId: string, date: string): Promise<void> {
    const key = DayStateKeys.entityKey(date, studentId);
    const day = await this.dynamoDBClient.getItem<DayState & { entityType?: string }>(client, tenantId, key);
    if (day?.entityType !== 'ATTEND_DAY') return;
    try {
      await this.dynamoDBClient.transactWrite(client, [{
        Delete: {
          TableName: this.dynamoDBClient.getTableName(), Key: { tenantId, entityKey: key },
          ConditionExpression: '#version = :v', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':v': day.version },
        },
      }]);
      this.logger.warn(`Dropped a day-state written before the roll call left the day-state path: ${studentId} on ${date}`);
    } catch (error) {
      const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      const lost = e?.name === 'TransactionCanceledException' && (e.CancellationReasons ?? []).some((r) => r?.Code === 'ConditionalCheckFailed');
      if (!lost) throw error;
    }
  }

  /**
   * Remove school attendance record if it was derived (not directly recorded).
   * This handles the case where all section attendance is deleted.
   */
  private async removeIfDerived(
    client: any,
    tenantId: string,
    studentId: string,
    date: string,
  ): Promise<void> {
    const existingKey = EntityKeyBuilder.schoolAttendance(date, studentId);
    const existing = await this.dynamoDBClient.getItem<SchoolAttendance>(
      client, tenantId, existingKey,
    );

    if (existing?.derivedFrom === 'section_attendance') {
      await this.dynamoDBClient.deleteItem(client, tenantId, existingKey);
      this.logger.debug(`Removed derived school attendance: ${studentId} on ${date}`);
    }
  }
}
