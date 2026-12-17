import type { CourseSection } from '../common/entities/course.entity';

type SectionFacts = Pick<CourseSection, 'sectionId' | 'sectionNumber' | 'courseId' | 'keepsDailyRegister'>;

/**
 * #1612 — the student's class section letter for a year ("A" in "Grade 8 A"),
 * from the classrooms they are rostered in: the register classroom's letter
 * when one is designated, else the letter most of their classrooms share.
 * Undefined when they have no classroom or two letters tie.
 */
export function classSectionOf(sections: readonly SectionFacts[]): string | undefined {
  const withCourse = sections.filter((s) => s.courseId && s.sectionNumber?.trim());
  const register = withCourse.filter((s) => s.keepsDailyRegister);
  const pool = register.length > 0 ? register : withCourse;
  const counts = new Map<string, { label: string; n: number }>();
  for (const s of pool) {
    const label = s.sectionNumber.trim();
    const key = label.toUpperCase();
    const hit = counts.get(key);
    if (hit) hit.n += 1;
    else counts.set(key, { label, n: 1 });
  }
  const ranked = [...counts.values()].sort((a, b) => b.n - a.n);
  if (ranked.length === 0 || (ranked.length > 1 && ranked[0].n === ranked[1].n)) return undefined;
  return ranked[0].label;
}
