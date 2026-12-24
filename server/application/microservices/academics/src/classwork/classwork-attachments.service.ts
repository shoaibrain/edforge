import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn } from '@app/common-utils';
import {
  CLASSWORK_MAX_ATTACHMENTS,
  type AddClassworkAttachmentDto,
  type AddClassworkAttachmentResponseDto,
  type ClassworkAttachmentListDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope, coverScope } from '../common/services/data-scope.service';
import { AcademicFileStorageService, UPLOAD_URL_SECONDS } from '../common/services/academic-file-storage.service';
import { assertSectionOpen, assertSectionTermOpen } from '../common/section-state';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { ClassworkAttachment, ClassworkItem } from '../common/entities/classwork.entity';
import { sectionEnrollmentKey, type SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { readyAttachments } from '../common/mappers/classwork.mapper';

/**
 * ACAD-8.B08 (#1252.5) — files and links on a classwork item. A file is
 * added `pending` with a presigned PUT; the browser uploads, then `complete`
 * checks the stored object's type and size and makes it visible. A link is
 * visible at once. The list signs a short-lived download URL per file, for
 * a classroom in the caller's scope; students and parents see published
 * items only.
 * Writes go through the same section-write authority and locks as the item,
 * are bound to the item's version, and stay off until
 * `acadClassworkAttachments` is on. Removing an attachment takes it off the
 * item; the stored object is kept (the bucket is versioned and the role has
 * no delete).
 */
@Injectable()
export class ClassworkAttachmentsService {
  private readonly logger = new Logger(ClassworkAttachmentsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly storage: AcademicFileStorageService,
  ) {}

  async list(schoolId: string, sectionId: string, itemId: string, context: RequestContext): Promise<ClassworkAttachmentListDto> {
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    // #2392: plus the classroom the caller covers today (classwork and attendance only).
    const scope = await coverScope(this.dataScope, await this.dataScope.resolveScope(context.userId, schoolId, context), schoolId, sectionId, context);
    if (!(await this.readsSection(client, scope, schoolId, sectionId, context))) {
      throw new ForbiddenException({ code: 'SECTION_OUT_OF_SCOPE', message: 'This classroom is outside your access', meta: { sectionId } });
    }
    const item = await this.load(client, schoolId, sectionId, itemId, context);
    if (scope.type === 'student' && item.status !== 'published') {
      throw new NotFoundException({ code: 'CLASSWORK_ITEM_NOT_FOUND', message: 'No such classwork item in this classroom', meta: { itemId } });
    }
    const ready = (item.attachments ?? []).filter((a) => a.status !== 'pending');
    const items = await Promise.all(ready.map(async (a) => ({
      ...readyAttachments([a])[0],
      ...(a.kind === 'file' && a.storageKey ? { downloadUrl: await this.storage.downloadUrl(context.jwtToken, a.storageKey, a.fileName) } : {}),
    })));
    return { items };
  }

  async add(schoolId: string, sectionId: string, itemId: string, dto: AddClassworkAttachmentDto, context: RequestContext): Promise<AddClassworkAttachmentResponseDto> {
    const client = await this.writable(schoolId, sectionId, context, 'classwork.attachments.add');
    const item = await this.load(client, schoolId, sectionId, itemId, context);
    const current = item.attachments ?? [];
    if (current.length >= CLASSWORK_MAX_ATTACHMENTS) {
      throw new ConflictException({ code: 'CLASSWORK_ATTACHMENTS_FULL', message: `An item holds up to ${CLASSWORK_MAX_ATTACHMENTS} attachments`, meta: { itemId } });
    }
    const attachmentId = randomUUID();
    const now = new Date().toISOString();
    const attachment: ClassworkAttachment = dto.kind === 'file'
      ? {
          attachmentId, kind: 'file', fileName: dto.fileName!, fileType: dto.fileType!, fileSize: dto.fileSize!, status: 'pending',
          storageKey: AcademicFileStorageService.key(context.tenantId, 'classwork', schoolId, sectionId, itemId, attachmentId),
          addedBy: context.userId, addedAt: now,
        }
      : { attachmentId, kind: 'link', fileName: dto.title!, fileType: 'text/uri-list', fileUrl: dto.url!, status: 'ready', addedBy: context.userId, addedAt: now };
    const uploadUrl = attachment.storageKey ? await this.storage.uploadUrl(context.jwtToken, attachment.storageKey, attachment.fileType, attachment.fileSize!) : undefined;
    await this.save(client, item, [...current, attachment], context);
    this.logger.log(`classwork attachment added: itemId=${itemId} kind=${attachment.kind}`);
    return {
      attachment: readyAttachments([{ ...attachment, status: 'ready' }])[0],
      ...(uploadUrl && { uploadUrl, uploadExpiresIn: UPLOAD_URL_SECONDS }),
    };
  }

  async complete(schoolId: string, sectionId: string, itemId: string, attachmentId: string, context: RequestContext): Promise<AddClassworkAttachmentResponseDto> {
    const client = await this.writable(schoolId, sectionId, context, 'classwork.attachments.complete');
    const item = await this.load(client, schoolId, sectionId, itemId, context);
    const current = item.attachments ?? [];
    const target = current.find((a) => a.attachmentId === attachmentId);
    if (!target) throw new NotFoundException({ code: 'ATTACHMENT_NOT_FOUND', message: 'No such attachment on this item', meta: { attachmentId } });
    if (target.status !== 'pending') return { attachment: readyAttachments([target])[0] };
    const stored = await this.storage.head(context.jwtToken, target.storageKey!);
    if (!stored) throw new ConflictException({ code: 'ATTACHMENT_NOT_UPLOADED', message: 'The file has not been uploaded yet', meta: { attachmentId } });
    if (stored.contentType !== target.fileType || stored.contentLength !== target.fileSize) {
      throw new ConflictException({ code: 'ATTACHMENT_UPLOAD_MISMATCH', message: 'The uploaded file is not the one announced', meta: { attachmentId } });
    }
    const ready: ClassworkAttachment = { ...target, status: 'ready' };
    await this.save(client, item, current.map((a) => (a.attachmentId === attachmentId ? ready : a)), context);
    return { attachment: readyAttachments([ready])[0] };
  }

  async remove(schoolId: string, sectionId: string, itemId: string, attachmentId: string, context: RequestContext): Promise<void> {
    const client = await this.writable(schoolId, sectionId, context, 'classwork.attachments.remove');
    const item = await this.load(client, schoolId, sectionId, itemId, context);
    const current = item.attachments ?? [];
    if (!current.some((a) => a.attachmentId === attachmentId)) {
      throw new NotFoundException({ code: 'ATTACHMENT_NOT_FOUND', message: 'No such attachment on this item', meta: { attachmentId } });
    }
    await this.save(client, item, current.filter((a) => a.attachmentId !== attachmentId), context);
  }

  /** Staff read through their scope; a student or parent only a classroom one of their students is enrolled in. */
  private async readsSection(client: DynamoDBDocumentClient, scope: DataScope, schoolId: string, sectionId: string, context: RequestContext): Promise<boolean> {
    if (scope.type !== 'student') return this.dataScope.isSectionInScope(scope, sectionId);
    const rows = await Promise.all((scope.studentIds ?? []).map((studentId) =>
      this.dynamoDb.getItem<SectionEnrollment>(client, context.tenantId, sectionEnrollmentKey(schoolId, sectionId, studentId))));
    return rows.some((r) => r && r.isActive !== false);
  }

  private async writable(schoolId: string, sectionId: string, context: RequestContext, route: string): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadClassworkAttachments', context.tenantId))) {
      throw new ConflictException({ code: 'CLASSWORK_ATTACHMENTS_DISABLED', message: 'Classwork attachments are not turned on for this tenant', meta: { flag: 'acadClassworkAttachments' } });
    }
    await this.dataScope.checkSectionWrite(schoolId, sectionId, context, route, undefined, true);
    await assertSectionOpen(this.dynamoDb, context, schoolId, sectionId, route);
    await assertSectionTermOpen(this.dynamoDb, context, schoolId, sectionId, route);
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, sectionId: string, itemId: string, context: RequestContext): Promise<ClassworkItem> {
    const item = await this.dynamoDb.getItem<ClassworkItem>(client, context.tenantId, EntityKeyBuilder.classwork(schoolId, sectionId, itemId), true);
    if (!item) throw new NotFoundException({ code: 'CLASSWORK_ITEM_NOT_FOUND', message: 'No such classwork item in this classroom', meta: { itemId } });
    return item;
  }

  private async save(client: DynamoDBDocumentClient, item: ClassworkItem, attachments: ClassworkAttachment[], context: RequestContext): Promise<void> {
    try {
      await this.dynamoDb.updateItem<ClassworkItem>(
        client,
        context.tenantId,
        item.entityKey,
        'SET attachments = :a, updatedAt = :now, updatedBy = :by, #version = #version + :one',
        { ':a': attachments, ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':v': item.version },
        '#version = :v',
        { '#version': 'version' },
      );
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'CLASSWORK_ITEM_CHANGED', message: 'The item changed meanwhile; read it again and retry', meta: { itemId: item.itemId } });
      }
      throw error;
    }
  }
}
