/**
 * Schedule Ed-Fi Mapper (Ed-Fi Data Standard v6): ClassPeriod with MeetingTime,
 * Section ↔ ClassPeriod, AcademicWeek and Session.
 *
 * Ed-Fi keys a ClassPeriod by (schoolId, classPeriodName), while EdForge period
 * names repeat across period sets ("Period 1" in a day and a morning set), so
 * every reference goes through `edFiClassPeriodNames`, which qualifies the
 * names that collide.
 */

import type { ClassPeriodResponseDto } from '../../schemas/identity/class-period.schema';
import type { AcademicSessionResponseDto, TermDescriptor } from '../../schemas/identity/academic-session.schema';
import type { CalendarDateResponseDto } from '../../schemas/identity/calendar-date.schema';
import type { SectionResponseDto } from '../../schemas/academics/course-section.schema';
import { EDFI_CLASS_PERIOD_NAME_MAX, toEdFiTime } from './calendar.mapper';

export interface EdFiClassPeriodResource {
  classPeriodName: string;
  schoolReference: { schoolId: number };
  meetingTimes: Array<{ startTime: string; endTime: string }>;
  officialAttendancePeriod?: boolean;
  _ext: {
    edforge_periodId: string;
    edforge_periodSet?: string;
    edforge_sortOrder: number;
    edforge_periodType: string;
    edforge_isAcademic: boolean;
  };
}

export interface EdFiSectionClassPeriodReference {
  classPeriodReference: { classPeriodName: string; schoolId: number };
}

export interface EdFiSectionResource {
  sectionIdentifier: string;
  sectionName?: string;
  courseOfferingReference: { localCourseCode: string; schoolId: number; schoolYear: number; sessionName: string };
  classPeriods: EdFiSectionClassPeriodReference[];
  _ext: { edforge_sectionId: string; edforge_sectionNumber: string; edforge_courseId?: string };
}

export interface EdFiAcademicWeekResource {
  weekIdentifier: string;
  schoolReference: { schoolId: number };
  beginDate: string;
  endDate: string;
  totalInstructionalDays: number;
}

export interface EdFiSessionResource {
  sessionName: string;
  schoolReference: { schoolId: number };
  schoolYearTypeReference: { schoolYear: number };
  beginDate: string;
  endDate: string;
  termDescriptor: string;
  totalInstructionalDays: number;
  academicWeeks?: Array<{ academicWeekReference: { schoolId: number; weekIdentifier: string } }>;
  _ext: { edforge_academicSessionId: string; edforge_academicYearId: string };
}

/** `<qualifier> <name>` within Ed-Fi's 60 characters, shortening the qualifier first. */
function qualified(qualifier: string, name: string): string {
  const room = EDFI_CLASS_PERIOD_NAME_MAX - name.length - 1;
  if (room <= 0) return name.slice(0, EDFI_CLASS_PERIOD_NAME_MAX);
  return `${qualifier.slice(0, room)} ${name}`;
}

/**
 * Ed-Fi class period names by EdForge period id: the plain name, or
 * `<period set> <name>` where names collide, always within 60 characters.
 */
export function edFiClassPeriodNames(classPeriods: readonly ClassPeriodResponseDto[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const p of classPeriods) count.set(p.classPeriodName, (count.get(p.classPeriodName) ?? 0) + 1);
  const names = new Map<string, string>();
  for (const p of classPeriods) {
    const shared = (count.get(p.classPeriodName) ?? 0) > 1;
    names.set(p.periodId, shared ? qualified(p.periodSet ?? `#${p.sortOrder}`, p.classPeriodName) : p.classPeriodName.slice(0, EDFI_CLASS_PERIOD_NAME_MAX));
  }
  return names;
}

export function toEdFiClassPeriod(
  classPeriod: ClassPeriodResponseDto,
  schoolEdFiId: number,
  options: { name?: string; officialAttendancePeriod?: boolean } = {},
): EdFiClassPeriodResource {
  return {
    classPeriodName: (options.name ?? classPeriod.classPeriodName).slice(0, EDFI_CLASS_PERIOD_NAME_MAX),
    schoolReference: { schoolId: schoolEdFiId },
    meetingTimes: [{ startTime: toEdFiTime(classPeriod.startTime), endTime: toEdFiTime(classPeriod.endTime) }],
    ...(options.officialAttendancePeriod !== undefined && { officialAttendancePeriod: options.officialAttendancePeriod }),
    _ext: {
      edforge_periodId: classPeriod.periodId,
      ...(classPeriod.periodSet && { edforge_periodSet: classPeriod.periodSet }),
      edforge_sortOrder: classPeriod.sortOrder,
      edforge_periodType: classPeriod.periodType,
      edforge_isAcademic: classPeriod.isAcademic,
    },
  };
}

