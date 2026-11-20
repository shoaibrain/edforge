/**
 * Grade Level Constants — Shared across all EdForge apps
 *
 * Canonical definitions for grade ordering, display labels,
 * EdFi descriptor mapping, and school-type-to-grade-range defaults.
 *
 * IMPORTANT: This is the single source of truth for grade-level constants.
 * Do NOT duplicate these arrays in other files — import from here.
 */

// ============================================================================
// GRADE ORDERING & OPTIONS
// ============================================================================

/**
 * Canonical ordered grade codes from earliest to latest.
 *
 * The catalog supports two parallel early-childhood representations:
 *
 *   (a) IEMIS reporting bands: ECD (Early Childhood Development) + PPC
 *       (Pre-Primary Class). These are what Nepal CEHRD's Flash I/II
 *       export consumes.
 *
 *   (b) PABSON operational classes: PG (Playgroup) + NUR (Nursery) +
 *       LKG (Lower KG) + UKG (Upper KG). These are the day-to-day class
 *       names a Nepal private school like Saraswati actually runs — with
 *       distinct curricula, fees, sections, and report cards.
 *
 * Both representations live in the catalog. A school picks which it uses
 * via Phase 1's `enabledGradeLevels`. The operational codes (PG/NUR/LKG/UKG)
 * map to IEMIS bands at export time via `GRADE_RANGE_TO_DESCRIPTOR`:
 * PG + NUR → ECD, LKG + UKG → PPC.
 *
 * Generic tenants ignore the Nepal-specific codes and use PK / K / 1-12.
 */
import { resolveDescriptorEntry } from '../../ed-fi/descriptors/resolve-descriptor';

export const ORDERED_GRADES = [
  'ECD', 'PPC', 'PG', 'NUR', 'LKG', 'UKG', 'PK', 'K', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12',
] as const;

export type GradeCode = (typeof ORDERED_GRADES)[number];

/**
 * Grade codes accepted for the PABSON archetype (Nepal private schools).
 *
 * Includes both the IEMIS reporting bands (ECD, PPC) and the operational
 * class codes a school like Saraswati actually runs (PG, NUR, LKG, UKG).
 * A specific school's `enabledGradeLevels` is a subset of this; the school
 * decides whether to track the fine-grained operational classes, the
 * reporting bands, or both.
 *
 * No PK/K for PABSON — those are US-archetype conventions.
 */
export const PABSON_GRADE_LEVELS = [
  'ECD', 'PPC', 'PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12',
] as const;

/** Grade display options for dropdowns and tables (ECD/PPC/PG/NUR/LKG/UKG/PK–12) */
export const GRADE_LEVEL_OPTIONS = [
  { value: 'ECD', label: 'ECD (Early Childhood Development)' },
  { value: 'PPC', label: 'PPC (Pre-Primary Class)' },
  { value: 'PG', label: 'Playgroup' },
  { value: 'NUR', label: 'Nursery' },
  { value: 'LKG', label: 'Lower KG (LKG)' },
  { value: 'UKG', label: 'Upper KG (UKG)' },
  { value: 'PK', label: 'Pre-K' },
  { value: 'K', label: 'Kindergarten' },
  { value: '1', label: 'Grade 1' },
  { value: '2', label: 'Grade 2' },
  { value: '3', label: 'Grade 3' },
  { value: '4', label: 'Grade 4' },
  { value: '5', label: 'Grade 5' },
  { value: '6', label: 'Grade 6' },
  { value: '7', label: 'Grade 7' },
  { value: '8', label: 'Grade 8' },
  { value: '9', label: 'Grade 9' },
  { value: '10', label: 'Grade 10' },
  { value: '11', label: 'Grade 11' },
  { value: '12', label: 'Grade 12' },
] as const;

/** Get display label for a grade code. Returns the code itself if not found. */
export function getGradeLevelLabel(value: string): string {
  const option = GRADE_LEVEL_OPTIONS.find((o) => o.value === value);
  return option?.label ?? value;
}

/** Get the numeric index of a grade code in ORDERED_GRADES. Returns -1 if not found. */
export function getGradeIndex(grade: string): number {
  return (ORDERED_GRADES as readonly string[]).indexOf(grade);
}

/** Returns true if startGrade comes before or is equal to endGrade in the ordering. */
export function isValidGradeRange(start: string, end: string): boolean {
  const startIdx = getGradeIndex(start);
  const endIdx = getGradeIndex(end);
  return startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx;
}

// ============================================================================
// GRADE RANGE → ED-FI DESCRIPTOR MAPPING
// ============================================================================

/**
 * Maps simple grade codes (ECD, PPC, PK, K, 1–12) to Ed-Fi GradeLevelDescriptor values.
 *
 * ECD + PPC use PABSON-specific Ed-Fi descriptors carried in
 * `schoolGradeLevelDescriptorSchema` and the `GRADE_LEVEL_DESCRIPTOR_CATALOG`.
 * Earlier revisions mapped ECD → 'EarlyEducation' (which is not a valid Ed-Fi
 * code) and PPC → 'Prekindergarten' (which collapses PPC into PK and produces
 * duplicate chips when both bands are in range).
 */
