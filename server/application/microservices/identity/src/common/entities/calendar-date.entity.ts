/**
 * Calendar Date Entity - Identity Service
 * 
 * DynamoDB Entity for school calendar date management with Ed-Fi alignment.
 * 
 * Key Patterns:
 * - PK: TENANT#{tenantId}
 * - SK: SCHOOL#{schoolId}#DATE#{date}
 * 
 * GSI1 (Academic Year Date Lookup):
 * - GSI1PK: ACADYEAR#{academicYearId}
 * - GSI1SK: CALDATE#{date}
 */

import { schoolDayNumbersToNames, type HolidaySeedProvenance } from '@aibrains/shared-types';
import { BaseEntity } from './base.entity';
import { DayOfWeek } from './bell-schedule.entity';
import type { CalendarBlockDescriptor } from './calendar-block.entity';

// ============================================
// Calendar Event Types (Ed-Fi aligned)
// ============================================
// MUST stay lockstep with packages/shared-types/src/schemas/identity/calendar-date.schema.ts.
// Sprint S1 cutover (2026-05-14): removed `testing_day`, added `exam_window`,
// `school_program`, `monthly_test`. Hard cutover; pilot DDB had zero rows.

export type CalendarEventDescriptor =
  | 'instructional_day'
  | 'non_instructional_day'
  | 'holiday'
  | 'teacher_only'
  | 'student_holiday'
  | 'weather_day'
  | 'exam_window'
  | 'school_program'
  | 'monthly_test'
  | 'early_release'
  | 'late_start'
  | 'conference_day'
  | 'graduation'
  | 'break'
  | 'in_service'
  | 'make_up_day'
  | 'other';

export type CalendarEventCategory =
  | 'cultural'
  | 'religious'
  | 'academic'
  | 'assessment'
  | 'administrative'
  | 'community'
  | 'professional_development'
  | 'other';

export type CalendarEventAudience =
  | 'students'
  | 'faculty'
  | 'parents'
  | 'community'
  | 'all';

// ============================================
// Calendar Event Interface
// ============================================

export interface CalendarEvent {
  eventType: CalendarEventDescriptor;
  description?: string;
  isAllDay: boolean;
  startTime?: string;  // For partial day events
  endTime?: string;

  // Sprint S1 — operator-targeting metadata
  gradeLevelScope?: string[];
  category?: CalendarEventCategory;
  audience?: CalendarEventAudience;
  /** ext:SchoolEvent. Stored only when `false`: parents and students never get the event. */
  familiesSee?: boolean;

  // Sprint S1 — auto-sync provenance (server-set only, never operator-set)
  sourceTermId?: string;

  // SEED-01 — holiday-seed provenance (provisional vs confirmed)
  source?: HolidaySeedProvenance;
}

// ============================================
// Calendar Date Entity Interface
// ============================================

export interface CalendarDate extends BaseEntity {
  entityType: 'CALENDARDATE';

  // Identifiers
  schoolId: string;
  academicYearId: string;
  date: string;  // YYYY-MM-DD

  // Calendar reference (Ed-Fi: CalendarDate → Calendar)
  calendarId?: string;

  // Ed-Fi Core
  calendarEvents: CalendarEvent[];
  
  // EdForge Extensions
  isInstructionalDay: boolean;
  isHoliday: boolean;
  isWeekend: boolean;
  dayOfWeek: DayOfWeek;
  
  // Schedule Association
  bellScheduleId?: string;
  bellScheduleName?: string;
  
  // Grading Period Association
  gradingPeriodId?: string;
  gradingPeriodName?: string;
  
  // Computed
  dayNumber?: number;               // Day number in academic year (1, 2, 3...)
  instructionalDayNumber?: number;  // Instructional day number
  
  // Notes
  notes?: string;

  // Multi-day block association (Sprint C4 — Multi-Day Event Blocks).
  // Populated on rows that belong to a parent CalendarBlock (e.g., Dashain
  // 9-day block, Summer Vacation). Single-day CalendarDate rows leave all
  // four fields unset — they're not part of any block.
  //
  // `blockId` is the canonical FK to the CalendarBlock entity; the three
  // sibling fields (`blockName`, `blockDescriptor`, `subEventName`) are
  // denormalized for read-side convenience so the calendar grid UI can
  // render block context without a second lookup. They are operator-set
  // and *not* auto-rewritten on block PATCH — the C4.4 override rule.
  blockId?: string;
  blockName?: string;
  blockDescriptor?: CalendarBlockDescriptor;  // narrow type from calendar-block.entity.ts (single source of truth across both entities + the shared-types schema)
  subEventName?: string;        // e.g., 'Dashain Day 3 — Mahaastami' within Dashain

