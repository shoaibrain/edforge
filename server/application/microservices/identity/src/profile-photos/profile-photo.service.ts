import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import {
  PROFILE_PHOTO_CONTENT_TYPES,
  PROFILE_PHOTO_MAX_BYTES,
  type ProfilePhotoCompleteRequestDto,
  type ProfilePhotoResponseDto,
  type ProfilePhotoUploadRequestDto,
  type ProfilePhotoUploadResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { TenantObjectStorageService } from '../common/services/tenant-object-storage.service';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import type { CachedImage } from '../common/utils/cached-image-response';
import { photoUrlOf, type PhotoFields, type PhotoSubject } from './photo-url';
import { PhotoUnreadableError, preparePhoto, sniffPhotoType, thumbnailKeyOf, type PhotoType } from './photo-images';

type SubjectRecord = (User | Staff) & PhotoFields;

export const PHOTO_UPLOAD_SECONDS = 300;

const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const logger = new Logger('ProfilePhotoService');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * R4B-6 (BA5) — user and staff profile photos. The browser PUTs to a
 * presigned URL (type and size signed in), then completes: the object is
 * checked with HeadObject and its key stored on the record with a new
 * version. Reads stream the bytes, cacheable for good at the current `?v=`.
 *
 * #1777 — on complete the bytes must sniff as the named type; the photo is
 * saved under a fresh key (rewritten without location-capable metadata when it
 * has any), never the key the upload URL signs (that one lives under
 * `photo-upload/` and expires in a day), and a 96px copy is written beside it
 * (`<uuid>.w96.jpg`), served at `?size=96` with the same access check, falling
 * back to the full photo.
 *
 * #2842 (Phase 1) — served objects are written once under the persona-neutral
 * tenant prefix `tenants/<tenantId>/media/photos/<version>.<ext>` (+ `.w96.jpg`).
 * When a User and Staff record are bidirectionally linked (`USER.staffId` ↔
 * `STAFF.userId`), `complete` and `remove` update both pointers atomically in a
 * single DynamoDB `TransactWriteItems` while preserving persona-scoped read
 * authorization (`/users/:id/photo` vs `/staff/:id/photo`). Legacy keys stored
 * under `tenants/<tenantId>/users|staff/...` remain readable without migration.
 */
@Injectable()
export class ProfilePhotoService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly storage: TenantObjectStorageService,
  ) {}

  /** Persona-neutral canonical photo storage prefix for a tenant (#2842). */
  static mediaPrefix(tenantId: string): string {
    return `tenants/${tenantId}/media/photos/`;
  }

  /** @deprecated Legacy per-subject prefix; kept for backward-compat reference. */
  static prefix(tenantId: string, subject: PhotoSubject): string {
    return `tenants/${tenantId}/${subject.kind}/${subject.id}/photo/`;
  }

  /**
   * Where an upload lands. A bucket lifecycle rule expires this prefix after a
   * day (the role cannot delete, and a rule can only match from the start of a
   * key), so the original bytes, with any location data, do not stay.
   */
  static uploadPrefix(tenantId: string, subject: PhotoSubject): string {
    return `photo-upload/${tenantId}/${subject.kind}/${subject.id}/`;
  }

  async presign(subject: PhotoSubject, dto: ProfilePhotoUploadRequestDto, context: RequestContext): Promise<ProfilePhotoUploadResponseDto> {
    const ext = this.assertType(dto.contentType);
    this.assertSize(dto.size);
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);

    const key = `${ProfilePhotoService.uploadPrefix(context.tenantId, subject)}${uuid()}.${ext}`;
    const uploadUrl = await this.storage.presignPut(context.jwtToken, key, dto.contentType, dto.size, PHOTO_UPLOAD_SECONDS);
    return { uploadUrl, key, headers: { 'Content-Type': dto.contentType }, expiresIn: PHOTO_UPLOAD_SECONDS };
  }

  async complete(subject: PhotoSubject, dto: ProfilePhotoCompleteRequestDto, context: RequestContext): Promise<ProfilePhotoResponseDto> {
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);

    const match = new RegExp(`^${escapeRegExp(ProfilePhotoService.uploadPrefix(context.tenantId, subject))}(${UUID})\\.(jpg|png|webp)$`).exec(dto.key);
    if (!match) {
      throw new BadRequestException({ code: 'PHOTO_KEY_INVALID', message: 'The key is not a photo upload for this record' });
    }
    const ext = match[2];

    const head = await this.storage.head(context.jwtToken, dto.key);
    if (!head) {
      throw new BadRequestException({ code: 'PHOTO_NOT_UPLOADED', message: 'Nothing was uploaded under this key' });
    }
    const contentType = (head.contentType ?? '').split(';')[0].trim().toLowerCase();
    if (EXTENSIONS[contentType] !== ext) {
      throw new UnsupportedMediaTypeException({ code: 'PHOTO_TYPE_NOT_ALLOWED', message: `A photo must be one of ${PROFILE_PHOTO_CONTENT_TYPES.join(', ')}` });
    }
    if (head.contentLength === undefined || head.contentLength > PROFILE_PHOTO_MAX_BYTES) {
      throw new PayloadTooLargeException({ code: 'PHOTO_TOO_LARGE', message: `A photo may be at most ${PROFILE_PHOTO_MAX_BYTES} bytes` });
    }

    const served = await this.process(dto.key, ext, contentType as PhotoType, context);
    const linked = await this.loadLinkedCounterpart(subject, record, context);
    const targets = linked ? [subject, linked.subject] : [subject];

    await this.writeTargets(
      targets,
      'SET photoKey = :photoKey, photoVersion = :photoVersion, updatedAt = :now, updatedBy = :by',
      { ':photoKey': served.key, ':photoVersion': served.version, ':now': new Date().toISOString(), ':by': context.userId },
      context,
    );
    return { photoVersion: served.version, photoUrl: photoUrlOf(subject, served.version) };
  }

  /** Unlinks the photo; the object stays (the role has no s3:DeleteObject). */
  async remove(subject: PhotoSubject, context: RequestContext): Promise<void> {
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);
    const linked = await this.loadLinkedCounterpart(subject, record, context);
    if (!record.photoKey && !linked?.record.photoKey) return;
    const targets = linked ? [subject, linked.subject] : [subject];
    await this.writeTargets(
      targets,
      'REMOVE photoKey, photoVersion SET updatedAt = :now, updatedBy = :by',
      { ':now': new Date().toISOString(), ':by': context.userId },
      context,
    );
  }

  /**
   * The photo's bytes. Authorization to read is the caller's (controller guard
   * or self/admin), the same for the 96px copy as for the full photo.
   */
  async read(subject: PhotoSubject, context: RequestContext, size?: '96'): Promise<CachedImage> {
    const record = await this.load(subject, context);
    if (subject.kind === 'users') this.assertSelfOrAdmin(subject.id, context);
    if (!record.photoKey || !record.photoVersion) {
      throw new NotFoundException({ code: 'PHOTO_NOT_FOUND', message: 'No photo' });
    }
    if (size === '96') {
      const small = await this.storage.get(context.jwtToken, thumbnailKeyOf(record.photoKey));
      if (small) return { bytes: small.bytes, contentType: 'image/jpeg', version: record.photoVersion, variant: 'w96' };
    }
    const object = await this.storage.get(context.jwtToken, record.photoKey);
    if (!object) {
      throw new NotFoundException({ code: 'PHOTO_NOT_FOUND', message: 'No photo' });
    }
    const contentType = object.contentType && EXTENSIONS[object.contentType] ? object.contentType : 'application/octet-stream';
    return { bytes: object.bytes, contentType, version: record.photoVersion };
  }

  /**
   * Checks the bytes and does the image work, then writes the result under a
   * fresh key. The upload URL stays valid for its lifetime and points at the
   * upload key, so that key is never served: whatever is PUT there after this
   * point is never read. A save that fails fails the request (the location
   * must not stay); a 96px copy that fails to save is only logged (reads fall
   * back).
   */
  private async process(uploadKey: string, ext: string, type: PhotoType, context: RequestContext): Promise<{ key: string; version: string }> {
    const object = await this.storage.get(context.jwtToken, uploadKey);
    if (!object) {
      throw new BadRequestException({ code: 'PHOTO_NOT_UPLOADED', message: 'Nothing was uploaded under this key' });
    }
    if (sniffPhotoType(object.bytes) !== type) {
      throw new UnsupportedMediaTypeException({ code: 'PHOTO_TYPE_NOT_ALLOWED', message: `The file is not a ${type} image` });
    }
    let prepared;
    try {
      prepared = await preparePhoto(object.bytes, type);
    } catch (error) {
      if (error instanceof PhotoUnreadableError) {
        throw new UnsupportedMediaTypeException({ code: 'PHOTO_UNREADABLE', message: 'The image could not be read; upload another photo' });
      }
      throw error;
    }
    const version = uuid();
    const key = `${ProfilePhotoService.mediaPrefix(context.tenantId)}${version}.${ext}`;
    await this.storage.put(context.jwtToken, key, prepared.rewritten ?? object.bytes, type);
    if (prepared.thumbnail) {
      await this.storage.put(context.jwtToken, thumbnailKeyOf(key), prepared.thumbnail, 'image/jpeg').catch((error: Error) => {
        logger.warn(`96px photo copy not saved; reads fall back to the full photo: ${error.name}`);
      });
    }
    return { key, version };
  }

  private assertType(contentType: string): string {
    const ext = EXTENSIONS[contentType];
    if (!ext) {
      throw new UnsupportedMediaTypeException({ code: 'PHOTO_TYPE_NOT_ALLOWED', message: `A photo must be one of ${PROFILE_PHOTO_CONTENT_TYPES.join(', ')}` });
    }
    return ext;
  }

  private assertSize(size: number): void {
    if (!Number.isInteger(size) || size <= 0) {
      throw new BadRequestException({ code: 'PHOTO_SIZE_INVALID', message: 'size must be a positive number of bytes' });
    }
    if (size > PROFILE_PHOTO_MAX_BYTES) {
      throw new PayloadTooLargeException({ code: 'PHOTO_TOO_LARGE', message: `A photo may be at most ${PROFILE_PHOTO_MAX_BYTES} bytes` });
    }
  }

  /**
   * Self or TenantAdmin — the same rule as `PATCH /users/:id`; `PATCH
   * /staff/:staffId` is TenantAdmin-only, and a staff member may also manage
   * their own photo through their linked login.
   */
  private assertCanManage(subject: PhotoSubject, record: SubjectRecord, context: RequestContext): void {
    if (context.globalRole === 'TenantAdmin') return;
    const selfUserId = subject.kind === 'users' ? subject.id : (record as Staff).userId;
    if (selfUserId && selfUserId === context.userId) return;
    throw new ForbiddenException({ code: 'PHOTO_FORBIDDEN', message: 'Only the person or a TenantAdmin can change this photo' });
  }

  private assertSelfOrAdmin(userId: string, context: RequestContext): void {
    if (context.userId !== userId && context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException('Access denied: requires self-access or TenantAdmin');
    }
  }

  private entityKey(subject: PhotoSubject): string {
    return subject.kind === 'users' ? EntityKeyBuilder.user(subject.id) : StaffKeyBuilder.staff(subject.id);
  }

  private async load(subject: PhotoSubject, context: RequestContext): Promise<SubjectRecord> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const record = await this.dynamoDBClient.getItem<SubjectRecord>(client, context.tenantId, this.entityKey(subject));
    if (!record) {
      throw new NotFoundException(subject.kind === 'users' ? 'User not found' : 'Staff member not found');
    }
    return record;
  }

  /**
   * Returns the bidirectionally linked counterpart (`USER.staffId` ↔ `STAFF.userId`)
   * when both sides agree on the link. Broken or one-sided links return null so the
   * caller never writes to an unrelated record.
   */
  private async loadLinkedCounterpart(
    subject: PhotoSubject,
    record: SubjectRecord,
    context: RequestContext,
  ): Promise<{ subject: PhotoSubject; record: SubjectRecord } | null> {
    const counterpart: PhotoSubject | null = subject.kind === 'users'
      ? ((record as User).staffId ? { kind: 'staff', id: (record as User).staffId! } : null)
      : ((record as Staff).userId ? { kind: 'users', id: (record as Staff).userId! } : null);
    if (!counterpart) return null;

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const linked = await this.dynamoDBClient.getItem<SubjectRecord>(client, context.tenantId, this.entityKey(counterpart));
    if (!linked) return null;

    const backRef = counterpart.kind === 'staff' ? (linked as Staff).userId : (linked as User).staffId;
    if (backRef !== subject.id) return null;
    return { subject: counterpart, record: linked };
  }

  private async writeTargets(
    targets: PhotoSubject[],
    expression: string,
    values: Record<string, unknown>,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    if (targets.length === 1) {
      await this.dynamoDBClient.updateItem(client, context.tenantId, this.entityKey(targets[0]), expression, values, 'attribute_exists(entityKey)');
      return;
    }
    const table = this.dynamoDBClient.getTableName();
    await this.dynamoDBClient.transactWrite(
      client,
      targets.map((target) => ({
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: this.entityKey(target) },
          UpdateExpression: expression,
          ConditionExpression: 'attribute_exists(entityKey)',
          ExpressionAttributeValues: values,
        },
      })),
    );
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
