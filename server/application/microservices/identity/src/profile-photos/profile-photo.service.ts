import {
  BadRequestException,
  ForbiddenException,
  Injectable,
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

type SubjectRecord = (User | Staff) & PhotoFields;

export const PHOTO_UPLOAD_SECONDS = 300;

const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * R4B-6 (BA5) — user and staff profile photos. The browser PUTs to a
 * presigned URL (type and size signed in), then completes: the object is
 * checked with HeadObject and its key stored on the record with a new
 * version. Reads stream the bytes, cacheable for good at the current `?v=`.
 */
@Injectable()
export class ProfilePhotoService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly storage: TenantObjectStorageService,
  ) {}

  static prefix(tenantId: string, subject: PhotoSubject): string {
    return `tenants/${tenantId}/${subject.kind}/${subject.id}/photo/`;
  }

  async presign(subject: PhotoSubject, dto: ProfilePhotoUploadRequestDto, context: RequestContext): Promise<ProfilePhotoUploadResponseDto> {
    const ext = this.assertType(dto.contentType);
    this.assertSize(dto.size);
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);

    const key = `${ProfilePhotoService.prefix(context.tenantId, subject)}${uuid()}.${ext}`;
    const uploadUrl = await this.storage.presignPut(context.jwtToken, key, dto.contentType, dto.size, PHOTO_UPLOAD_SECONDS);
    return { uploadUrl, key, headers: { 'Content-Type': dto.contentType }, expiresIn: PHOTO_UPLOAD_SECONDS };
  }

  async complete(subject: PhotoSubject, dto: ProfilePhotoCompleteRequestDto, context: RequestContext): Promise<ProfilePhotoResponseDto> {
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);

    const match = new RegExp(`^${escapeRegExp(ProfilePhotoService.prefix(context.tenantId, subject))}(${UUID})\\.(jpg|png|webp)$`).exec(dto.key);
    if (!match) {
      throw new BadRequestException({ code: 'PHOTO_KEY_INVALID', message: 'The key is not a photo upload for this record' });
    }
    const [, photoVersion, ext] = match;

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

    await this.update(
      subject,
      'SET photoKey = :photoKey, photoVersion = :photoVersion, updatedAt = :now, updatedBy = :by',
      { ':photoKey': dto.key, ':photoVersion': photoVersion, ':now': new Date().toISOString(), ':by': context.userId },
      context,
    );
    return { photoVersion, photoUrl: photoUrlOf(subject, photoVersion) };
  }

  /** Unlinks the photo; the object stays (the role has no s3:DeleteObject). */
  async remove(subject: PhotoSubject, context: RequestContext): Promise<void> {
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);
    if (!record.photoKey) return;
    await this.update(
      subject,
      'REMOVE photoKey, photoVersion SET updatedAt = :now, updatedBy = :by',
      { ':now': new Date().toISOString(), ':by': context.userId },
      context,
    );
  }

  /** The photo's bytes. Authorization to read is the caller's (controller guard or self/admin). */
  async read(subject: PhotoSubject, context: RequestContext): Promise<CachedImage> {
    const record = await this.load(subject, context);
    if (subject.kind === 'users') this.assertSelfOrAdmin(subject.id, context);
    if (!record.photoKey || !record.photoVersion) {
      throw new NotFoundException({ code: 'PHOTO_NOT_FOUND', message: 'No photo' });
    }
    const object = await this.storage.get(context.jwtToken, record.photoKey);
    if (!object) {
      throw new NotFoundException({ code: 'PHOTO_NOT_FOUND', message: 'No photo' });
    }
    const contentType = object.contentType && EXTENSIONS[object.contentType] ? object.contentType : 'application/octet-stream';
    return { bytes: object.bytes, contentType, version: record.photoVersion };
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

  private async update(subject: PhotoSubject, expression: string, values: Record<string, unknown>, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.dynamoDBClient.updateItem(client, context.tenantId, this.entityKey(subject), expression, values, 'attribute_exists(entityKey)');
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
