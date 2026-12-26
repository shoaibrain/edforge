/**
 * A record may be written only from the school the caller was checked at
 * (`@CheckedSchool()`, or the school in the body the guard approved). Only a
 * tenant admin may name none.
 */
export function isAtCheckedSchool(
  record: { schoolId?: string } | null | undefined,
  checkedSchoolId: string | undefined,
  context: { role?: string },
): boolean {
  if (!record) return false;
  return checkedSchoolId ? record.schoolId === checkedSchoolId : context.role === 'TenantAdmin';
}
