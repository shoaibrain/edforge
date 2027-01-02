import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage, academicFlagOn, guardianDocumentsEnabled, DocumentObjectStorage, UPLOAD_URL_SECONDS, documentKey, sniffContentType, statusFromScan } from '@app/common-utils';
import {
  canReadDocument, canUploadDocument, studentDocumentCatalogId,
  type DocumentActorRole, type DocumentRelation,
} from '@aibrains/shared-types';
import type {
  AddStudentDocumentDto,
  AddStudentDocumentResponseDto,
  StudentDocumentLegalHoldDto,
  StudentDocumentListDto,
  StudentDocumentResponseDto,
  StudentDocumentType,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { DataScope } from '../common/services/data-scope.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { userRecordBlocked } from '../common/record-access';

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
  status: 'pending' | 'scanning' | 'ready' | 'quarantined';
  storageKey: string;
  sha256?: string;
  isActive: boolean;
  /** #1850 — when it was removed; the retention sweep deletes it after the recycle window. */
  removedAt?: string;
  /** #1850 — the retention sweep never deletes a held document, and it cannot be removed. */
  legalHold?: boolean;
  legalHoldAt?: string;
  legalHoldBy?: string;
  /** #1845 — the document this one replaced; the replaced one carries `replacedBy`. */
  replacesDocumentId?: string;
  replacedBy?: string;
  /** #1845 — the one replacement under way for this document, and when it started. */
  pendingReplacementId?: string;
  pendingReplacementAt?: string;
}

/** #1845 — a replacement not finished in this time no longer blocks another; the retention sweep clears its pending row after the same 24 hours. */
export const REPLACEMENT_CLAIM_MS = 24 * 60 * 60 * 1000;

/**
 * #1845 — a replacement that finishes without the swap is set aside, not made
 * live, when the old document was replaced by another one, or is still live
 * but no longer claimed by it (claim taken over, or released by another
 * replacement). Only an old document removed without a replacement, or one
 * on legal hold under this replacement's own claim, lets it go live alone.
 */
export function supersededBy(old: Pick<StudentDocumentEntity, 'isActive' | 'replacedBy' | 'pendingReplacementId'>, replacementId: string): boolean {
  if (old.replacedBy && old.replacedBy !== replacementId) return true;
  return old.isActive !== false && old.pendingReplacementId !== replacementId;
}

/** True while another replacement of this document is under way. */
export function replacementPending(doc: Pick<StudentDocumentEntity, 'pendingReplacementId' | 'pendingReplacementAt'>, now = Date.now()): boolean {
  return !!doc.pendingReplacementId && !!doc.pendingReplacementAt && now - Date.parse(doc.pendingReplacementAt) < REPLACEMENT_CLAIM_MS;
}

/** #1850 — only the school's head or the tenant admin places or releases a legal hold. */
const LEGAL_HOLD_ROLES = new Set<string>(['TenantAdmin', 'Principal']);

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
    ...(e.legalHold === true && { legalHold: true as const }),
    ...(e.replacesDocumentId && { replacesDocumentId: e.replacesDocumentId }),
  };
}

/**
 * ACAD-8.B09 (#1260.5), moved onto the documents bucket by #1843 (epic #1840).
 * A student's papers live in the private documents bucket under
 * `tenants/<tenant>/documents/<school>/student/<student>/<document>/`. A
 * document is added `pending` with a presigned PUT; `complete` checks the
 * stored object against what was announced and its real type from the first
 * bytes, but only once the virus scan tagged it clean (until then it is
 * `scanning`; a refused scan is `quarantined` and never opened). The list
 * issues two-minute signed reads, one audit row each, and only for the types
 * the caller's role and relation may read (the document type catalog).
 * Reads and writes check the student is in the caller's scope at the school;
 * writes stay off until `acadStudentDocuments` is on, and a guardian's reads
 * can be switched off with `acadGuardianDocuments=off` (#1848: a kill switch,
 * on unless set). Removing a document hides it (the bucket keeps the object;
 * the role has no delete); the retention sweep (#1850) deletes it after the
 * recycle window.
 */
@Injectable()
export class StudentDocumentsService {
  private readonly logger = new Logger(StudentDocumentsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly storage: DocumentObjectStorage,
    private readonly audit: AcademicAuditService,
  ) {}