export const GRADE_RANGE_TO_DESCRIPTOR: Record<string, string> = {
  ECD: 'EarlyChildhoodDevelopment',
  PPC: 'PrePrimaryClass',
  // PABSON operational classes collapse to IEMIS bands at export time:
  //   PG + NUR  → ECD  (early childhood)
  //   LKG + UKG → PPC  (pre-primary)
  // The collapse is intentional and matches Nepal CEHRD's Flash I/II
  // reporting structure. Multiple local codes mapping to the same Ed-Fi
  // descriptor is by design; computeGradeLevels dedups.
  PG: 'EarlyChildhoodDevelopment',
  NUR: 'EarlyChildhoodDevelopment',
  LKG: 'PrePrimaryClass',
  UKG: 'PrePrimaryClass',
  PK: 'Prekindergarten',
  K: 'Kindergarten',
  '1': 'FirstGrade',
  '2': 'SecondGrade',
  '3': 'ThirdGrade',
  '4': 'FourthGrade',
  '5': 'FifthGrade',
  '6': 'SixthGrade',
  '7': 'SeventhGrade',
  '8': 'EighthGrade',
  '9': 'NinthGrade',
  '10': 'TenthGrade',
  '11': 'EleventhGrade',
  '12': 'TwelfthGrade',
};

/**
 * Compute Ed-Fi grade level descriptor array from a grade range.
 * Returns empty array if inputs are invalid.
 *
 * Dedups while preserving first-occurrence order: a range like
 * { start: 'PG', end: '1' } expands to [PG, NUR, LKG, UKG, PK, K, 1]
 * which collapses to [ECD, ECD, PPC, PPC, Prekindergarten, Kindergarten,
 * FirstGrade]; dedup returns [ECD, PPC, Prekindergarten, Kindergarten,
 * FirstGrade]. The "no duplicate descriptors" invariant is asserted by
 * the spec test.
 */
export function computeGradeLevels(start: string, end: string): string[] {
  if (!start || !end) return [];
  const startIdx = getGradeIndex(start);
  const endIdx = getGradeIndex(end);
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const code of ORDERED_GRADES.slice(startIdx, endIdx + 1)) {
    const descriptor = GRADE_RANGE_TO_DESCRIPTOR[code];
    if (descriptor && !seen.has(descriptor)) {
      seen.add(descriptor);
      result.push(descriptor);
    }
  }
  return result;
}

// ============================================================================
// SCHOOL TYPE → GRADE RANGE DEFAULTS
// ============================================================================

/** Default grade range for each school type */
export const SCHOOL_TYPE_GRADE_DEFAULTS: Record<string, { start: string; end: string }> = {
  elementary: { start: 'PK', end: '5' },
  middle: { start: '6', end: '8' },
  high: { start: '9', end: '12' },
  k12: { start: 'PK', end: '12' },
  charter: { start: 'PK', end: '12' },
  private: { start: 'PK', end: '12' },
  vocational: { start: '9', end: '12' },
  special_education: { start: 'PK', end: '12' },
};

/**
 * Get the default grade range for a given school type.
 * Falls back to PK–12 for unknown types.
 */
export function getDefaultGradeRange(schoolType: string): { start: string; end: string } {
  return SCHOOL_TYPE_GRADE_DEFAULTS[schoolType] ?? { start: 'PK', end: '12' };
}

// ============================================================================
// SCHOOL TYPE → ED-FI SUGGESTIONS
// ============================================================================

/** Map internal school type to suggested Ed-Fi school category */
export const TYPE_TO_SUGGESTED_CATEGORY: Record<string, string> = {
  elementary: 'Elementary',
  middle: 'MiddleSchool',
  high: 'HighSchool',
  k12: 'AllLevels',
  charter: 'AllLevels',
  private: 'AllLevels',
  vocational: 'SecondarySchool',
  special_education: 'Ungraded',
};

/** Map internal school type to suggested Ed-Fi school type descriptor */
export const TYPE_TO_SUGGESTED_DESCRIPTOR: Record<string, string> = {
  elementary: 'Regular',
  middle: 'Regular',
  high: 'Regular',
  k12: 'Regular',
  charter: 'Regular',
  private: 'Regular',
  vocational: 'CareerAndTechnical',
  special_education: 'SpecialEducation',
};

/** Get the suggested Ed-Fi school category for a school type */
export function getSuggestedCategory(schoolType: string): string | undefined {
  return TYPE_TO_SUGGESTED_CATEGORY[schoolType];
}

/** Get the suggested Ed-Fi school type descriptor for a school type */
export function getSuggestedDescriptor(schoolType: string): string | undefined {
  return TYPE_TO_SUGGESTED_DESCRIPTOR[schoolType];
}

