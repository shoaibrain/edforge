import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  academicFlagOn,
  decodeKey,
  DocumentObjectStorage,
  documentKey,
  localIsoDate,
  queryEveryPage,
  sniffContentType,
  statusFromScan,
  THUMBNAIL_MAX_BYTES,
  thumbnailKey,
  UPLOAD_URL_SECONDS,
} from '@app/common-utils';
import {
  COLLECTOR_DAYS_AHEAD,
  type CollectorDto,
  type CollectorKind,
  type CollectorPhotoUploadResponseDto,
  type CollectorRequestsResponseDto,
  type CreateCollectorDto,
  type CreateCollectorPhotoUploadDto,
  type CreateCollectorResponseDto,
  type CreateNeverHandToDto,
  type FriendCandidatesResponseDto,
  type GateCollectorsResponseDto,
  type NeverHandToDto,
  type NeverHandToHandoverDto,
  type StudentCollectorsResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { ResidentialKeys, type ResidencyRow } from '../residential/residential.service';
import { TransportKeys } from '../transport/transport-rules';
import type { TransportRider, TransportRoute } from '../transport/transport.service';
import { photoCheckItem } from './collector-photo-retention';

/** Stored status: `needsOfficeCheck` is never stored, it is worked out against the never-hand-to list on every read. */
type StoredStatus = 'active' | 'awaitingAcceptance';

export interface CollectorRow extends BaseEntity {
  entityType: 'STUDENT_COLLECTOR';
  collectorId: string;
  schoolId: string;
  studentId: string;
  name: string;
  relationship: string;
  kind: CollectorKind;
  validOn?: string[];
  status: StoredStatus;
  otherFamilyStudentId?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  photoVersion?: string;
  photoKey?: string;
  addedBy: { userId: string; name: string; relation: string };
  isActive: boolean;
  removedAt?: string;
  removedBy?: string;
  ttl?: number;
}

export interface NeverHandToRow extends BaseEntity {
  entityType: 'STUDENT_NEVER_HAND_TO';
  entryId: string;
  schoolId: string;
  studentId: string;
  name: string;
  contactId?: string;
  note?: string;
  isActive: boolean;
  removedAt?: string;
  removedBy?: string;
}

interface CollectorAskRow {
  entityKey: string;
  studentId: string;
  collectorId: string;
}

interface PhotoUploadRow extends BaseEntity {
  entityType: 'STUDENT_COLLECTOR_PHOTO_UPLOAD';
  photoUploadId: string;
  schoolId: string;
  studentId: string;
  storageKey: string;
  fileType: 'image/jpeg' | 'image/png';
  fileSize: number;
  uploadedBy: string;
  usedBy?: string;
  ttl: number;
}

interface FriendTokensRow extends BaseEntity {
  entityType: 'STUDENT_COLLECTOR_FRIENDS';
  schoolId: string;
  studentId: string;
  tokens: Record<string, string>;
  expiresAt: string;
  ttl: number;
}

interface IdempotencyRow { collectorId: string }

/** What the people who hand a child over see: who counts that day, and the faces they must not hand the child to. */
export interface RiderCollectors {
  items: CollectorDto[];
  neverHandTo: NeverHandToHandoverDto[];
}

export const CollectorKeys = {
  collector: (schoolId: string, studentId: string, collectorId: string) => `COLLECTOR#${schoolId}#${studentId}#${collectorId}`,
  collectorPrefix: (schoolId: string, studentId: string) => `COLLECTOR#${schoolId}#${studentId}#`,
  neverHandTo: (schoolId: string, studentId: string, entryId: string) => `NEVER_HAND_TO#${schoolId}#${studentId}#${entryId}`,
  neverHandToPrefix: (schoolId: string, studentId: string) => `NEVER_HAND_TO#${schoolId}#${studentId}#`,
  /** A pointer under the other family's child, so that family can find the entries waiting for it. */
  ask: (schoolId: string, otherStudentId: string, collectorId: string) => `COLLECTOR_ASK#${schoolId}#${otherStudentId}#${collectorId}`,
  askPrefix: (schoolId: string, otherStudentId: string) => `COLLECTOR_ASK#${schoolId}#${otherStudentId}#`,
  photoUpload: (schoolId: string, studentId: string, photoUploadId: string) => `COLLECTOR_PHOTO#${schoolId}#${studentId}#${photoUploadId}`,
  friends: (schoolId: string, studentId: string, batchId: string) => `COLLECTOR_FRIENDS#${schoolId}#${studentId}#${batchId}`,
  /** The adder and their key, hashed, so a key never sits in a row key as typed. */
  idempotency: (schoolId: string, studentId: string, userId: string, key: string) =>
    `COLLECTOR_IDEM#${schoolId}#${studentId}#${createHash('sha256').update(`${userId}\n${key}`).digest('hex')}`,
};

/** Whole-school administration: the same leaders the residential gate admits. */
const ADMIN_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
/** Dated rows stay readable for the audit trail this long after their last date, then DynamoDB removes them. */
const TTL_DAYS_AFTER = 2;
const DAY_SECONDS = 24 * 60 * 60;
/** Most classmates a friend-candidates answer lists. */
const MAX_CANDIDATES = 300;

type CallerKind = 'guardian' | 'admin' | 'warden';
interface Caller { kind: CallerKind; role: string }

/** A photo read: the scanner's 96px copy, or a redirect to a short signed read of the original. */
export type CollectorPhotoAnswer =
  | { kind: 'bytes'; bytes: Buffer; contentType: 'image/jpeg'; version: string }
  | { kind: 'redirect'; url: string; version: string };

/**
 * #2431 — who may collect a student, and who must never be handed the student.
 * A guardian reads their own child and adds dated collectors; the school
 * administration reads the whole school and keeps the standing list and the
 * never-hand-to list; a warden reads the boarders of their residences. The bus
 * crew reads riders through `listCollectorsForRiders`, the gate through
 * `gate`. No read carries a phone number or an email.
 *
 * Never-hand-to reaches the administration in full and the people who hand a
 * child over as a name and photo; a guardian never sees it. A collector who
 * matches an entry (by contact id, or by name once normalised) is left out of
 * every hand-over read and shows to the guardian and the administration as
 * `needsOfficeCheck`, with no reason. A student who is not the caller's is
 * 404. Off (404) until `acadCollectors` is on.
 */
@Injectable()
export class CollectorsService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly wardens: ResidentialWardensService,
    private readonly audit: AcademicAuditService,
    private readonly storage: DocumentObjectStorage,
  ) {}

  async list(schoolId: string, studentId: string, context: RequestContext): Promise<StudentCollectorsResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    const client = await this.client(context);
    const student = await this.student(client, schoolId, studentId, context);
    const today = await this.today(context);
    const [rows, never] = await Promise.all([
      this.collectorRows(client, schoolId, studentId, context),
      this.neverHandToRows(client, schoolId, studentId, context),
    ]);
    const all = [...guardianCollectors(student), ...rows.filter((r) => counts(r, today)).map((r) => entry(r, student))].map((c) => checked(c, never));
    if (caller.kind === 'warden') {
      return {
        studentId,
        items: all.filter((c) => c.status !== 'needsOfficeCheck').map(stripContact),
        neverHandTo: never.map((n) => ({ entryId: n.entryId, name: n.name })),
      };
    }
    return {
      studentId,
      items: all.map(stripContact),
      ...(caller.kind === 'admin' ? { neverHandTo: never.map(toNeverDto) } : {}),
    };
  }

  async add(schoolId: string, studentId: string, dto: CreateCollectorDto, context: RequestContext): Promise<CreateCollectorResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind === 'warden') throw notAllowed('Only a guardian or the school administration can add a collector');
    if (dto.kind === 'standing' && caller.kind !== 'admin') {
      throw notAllowed('A guardian adds collectors for named days; the school office keeps the standing list');
    }
    if (dto.otherFamilyStudentId && caller.kind !== 'admin') {
      throw notAllowed('Pick the other family from the classmates list');
    }
    const client = await this.client(context);
    const idemKey = CollectorKeys.idempotency(schoolId, studentId, context.userId, dto.idempotencyKey);
    const first = await this.firstAnswer(client, schoolId, studentId, idemKey, context);
    if (first) return first;

    const student = await this.student(client, schoolId, studentId, context);
    const today = await this.today(context);

    let validOn: string[] | undefined;
    if (dto.kind === 'dated') {
      validOn = [...new Set(dto.validOn ?? [today])].sort();
      const last = addDays(today, COLLECTOR_DAYS_AHEAD);
      if (validOn.some((d) => d < today || d > last)) {
        throw new BadRequestException({ code: 'COLLECTOR_DAY_OUT_OF_RANGE', message: `Each date is today or a day up to ${COLLECTOR_DAYS_AHEAD} days ahead`, meta: { today } });
      }
    }

    let otherFamilyStudentId = dto.otherFamilyStudentId;
    if (dto.friendCandidateToken) otherFamilyStudentId = await this.candidateFromToken(client, schoolId, studentId, dto.friendCandidateToken, context);
    if (otherFamilyStudentId) {
      if (otherFamilyStudentId === studentId) throw new BadRequestException({ code: 'COLLECTOR_SAME_FAMILY', message: 'Name the other family by their own child' });
      await this.student(client, schoolId, otherFamilyStudentId, context);
    }

    const collectorId = randomUUID();
    const photo = dto.photoUploadId ? await this.readyPhoto(client, schoolId, studentId, dto.photoUploadId, context) : undefined;

    const [existing, never] = await Promise.all([
      this.collectorRows(client, schoolId, studentId, context),
      this.neverHandToRows(client, schoolId, studentId, context),
    ]);
    const alreadyChosen = validOn ? existing.filter((r) => sharesDate(r, validOn!, today) && r.addedBy.userId !== context.userId) : [];

    const now = new Date().toISOString();
    const ttl = validOn ? epochSeconds(addDays(validOn[validOn.length - 1], TTL_DAYS_AFTER)) : undefined;
    const row: CollectorRow = {
      tenantId: context.tenantId,
      entityKey: CollectorKeys.collector(schoolId, studentId, collectorId),
      entityType: 'STUDENT_COLLECTOR',
      collectorId,
      schoolId,
      studentId,
      name: dto.name,
      relationship: dto.relationship,
      kind: dto.kind,
      ...(validOn ? { validOn, ttl } : {}),
      status: otherFamilyStudentId ? 'awaitingAcceptance' : 'active',
      ...(otherFamilyStudentId ? { otherFamilyStudentId } : {}),
      ...(photo ? { photoVersion: photo.photoUploadId, photoKey: photo.storageKey } : {}),
      addedBy: { userId: context.userId, ...(await this.adder(caller, student, context)) },
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    const table = this.dynamoDb.getTableName();
    const items: Parameters<AcademicAuditService['commit']>[2] = [
      { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Put: {
          TableName: table,
          Item: { tenantId: context.tenantId, entityKey: idemKey, entityType: 'STUDENT_COLLECTOR_IDEMPOTENCY', collectorId, ttl: epochSeconds(today) + 2 * DAY_SECONDS },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      },
    ];
    if (photo) {
      items.push({
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: photo.entityKey },
          UpdateExpression: 'SET usedBy = :id',
          ConditionExpression: 'attribute_not_exists(usedBy)',
          ExpressionAttributeValues: { ':id': collectorId },
        },
      });
    }
    if (otherFamilyStudentId) {
      items.push({
        Put: {
          TableName: table,
          Item: {
            tenantId: context.tenantId,
            entityKey: CollectorKeys.ask(schoolId, otherFamilyStudentId, collectorId),
            entityType: 'STUDENT_COLLECTOR_ASK',
            schoolId, studentId, collectorId,
            ...(ttl ? { ttl } : {}),
            createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
          },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
    }
    const dtoOut = checked(entry(row, student), never);
    try {
      await this.audit.commit(client, context, items, [{
        schoolId,
        action: 'STUDENT_COLLECTOR_ADDED',
        target: { type: 'student_collector', id: collectorId },
        after: {
          studentId, kind: row.kind, validOn: row.validOn, status: row.status, otherFamilyStudentId,
          withheld: dtoOut.status === 'needsOfficeCheck', photo: !!photo, alreadyChosenIds: alreadyChosen.map((c) => c.collectorId),
        },
        ...(ttl ? { ttl } : {}),
      }]);
    } catch (error) {
      const again = (error as { name?: string }).name === 'TransactionCanceledException'
        ? await this.firstAnswer(client, schoolId, studentId, idemKey, context)
        : null;
      if (again) return again;
      throw error;
    }
    return { collector: stripContact(dtoOut), alreadyChosen: alreadyChosen.map((r) => stripContact(checked(entry(r, student), never))) };
  }

  /** A staging target for a new person's photo; the scanner checks it and strips its metadata before anyone can read it. */
  async createPhotoUpload(schoolId: string, studentId: string, dto: CreateCollectorPhotoUploadDto, context: RequestContext): Promise<CollectorPhotoUploadResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind === 'warden') throw notAllowed('Only a guardian or the school administration can add a collector');
    const client = await this.client(context);
    await this.student(client, schoolId, studentId, context);
    const photoUploadId = randomUUID();
    const now = new Date().toISOString();
    const row: PhotoUploadRow = {
      tenantId: context.tenantId,
      entityKey: CollectorKeys.photoUpload(schoolId, studentId, photoUploadId),
      entityType: 'STUDENT_COLLECTOR_PHOTO_UPLOAD',
      photoUploadId, schoolId, studentId,
      storageKey: documentKey({ tenantId: context.tenantId, schoolId, ownerType: 'collector', ownerId: studentId, documentId: photoUploadId, version: 1 }),
      fileType: dto.fileType,
      fileSize: dto.fileSize,
      uploadedBy: context.userId,
      ttl: Math.floor(Date.now() / 1000) + DAY_SECONDS,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    await this.dynamoDb.putItem(client, row, 'attribute_not_exists(entityKey)');
    // The photo's deletion is scheduled before anything can be uploaded (collector-photo-retention).
    await this.dynamoDb.putItem(client, photoCheckItem(context.tenantId, { schoolId, studentId, photoUploadId }, new Date(Date.now() + 2 * DAY_SECONDS * 1000)), 'attribute_not_exists(entityKey)');
    const uploadUrl = await this.storage.uploadUrl(context.jwtToken, row.storageKey, row.fileType, row.fileSize);
    return { photoUploadId, uploadUrl, uploadExpiresIn: UPLOAD_URL_SECONDS };
  }

  /** The collector's photo for the same callers as `list`; a warden only for a collector the hand-over view shows. */
  async readPhoto(schoolId: string, studentId: string, collectorId: string, size: '96' | undefined, context: RequestContext): Promise<CollectorPhotoAnswer> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, studentId, collectorId));
    if (!row || row.isActive === false || !row.photoKey || !row.photoVersion) throw photoNotFound();
    if (caller.kind === 'warden') {
      const never = await this.neverHandToRows(client, schoolId, studentId, context);
      const student = await this.student(client, schoolId, studentId, context);
      if (checked(entry(row, student), never).status === 'needsOfficeCheck') throw photoNotFound();
    }
    return this.photoAnswer(client, schoolId, studentId, row, size, context);
  }

  /**
   * The same photo for a hand-over read the caller has already admitted
   * (my-trips for its crew): nothing but the flag is checked here, and a
   * withheld collector has no photo.
   */
  async readPhotoForHandover(schoolId: string, studentId: string, collectorId: string, size: '96' | undefined, context: RequestContext): Promise<CollectorPhotoAnswer> {
    await this.assertOn(context);
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, studentId, collectorId));
    if (!row || row.isActive === false || !row.photoKey || !row.photoVersion) throw photoNotFound();
    const never = await this.neverHandToRows(client, schoolId, studentId, context);
    const student = await this.student(client, schoolId, studentId, context);
    if (checked(entry(row, student), never).status === 'needsOfficeCheck') throw photoNotFound();
    return this.photoAnswer(client, schoolId, studentId, row, size, context);
  }

  /** A guardian or the administration accepts an entry that names their family. */
  async accept(schoolId: string, studentId: string, collectorId: string, context: RequestContext): Promise<CollectorDto> {
    await this.assertOn(context);
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, studentId, collectorId));
    if (!row || row.isActive === false || !row.otherFamilyStudentId) throw collectorNotFound(collectorId);
    const caller = await this.callerFor(schoolId, row.otherFamilyStudentId, context).catch(() => null);
    if (!caller || caller.kind === 'warden') throw collectorNotFound(collectorId);
    const never = await this.neverHandToRows(client, schoolId, studentId, context);
    if (row.status === 'active') return stripContact(checked(toDto(row), never));
    const today = await this.today(context);
    if (!counts(row, today)) throw new ConflictException({ code: 'COLLECTOR_DAY_PASSED', message: 'The days this collector was for have passed' });

    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    await this.audit.commit(client, context, [{
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET #status = :active, acceptedAt = :now, acceptedBy = :by, updatedAt = :now, updatedBy = :by, #version = #version + :inc',
        ConditionExpression: '#status = :awaiting AND isActive = :live',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: { ':active': 'active', ':awaiting': 'awaitingAcceptance', ':live': true, ':now': now, ':by': context.userId, ':inc': 1 },
      },
    }, {
      Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: CollectorKeys.ask(schoolId, row.otherFamilyStudentId, collectorId) } },
    }], [{
      schoolId,
      action: 'STUDENT_COLLECTOR_ACCEPTED',
      target: { type: 'student_collector', id: collectorId },
      before: { status: row.status },
      after: { status: 'active', studentId },
      ...(row.ttl ? { ttl: row.ttl } : {}),
    }]);
    return stripContact(checked(toDto({ ...row, status: 'active', acceptedAt: now, acceptedBy: context.userId }), never));
  }

  async remove(schoolId: string, studentId: string, collectorId: string, context: RequestContext): Promise<void> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind === 'warden') throw notAllowed('Only a guardian or the school administration can remove a collector');
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, studentId, collectorId));
    if (!row || row.isActive === false) throw collectorNotFound(collectorId);
    if (row.kind === 'standing' && caller.kind !== 'admin') throw notAllowed('Only the school office changes the standing list');

    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    const items: Parameters<AcademicAuditService['commit']>[2] = [{
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET isActive = :off, removedAt = :now, removedBy = :by, updatedAt = :now, updatedBy = :by, #version = #version + :inc',
        ConditionExpression: 'isActive = :live',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':off': false, ':live': true, ':now': now, ':by': context.userId, ':inc': 1 },
      },
    }];
    if (row.otherFamilyStudentId && row.status === 'awaitingAcceptance') {
      items.push({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: CollectorKeys.ask(schoolId, row.otherFamilyStudentId, collectorId) } } });
    }
    await this.audit.commit(client, context, items, [{
      schoolId,
      action: 'STUDENT_COLLECTOR_REMOVED',
      target: { type: 'student_collector', id: collectorId },
      before: { studentId, kind: row.kind, validOn: row.validOn, status: row.status },
      ...(row.ttl ? { ttl: row.ttl } : {}),
    }]);
  }

  async addNeverHandTo(schoolId: string, studentId: string, dto: CreateNeverHandToDto, context: RequestContext): Promise<NeverHandToDto> {
    await this.assertOn(context);
    await this.assertAdmin(schoolId, studentId, context);
    const client = await this.client(context);
    await this.student(client, schoolId, studentId, context);
    const now = new Date().toISOString();
    const entryId = randomUUID();
    const row: NeverHandToRow = {
      tenantId: context.tenantId,
      entityKey: CollectorKeys.neverHandTo(schoolId, studentId, entryId),
      entityType: 'STUDENT_NEVER_HAND_TO',
      entryId, schoolId, studentId,
      name: dto.name,
      ...(dto.contactId ? { contactId: dto.contactId } : {}),
      ...(dto.note ? { note: dto.note } : {}),
      isActive: true,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }], [{
      schoolId, action: 'STUDENT_NEVER_HAND_TO_ADDED', target: { type: 'student_never_hand_to', id: entryId }, after: { studentId, byContact: !!dto.contactId },
    }]);
    return toNeverDto(row);
  }

  async removeNeverHandTo(schoolId: string, studentId: string, entryId: string, context: RequestContext): Promise<void> {
    await this.assertOn(context);
    await this.assertAdmin(schoolId, studentId, context);
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<NeverHandToRow>(client, context.tenantId, CollectorKeys.neverHandTo(schoolId, studentId, entryId));
    if (!row || row.isActive === false) throw new NotFoundException({ code: 'NEVER_HAND_TO_NOT_FOUND', message: 'No such entry', meta: { entryId } });
    const now = new Date().toISOString();
    await this.audit.commit(client, context, [{
      Update: {
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET isActive = :off, removedAt = :now, removedBy = :by, updatedAt = :now, updatedBy = :by, #version = #version + :inc',
        ConditionExpression: 'isActive = :live',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':off': false, ':live': true, ':now': now, ':by': context.userId, ':inc': 1 },
      },
    }], [{
      schoolId, action: 'STUDENT_NEVER_HAND_TO_REMOVED', target: { type: 'student_never_hand_to', id: entryId }, before: { studentId, name: row.name },
    }]);
  }

  /** Entries on other students that name this student's family and still wait for its acceptance. */
  async requests(schoolId: string, studentId: string, context: RequestContext): Promise<CollectorRequestsResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind === 'warden') throw notAllowed('Only a guardian or the school administration can see these requests');
    const client = await this.client(context);
    const today = await this.today(context);
    const asks = await this.rows<CollectorAskRow>(client, context, CollectorKeys.askPrefix(schoolId, studentId));
    const items: CollectorRequestsResponseDto['items'] = [];
    for (const ask of asks) {
      const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, ask.studentId, ask.collectorId));
      if (!row || row.otherFamilyStudentId !== studentId || row.status !== 'awaitingAcceptance' || !counts(row, today)) continue;
      const child = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(ask.studentId));
      if (!child) continue;
      items.push({ studentId: ask.studentId, studentFirstName: child.firstName, collector: stripContact(toDto(row)) });
    }
    return { items };
  }

  /**
   * The students in the child's own classrooms this school year, for a
   * guardian naming another family. Each answer issues fresh tokens that
   * stand for those students for one day, for this child's guardians only.
   */
  async friendCandidates(schoolId: string, studentId: string, context: RequestContext): Promise<FriendCandidatesResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind !== 'guardian') throw notAllowed('Only the child\'s guardians pick from classmates');
    const client = await this.client(context);
    await this.student(client, schoolId, studentId, context);
    const own = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await this.dynamoDb.queryGSI<SectionEnrollment>(
        client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
        'isActive = :isActive AND tenantId = :tenantId AND schoolId = :schoolId',
        { ':isActive': true, ':tenantId': context.tenantId, ':schoolId': schoolId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const year = own.reduce<SectionEnrollment | undefined>((latest, m) => (!latest || m.enrolledAt > latest.enrolledAt ? m : latest), undefined)?.academicYearId;
    const sectionIds = [...new Set(own.filter((m) => m.academicYearId === year).map((m) => m.sectionId))];
    const classmateIds = new Set<string>();
    for (const sectionId of sectionIds) {
      const members = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
        const page = await this.dynamoDb.queryGSI<SectionEnrollment>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `SEC_ENROLL#${sectionId}#`, 'begins_with',
          'isActive = :isActive', { ':isActive': true }, undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      });
      for (const m of members) if (m.studentId !== studentId) classmateIds.add(m.studentId);
    }
    const classmates = (await Promise.all([...classmateIds].slice(0, MAX_CANDIDATES).map((id) =>
      this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(id)))))
      .filter((s): s is Student => !!s && s.status !== 'inactive' && s.primarySchoolId === schoolId)
      .sort((a, b) => a.firstName.localeCompare(b.firstName) || a.lastName.localeCompare(b.lastName));

    const batchId = randomBytes(9).toString('base64url');
    const tokens: Record<string, string> = {};
    const items = classmates.map((s) => {
      const candidateToken = `${batchId}.${randomBytes(12).toString('base64url')}`;
      tokens[candidateToken] = s.studentId;
      return { candidateToken, firstName: s.firstName, lastInitial: (s.lastName ?? '').trim().charAt(0).toUpperCase() };
    });
    if (items.length) {
      const now = new Date();
      const row: FriendTokensRow = {
        tenantId: context.tenantId,
        entityKey: CollectorKeys.friends(schoolId, studentId, batchId),
        entityType: 'STUDENT_COLLECTOR_FRIENDS',
        schoolId, studentId, tokens,
        expiresAt: new Date(now.getTime() + DAY_SECONDS * 1000).toISOString(),
        ttl: Math.floor(now.getTime() / 1000) + DAY_SECONDS,
        createdAt: now.toISOString(), createdBy: context.userId, updatedAt: now.toISOString(), updatedBy: context.userId, version: 1,
      };
      await this.dynamoDb.putItem(client, row, 'attribute_not_exists(entityKey)');
    }
    return { items };
  }

  /**
   * For the bus crew's trip view: per rider, the collectors who count on
   * `date` and are not withheld, and the never-hand-to names and photos. The
   * caller (my-trips) has already decided the crew member works the trip.
   * Empty while the flag is off.
   */
  async listCollectorsForRiders(schoolId: string, studentIds: string[], date: string, context: RequestContext): Promise<Record<string, RiderCollectors>> {
    if (!(await academicFlagOn('acadCollectors', context.tenantId))) return {};
    const client = await this.client(context);
    const out: Record<string, RiderCollectors> = {};
    await Promise.all([...new Set(studentIds)].map(async (studentId) => {
      out[studentId] = await this.handover(client, schoolId, studentId, date, context);
    }));
    return out;
  }

  /**
   * The gate's afternoon: every rider on every active route of the school with
   * the hand-over view for `date` (default today). The school administration
   * only. Off (404) unless both `acadCollectors` and `acadTransport` are on.
   */
  async gate(schoolId: string, date: string | undefined, context: RequestContext): Promise<GateCollectorsResponseDto> {
    await this.assertOn(context);
    if (!(await academicFlagOn('acadTransport', context.tenantId))) {
      throw new NotFoundException({ code: 'TRANSPORT_DISABLED', message: 'Transport is not turned on for this school' });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (!role || !ADMIN_ROLES.has(role) || scope.type !== 'school') throw notAllowed('Only the school administration reads the gate list');
    const client = await this.client(context);
    const day = date ?? (await this.today(context));
    const routes = (await this.rows<TransportRoute>(client, context, TransportKeys.routePrefix(schoolId))).filter((r) => r.isActive);
    const items: GateCollectorsResponseDto['items'] = [];
    for (const route of routes) {
      const riders = (await this.rows<TransportRider>(client, context, TransportKeys.riderPrefix(schoolId, route.routeId))).filter((r) => r.startsOn <= day);
      const views = await Promise.all(riders.map((r) => this.handover(client, schoolId, r.studentId, day, context)));
      riders.forEach((r, i) => items.push({ studentId: r.studentId, routeId: route.routeId, collectors: views[i].items, neverHandTo: views[i].neverHandTo }));
    }
    return { date: day, items };
  }

  private async handover(client: DynamoDBDocumentClient, schoolId: string, studentId: string, date: string, context: RequestContext): Promise<RiderCollectors> {
    const [student, rows, never] = await Promise.all([
      this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId)),
      this.collectorRows(client, schoolId, studentId, context),
      this.neverHandToRows(client, schoolId, studentId, context),
    ]);
    const items = [...guardianCollectors(student ?? undefined), ...rows.filter((r) => r.status === 'active' && counts(r, date, true)).map((r) => entry(r, student ?? undefined))]
      .map((c) => checked(c, never))
      .filter((c) => c.status !== 'needsOfficeCheck')
      .map(stripContact);
    return { items, neverHandTo: never.map((n) => ({ name: n.name })) };
  }

  private async photoAnswer(client: DynamoDBDocumentClient, schoolId: string, studentId: string, row: CollectorRow, size: '96' | undefined, context: RequestContext): Promise<CollectorPhotoAnswer> {
    const version = row.photoVersion!;
    if (size === '96') {
      const key = thumbnailKey(row.photoKey!);
      const bytes = key ? await this.storage.readSmall(context.jwtToken, key, THUMBNAIL_MAX_BYTES) : null;
      if (bytes) return { kind: 'bytes', bytes, contentType: 'image/jpeg', version };
    }
    await this.audit.commit(client, context, [], [{
      schoolId, action: 'STUDENT_COLLECTOR_PHOTO_VIEWED', target: { type: 'student_collector', id: row.collectorId }, after: { studentId },
    }]);
    const url = await this.storage.downloadUrl(context.jwtToken, row.photoKey!, 'collector-photo', true);
    return { kind: 'redirect', url, version };
  }

  /** The upload must be the caller's, unused, scanned clean, and exactly the announced image. */
  private async readyPhoto(client: DynamoDBDocumentClient, schoolId: string, studentId: string, photoUploadId: string, context: RequestContext): Promise<PhotoUploadRow> {
    const upload = await this.dynamoDb.getItem<PhotoUploadRow>(client, context.tenantId, CollectorKeys.photoUpload(schoolId, studentId, photoUploadId));
    if (!upload || upload.uploadedBy !== context.userId || upload.usedBy || upload.ttl * 1000 < Date.now()) {
      throw new NotFoundException({ code: 'COLLECTOR_PHOTO_NOT_FOUND', message: 'No such photo upload', meta: { photoUploadId } });
    }
    const stored = await this.storage.inspect(context.jwtToken, upload.storageKey);
    if (!stored) throw new ConflictException({ code: 'COLLECTOR_PHOTO_NOT_UPLOADED', message: 'The photo has not been uploaded yet' });
    const status = statusFromScan(stored.scan);
    if (status === 'scanning' || status === 'pending') {
      throw new ConflictException({ code: 'COLLECTOR_PHOTO_SCANNING', message: 'The photo is still being checked; send the same request again in a moment' });
    }
    const announced = stored.contentType === upload.fileType && stored.contentLength === upload.fileSize;
    if (status !== 'ready' || !announced || sniffContentType(await this.storage.firstBytes(context.jwtToken, upload.storageKey)) !== upload.fileType) {
      throw new BadRequestException({ code: 'COLLECTOR_PHOTO_REFUSED', message: 'The photo could not be accepted; take another one' });
    }
    return upload;
  }

  private async candidateFromToken(client: DynamoDBDocumentClient, schoolId: string, studentId: string, token: string, context: RequestContext): Promise<string> {
    const batchId = token.split('.')[0];
    const row = batchId ? await this.dynamoDb.getItem<FriendTokensRow>(client, context.tenantId, CollectorKeys.friends(schoolId, studentId, batchId)) : null;
    const candidate = row && row.expiresAt > new Date().toISOString() ? row.tokens?.[token] : undefined;
    if (!candidate) throw new BadRequestException({ code: 'COLLECTOR_FRIEND_TOKEN_INVALID', message: 'That classmate choice has expired; open the list again' });
    return candidate;
  }

  /** The first answer for this adder's key, when there was one. */
  private async firstAnswer(client: DynamoDBDocumentClient, schoolId: string, studentId: string, idemKey: string, context: RequestContext): Promise<CreateCollectorResponseDto | null> {
    const idem = await this.dynamoDb.getItem<IdempotencyRow>(client, context.tenantId, idemKey);
    if (!idem) return null;
    const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, studentId, idem.collectorId));
    if (!row) return null;
    const [existing, never] = await Promise.all([
      this.collectorRows(client, schoolId, studentId, context),
      this.neverHandToRows(client, schoolId, studentId, context),
    ]);
    const today = await this.today(context);
    const alreadyChosen = row.validOn ? existing.filter((r) => r.collectorId !== row.collectorId && sharesDate(r, row.validOn!, today) && r.addedBy.userId !== context.userId) : [];
    const student = await this.student(client, schoolId, studentId, context);
    return { collector: stripContact(checked(entry(row, student), never)), alreadyChosen: alreadyChosen.map((r) => stripContact(checked(entry(r, student), never))) };
  }

  private async callerFor(schoolId: string, studentId: string, context: RequestContext): Promise<Caller> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (role === 'Parent') {
      // A restricted guardian is answered as if the child were not there, as on the bus view.
      if ((await this.dataScope.checkStudentInScope(scope, studentId, context)) && !(await this.isRestricted(studentId, context))) return { kind: 'guardian', role };
      throw studentNotFound(studentId);
    }
    if (role && ADMIN_ROLES.has(role) && scope.type === 'school') {
      if (await this.dataScope.checkStudentInScope(scope, studentId, context)) return { kind: 'admin', role };
      throw studentNotFound(studentId);
    }
    const kept = await this.wardens.wardenOf(context, schoolId);
    if (kept.size && (await this.boardsIn(schoolId, studentId, kept, context))) return { kind: 'warden', role: role ?? 'Staff' };
    throw studentNotFound(studentId);
  }

  private async isRestricted(studentId: string, context: RequestContext): Promise<boolean> {
    const client = await this.client(context);
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    return !student || restrictedUsers(student).has(context.userId);
  }

  private async assertAdmin(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind !== 'admin') throw notAllowed('Only the school administration keeps the never-hand-to list');
  }

  /** The student's live stay is in one of the residences the warden keeps. */
  private async boardsIn(schoolId: string, studentId: string, residenceIds: Set<string>, context: RequestContext): Promise<boolean> {
    const client = await this.client(context);
    const stay = await this.dynamoDb.getItem<{ schoolId: string; residencyId: string }>(client, context.tenantId, ResidentialKeys.studentStay(studentId));
    if (!stay || stay.schoolId !== schoolId) return false;
    const residency = await this.dynamoDb.getItem<ResidencyRow>(client, context.tenantId, ResidentialKeys.residency(schoolId, stay.residencyId));
    return !!residency && residenceIds.has(residency.residenceId);
  }

  private async student(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<Student> {
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.status === 'inactive' || student.primarySchoolId !== schoolId) throw studentNotFound(studentId);
    return student;
  }

  /** The adder's name, and their relationship to the student or their staff role. */
  private async adder(caller: Caller, student: Student, context: RequestContext): Promise<{ name: string; relation: string }> {
    if (caller.kind === 'guardian') {
      const own = student.guardians?.find((g) => g.userId === context.userId);
      return own ? { name: `${own.firstName} ${own.lastName}`.trim(), relation: capitalise(own.relationship) } : { name: 'Guardian', relation: 'Guardian' };
    }
    try {
      const { staffId } = await this.identityClient.getOwnStaffId(context.userId, context);
      const staff = staffId ? await this.identityClient.getStaffIfExists(staffId, context) : null;
      if (staff) return { name: `${staff.firstName} ${staff.lastSurname}`.trim(), relation: caller.role };
    } catch {
      // A missing name is not a reason to refuse the change.
    }
    return { name: 'School office', relation: caller.role };
  }

  private collectorRows(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<CollectorRow[]> {
    return this.rows<CollectorRow>(client, context, CollectorKeys.collectorPrefix(schoolId, studentId)).then((rs) => rs.filter((r) => r.isActive !== false));
  }

  private neverHandToRows(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<NeverHandToRow[]> {
    return this.rows<NeverHandToRow>(client, context, CollectorKeys.neverHandToPrefix(schoolId, studentId)).then((rs) => rs.filter((r) => r.isActive !== false));
  }

  private rows<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private client(context: RequestContext): Promise<DynamoDBDocumentClient> {
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadCollectors', context.tenantId))) {
      throw new NotFoundException({ code: 'COLLECTORS_DISABLED', message: 'Collectors are not turned on for this school' });
    }
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }
}

