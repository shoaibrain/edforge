import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import {
  studentSelfPhotoUploadAllowed,
  type AddStudentDocumentDto,
  type AddStudentDocumentResponseDto,
  type StudentDocumentResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { StudentDocumentsService } from './student-documents.service';

/** The tenant's local calendar date (`YYYY-MM-DD`); undefined for a zone that does not exist. */
export function schoolToday(now: Date, timezone: string): string | undefined {
  try {
    return now.toLocaleDateString('en-CA', { timeZone: timezone });
  } catch {
    return undefined;
  }
}

/**
 * #1777 / #2200 Q16 — a student uploads their own profile photo, and only
 * that: documents stay staff-upload-only. Every call proves, fresh, that the
 * caller is the student themself at the school, the document feature is on,
 * the school turned `studentSelfPhotoUpload` on, and the student is 13 to 18
 * on the school's local date. Anything unreadable (setting, birth date,
 * school configuration) refuses.
 */
@Injectable()
export class StudentSelfPhotoService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly documents: StudentDocumentsService,
  ) {}

  async add(schoolId: string, studentId: string, body: AddStudentDocumentDto, context: RequestContext): Promise<AddStudentDocumentResponseDto> {
    await this.assertAllowed(schoolId, studentId, context);
    return this.documents.addOwnPhoto(schoolId, studentId, body, context);
  }

  async complete(schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<StudentDocumentResponseDto> {
    await this.assertAllowed(schoolId, studentId, context);
    return this.documents.completeOwnPhoto(schoolId, studentId, documentId, context);
  }

  private async assertAllowed(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadStudentDocuments', context.tenantId))) {
      throw new ConflictException({ code: 'STUDENT_DOCUMENTS_DISABLED', message: 'Student documents are not turned on for this tenant', meta: { flag: 'acadStudentDocuments' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.role !== 'Student' || !(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_SELF_PHOTO_NOT_ALLOWED', message: 'Only the student can upload their own photo' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true);
    if (!student) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at the school' });
    }
    const [config, timezone] = await Promise.all([
      this.identityClient.getSchoolConfiguration(schoolId, context).catch(() => null),
      this.identityClient.getTenantTimezone(context).catch(() => null),
    ]);
    const today = timezone ? schoolToday(new Date(), timezone) : undefined;
    const allowed = today !== undefined && studentSelfPhotoUploadAllowed({
      enabled: config?.features?.studentSelfPhotoUpload,
      birthDate: student.dateOfBirth,
      today,
    });
    if (!allowed) {
      throw new ForbiddenException({ code: 'STUDENT_SELF_PHOTO_NOT_ALLOWED', message: 'Photo upload by students is not available for this student' });
    }
  }
}
