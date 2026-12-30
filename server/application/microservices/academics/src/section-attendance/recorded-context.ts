import type { SectionAttendanceRecordedContext } from '@aibrains/shared-types';
import type { CourseSection } from '../common/entities/course.entity';
import type { ShiftBell, ShiftDay } from '../common/services/identity-client.service';
import { meetingsOn } from '../common/school-calendar';
import { staffOnDate } from '../sections/section-staff';

export type RecordedContext = SectionAttendanceRecordedContext;

/**
 * #1722 — who taught the classroom on the date, which class periods it met in
 * and the bell that timed them, as they stood when the mark was first saved.
 * A later teacher swap, timetable or bell change leaves history readable.
 * Anything the reads could not resolve is left out.
 */
export function recordedContextFor(
  section: Pick<CourseSection, 'staff' | 'primaryTeacherId' | 'primaryTeacherName' | 'coTeacherIds' | 'staffHistory'
    | 'meetings' | 'classPeriodId' | 'periodName' | 'meetingsBeginDate' | 'meetingHistory'>,
  date: string,
  schoolWeek: readonly number[] | null,
  shiftDay: ShiftDay | null,
  teacherName?: (staffId: string) => string | undefined,
): RecordedContext | undefined {
  const teacher = staffOnDate(section, date).find((s) => s.classroomPosition === 'TeacherOfRecord');
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const meetings = schoolWeek ? meetingsOn(section, date, schoolWeek, true) : undefined;
  const periodIds = meetings
    ? [...new Set(meetings.filter((m) => m.dayOfWeek === weekday).map((m) => m.classPeriodId))]
    : section.classPeriodId ? [section.classPeriodId] : [];

  const bells: ShiftBell[] = shiftDay ? [...shiftDay.gradeBells.map((g) => g.bell), ...(shiftDay.bell ? [shiftDay.bell] : [])] : [];
  const bell = bells.find((b) => b.periods.some((p) => p.classPeriodId && periodIds.includes(p.classPeriodId))) ?? shiftDay?.bell ?? undefined;

  const classPeriods = periodIds.map((classPeriodId) => {
    const p = bell?.periods.find((x) => x.classPeriodId === classPeriodId);
    const name = p?.name ?? (classPeriodId === section.classPeriodId ? section.periodName : undefined);
    return {
      classPeriodId,
      ...(name ? { classPeriodName: name } : {}),
      ...(p?.startTime ? { startTime: p.startTime } : {}),
      ...(p?.endTime ? { endTime: p.endTime } : {}),
    };
  });
  const name = teacher
    ? (teacher.staffId === section.primaryTeacherId && section.primaryTeacherName) || teacherName?.(teacher.staffId)
    : undefined;

  const ctx: RecordedContext = {
    ...(teacher ? { teacherOfRecordId: teacher.staffId } : {}),
    ...(name ? { teacherOfRecordName: name } : {}),
    ...(classPeriods.length ? { classPeriods } : {}),
    ...(bell?.bellScheduleId ? { bellScheduleId: bell.bellScheduleId } : {}),
    ...(bell?.name ? { bellScheduleName: bell.name } : {}),
  };
  return Object.keys(ctx).length ? ctx : undefined;
}
