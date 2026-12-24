import type { AcademicAuditEvent } from '@app/common-utils';

export type Mark = { status?: string; reason?: string; note?: string; excused?: boolean; source?: string };

/** ACAD-10.B01 — the audit event of a section attendance mark recorded or corrected (status, reason, note and excused). */
export function markEvent(schoolId: string, entityKey: string, before: Mark | undefined, after: Mark): AcademicAuditEvent {
  const fields = (m: Mark) => ({ status: m.status ?? null, reason: m.reason ?? null, note: m.note ?? null, ...(m.excused && { excused: true }), ...(m.source && { source: m.source }) });
  return {
    schoolId,
    action: before ? 'SECTION_ATTENDANCE_UPDATED' : 'SECTION_ATTENDANCE_RECORDED',
    target: { type: 'StudentSectionAttendanceEvent', id: entityKey },
    ...(before && { before: fields(before) }),
    after: fields(after),
  };
}