/** A collector as the service carries it before a read leaves: the record guardian's id, to match never-hand-to entries by contact. */
type CheckedCollector = CollectorDto & { contactId?: string };

/** A standing entry always counts; a dated one on each of its dates (and, unless `exact`, on the days before the last). */
export function counts(row: CollectorRow, date: string, exact = false): boolean {
  if (row.kind === 'standing') return true;
  if (!row.validOn?.length) return false;
  return exact ? row.validOn.includes(date) : row.validOn.some((d) => d >= date);
}

function sharesDate(row: CollectorRow, dates: string[], today: string): boolean {
  return row.kind === 'dated' && !!row.validOn?.some((d) => d >= today && dates.includes(d));
}

/** Lower case, accents and punctuation dropped, one space between words: "José  O'Neil" matches "jose oneil". */
export function normaliseName(name: string): string {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
}

function checked(c: CheckedCollector, never: NeverHandToRow[]): CheckedCollector {
  const name = normaliseName(c.name);
  const hit = never.some((n) => (n.contactId && c.contactId && n.contactId === c.contactId) || normaliseName(n.name) === name);
  return hit ? { ...c, status: 'needsOfficeCheck' } : c;
}

function stripContact(c: CheckedCollector): CollectorDto {
  const out: CheckedCollector = { ...c };
  delete out.contactId;
  return out;
}