  // GSI1 keys — Academic Year date lookup.
  // Sprint S3.1 — RENAMED from `GSI1PK`/`GSI1SK` (uppercase) to lowercase to
  // match the DDB GSI1 attribute names defined in
  // server/lib/tenant-template/ecs-dynamodb.ts:53-54. The uppercase variant
  // was silently NOT populating the index (DDB attribute names are
  // case-sensitive), making CalendarDate effectively un-queryable by AY via
  // GSI1. Confirmed by F-V2-CALENDAR-PAGINATION during pilot greenlight
  // validation on 2026-05-14. Existing rows need backfill — see
  // scripts/backfill/calendar-date-gsi-casing.ts.
  gsi1pk?: string;  // ACADYEAR#{academicYearId}
  gsi1sk?: string;  // CALDATE#{date}

  // GSI9 keys — Block → CalendarDate child rows (Sprint C4.2).
  // Sparse: populated only when `blockId` is set. Lets the block-detail and
  // cascade-delete paths fetch all child rows in one Query with a stable
  // date-sorted result. See docs/pilot-greenlight/gsi-inventory.md.
  gsi9pk?: string;  // BLOCK#{blockId}
  gsi9sk?: string;  // DATE#{date}
}

// ============================================
// Entity Key Builders
// ============================================

export const CalendarDateKeyBuilder = {
  /**
   * Calendar Date: SCHOOL#{schoolId}#DATE#{date}
   */
  calendarDate: (schoolId: string, date: string): string => 
    `SCHOOL#${schoolId}#DATE#${date}`,
  
  /**
   * Calendar Dates for school (prefix): SCHOOL#{schoolId}#DATE#
   */
  calendarDatesPrefix: (schoolId: string): string => 
    `SCHOOL#${schoolId}#DATE#`,
  
  /**
   * GSI1PK (Academic Year lookup): ACADYEAR#{academicYearId}
   */
  academicYearLookup: (academicYearId: string): string => 
    `ACADYEAR#${academicYearId}`,
  
  /**
   * GSI1SK (Date sort): CALDATE#{date}
   */
  dateSort: (date: string): string =>
    `CALDATE#${date}`,

  /**
   * GSI9PK (Block lookup): BLOCK#{blockId}
   */
  blockLookup: (blockId: string): string =>
    `BLOCK#${blockId}`,

  /**
   * GSI9SK (Date sort within block): DATE#{date}
   */
  blockDateSort: (date: string): string =>
    `DATE#${date}`,
};

// ============================================
// Factory Function
// ============================================

export function createCalendarDateEntity(
  tenantId: string,
  schoolId: string,
  data: Omit<CalendarDate, 'tenantId' | 'entityKey' | 'entityType' | 'schoolId' | 'gsi1pk' | 'gsi1sk' | 'gsi9pk' | 'gsi9sk'>
): CalendarDate {
  // C4.2: populate GSI9 only when this row is part of a block. Sparse — most
  // CalendarDate rows aren't part of any block, so leaving the keys unset
  // keeps the index cardinality bounded to "rows in active blocks".
  const gsi9 = data.blockId
    ? {
        gsi9pk: CalendarDateKeyBuilder.blockLookup(data.blockId),
        gsi9sk: CalendarDateKeyBuilder.blockDateSort(data.date),
      }
    : {};

  return {
    tenantId,
    entityKey: CalendarDateKeyBuilder.calendarDate(schoolId, data.date),
    entityType: 'CALENDARDATE',
    schoolId,
    ...data,
    // GSI1 keys — lowercase to match the DDB index attribute names
    // (see entity comment on the gsi1pk/gsi1sk fields above).
    gsi1pk: CalendarDateKeyBuilder.academicYearLookup(data.academicYearId),
    gsi1sk: CalendarDateKeyBuilder.dateSort(data.date),
    ...gsi9,
  };
}

// ============================================
// Utility Functions
// ============================================

const DAY_INDEX_TO_NAME: readonly DayOfWeek[] = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

export const DEFAULT_SCHOOL_DAY_NAMES: DayOfWeek[] = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
];

/**
 * Convert numeric school days (0=Sunday .. 6=Saturday, as stored on
 * SchoolConfiguration.schoolDays) to DayOfWeek names via shared-types
 * `schoolDayNumbersToNames`. Returns undefined when input has no valid entries.
 */
