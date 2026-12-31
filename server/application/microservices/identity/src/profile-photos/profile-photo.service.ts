import {
  BadRequestException,
  ConflictException,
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
import {
  isEligibleStaffForPhotoMirror,
  throwMappedDdbWriteError,
  versionCondition,
  withTransientRetry,
} from './photo-link-policy';

type SubjectRecord = (User | Staff) & PhotoFields & { version?: number };

interface ResolvedTargets {
  primary: { subject: PhotoSubject; record: SubjectRecord; requireUnlinked?: boolean };
  counterpart?: { subject: PhotoSubject; record: SubjectRecord };
  /**
   * Linked STAFF record that is currently inactive/archived when publishing to USER.
   * Fenced via a `ConditionCheck` inside `transactWrite` so a mid-flight reactivation
   * (e.g., returning from leave) aborts with 409 instead of leaving an active STAFF
   * row missing the new photo.
   */
  ineligibleStaffFence?: { subject: PhotoSubject; record: Staff };
}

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
    this.assertEligibleForUpload(subject, record);

    const key = `${ProfilePhotoService.uploadPrefix(context.tenantId, subject)}${uuid()}.${ext}`;
    const uploadUrl = await this.storage.presignPut(context.jwtToken, key, dto.contentType, dto.size, PHOTO_UPLOAD_SECONDS);
    return { uploadUrl, key, headers: { 'Content-Type': dto.contentType }, expiresIn: PHOTO_UPLOAD_SECONDS };
  }

  async complete(subject: PhotoSubject, dto: ProfilePhotoCompleteRequestDto, context: RequestContext): Promise<ProfilePhotoResponseDto> {
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);
    this.assertEligibleForUpload(subject, record);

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
    const resolved = await this.resolveWriteTargets(subject, record, 'publish', context);

    await this.writeTargets(
      resolved,
      'SET photoKey = :photoKey, photoVersion = :photoVersion, updatedAt = :now, updatedBy = :by, #ver = if_not_exists(#ver, :zero) + :one',
      { ':photoKey': served.key, ':photoVersion': served.version, ':now': new Date().toISOString(), ':by': context.userId, ':zero': 0, ':one': 1 },
      { '#ver': 'version' },
      context,
    );
    return { photoVersion: served.version, photoUrl: photoUrlOf(subject, served.version) };
  }

  /** Unlinks the photo; the object stays (the role has no s3:DeleteObject). */
  async remove(subject: PhotoSubject, context: RequestContext): Promise<void> {
    const record = await this.load(subject, context);
    this.assertCanManage(subject, record, context);
    const resolved = await this.resolveWriteTargets(subject, record, 'remove', context);
    if (!resolved.primary.record.photoKey && !resolved.counterpart?.record.photoKey) return;
    await this.writeTargets(
      resolved,
      'REMOVE photoKey, photoVersion SET updatedAt = :now, updatedBy = :by, #ver = if_not_exists(#ver, :zero) + :one',
      { ':now': new Date().toISOString(), ':by': context.userId, ':zero': 0, ':one': 1 },
      { '#ver': 'version' },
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
  private assertEligibleForUpload(subject: PhotoSubject, record: SubjectRecord): void {
    if (subject.kind === 'staff' && !isEligibleStaffForPhotoMirror(record as Staff)) {
      throw new ConflictException({
        code: 'STAFF_NOT_ACTIVE',
        message: 'Cannot upload a photo for an ended or archived staff member',
      });
    }
  }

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

  private async load(subject: PhotoSubject, context: RequestContext, consistentRead = true): Promise<SubjectRecord> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const record = await this.dynamoDBClient.getItem<SubjectRecord>(client, context.tenantId, this.entityKey(subject), consistentRead);
    if (!record) {
      throw new NotFoundException(subject.kind === 'users' ? 'User not found' : 'Staff member not found');
    }
    return record;
  }

  /**
   * Resolves the write targets with strict link & eligibility invariants (#2842 review #1, #4):
   * - Unlinked subject (`!counterpartId`): requires `attribute_not_exists(<linkField>)` at commit time.
   * - Broken/one-sided link (`counterpartId` present, counterpart missing or `backRef !== subject.id`):
   *   refuses with 409 `PHOTO_LINK_CONFLICT` rather than silently falling back to a single-row write.
   * - `publish` onto an ended/archived `STAFF` when `subject.kind === 'users'`: updates `USER` only
   *   (with a condition check fencing `STAFF` against becoming active mid-flight), while `remove`
   *   still clears both so authorized redactions take effect everywhere.
   */
  private async resolveWriteTargets(
    subject: PhotoSubject,
    record: SubjectRecord,
    mode: 'publish' | 'remove',
    context: RequestContext,
  ): Promise<ResolvedTargets> {
    const counterpartId = subject.kind === 'users' ? (record as User).staffId : (record as Staff).userId;
    if (!counterpartId) {
      return { primary: { subject, record, requireUnlinked: true } };
    }

    const counterpartSubject: PhotoSubject = subject.kind === 'users'
      ? { kind: 'staff', id: counterpartId }
      : { kind: 'users', id: counterpartId };
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const linked = await this.dynamoDBClient.getItem<SubjectRecord>(client, context.tenantId, this.entityKey(counterpartSubject), true);
    const backRef = counterpartSubject.kind === 'staff' ? (linked as Staff | null)?.userId : (linked as User | null)?.staffId;
    if (!linked || backRef !== subject.id) {
      throw new ConflictException({
        code: 'PHOTO_LINK_CONFLICT',
        message: 'The linked user and staff records changed or are out of sync; reload and try again',
      });
    }

    if (mode === 'publish' && counterpartSubject.kind === 'staff' && !isEligibleStaffForPhotoMirror(linked as Staff)) {
      return {
        primary: { subject, record, requireUnlinked: false },
        ineligibleStaffFence: { subject: counterpartSubject, record: linked as Staff },
      };
    }

    return {
      primary: { subject, record },
      counterpart: { subject: counterpartSubject, record: linked },
    };
  }

  private targetCondition(
    subject: PhotoSubject,
    record: SubjectRecord,
    requireUnlinked: boolean | undefined,
    counterpartId: string | undefined,
    suffix: string,
  ): { ConditionExpression: string; ExpressionAttributeNames: Record<string, string>; ExpressionAttributeValues: Record<string, unknown> } {
    const linkField = subject.kind === 'users' ? 'staffId' : 'userId';
    const ver = versionCondition(record.version, suffix);
    const clauses = ['attribute_exists(entityKey)', ver.ConditionExpression];
    const names = { ...ver.ExpressionAttributeNames };
    const values: Record<string, unknown> = { ...ver.ExpressionAttributeValues };

    if (requireUnlinked) {
      clauses.push(`attribute_not_exists(#link_${suffix})`);
      names[`#link_${suffix}`] = linkField;
    } else if (counterpartId) {
      clauses.push(`#link_${suffix} = :link_${suffix}`);
      names[`#link_${suffix}`] = linkField;
      values[`:link_${suffix}`] = counterpartId;
    }

    return {
      ConditionExpression: clauses.join(' AND '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    };
  }

  private async writeTargets(
    resolved: ResolvedTargets,
    expression: string,
    values: Record<string, unknown>,
    names: Record<string, string>,
    context: RequestContext,
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const { primary, counterpart, ineligibleStaffFence } = resolved;
    const primaryCond = this.targetCondition(
      primary.subject,
      primary.record,
      primary.requireUnlinked,
      counterpart?.subject.id
        ?? ineligibleStaffFence?.subject.id
        ?? (primary.subject.kind === 'users' ? (primary.record as User).staffId : (primary.record as Staff).userId),
      'p',
    );

    try {
      await withTransientRetry(async () => {
        if (!counterpart && !ineligibleStaffFence) {
          await this.dynamoDBClient.updateItem(
            client,
            context.tenantId,
            this.entityKey(primary.subject),
            expression,
            { ...values, ...primaryCond.ExpressionAttributeValues },
            primaryCond.ConditionExpression,
            { ...names, ...primaryCond.ExpressionAttributeNames },
          );
          return;
        }
        const table = this.dynamoDBClient.getTableName();
        const primaryUpdate = {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: this.entityKey(primary.subject) },
            UpdateExpression: expression,
            ConditionExpression: primaryCond.ConditionExpression,
            ExpressionAttributeNames: { ...names, ...primaryCond.ExpressionAttributeNames },
            ExpressionAttributeValues: { ...values, ...primaryCond.ExpressionAttributeValues },
          },
        };

        if (ineligibleStaffFence) {
          const fenceCond = this.targetCondition(
            ineligibleStaffFence.subject,
            ineligibleStaffFence.record,
            false,
            primary.subject.id,
            'f',
          );
          await this.dynamoDBClient.transactWrite(client, [
            primaryUpdate,
            {
              ConditionCheck: {
                TableName: table,
                Key: { tenantId: context.tenantId, entityKey: this.entityKey(ineligibleStaffFence.subject) },
                ConditionExpression: `${fenceCond.ConditionExpression} AND (attribute_not_exists(employmentStatus) OR employmentStatus <> :active_f OR attribute_exists(archivedAt))`,
                ExpressionAttributeNames: fenceCond.ExpressionAttributeNames,
                ExpressionAttributeValues: { ...fenceCond.ExpressionAttributeValues, ':active_f': 'active' },
              },
            },
          ]);
          return;
        }

        const counterpartCond = this.targetCondition(counterpart!.subject, counterpart!.record, false, primary.subject.id, 'c');
        await this.dynamoDBClient.transactWrite(client, [
          primaryUpdate,
          {
            Update: {
              TableName: table,
              Key: { tenantId: context.tenantId, entityKey: this.entityKey(counterpart!.subject) },
              UpdateExpression: expression,
              ConditionExpression: counterpartCond.ConditionExpression,
              ExpressionAttributeNames: { ...names, ...counterpartCond.ExpressionAttributeNames },
              ExpressionAttributeValues: { ...values, ...counterpartCond.ExpressionAttributeValues },
            },
          },
        ]);
      });
    } catch (err) {
      throwMappedDdbWriteError(
        err,
        'PHOTO_CONFLICT',
        'The profile photo or account link changed while saving; reload and try again',
      );
    }
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