  async list(schoolId: string, studentId: string, context: RequestContext): Promise<StudentDocumentListDto> {
    const scope = await this.inScope(schoolId, studentId, context);
    const actor = actorOf(scope);
    if (actor?.role === 'Parent' && !(await guardianDocumentsEnabled(context.tenantId))) {
      throw new ConflictException({ code: 'GUARDIAN_DOCUMENTS_DISABLED', message: 'Guardian access to documents is switched off for this tenant', meta: { flag: 'acadGuardianDocuments' } });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    if (actor?.role === 'Parent') {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId), true);
      if (!student || userRecordBlocked(student, context.userId) || student.guardians?.some((g) => g.userId === context.userId && g.contactRestricted)) {
        throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
      }
    }
    const rows = (await queryEveryPage<StudentDocumentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<StudentDocumentEntity>(client, context.tenantId, EntityKeyBuilder.studentDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }))
      .filter((d) => d.isActive !== false && d.status !== 'pending' && d.schoolId === schoolId)
      // A view-only review grant holds leader roles but never reads care records.
      .filter((d) => !(scope.readOnlyGrant && CARE_DOCUMENT_TYPES.has(d.documentType)))
      .filter((d) => actor !== undefined && canReadDocument(studentDocumentCatalogId(d.documentType), [actor.role], actor.relation))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const settled: StudentDocumentEntity[] = [];
    for (const d of rows) settled.push(d.status === 'scanning' ? await this.settle(client, d, context).catch(() => d) : d);
    const ready = settled.filter((d) => d.status === 'ready');
    // One audit row per signed read, written before any URL is issued: no row, no URL.
    for (let i = 0; i < ready.length; i += 20) {
      await this.audit.commit(client, context, [], ready.slice(i, i + 20).map((d) => ({
        schoolId, action: 'student_document.viewed', target: { type: 'student_document', id: d.documentId }, after: { studentId, documentType: d.documentType },
      })));
    }
    const items = await Promise.all(settled.map(async (d) => ({
      ...dto(d),
      ...(d.status === 'ready' && { downloadUrl: await this.storage.downloadUrl(context.jwtToken, d.storageKey, d.fileName) }),
    })));
    return { items };
  }

  async add(schoolId: string, studentId: string, body: AddStudentDocumentDto, context: RequestContext): Promise<AddStudentDocumentResponseDto> {
    const { client, actor } = await this.writable(schoolId, studentId, context);
    if (!canUploadDocument(studentDocumentCatalogId(body.documentType), [actor.role])) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot add this kind of document', meta: { documentType: body.documentType } });
    }
    return this.store(client, schoolId, studentId, body, context);
  }

  /**
   * #1777 — a student adding their own profile photo. The caller (the self
   * photo service) has already proved the caller is that student and the
   * school setting and age allow it; this still refuses any other type.
   */
  async addOwnPhoto(schoolId: string, studentId: string, body: AddStudentDocumentDto, context: RequestContext): Promise<AddStudentDocumentResponseDto> {
    if (body.documentType !== 'photo') {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Students may upload only their own profile photo', meta: { documentType: body.documentType } });
    }
    return this.store(await this.dynamoDb.getClient(context.tenantId, context.jwtToken), schoolId, studentId, body, context);
  }

  /** Settles a self-uploaded photo; refuses any document that is not a photo. */
  async completeOwnPhoto(schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<StudentDocumentResponseDto> {
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const doc = await this.load(client, schoolId, studentId, documentId, context);
    if (doc.documentType !== 'photo') {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Students may complete only their own profile photo', meta: { documentType: doc.documentType } });
    }
    if (doc.status === 'ready') return dto(doc);
    return dto(await this.settle(client, doc, context));
  }

  private async store(client: DynamoDBDocumentClient, schoolId: string, studentId: string, body: AddStudentDocumentDto, context: RequestContext): Promise<AddStudentDocumentResponseDto> {
    const entity = this.newDocument(schoolId, studentId, body, context);
    const uploadUrl = await this.storage.uploadUrl(context.jwtToken, entity.storageKey, entity.fileType, entity.fileSize);
    await this.dynamoDb.putItem(client, entity, 'attribute_not_exists(entityKey)');
    await this.audit.commit(client, context, [], [{ schoolId, action: 'student_document.added', target: { type: 'student_document', id: entity.documentId }, after: { studentId, documentType: body.documentType } }]);
    this.logger.log(`student document added: studentId=${studentId} schoolId=${schoolId} type=${body.documentType}`);
    return { document: dto(entity), uploadUrl, uploadExpiresIn: UPLOAD_URL_SECONDS };
  }

  /**
   * #1845 — a new file for the same kind of document. The new document is
   * added `pending`, pointing at the old one, while the old one stays live; the
   * old one is removed only when the new file passes its checks (`settle`), so
   * an upload that never finishes leaves the student's document as it was and
   * the sweep clears the abandoned pending row. A held document is not
   * replaced. The upload link is signed only once the row exists.
   */
  async replace(schoolId: string, studentId: string, documentId: string, body: AddStudentDocumentDto, context: RequestContext): Promise<AddStudentDocumentResponseDto> {
    const { client, actor } = await this.writable(schoolId, studentId, context);
    const old = await this.load(client, schoolId, studentId, documentId, context);
    if (body.documentType !== old.documentType) {
      throw new BadRequestException({ code: 'DOCUMENT_TYPE_MISMATCH', message: 'A replacement is the same kind of document', meta: { documentType: old.documentType } });
    }
    if (!canUploadDocument(studentDocumentCatalogId(old.documentType), [actor.role])) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot replace this kind of document', meta: { documentType: old.documentType } });
    }
    if (old.legalHold === true) {
      throw new ConflictException({ code: 'DOCUMENT_ON_LEGAL_HOLD', message: 'This document is on legal hold and cannot be replaced', meta: { documentId } });
    }
    if (replacementPending(old)) {
      throw new ConflictException({ code: 'REPLACEMENT_PENDING', message: 'A replacement of this document is already under way; finish or remove it first', meta: { documentId, replacementId: old.pendingReplacementId } });
    }
    const entity = { ...this.newDocument(schoolId, studentId, body, context), replacesDocumentId: documentId };
    const table = this.dynamoDb.getTableName();
    const now = Date.now();
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: table, Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: old.entityKey },
            UpdateExpression: 'SET pendingReplacementId = :new, pendingReplacementAt = :at, #version = #version + :one',
            ConditionExpression: '#version = :v AND isActive = :on AND (attribute_not_exists(legalHold) OR legalHold <> :on) AND (attribute_not_exists(pendingReplacementId) OR pendingReplacementAt < :stale)',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: {
              ':on': true, ':v': old.version, ':new': entity.documentId, ':one': 1,
              ':at': new Date(now).toISOString(), ':stale': new Date(now - REPLACEMENT_CLAIM_MS).toISOString(),
            },
          },
        },
      ], [{
        schoolId, action: 'student_document.replacement_added', target: { type: 'student_document', id: documentId },
        after: { studentId, documentType: old.documentType, replacementId: entity.documentId },
      }]);
    } catch (error) {
      const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (e.name === 'TransactionCanceledException') {
        if (e.CancellationReasons?.[1]?.Code === 'ConditionalCheckFailed') {
          const current = await this.dynamoDb.getItem<StudentDocumentEntity>(client, context.tenantId, old.entityKey, true);
          if (current && replacementPending(current)) {
            throw new ConflictException({ code: 'REPLACEMENT_PENDING', message: 'A replacement of this document is already under way; finish or remove it first', meta: { documentId, replacementId: current.pendingReplacementId } });
          }
        }
        throw new ConflictException({ code: 'DOCUMENT_CHANGED', message: 'The document changed meanwhile; read it again and retry', meta: { documentId } });
      }
      throw error;
    }
    const uploadUrl = await this.storage.uploadUrl(context.jwtToken, entity.storageKey, entity.fileType, entity.fileSize);
    this.logger.log(`student document replacement added: studentId=${studentId} schoolId=${schoolId} type=${body.documentType}`);
    return { document: dto(entity), uploadUrl, uploadExpiresIn: UPLOAD_URL_SECONDS };
  }

  /**
   * #1845 — brings back a removed document while the retention sweep has not
   * deleted it yet. A document whose replacement is live is refused, so a
   * student never holds two live copies of one paper.
   */
  async restore(schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<StudentDocumentResponseDto> {
    const { client, actor } = await this.writable(schoolId, studentId, context);
    const doc = await this.load(client, schoolId, studentId, documentId, context, true);
    if (!canUploadDocument(studentDocumentCatalogId(doc.documentType), [actor.role])) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot restore this kind of document', meta: { documentType: doc.documentType } });
    }
    if (doc.isActive !== false) return dto(doc);
    if (doc.replacedBy) {
      const replacement = await this.dynamoDb.getItem<StudentDocumentEntity>(client, context.tenantId, EntityKeyBuilder.studentDocument(studentId, doc.replacedBy), true);
      if (replacement && replacement.isActive !== false) {
        throw new ConflictException({ code: 'DOCUMENT_REPLACED', message: 'This document was replaced; remove the replacement before restoring it', meta: { documentId, replacedBy: doc.replacedBy } });
      }
    }
    const restored = await this.set(client, doc, { isActive: true }, context, ['removedAt', 'replacedBy']);
    await this.audit.commit(client, context, [], [{ schoolId, action: 'student_document.restored', target: { type: 'student_document', id: documentId }, after: { studentId, documentType: doc.documentType } }]);
    return dto(restored);
  }

  private newDocument(schoolId: string, studentId: string, body: AddStudentDocumentDto, context: RequestContext): StudentDocumentEntity {
    const documentId = randomUUID();
    const now = new Date().toISOString();
    return {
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
      storageKey: documentKey({ tenantId: context.tenantId, schoolId, ownerType: 'student', ownerId: studentId, documentId, version: 1 }),
      isActive: true,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
  }

  async complete(schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<StudentDocumentResponseDto> {
    const { client } = await this.writable(schoolId, studentId, context);
    const doc = await this.load(client, schoolId, studentId, documentId, context);
    if (doc.status === 'ready') return dto(doc);
    return dto(await this.settle(client, doc, context));
  }

  async remove(schoolId: string, studentId: string, documentId: string, context: RequestContext): Promise<void> {
    const { client, actor } = await this.writable(schoolId, studentId, context);
    const doc = await this.load(client, schoolId, studentId, documentId, context);
    if (!canUploadDocument(studentDocumentCatalogId(doc.documentType), [actor.role])) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot remove this kind of document', meta: { documentType: doc.documentType } });
    }
    if (doc.legalHold === true) {
      throw new ConflictException({ code: 'DOCUMENT_ON_LEGAL_HOLD', message: 'This document is on legal hold and cannot be removed', meta: { documentId } });
    }
    await this.set(client, doc, { isActive: false, removedAt: new Date().toISOString() }, context);
    if (doc.status !== 'ready') await this.releaseClaim(client, doc, context);
    await this.audit.commit(client, context, [], [{ schoolId, action: 'student_document.removed', target: { type: 'student_document', id: documentId }, before: { studentId, documentType: doc.documentType } }]);
  }

  /**
   * #1850 — places or releases a legal hold. It applies to a removed document
   * too (still in its recycle window), so a hold can stop the sweep deleting it.
   */
  async setLegalHold(schoolId: string, studentId: string, documentId: string, body: StudentDocumentLegalHoldDto, context: RequestContext): Promise<StudentDocumentResponseDto> {
    const { client, actor } = await this.writable(schoolId, studentId, context);
    if (!LEGAL_HOLD_ROLES.has(actor.role)) {
      throw new ForbiddenException({ code: 'LEGAL_HOLD_NOT_ALLOWED', message: 'Only the principal or the tenant admin can place or release a legal hold' });
    }
    const doc = await this.load(client, schoolId, studentId, documentId, context, true);
    if ((doc.legalHold === true) === body.legalHold) return dto(doc);
    const updated = await this.set(client, doc, { legalHold: body.legalHold, legalHoldAt: new Date().toISOString(), legalHoldBy: context.userId }, context);
    await this.audit.commit(client, context, [], [{
      schoolId,
      action: body.legalHold ? 'student_document.legal_hold_placed' : 'student_document.legal_hold_released',
      target: { type: 'student_document', id: documentId },
      before: { studentId, documentType: doc.documentType, legalHold: doc.legalHold === true },
      after: { legalHold: body.legalHold, ...(body.reason && { reason: body.reason }) },
    }]);
    return dto(updated);
  }

  /**
   * Moves a document along from what the bucket holds: nothing uploaded is a
   * conflict; no scan tag yet is `scanning`; an infected or rejected scan is
   * `quarantined`; a clean one must also match the announced size and type, and
   * sniff as that type, before it is `ready`. The size and type checks wait for
   * the clean tag because the role cannot read an unscanned object.
   */
  private async settle(client: DynamoDBDocumentClient, doc: StudentDocumentEntity, context: RequestContext): Promise<StudentDocumentEntity> {
    const stored = await this.storage.inspect(context.jwtToken, doc.storageKey);
    if (!stored) throw new ConflictException({ code: 'DOCUMENT_NOT_UPLOADED', message: 'The file has not been uploaded yet', meta: { documentId: doc.documentId } });
    let status = statusFromScan(stored.scan);
    if (status === 'ready') {
      const announced = stored.contentType === doc.fileType && stored.contentLength === doc.fileSize;
      if (!announced || sniffContentType(await this.storage.firstBytes(context.jwtToken, doc.storageKey)) !== doc.fileType) status = 'quarantined';
    }
    if (status === doc.status) return doc;
    if (status === 'ready' && doc.replacesDocumentId) return this.swap(client, doc, context);
    const settled = await this.set(client, doc, { status }, context);
    if (status === 'quarantined') await this.releaseClaim(client, doc, context);
    return settled;
  }

  /** #1845 — a replacement that will never go live frees the document for another; a claim held by someone else is left alone. */
  private async releaseClaim(client: DynamoDBDocumentClient, doc: StudentDocumentEntity, context: RequestContext): Promise<void> {
    if (!doc.replacesDocumentId) return;
    try {
      await this.dynamoDb.updateItem(client, context.tenantId, EntityKeyBuilder.studentDocument(doc.studentId, doc.replacesDocumentId),
        'REMOVE pendingReplacementId, pendingReplacementAt', { ':me': doc.documentId }, 'pendingReplacementId = :me');
    } catch (error) {
      if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') throw error;
    }
  }

  /**
   * #1845 — a replacement passed its checks: in one transaction it becomes
   * `ready` and the document it replaces is removed (with `replacedBy`), so
   * the retention sweep and `restore` treat the old one like any removed
   * document. If the old one was removed, restored over, or put on legal hold
   * meanwhile, the replacement still becomes ready and the old one is left as
   * it is.
   */
  private async swap(client: DynamoDBDocumentClient, doc: StudentDocumentEntity, context: RequestContext): Promise<StudentDocumentEntity> {
    const table = this.dynamoDb.getTableName();
    const now = new Date().toISOString();
    const oldKey = EntityKeyBuilder.studentDocument(doc.studentId, doc.replacesDocumentId!);
    try {
      await this.audit.commit(client, context, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: doc.entityKey },
            UpdateExpression: 'SET #status = :ready, updatedAt = :now, updatedBy = :by, #version = #version + :one',
            ConditionExpression: '#version = :v',
            ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
            ExpressionAttributeValues: { ':ready': 'ready', ':now': now, ':by': context.userId, ':one': 1, ':v': doc.version },
          },
        },
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: oldKey },
            UpdateExpression: 'SET isActive = :off, removedAt = :now, replacedBy = :new, updatedAt = :now, updatedBy = :by, #version = #version + :one REMOVE pendingReplacementId, pendingReplacementAt',
            ConditionExpression: 'isActive = :on AND attribute_not_exists(replacedBy) AND pendingReplacementId = :new AND (attribute_not_exists(legalHold) OR legalHold <> :on)',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':off': false, ':on': true, ':now': now, ':new': doc.documentId, ':by': context.userId, ':one': 1 },
          },
        },
      ], [{
        schoolId: doc.schoolId, action: 'student_document.replaced', target: { type: 'student_document', id: doc.replacesDocumentId! },
        before: { studentId: doc.studentId, documentType: doc.documentType }, after: { replacedBy: doc.documentId },
      }]);
    } catch (error) {
      const reasons = (error as { name?: string; CancellationReasons?: Array<{ Code?: string }> });
      if (reasons.name === 'TransactionCanceledException' && reasons.CancellationReasons?.[1]?.Code === 'ConditionalCheckFailed' && reasons.CancellationReasons?.[0]?.Code !== 'ConditionalCheckFailed') {
        const old = await this.dynamoDb.getItem<StudentDocumentEntity>(client, context.tenantId, oldKey, true);
        if (old && supersededBy(old, doc.documentId)) {
          // A later replacement took over after this one went stale: this one is removed, never live beside it.
          await this.set(client, doc, { status: 'ready', isActive: false, removedAt: now }, context);
          throw new ConflictException({ code: 'REPLACEMENT_SUPERSEDED', message: 'This replacement no longer holds the document; this upload was set aside', meta: { documentId: doc.documentId, ...((old.replacedBy ?? old.pendingReplacementId) && { replacementId: old.replacedBy ?? old.pendingReplacementId }) } });
        }
        const ready = await this.set(client, doc, { status: 'ready' }, context);
        await this.releaseClaim(client, doc, context);
        return ready;
      }
      if (reasons.name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'DOCUMENT_CHANGED', message: 'The document changed meanwhile; read it again and retry', meta: { documentId: doc.documentId } });
      }
      throw error;
    }
    return { ...doc, status: 'ready', updatedAt: now, updatedBy: context.userId, version: doc.version + 1 };
  }

  private async inScope(schoolId: string, studentId: string, context: RequestContext): Promise<DataScope> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
    }
    return scope;
  }

  private async writable(schoolId: string, studentId: string, context: RequestContext): Promise<{ client: DynamoDBDocumentClient; actor: Actor }> {
    if (!(await academicFlagOn('acadStudentDocuments', context.tenantId))) {
      throw new ConflictException({ code: 'STUDENT_DOCUMENTS_DISABLED', message: 'Student documents are not turned on for this tenant', meta: { flag: 'acadStudentDocuments' } });
    }
    const actor = actorOf(await this.inScope(schoolId, studentId, context));
    if (!actor) throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot manage student documents' });
    return { client: await this.dynamoDb.getClient(context.tenantId, context.jwtToken), actor };
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, studentId: string, documentId: string, context: RequestContext, includeRemoved = false): Promise<StudentDocumentEntity> {
    const doc = await this.dynamoDb.getItem<StudentDocumentEntity>(client, context.tenantId, EntityKeyBuilder.studentDocument(studentId, documentId), true);
    if (!doc || (doc.isActive === false && !includeRemoved) || doc.schoolId !== schoolId) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'No such document for this student at the school', meta: { documentId } });
    }
    return doc;
  }

  private async set(client: DynamoDBDocumentClient, doc: StudentDocumentEntity, fields: Partial<Pick<StudentDocumentEntity, 'status' | 'isActive' | 'removedAt' | 'legalHold' | 'legalHoldAt' | 'legalHoldBy'>>, context: RequestContext, removals: Array<keyof StudentDocumentEntity> = []): Promise<StudentDocumentEntity> {
    const names: Record<string, string> = { '#version': 'version' };
    const values: Record<string, unknown> = { ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':v': doc.version };
    const sets = Object.entries(fields).map(([k, v]) => {
      names[`#${k}`] = k;
      values[`:${k}`] = v;
      return `#${k} = :${k}`;
    });
    try {
      return await this.dynamoDb.updateItem<StudentDocumentEntity>(client, context.tenantId, doc.entityKey,
        `SET ${[...sets, 'updatedAt = :now', 'updatedBy = :by', '#version = #version + :one'].join(', ')}${removals.length ? ` REMOVE ${removals.join(', ')}` : ''}`, values, '#version = :v', names);
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'DOCUMENT_CHANGED', message: 'The document changed meanwhile; read it again and retry', meta: { documentId: doc.documentId } });
      }
      throw error;
    }
  }
}

interface Actor { role: DocumentActorRole; relation: DocumentRelation }

const CARE_DOCUMENT_TYPES = new Set<string>(['medical', 'counselor_note']);

const ACTOR_ROLES = new Set<string>(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff', 'Student', 'Parent']);

/** The caller's school role and how they relate to the student, from the resolved scope; an unknown role gets nothing. */
function actorOf(scope: DataScope): Actor | undefined {
  const role = scope.role;
  if (!role || !ACTOR_ROLES.has(role)) return undefined;
  const relation: DocumentRelation = role === 'Parent' ? 'own_child' : role === 'Student' ? 'self' : role === 'Teacher' && scope.type === 'section' ? 'class_teacher' : 'none';
  return { role: role as DocumentActorRole, relation };
}
