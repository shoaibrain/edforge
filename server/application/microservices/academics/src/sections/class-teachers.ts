/**
 * #2376 — the class teacher of each class of a school year, turned round to
 * "which classes is this person class teacher of". A class is a grade and
 * section letter; its class teacher is the teacher of record of its register
 * classroom (`keepsDailyRegister`), else the one person who is teacher of
 * record of every classroom in it. Subject teachers of a shared class are not
 * class teachers. This is the rule the classroom list shows (web
 * `gradeSections`), so the two reads agree.
 */
import type { CourseSection } from '../common/entities/course.entity';
import { staffOnDate } from './section-staff';

export interface ClassTeacherClass {
  /** The register classroom, else the first of the class's classrooms by name. */
  sectionId: string;
  sectionName: string;
  gradeLevel?: string;
  sectionLetter?: string;
}

export interface ClassTeacherItem {
  staffId: string;
  sections: ClassTeacherClass[];
}

const SEPARATORS = /^[\s\-–—_.,:/\\|()[\]]+|[\s\-–—_.,:/\\|()[\]]+$/g;
const QUOTES = /["'“”‘’]/g;

/** "7B" → "B", "UKG Section B" → "B", "Science 7 A" → "A", "10" → "". */
export function sectionLetter(identifier: string, grade: string, subject = ''): string {
  let s = identifier.replace(QUOTES, ' ').trim();
  const strip = (prefix: string): void => {
    if (!prefix || !s.toUpperCase().startsWith(prefix.toUpperCase())) return;
    const rest = s.slice(prefix.length);
    // "10" is not grade "1" with section "0".
    if (/\d$/.test(prefix) && /^\d/.test(rest)) return;
    s = rest.replace(SEPARATORS, '');
  };
  strip(subject.trim());
  s = s.replace(/^(grade|class)\b[\s.:-]*/i, '');
  strip(grade.trim());
  s = s.replace(/^(section|sec)\b[\s.:-]*/i, '');
  return s.trim().replace(/\s+/g, ' ').toUpperCase();
}

/** The classroom's grade; for a multi-grade course, the one its identifier names. */
export function gradeOf(section: CourseSection, courseGrades: readonly string[]): string {
  if (section.gradeLevel) return section.gradeLevel;
  if (courseGrades.length < 2) return courseGrades[0] ?? '';
  const identifier = section.sectionNumber ?? '';
  const bare = sectionLetter(identifier, '', section.courseName);
  return courseGrades.find((g) => sectionLetter(identifier, g, section.courseName) !== bare) ?? courseGrades[0];
}

const nameOf = (s: CourseSection) => s.sectionName || `${s.courseName || s.courseCode || ''} ${s.sectionNumber ?? ''}`.trim();

export function classTeachers(
  sections: readonly CourseSection[],
  courseGrades: ReadonlyMap<string, readonly string[]>,
  date: string,
): ClassTeacherItem[] {
  const classes = new Map<string, { grade: string; letter: string; rooms: CourseSection[] }>();
  for (const s of sections) {
    const grade = gradeOf(s, courseGrades.get(s.courseId!) ?? []);
    const letter = grade ? sectionLetter(s.sectionNumber ?? '', grade, s.courseName) : '';
    const key = grade ? `${grade}|${letter}` : `?|${s.sectionId}`;
    const group = classes.get(key) ?? { grade, letter, rooms: [] };
    group.rooms.push(s);
    classes.set(key, group);
  }

  const teacherOfRecord = (s: CourseSection) =>
    staffOnDate(s, date).find((a) => a.classroomPosition === 'TeacherOfRecord')?.staffId ?? '';
  const byStaff = new Map<string, ClassTeacherClass[]>();
  for (const { grade, letter, rooms } of classes.values()) {
    rooms.sort((a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true }));
    const register = rooms.find((r) => r.keepsDailyRegister === true);
    const lead = register ?? (new Set(rooms.map(teacherOfRecord)).size === 1 ? rooms[0] : undefined);
    const staffId = lead ? teacherOfRecord(lead) : '';
    if (!lead || !staffId) continue;
    byStaff.set(staffId, [
      ...(byStaff.get(staffId) ?? []),
      {
        sectionId: lead.sectionId,
        sectionName: nameOf(lead),
        ...(grade && { gradeLevel: grade }),
        ...(letter && { sectionLetter: letter }),
      },
    ]);
  }
  return [...byStaff.entries()].map(([staffId, list]) => ({
    staffId,
    sections: list.sort((a, b) => a.sectionName.localeCompare(b.sectionName, undefined, { numeric: true })),
  }));
}