/** Every class period of a school, named so no two collide. */
export function toEdFiClassPeriodBatch(classPeriods: readonly ClassPeriodResponseDto[], schoolEdFiId: number): EdFiClassPeriodResource[] {
  const names = edFiClassPeriodNames(classPeriods);
  return classPeriods.map((p) => toEdFiClassPeriod(p, schoolEdFiId, { name: names.get(p.periodId) }));
}

/** The class periods a section meets in (its meetings, else a legacy single period), skipping ids not in `names`. */
export function toEdFiSectionClassPeriods(
  section: Pick<SectionResponseDto, 'meetings' | 'classPeriodId'>,
  schoolEdFiId: number,
  names: ReadonlyMap<string, string>,
): EdFiSectionClassPeriodReference[] {
  const ids = section.meetings.length > 0 ? section.meetings.map((m) => m.classPeriodId) : section.classPeriodId ? [section.classPeriodId] : [];
  const out: EdFiSectionClassPeriodReference[] = [];
  for (const name of new Set(ids.map((id) => names.get(id)))) {
    if (name) out.push({ classPeriodReference: { classPeriodName: name, schoolId: schoolEdFiId } });
  }
  return out;
}

export function toEdFiSection(
  section: SectionResponseDto,
  context: { schoolEdFiId: number; schoolYear: number; sessionName: string; classPeriodNames: ReadonlyMap<string, string> },
): EdFiSectionResource {
  return {
    sectionIdentifier: section.sectionId,
    ...(section.sectionName && { sectionName: section.sectionName }),
    courseOfferingReference: {
      localCourseCode: section.courseCode ?? section.courseId ?? section.sectionNumber,
      schoolId: context.schoolEdFiId,
      schoolYear: context.schoolYear,
      sessionName: context.sessionName,
    },
    classPeriods: toEdFiSectionClassPeriods(section, context.schoolEdFiId, context.classPeriodNames),
    _ext: {
      edforge_sectionId: section.sectionId,
      edforge_sectionNumber: section.sectionNumber,
      ...(section.courseId && { edforge_courseId: section.courseId }),
    },
  };
}

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Academic weeks from a school's calendar dates: weeks begin on `weekStartsOn`
 * (0 = Sunday, the Sun–Fri week), span seven days, and count the instructional
 * days among the dates given. The identifier is the week's first date, unique
 * per school across years.
 */
export function toEdFiAcademicWeeks(
  calendarDates: ReadonlyArray<Pick<CalendarDateResponseDto, 'date' | 'isInstructionalDay'>>,
  schoolEdFiId: number,
  weekStartsOn: number,
): EdFiAcademicWeekResource[] {
  const weeks = new Map<string, EdFiAcademicWeekResource>();
  for (const d of calendarDates) {
    const ms = Date.parse(`${d.date}T00:00:00Z`);
    const begin = ms - ((new Date(ms).getUTCDay() - weekStartsOn + 7) % 7) * DAY_MS;
    const id = isoDay(begin);
    let week = weeks.get(id);
    if (!week) {
      week = { weekIdentifier: id, schoolReference: { schoolId: schoolEdFiId }, beginDate: id, endDate: isoDay(begin + 6 * DAY_MS), totalInstructionalDays: 0 };
      weeks.set(id, week);
    }
    if (d.isInstructionalDay) week.totalInstructionalDays++;
  }
  return [...weeks.values()].sort((a, b) => a.beginDate.localeCompare(b.beginDate));
}

const TERM_DESCRIPTORS: Record<TermDescriptor, string> = {
  fall_semester: 'Fall Semester',
  spring_semester: 'Spring Semester',
  year_round: 'Year Round',
  summer: 'Summer Semester',
  first_quarter: 'First Quarter',
  second_quarter: 'Second Quarter',
  third_quarter: 'Third Quarter',
  fourth_quarter: 'Fourth Quarter',
};

/** A session, with the academic weeks that overlap it. */
export function toEdFiSession(
  session: AcademicSessionResponseDto,
  context: { schoolEdFiId: number; schoolYear: number; academicWeeks?: readonly EdFiAcademicWeekResource[] },
): EdFiSessionResource {
  const weeks = (context.academicWeeks ?? []).filter((w) => w.beginDate <= session.endDate && w.endDate >= session.beginDate);
  return {
    sessionName: session.sessionName,
    schoolReference: { schoolId: context.schoolEdFiId },
    schoolYearTypeReference: { schoolYear: context.schoolYear },
    beginDate: session.beginDate,
    endDate: session.endDate,
    termDescriptor: `uri://ed-fi.org/TermDescriptor#${TERM_DESCRIPTORS[session.termDescriptor]}`,
    totalInstructionalDays: session.totalInstructionalDays,
    ...(weeks.length > 0 && {
      academicWeeks: weeks.map((w) => ({ academicWeekReference: { schoolId: context.schoolEdFiId, weekIdentifier: w.weekIdentifier } })),
    }),
    _ext: { edforge_academicSessionId: session.academicSessionId, edforge_academicYearId: session.academicYearId },
  };
}