// ============================================================================
// SCHOOL TYPE OPTIONS & LABELS
// ============================================================================

export const SCHOOL_TYPE_OPTIONS = [
  { value: 'elementary', label: 'Elementary School' },
  { value: 'middle', label: 'Middle School' },
  { value: 'high', label: 'High School' },
  { value: 'k12', label: 'K-12 School' },
  { value: 'charter', label: 'Charter School' },
  { value: 'private', label: 'Private School' },
  { value: 'vocational', label: 'Vocational School' },
  { value: 'special_education', label: 'Special Education' },
] as const;

export const SCHOOL_TYPE_LABELS: Record<string, string> = {
  elementary: 'Elementary',
  middle: 'Middle School',
  high: 'High School',
  k12: 'K-12',
  charter: 'Charter',
  private: 'Private',
  vocational: 'Vocational',
  special_education: 'Special Ed',
  other: 'Other',
};

// ============================================================================
// CROSS-VALIDATION: SCHOOL TYPE VS GRADE RANGE
// ============================================================================

/**
 * Acceptable grade range boundaries per school type.
 * `null` means no constraint on that end.
 *
 * Uses grade CODES (not array indexes) so the boundaries survive any
 * reordering of `ORDERED_GRADES`. Original commit used hardcoded indexes
 * that broke when PG/NUR/LKG/UKG were inserted between PPC and PK; the
 * code-based form locks the intent regardless of where the catalog grows
 * next.
 *
 * Behavior preserved exactly from the prior numeric form:
 *   elementary maxEnd: index 9 in old order → code '6'
 *   middle minStart: index 5 → '2'; middle maxEnd: index 10 → '7'
 *   high / vocational minStart: index 8 → '5'
 */
const SCHOOL_TYPE_GRADE_BOUNDARIES: Record<string, { minStartCode?: string; maxEndCode?: string } | null> = {
  elementary: { maxEndCode: '6' },                       // end ≤ Grade 6
  middle: { minStartCode: '2', maxEndCode: '7' },        // start ≥ Grade 2, end ≤ Grade 7
  high: { minStartCode: '5' },                           // start ≥ Grade 5
  k12: null,                                             // any range
  charter: null,                                         // any range
  private: null,                                         // any range
  vocational: { minStartCode: '5' },                     // start ≥ Grade 5
  special_education: null,                               // any range
};

/**
 * Validate that a school type and grade range combination is reasonable.
 * Returns null if valid, or an error message string if invalid.
 */
export function validateSchoolTypeGradeRange(
  schoolType: string,
  gradeRange: { start: string; end: string },
): string | null {
  const startIdx = getGradeIndex(gradeRange.start);
  const endIdx = getGradeIndex(gradeRange.end);

  if (startIdx === -1 || endIdx === -1) {
    return 'Invalid grade values';
  }

  if (startIdx > endIdx) {
    return 'Start grade must be before or equal to end grade';
  }

  const boundaries = SCHOOL_TYPE_GRADE_BOUNDARIES[schoolType];
  if (boundaries === null || boundaries === undefined) {
    return null; // no constraints for this type
  }

  if (boundaries.minStartCode !== undefined) {
    const minIdx = getGradeIndex(boundaries.minStartCode);
    if (minIdx !== -1 && startIdx < minIdx) {
      const label = getGradeLevelLabel(boundaries.minStartCode);
      return `${SCHOOL_TYPE_LABELS[schoolType] || schoolType} school grade range should start at or above ${label}`;
    }
  }

  if (boundaries.maxEndCode !== undefined) {
    const maxIdx = getGradeIndex(boundaries.maxEndCode);
    if (maxIdx !== -1 && endIdx > maxIdx) {
      const label = getGradeLevelLabel(boundaries.maxEndCode);
      return `${SCHOOL_TYPE_LABELS[schoolType] || schoolType} school grade range should end at or below ${label}`;
    }
  }

  return null;
}

/** Reporting bands that several school grade labels collapse into. */
const REPORTING_BANDS = ['ECD', 'PPC'] as const;

export interface ReportingBandOverlap {
  band: (typeof REPORTING_BANDS)[number];
  /** The enabled codes that report as the band: the band itself and the labels mapped to it. */
  labels: string[];
}

/**
 * ACAD-2.B09 (#1256.3): reporting bands a school enables beside the labels
 * that report as them (ECD with PG or NUR, PPC with LKG or UKG), which would
 * count the same pupils twice in reports. Labels enabled without their band,
 * or the band alone, are fine: the school's labels are its own.
 */
export function reportingBandOverlaps(gradeLevels: readonly string[]): ReportingBandOverlap[] {
  return REPORTING_BANDS.flatMap((band) => {
    const labels = gradeLevels.filter((g) => resolveDescriptorEntry('GradeLevelDescriptor', g)?.codeShort === band);
    const enablesBand = labels.some((g) => g.trim().toUpperCase() === band);
    return enablesBand && labels.length > 1 ? [{ band, labels }] : [];
  });
}
