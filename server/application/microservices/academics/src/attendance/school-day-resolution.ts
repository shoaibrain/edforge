/**
 * ATT-S1.04 (#1660) — the school-level decision on a day recorded directly
 * (the retired school-day routes) that section roll call disagrees with. The
 * direct row is never overwritten silently: derivation skips it and the
 * day-state projection flags it `DIRECT_WITH_SECTIONS`. A school leader then
 * keeps it (`keep_direct`) or replaces it with the section projection
 * (`use_sections`), which keeps the direct value on the row. No section owner
 * is invented and no record is deleted.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ResolveSchoolDayDto } from '@aibrains/shared-types';
import type { SchoolAttendance, SchoolDayResolution } from '../common/entities/school-attendance.entity';
import type { DayState } from '../attendance-day/day-state';

export interface ResolutionPlan {
  updateExpression: string;
  condition: string;
  values: Record<string, unknown>;
  names: Record<string, string>;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

/** What the decision writes, or the 4xx that refuses it. `sections` is the day as section roll call projects it. */
export function planSchoolDayResolution(
  row: SchoolAttendance | null,
  schoolId: string,
  dto: ResolveSchoolDayDto,
  sections: Pick<DayState, 'ownerSectionId' | 'schoolDay'> | undefined,
  actor: string,
  now: string,
): ResolutionPlan {
  if (!row || row.schoolId !== schoolId) {
    throw new NotFoundException({ code: 'SCHOOL_ATTENDANCE_NOT_FOUND', message: 'No school-day attendance for this student on that date.' });
  }
  if (row.derivedFrom === 'section_attendance' || !sections?.schoolDay) {
    throw new ConflictException({
      code: 'ATTENDANCE_NOTHING_TO_RESOLVE',
      message: 'This day was not recorded directly against section roll call; there is nothing to resolve.',
    });
  }
  if (row.resolution) {
    throw new ConflictException({ code: 'ATTENDANCE_ALREADY_RESOLVED', message: 'This day was already resolved.', meta: { resolution: row.resolution.decision } });
  }
  const current = row.version ?? 0;
  if (dto.expectedVersion !== current) {
    throw new ConflictException({
      code: 'ATTENDANCE_VERSION_CONFLICT',
      message: 'This day changed since you loaded it. Refresh and try again.',
      meta: { currentVersion: current },
    });
  }

  const resolution: SchoolDayResolution = {
    decision: dto.resolution,
    ...(dto.reason && { reason: dto.reason }),
    resolvedBy: actor,
    resolvedAt: now,
  };
  const before = { status: row.status, derivedFrom: row.derivedFrom ?? 'direct', version: current };
  const values: Record<string, unknown> = { ':now': now, ':by': actor, ':next': current + 1 };
  const names: Record<string, string> = { '#version': 'version' };
  let set = 'updatedAt = :now, updatedBy = :by, #version = :next, resolution = :resolution';

  if (dto.resolution === 'use_sections') {
    const day = sections.schoolDay;
    resolution.replaced = {
      status: row.status,
      ...(row.recordedBy && { recordedBy: row.recordedBy }),
      ...(row.updatedAt && { updatedAt: row.updatedAt }),
      ...(row.reason && { reason: row.reason }),
      ...(row.note && { note: row.note }),
    };
    set += ', #status = :status, derivedFrom = :derived, derivedAt = :now, dayWeight = :weight, halfDay = :half';
    values[':status'] = day.status;
    values[':derived'] = 'section_attendance';
    values[':weight'] = day.weight;
    values[':half'] = day.halfDay ?? false;
    names['#status'] = 'status';
    if (sections.ownerSectionId) {
      set += ', ownerSectionId = :owner';
      values[':owner'] = sections.ownerSectionId;
    }
  }
  values[':resolution'] = resolution;
  if (row.version !== undefined) values[':v'] = current;
  return {
    updateExpression: `SET ${set} REMOVE legacyConflict, sectionDayStatus`,
    condition: row.version !== undefined ? '#version = :v' : 'attribute_exists(entityKey) AND attribute_not_exists(#version)',
    values,
    names,
    before,
    after: dto.resolution === 'use_sections'
      ? { status: sections.schoolDay.status, derivedFrom: 'section_attendance', resolution: dto.resolution, version: current + 1 }
      : { status: row.status, resolution: dto.resolution, version: current + 1 },
  };
}
