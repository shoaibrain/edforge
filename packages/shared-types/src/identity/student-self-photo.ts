/**
 * #2200 (Q16) — a student may upload their own profile photo only when the
 * school turned `features.studentSelfPhotoUpload` on and the student is aged
 * 13 to 18 (inclusive, in whole years) on the school's local date. Profile
 * photos only: student documents stay staff-upload-only. Anything missing or
 * malformed answers false.
 */
export const STUDENT_SELF_PHOTO_MIN_AGE = 13;
export const STUDENT_SELF_PHOTO_MAX_AGE = 18;

const DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/** Whole years from `birthDate` to `today`, both `YYYY-MM-DD` (a time part is ignored); undefined when either is unreadable. */
export function ageInYears(birthDate: string | undefined | null, today: string): number | undefined {
  const b = DATE.exec(birthDate ?? '');
  const t = DATE.exec(today);
  if (!b || !t) return undefined;
  const [by, bm, bd] = [Number(b[1]), Number(b[2]), Number(b[3])];
  const [ty, tm, td] = [Number(t[1]), Number(t[2]), Number(t[3])];
  if (bm < 1 || bm > 12 || bd < 1 || bd > 31 || tm < 1 || tm > 12 || td < 1 || td > 31) return undefined;
  const age = ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
  return age >= 0 ? age : undefined;
}

export function studentSelfPhotoUploadAllowed(input: {
  enabled: boolean | undefined | null;
  birthDate: string | undefined | null;
  today: string;
}): boolean {
  if (input.enabled !== true) return false;
  const age = ageInYears(input.birthDate, input.today);
  return age !== undefined && age >= STUDENT_SELF_PHOTO_MIN_AGE && age <= STUDENT_SELF_PHOTO_MAX_AGE;
}
