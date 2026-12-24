import { DeleteObjectCommand, ListObjectVersionsCommand, type S3Client } from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';
import { decodeKey, documentKey, DocumentObjectStorage, newOutboxItem, queryEveryPage, thumbnailKey, type OutboxItem } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

export const COLLECTOR_PHOTO_CHECK = 'COLLECTOR_PHOTO_CHECK';
export const COLLECTOR_PHOTO_KEEP_DAYS = 30;
const RECHECK_DAYS = 7;
const DAY_MS = 86_400_000;
const LEFT = new Set(['inactive', 'graduated', 'transferred', 'withdrawn']);
const ID = /^[A-Za-z0-9-]+$/;

export interface CollectorPhotoCheck extends Record<string, unknown> {
  schoolId: string;
  studentId: string;
  photoUploadId: string;
  /** The last day the collector was named for, so it is still known once the row has expired. */
  lastValidOn?: string;
  goneSince?: string;
  leftSince?: string;
}

interface PhotoHolder {
  entityKey: string;
  collectorId: string;
  kind: 'standing' | 'dated';
  validOn?: string[];
  isActive?: boolean;
  updatedAt: string;
  photoVersion?: string;
}

/** The outbox item that looks at one collector photo at `dueAt`. Keyed by the full time: a check due later the same day must not collide with the one being handled. */
export function photoCheckItem(tenantId: string, payload: CollectorPhotoCheck, dueAt: Date): OutboxItem<CollectorPhotoCheck> & { ttl: number } {
  const at = dueAt.toISOString();
  const item = newOutboxItem<CollectorPhotoCheck>(tenantId, COLLECTOR_PHOTO_CHECK, payload, new Date(), `collector-photo:${payload.photoUploadId}:${at}`);
  return { ...item, nextAttemptAt: at, gsi15sk: at, ttl: Math.floor(dueAt.getTime() / 1000) + COLLECTOR_PHOTO_KEEP_DAYS * 86_400 };
}

/**
 * #2431 — a collector's photo is deleted 30 days after the collector is removed
 * (or their named days end) or the student leaves, whichever comes first; a
 * staged photo nobody used, 30 days after it is found unused. Each photo has
 * one chain of outbox checks, so nothing scans the table or the bucket.
 *
 * The file's key is built here from ids and ends in `collector/…`, never taken
 * from a row, and the worker's role may delete nothing outside that folder.
 * The bucket is versioned, so every version is deleted, not just hidden.
 */
export class CollectorPhotoRetention {
  private readonly logger = new Logger(CollectorPhotoRetention.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly s3: Pick<S3Client, 'send'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(item: OutboxItem): Promise<void> {
    const p = item.payload as CollectorPhotoCheck;
    const { schoolId, studentId, photoUploadId } = p;
    if (![item.tenantId, schoolId, studentId, photoUploadId].every((id) => typeof id === 'string' && ID.test(id))) {
      this.logger.error({ action: 'collectors.photo_retention.malformed', outboxKey: item.entityKey });
      return;
    }
    try {
      await this.check(item.tenantId, p);
    } catch (error) {
      this.logger.error({ action: 'collectors.photo_retention.failed', photoUploadId, error: (error as Error).message });
      await this.schedule(item.tenantId, p, new Date(this.now().getTime() + DAY_MS));
    }
  }

  private async check(tenantId: string, p: CollectorPhotoCheck): Promise<void> {
    const { schoolId, studentId, photoUploadId } = p;
    const client = this.ddb.getSystemClient();
    const now = this.now();
    const [student, rows] = await Promise.all([
      this.ddb.getItem<Student>(client, tenantId, EntityKeyBuilder.student(studentId)),
      queryEveryPage<PhotoHolder>(async (startKey, pageSize) => {
        const page = await this.ddb.query<PhotoHolder>(client, tenantId, `COLLECTOR#${schoolId}#${studentId}#`, undefined, undefined, undefined, pageSize, startKey);
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      }, 200),
    ]);
    const holder = rows.find((r) => r.photoVersion === photoUploadId);
    const next: CollectorPhotoCheck = { schoolId, studentId, photoUploadId };

    let gone: string | undefined;
    if (!holder) gone = p.goneSince ?? p.lastValidOn ?? now.toISOString();
    else if (holder.isActive === false) gone = holder.updatedAt;
    else if (holder.kind === 'dated' && holder.validOn?.length) {
      const last = [...holder.validOn].sort()[holder.validOn.length - 1];
      next.lastValidOn = last;
      if (last < now.toISOString().slice(0, 10)) gone = last;
    }
    if (!holder) Object.assign(next, { goneSince: gone, ...(p.lastValidOn && { lastValidOn: p.lastValidOn }) });

    let left: string | undefined;
    if (!student || LEFT.has(student.status) || student.primarySchoolId !== schoolId) {
      left = student?.withdrawalDate ?? p.leftSince ?? now.toISOString();
      next.leftSince = left;
    }

    const since = [gone, left].filter((d): d is string => !!d).sort()[0];
    const due = since ? Date.parse(since) + COLLECTOR_PHOTO_KEEP_DAYS * DAY_MS : undefined;
    if (due === undefined || due > now.getTime()) {
      await this.schedule(tenantId, next, new Date(Math.min(due ?? Infinity, now.getTime() + RECHECK_DAYS * DAY_MS)));
      return;
    }

    const deleted = await this.deleteFile(documentKey({ tenantId, schoolId, ownerType: 'collector', ownerId: studentId, documentId: photoUploadId, version: 1 }));
    if (!deleted && !holder) return;
    const context = { tenantId, userId: 'system', role: 'system', jwtToken: '' } as RequestContext;
    await this.audit.commit(client, context, holder ? [{ Update: {
      TableName: this.ddb.getTableName(),
      Key: { tenantId, entityKey: holder.entityKey },
      UpdateExpression: 'REMOVE photoKey, photoVersion',
      ConditionExpression: 'photoVersion = :photo',
      ExpressionAttributeValues: { ':photo': photoUploadId },
    } }] : [], [{
      schoolId, action: 'STUDENT_COLLECTOR_PHOTO_DELETED', target: { type: 'student_collector', id: holder?.collectorId ?? photoUploadId }, after: { studentId },
    }]);
  }

  /** Every version and delete marker of the original and its 96px copy; returns how many there were. */
  private async deleteFile(originalKey: string): Promise<number> {
    const Bucket = DocumentObjectStorage.bucket();
    const Prefix = originalKey.slice(0, originalKey.lastIndexOf('/') + 1);
    const mine = new Set([originalKey, thumbnailKey(originalKey)]);
    const found: Array<{ Key: string; VersionId?: string }> = [];
    let KeyMarker: string | undefined;
    let VersionIdMarker: string | undefined;
    do {
      const page = await this.s3.send(new ListObjectVersionsCommand({ Bucket, Prefix, KeyMarker, VersionIdMarker }));
      for (const v of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
        if (v.Key && mine.has(v.Key)) found.push({ Key: v.Key, VersionId: v.VersionId });
      }
      KeyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
      VersionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
    } while (KeyMarker);
    for (const v of found) await this.s3.send(new DeleteObjectCommand({ Bucket, Key: v.Key, VersionId: v.VersionId }));
    return found.length;
  }

  private async schedule(tenantId: string, payload: CollectorPhotoCheck, dueAt: Date): Promise<void> {
    try {
      await this.ddb.putItem(this.ddb.getSystemClient(), photoCheckItem(tenantId, payload, dueAt), 'attribute_not_exists(entityKey)');
    } catch (error) {
      if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') throw error;
    }
  }
}
