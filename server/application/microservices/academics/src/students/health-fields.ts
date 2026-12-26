import type { Student } from '../common/entities/student.entity';
import type { DataScope } from '../common/services/data-scope.service';
import { requestedRoleContext } from '../common/role-context';
import { readingGuardians } from '../common/record-access';

/**
 * The record fields that leave the default student record, and who gets each back
 * (access policy "Who can see student information"). The tenant admin reads all.
 */
export const RECORD_FIELDS = ['medicalInfo', 'disabilities', 'accommodations', 'specialPrograms', 'notes'] as const;
export type RecordField = (typeof RECORD_FIELDS)[number];

const READERS: Record<RecordField, ReadonlySet<string>> = {
  medicalInfo: new Set(['Principal', 'Nurse']),
  disabilities: new Set(['Principal', 'Nurse', 'Counselor']),
  specialPrograms: new Set(['Principal', 'Nurse', 'Counselor']),
  accommodations: new Set(['Principal', 'VicePrincipal', 'Nurse', 'Counselor', 'Teacher']),
  notes: new Set(['Principal']),
};
/** The student's own family: programmes and staff notes are the school's own record-keeping. */
const FAMILY_FIELDS: readonly RecordField[] = ['medicalInfo', 'disabilities', 'accommodations'];

/** `scope` is the caller's scope at the student's school. */
export function readableRecordFields(student: Student, userId: string, globalRole: string | undefined, scope: DataScope | undefined): ReadonlySet<RecordField> {
  if (globalRole === 'TenantAdmin') return new Set(RECORD_FIELDS);
  const family = !!userId && (student.portalUserId === userId || readingGuardians(student).some((g) => g.userId === userId));
  const acting = requestedRoleContext();
  // A view-only review grant holds leader roles but never reads care records.
  const closed = !scope || scope.readOnlyGrant || acting === 'Parent' || acting === 'Student';
  const roles = closed ? [] : [scope.role, scope.recordReaderRole];
  return new Set(RECORD_FIELDS.filter((field) => (family && FAMILY_FIELDS.includes(field)) || roles.some((r) => !!r && READERS[field].has(r))));
}

/** Removes the named keys; the health change stamp goes with the medical information. */
export function withoutFields<T extends object>(dto: T, hidden: readonly string[]): T {
  const out = { ...dto } as Record<string, unknown>;
  for (const field of hidden) delete out[field];
  if (hidden.includes('medicalInfo')) delete out.healthDetailsUpdated;
  return out as T;
}

/** Whether two health values differ, ignoring key order and empty entries. */
export function healthChanged(stored: unknown, next: unknown): boolean {
  return JSON.stringify(canonical(stored)) !== JSON.stringify(canonical(next));
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.length ? v.map(canonical) : undefined;
  if (v && typeof v === 'object') {
    const entries = Object.keys(v).sort()
      .map((k) => [k, canonical((v as Record<string, unknown>)[k])] as const)
      .filter(([, x]) => x !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  return v === null || v === '' ? undefined : v;
}