export function numericSchoolDaysToDayNames(
  schoolDays?: readonly number[],
): DayOfWeek[] | undefined {
  if (!schoolDays || schoolDays.length === 0) return undefined;
  const valid = [...new Set(schoolDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
  if (valid.length === 0) return undefined;
  return schoolDayNumbersToNames(valid) as DayOfWeek[];
}

/**
 * Get day of week from date string
 */
export function getDayOfWeek(dateString: string): DayOfWeek {
  const date = new Date(dateString + 'T12:00:00Z');
  return DAY_INDEX_TO_NAME[date.getUTCDay()];
}

/**
 * Check if date is a weekend. When `schoolDays` is supplied, any day
 * outside the school week is a weekend (e.g. Saturday only for a Sun–Fri
 * school); otherwise falls back to Saturday/Sunday.
 */
export function isWeekend(
  dateString: string,
  schoolDays?: readonly DayOfWeek[],
): boolean {
  const day = getDayOfWeek(dateString);
  if (schoolDays && schoolDays.length > 0) {
    return !schoolDays.includes(day);
  }
  return day === 'saturday' || day === 'sunday';
}

/**
 * Generate calendar dates for a date range
 */
export function generateCalendarDatesForRange(
  tenantId: string,
  schoolId: string,
  academicYearId: string,
  startDate: string,
  endDate: string,
  options: {
    defaultBellScheduleId?: string;
    schoolDays?: DayOfWeek[];
    holidays?: { date: string; name: string; eventType: CalendarEventDescriptor; source?: HolidaySeedProvenance }[];
    breaks?: { startDate: string; endDate: string; name: string; eventType: CalendarEventDescriptor; source?: HolidaySeedProvenance }[];
  } = {}
): CalendarDate[] {
  const calendarDates: CalendarDate[] = [];
  const schoolDays = options.schoolDays || ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
  
  // Create a set of holiday dates for quick lookup
  const holidayMap = new Map<string, { name: string; eventType: CalendarEventDescriptor; source?: HolidaySeedProvenance }>();
  options.holidays?.forEach(h => holidayMap.set(h.date, { name: h.name, eventType: h.eventType, source: h.source }));
  
  // Create break date ranges
  const breakDates = new Set<string>();
  const breakInfo = new Map<string, { name: string; eventType: CalendarEventDescriptor; source?: HolidaySeedProvenance }>();
  options.breaks?.forEach(b => {
    const current = new Date(b.startDate + 'T12:00:00Z');
    const end = new Date(b.endDate + 'T12:00:00Z');
    while (current <= end) {
      const dateStr = current.toISOString().split('T')[0];
      breakDates.add(dateStr);
      breakInfo.set(dateStr, { name: b.name, eventType: b.eventType, source: b.source });
      current.setDate(current.getDate() + 1);
    }
  });

  const currentDate = new Date(startDate + 'T12:00:00Z');
  const endDateObj = new Date(endDate + 'T12:00:00Z');
  let dayNumber = 0;
  let instructionalDayNumber = 0;
  
  while (currentDate <= endDateObj) {
    dayNumber++;
    const dateStr = currentDate.toISOString().split('T')[0];
    const dayOfWeek = getDayOfWeek(dateStr);
    const weekend = !schoolDays.includes(dayOfWeek);
    
    // Determine events and instructional status
    const events: CalendarEvent[] = [];
    let isInstructionalDay = false;
    let isHoliday = false;
    
    if (weekend) {
      events.push({ eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true });
    } else if (holidayMap.has(dateStr)) {
      const holiday = holidayMap.get(dateStr)!;
      events.push({
        eventType: holiday.eventType,
        description: holiday.name,
        isAllDay: true,
        ...(holiday.source ? { source: holiday.source } : {}),
      });
      isHoliday = true;
    } else if (breakDates.has(dateStr)) {
      const breakData = breakInfo.get(dateStr)!;
      events.push({
        eventType: breakData.eventType,
        description: breakData.name,
        isAllDay: true,
        ...(breakData.source ? { source: breakData.source } : {}),
      });
    } else {
      events.push({ eventType: 'instructional_day', isAllDay: true });
      isInstructionalDay = true;
      instructionalDayNumber++;
    }
    
    const now = new Date().toISOString();
    
    calendarDates.push(createCalendarDateEntity(tenantId, schoolId, {
      date: dateStr,
      academicYearId,
      calendarEvents: events,
      isInstructionalDay,
      isHoliday,
      isWeekend: weekend,
      dayOfWeek,
      bellScheduleId: isInstructionalDay ? options.defaultBellScheduleId : undefined,
      dayNumber,
      instructionalDayNumber: isInstructionalDay ? instructionalDayNumber : undefined,
      createdAt: now,
      createdBy: 'SYSTEM',
      updatedAt: now,
      updatedBy: 'SYSTEM',
      version: 1,
    }));
    
    currentDate.setDate(currentDate.getDate() + 1);
  }
  
  return calendarDates;
}

/**
 * Calculate calendar summary statistics
 */
export function calculateCalendarSummary(calendarDates: CalendarDate[]): {
  totalDays: number;
  instructionalDays: number;
  nonInstructionalDays: number;
  holidays: number;
  teacherOnlyDays: number;
} {
  const totalDays = calendarDates.length;
  let instructionalDays = 0;
  let nonInstructionalDays = 0;
  let holidays = 0;
  let teacherOnlyDays = 0;
  
  calendarDates.forEach(cd => {
    if (cd.isInstructionalDay) {
      instructionalDays++;
    } else {
      nonInstructionalDays++;
    }
    
    if (cd.isHoliday) {
      holidays++;
    }
    
    if (cd.calendarEvents.some(e => e.eventType === 'teacher_only')) {
      teacherOnlyDays++;
    }
  });
  
  return {
    totalDays,
    instructionalDays,
    nonInstructionalDays,
    holidays,
    teacherOnlyDays,
  };
}