function restrictedUsers(student: Student | undefined): Set<string> {
  return new Set((student?.guardians ?? []).filter((g) => g.contactRestricted && g.userId).map((g) => g.userId as string));
}

/** An added entry; what a since-restricted guardian added waits for an office check. */
function entry(r: CollectorRow, student: Student | undefined): CheckedCollector {
  return restrictedUsers(student).has(r.addedBy.userId) ? { ...toDto(r), status: 'needsOfficeCheck' } : toDto(r);
}

/** Guardians on the student's record marked as able to collect, without their contact details. */
function guardianCollectors(student: Student | undefined): CheckedCollector[] {
  if (!student) return [];
  return (student.guardians ?? []).filter((g) => g.canPickup && !g.contactRestricted).map((g) => ({
    collectorId: g.guardianId,
    contactId: g.guardianId,
    name: `${g.firstName} ${g.lastName}`.trim(),
    relationship: g.relationship,
    kind: 'standing',
    source: 'guardian',
    status: 'active',
    addedBy: { name: 'Student record', relation: 'Record' },
    addedAt: student.createdAt,
  }));
}

function toDto(r: CollectorRow): CheckedCollector {
  return {
    collectorId: r.collectorId,
    name: r.name,
    relationship: r.relationship,
    ...(r.photoVersion ? { photoVersion: r.photoVersion } : {}),
    kind: r.kind,
    source: 'added',
    ...(r.validOn ? { validOn: r.validOn } : {}),
    status: r.status,
    ...(r.acceptedAt ? { acceptedAt: r.acceptedAt } : {}),
    addedBy: { name: r.addedBy.name, relation: r.addedBy.relation },
    addedAt: r.createdAt,
  };
}

function toNeverDto(r: NeverHandToRow): NeverHandToDto {
  return { entryId: r.entryId, name: r.name, ...(r.contactId ? { contactId: r.contactId } : {}), ...(r.note ? { note: r.note } : {}) };
}

function capitalise(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function studentNotFound(studentId: string): NotFoundException {
  return new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found', meta: { studentId } });
}

function collectorNotFound(collectorId: string): NotFoundException {
  return new NotFoundException({ code: 'COLLECTOR_NOT_FOUND', message: 'No such collector', meta: { collectorId } });
}

function photoNotFound(): NotFoundException {
  return new NotFoundException({ code: 'COLLECTOR_PHOTO_NOT_FOUND', message: 'This collector has no photo' });
}

function notAllowed(message: string): ForbiddenException {
  return new ForbiddenException({ code: 'COLLECTOR_CHANGE_NOT_ALLOWED', message });
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function epochSeconds(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
}
