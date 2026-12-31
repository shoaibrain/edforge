import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { decodeKey, queryEveryPage, academicFlagOn, guardianDocumentsEnabled, DocumentObjectStorage, THUMBNAIL_MAX_BYTES, thumbnailKey } from '@app/common-utils';
import { canReadDocument, type DocumentActorRole, type DocumentRelation } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { userRecordBlocked } from '../common/record-access';
import type { StudentDocumentEntity } from './student-documents.service';

export type StudentPhotoAnswer =
  | { kind: 'bytes'; bytes: Buffer; contentType: 'image/jpeg'; version: string }
  | { kind: 'redirect'; url: string; version: string };

const ACTOR_ROLES = new Set<string>(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff', 'Student', 'Parent']);

/**
 * #1777 — a student's photo is their newest ready `photo` document. Who may
 * see it is the document type catalog's rule for `photo` (admins, the class
 * teacher, the student, the student's guardian), after the same scope check
 * as the documents list.
 *
 * `size=96` streams the scanner's 96px copy (#1844 D3). It writes no audit
 * row: rosters show one per student per page, and the copy is not the
 * document. When there is no copy yet, and for the full photo, the answer is
 * a redirect to a two-minute signed read with one audit row first, exactly as
 * the documents list issues it (no row, no URL; the URL is never stored).
 */
@Injectable()
export class StudentDocumentPhotoService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly storage: DocumentObjectStorage,
    private readonly audit: AcademicAuditService,
  ) {}

  async read(schoolId: string, studentId: string, size: '96' | undefined, context: RequestContext): Promise<StudentPhotoAnswer> {
    if (!(await academicFlagOn('acadStudentDocuments', context.tenantId))) {
      throw new ConflictException({ code: 'STUDENT_DOCUMENTS_DISABLED', message: 'Student documents are not turned on for this tenant', meta: { flag: 'acadStudentDocuments' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
    }
    const role = scope.role;
    if (!role || !ACTOR_ROLES.has(role)) throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot see this photo' });
    if (role === 'Parent' && !(await guardianDocumentsEnabled(context.tenantId))) {
      throw new ConflictException({ code: 'GUARDIAN_DOCUMENTS_DISABLED', message: 'Guardian access to documents is switched off for this tenant', meta: { flag: 'acadGuardianDocuments' } });
    }
    const relation: DocumentRelation = role === 'Parent' ? 'own_child' : role === 'Student' ? 'self' : role === 'Teacher' && scope.type === 'section' ? 'class_teacher' : 'none';
    if (!canReadDocument('photo', [role as DocumentActorRole], relation)) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot see this photo' });
    }

    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    if (role === 'Parent') {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true);
      if (!student || userRecordBlocked(student, context.userId) || student.guardians?.some((g) => g.userId === context.userId && g.contactRestricted)) {
        throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
      }
    }
    const photo = (await queryEveryPage<StudentDocumentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<StudentDocumentEntity>(client, context.tenantId, EntityKeyBuilder.studentDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }))
      .filter((d) => d.isActive !== false && d.documentType === 'photo' && d.status === 'ready' && d.schoolId === schoolId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!photo) throw new NotFoundException({ code: 'PHOTO_NOT_FOUND', message: 'This student has no photo on file' });

    if (size === '96') {
      const key = thumbnailKey(photo.storageKey);
      const bytes = key ? await this.storage.readSmall(context.jwtToken, key, THUMBNAIL_MAX_BYTES) : null;
      if (bytes) return { kind: 'bytes', bytes, contentType: 'image/jpeg', version: photo.documentId };
    }
    await this.audit.commit(client, context, [], [{
      schoolId, action: 'student_document.viewed', target: { type: 'student_document', id: photo.documentId }, after: { studentId, documentType: 'photo' },
    }]);
    const url = await this.storage.downloadUrl(context.jwtToken, photo.storageKey, photo.fileName, true);
    return { kind: 'redirect', url, version: photo.documentId };
  }
}
