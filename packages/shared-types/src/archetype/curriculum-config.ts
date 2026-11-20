/**
 * Archetype curriculum configuration (ADR-10, ACAD-2.B08).
 *
 * One table per archetype; a new archetype is one more row, never a code
 * branch. GENERIC has no national curriculum and gets empty defaults, so
 * nothing is flagged as missing for it.
 *
 * PABSON follows CDC NCF 2076. The compulsory subjects per band match the
 * tenant UI's grade map (`CORE_BY_ARCHETYPE.PABSON` in
 * `apps/academics/src/lib/school/curriculum.ts`), which the spec pins. Like
 * `PABSON_COURSE_CATALOG`, the optional groups and streams are a seed: the
 * owner confirms them against the CDC and NEB documents before they drive
 * any refusal.
 */

import { resolveDescriptorEntry } from '../ed-fi/descriptors/resolve-descriptor';
import type { AcademicSubjectDescriptor } from '../descriptors/academic-subject';
import type { ActiveArchetype } from '../schemas/identity/tenant.schema';
import type { ArchetypeCurriculum, CurriculumBand, CurriculumSubjectRule } from '../schemas/academics/grade-level-rules.schema';

const subject = (key: string, label: string, ...academicSubjects: AcademicSubjectDescriptor[]): CurriculumSubjectRule =>
  ({ key, label, academicSubjects });

const NEPALI = subject('nepali', 'Nepali', 'nepali');
const ENGLISH = subject('english', 'English', 'english');
const MATHEMATICS = subject('mathematics', 'Mathematics', 'mathematics');
const SCIENCE = subject('science', 'Science and Technology', 'science');
const SOCIAL = subject('social_studies', 'Social Studies', 'social_studies');
const LOCAL = subject('local_subject', 'Local subject', 'local_subject');

const PABSON_CURRICULUM: ArchetypeCurriculum = {
  archetype: 'PABSON',
  version: '2076.1',
  curriculumRef: 'CDC_NCF_2076',
  requirementLabels: { compulsory: 'Compulsory', optional: 'Optional', school_added: 'School-added' },
  bands: [
    {
      key: 'pre_primary',
      label: 'Pre-primary',
      grades: ['ECD', 'PPC'],
      creditBearing: false,
      compulsory: [],
      optionalGroups: [],
      streams: [],
    },
    {
      key: 'grades_1_3',
      label: 'Grades 1–3 (integrated)',
      grades: ['1', '2', '3'],
      creditBearing: true,
      compulsory: [
        MATHEMATICS, NEPALI, ENGLISH,
        subject('our_surroundings', 'Our Surroundings', 'social_studies', 'environment_population_health'),
        LOCAL,
      ],
      optionalGroups: [],
      streams: [],
    },
    {
      key: 'grades_4_8',
      label: 'Grades 4–8',
      grades: ['4', '5', '6', '7', '8'],
      creditBearing: true,
      compulsory: [
        MATHEMATICS, NEPALI, ENGLISH, SCIENCE, SOCIAL,
        subject('health_physical_creative_arts', 'Health, Physical and Creative Arts', 'health_physical_creative_arts', 'environment_population_health'),
        LOCAL,
      ],
      optionalGroups: [],
      streams: [],
    },
    {
      key: 'grades_9_10',
      label: 'Grades 9–10',
      grades: ['9', '10'],
      creditBearing: true,
      compulsory: [MATHEMATICS, NEPALI, ENGLISH, SCIENCE, SOCIAL],
      optionalGroups: [{
        key: 'optional_i_ii',
        label: 'Optional I and II',
        choose: 2,
        academicSubjects: ['optional_mathematics', 'optional_computer_science', 'optional_economics', 'accounting'],
      }],
      streams: [],
    },
    {
      key: 'grades_11_12',
      label: 'Grades 11–12',
      grades: ['11', '12'],
      creditBearing: true,
      compulsory: [NEPALI, ENGLISH],
      optionalGroups: [],
      streams: [
        { key: 'science', label: 'Science', academicSubjects: ['physics', 'chemistry', 'biology', 'mathematics'] },
        { key: 'management', label: 'Management', academicSubjects: ['accounting', 'optional_economics', 'mathematics'] },
        { key: 'humanities', label: 'Humanities', academicSubjects: ['social_studies', 'optional_economics'] },
      ],
    },
  ],
};

const GENERIC_CURRICULUM: ArchetypeCurriculum = {
  archetype: 'GENERIC',
  version: '1',
  requirementLabels: { compulsory: 'Required', optional: 'Elective', school_added: 'School-added' },
  bands: [],
};

export const ARCHETYPE_CURRICULUM_TABLE: Record<ActiveArchetype, ArchetypeCurriculum> = {
  PABSON: PABSON_CURRICULUM,
  GENERIC: GENERIC_CURRICULUM,
};

/** The archetype's curriculum, or null for an archetype that is not active. */
export function getArchetypeCurriculum(archetype: string | null | undefined): ArchetypeCurriculum | null {
  if (!archetype) return null;
  return ARCHETYPE_CURRICULUM_TABLE[archetype.toUpperCase() as ActiveArchetype] ?? null;
}

/**
 * The band a school grade label falls in, through its canonical grade
 * (`PG` and `NUR` are ECD, `Class 7` is 7), or null when the label maps to
 * no canonical grade or no band holds it.
 */
export function curriculumBandForGrade(
  curriculum: Pick<ArchetypeCurriculum, 'bands'> | null,
  gradeLabel: string,
): CurriculumBand | null {
  if (!curriculum) return null;
  const canonical = resolveDescriptorEntry('GradeLevelDescriptor', gradeLabel)?.codeShort;
  if (!canonical) return null;
  return curriculum.bands.find((band) => band.grades.includes(canonical)) ?? null;
}
