import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, flag, queryEveryPage } from '@app/common-utils';
import type {
  AddStudentDocumentDto,
  AddStudentDocumentResponseDto,
  StudentDocumentListDto,
  StudentDocumentResponseDto,
  StudentDocumentType,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicFileStorageService, UPLOAD_URL_SECONDS } from '../common/services/academic-file-storage.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';

export interface StudentDocumentEntity extends BaseEntity {
  entityType: 'STUDENT_DOCUMENT';
  documentId: string;
  studentId: string;
  schoolId: string;
  documentType: StudentDocumentType;
  fileName: string;
  fileType: string;
  fileSize: number;
  issuerDocumentIdentificationCode?: string;
  documentTitle?: string;
  status: 'pending' | 'ready';
  storageKey: string;
  isActive: boolean;
}

function dto(e: StudentDocumentEntity): StudentDocumentResponseDto {
  return {
    documentId: e.documentId,
    studentId: e.studentId,
    schoolId: e.schoolId,
    documentType: e.documentType,
    fileName: e.fileName,
    fileType: e.fileType,
    fileSize: e.fileSize,
    ...(e.issuerDocumentIdentificationCode && { issuerDocumentIdentificationCode: e.issuerDocumentIdentificationCode }),
    ...(e.documentTitle && { documentTitle: e.documentTitle }),
    status: e.status,
    uploadedAt: e.createdAt,
    uploadedBy: e.createdBy,
  };
}

/**
 * ACAD-8.B09 (#1260.5) — a student's documents (photo, birth certificate,
 * transfer certificate, other) in the private PDF-assets bucket under
 * `tenants/<tenant>/academics/students/<school>/<student>/`. A document is
 * added `pending` with a presigned PUT, made `ready` once the stored object
 * matches what was announced, and listed with a ten-minute signed download.
 * Reads and writes check the student is in the caller's scope at the school;
 * writes stay off until `acadStudentDocuments` is on. Removing a document
 * hides it (the bucket keeps the object; the role has no delete).
 */
@Injectable()
export class StudentDocumentsService {
  private readonly logger = new Logger(StudentDocumentsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly storage: AcademicFileStorageService,
  ) {}

  async list(schoolId: string, studentId: string, context: RequestContext): Promise<StudentDocumentListDto> {
    await this.inScope(schoolId, studentId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const rows = (await queryEveryPage<StudentDocumentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<StudentDocumentEntity>(client, context.tenantId, EntityKeyBuilder.studentDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })).filter((d) => d.isActive !== false && d.status === 'ready' && d.schoolId === schoolId);
    const items = await Promise.all(rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(async (d) => ({
      ...dto(d),
      downloadUrl: await this.storage.downloadUrl(context.jwtToken, d.storageKey, d.fileName),
    })));
    return { items };
  }

  async add(schoolId: string, studentId: string, body: AddStudentDocumentDto, context: RequestContext): Promise<AddStudentDocumentResponseDto> {
    const client = await this.writable(schoolId, studentId, context);
    const documentId = randomUUID();
    const now = new Date().toISOString();
    const entity: StudentDocumentEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.studentDocument(studentId, documentId),
      entityType: 'STUDENT_DOCUMENT',
      documentId, studentId, schoolId,
      documentType: body.documentType,
      fileName: body.fileName,
      fileType: body.fileType,
      fileSize: body.fileSize,
      ...(body.issuerDocumentIdentificationCode && { issuerDocumentIdentificationCode: body.issuerDocumentIdentificationCode }),
      ...(body.documentTitle && { documentTitle: body.documentTitle }),
      status: 'pending',
      storageKey: AcademicFileStorageService.key(context.tenantId, 'students', schoolId, studentId, documentId),
      isActive: true,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    const uploadUrl = await this.storage.uploadUrl(context.jwtToken, entity.storageKey, entity.fileType, entity.fileSize);
    await this.dynamoDb.putItem(client, entity, 'attribute_not_exists(entityKey)');
    this.logger.log(`student document added: studentId=${studentId} schoolId=${schoolId} type=${body.documentType}`);
    return { document: dto(entity), uploadUrl, uploadExpiresIn: UPLOAD_URL_SECONDS };
  }

  async complete(schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<StudentDocumentResponseDto> {
    const client = await this.writable(schoolId, studentId, context);
    const doc = await this.load(client, schoolId, studentId, documentId, context);
    if (doc.status === 'ready') return dto(doc);
    const stored = await this.storage.head(context.jwtToken, doc.storageKey);
    if (!stored) throw new ConflictException({ code: 'DOCUMENT_NOT_UPLOADED', message: 'The file has not been uploaded yet', meta: { documentId } });
    if (stored.contentType !== doc.fileType || stored.contentLength !== doc.fileSize) {
      throw new ConflictException({ code: 'DOCUMENT_UPLOAD_MISMATCH', message: 'The uploaded file is not the one announced', meta: { documentId } });
    }
    return dto(await this.set(client, doc, { status: 'ready' }, context));
  }

  async remove(schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<void> {
    const client = await this.writable(schoolId, studentId, context);
    const doc = await this.load(client, schoolId, studentId, documentId, context);
    await this.set(client, doc, { isActive: false }, context);
  }

  private async inScope(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
    }
  }

  private async writable(schoolId: string, studentId: string, context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!['on', 'enforce'].includes((await flag('academics', 'acadStudentDocuments')) ?? 'off')) {
      throw new ConflictException({ code: 'STUDENT_DOCUMENTS_DISABLED', message: 'Student documents are not turned on for this tenant', meta: { flag: 'acadStudentDocuments' } });
    }
    await this.inScope(schoolId, studentId, context);
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<StudentDocumentEntity> {
    const doc = await this.dynamoDb.getItem<StudentDocumentEntity>(client, context.tenantId, EntityKeyBuilder.studentDocument(studentId, documentId), true);
    if (!doc || doc.isActive === false || doc.schoolId !== schoolId) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'No such document for this student at the school', meta: { documentId } });
    }
    return doc;
  }

  private async set(client: DynamoDBDocumentClient, doc: StudentDocumentEntity, fields: Partial<Pick<StudentDocumentEntity, 'status' | 'isActive'>>, context: RequestContext): Promise<StudentDocumentEntity> {
    const names: Record<string, string> = { '#version': 'version' };
    const values: Record<string, unknown> = { ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':v': doc.version };
    const sets = Object.entries(fields).map(([k, v]) => {
      names[`#${k}`] = k;
      values[`:${k}`] = v;
      return `#${k} = :${k}`;
    });
    try {
      return await this.dynamoDb.updateItem<StudentDocumentEntity>(client, context.tenantId, doc.entityKey,
        `SET ${[...sets, 'updatedAt = :now', 'updatedBy = :by', '#version = #version + :one'].join(', ')}`, values, '#version = :v', names);
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'DOCUMENT_CHANGED', message: 'The document changed meanwhile; read it again and retry', meta: { documentId: doc.documentId } });
      }
      throw error;
    }
  }
}
