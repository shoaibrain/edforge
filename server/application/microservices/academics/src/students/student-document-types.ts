/**
 * #1846 — which kinds of document each student has on file, for the
 * missing-papers view (`GET /academics/students?include=documents`).
 *
 * One read of `STUDENT_DOCUMENT#<studentId>#` per student on the page, kept
 * to the school and to live documents that the scan has not refused. Only the kinds
 * the caller's role may read are reported, so the list never reveals that a
 * student has, say, a counselor note.
 */
import { canReadDocument, studentDocumentCatalogId, type DocumentActorRole, type StudentDocumentType } from '@aibrains/shared-types';

export interface DocumentPresenceRow {
  studentId?: string;
  schoolId?: string;
  documentType?: StudentDocumentType;
  status?: string;
  isActive?: boolean;
}

const ON_FILE = new Set(['scanning', 'ready']);

/** Kinds on file per student of `studentIds`, sorted, readable by `role`; an unknown role sees none. */
export function documentTypesByStudent(
  rows: readonly DocumentPresenceRow[],
  schoolId: string,
  studentIds: ReadonlySet<string>,
  role: string | undefined,
): Map<string, StudentDocumentType[]> {
  const out = new Map<string, Set<StudentDocumentType>>();
  for (const id of studentIds) out.set(id, new Set());
  for (const r of rows) {
    if (!r.studentId || !r.documentType || r.schoolId !== schoolId || r.isActive === false || !ON_FILE.has(r.status ?? '')) continue;
    const kinds = out.get(r.studentId);
    if (!kinds) continue;
    if (!role || !canReadDocument(studentDocumentCatalogId(r.documentType), [role as DocumentActorRole])) continue;
    kinds.add(r.documentType);
  }
  return new Map([...out].map(([id, kinds]) => [id, [...kinds].sort()]));
}
