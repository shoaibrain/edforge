/**
 * #1847 (D6) — staff, school and vehicle documents.
 *
 * The same lifecycle as student documents (#1843): added `pending` with a
 * presigned PUT under `tenants/<t>/documents/<school>/<staff|school>/<owner>/`,
 * `complete` moves it on from the scan tag and the stored bytes, the list
 * issues two-minute signed reads with one audit row each, and removing hides
 * it. Who may add and read each kind is the D0 catalog; a staff member reads
 * their own papers through the `self` relation. A kind that expires may carry
 * `expiresOn`; such a row is indexed on the school's GSI1 partition as
 * `DOC_EXPIRY#<date>#<id>`, which the expiring list reads (no new index).
 * Staff and school papers are off until `acadRecordDocuments` is on; vehicle
 * papers until `acadVehicleDocuments` is on.
 * With `acadPaperExpiryWarnings` on, adding such a paper also writes its
 * 60- and 30-day warnings (#2388, paper-expiry-warning.ts).
 * Off until `acadRecordDocuments` is on.
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  academicFlagOn, decodeKey, documentKey, DocumentObjectStorage, localIsoDate, queryEveryPage, sniffContentType, statusFromScan, UPLOAD_URL_SECONDS,
} from '@app/common-utils';
import {
  canReadDocument, canUploadDocument, documentTypesFor, EXPIRING_DEFAULT_DAYS,
  type AddRecordDocumentDto, type AddRecordDocumentResponseDto, type DocumentActorRole, type DocumentRelation, type DocumentTypeId,
  type ExpiringDocumentsResponseDto, type ExpiryWarnStage, type RecordDocumentListDto, type RecordDocumentOwnerType, type RecordDocumentResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService, type StaffResponse } from '../common/services/identity-client.service';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import { TransportKeys } from '../transport/transport-rules';
import { paperExpiryItems, paperManagers, PAPER_WARNING_STAGES } from './paper-expiry-warning';

export interface RecordDocumentEntity extends BaseEntity {
  entityType: 'RECORD_DOCUMENT';
  documentId: string;
  ownerType: RecordDocumentOwnerType;
  ownerId: string;
  schoolId: string;
  documentType: DocumentTypeId;
  fileName: string;
  fileType: string;
  fileSize: number;
  issuerDocumentIdentificationCode?: string;
  documentTitle?: string;
  expiresOn?: string;
  status: 'pending' | 'scanning' | 'ready' | 'quarantined';
  storageKey: string;
  isActive: boolean;
  gsi1pk?: string;
  gsi1sk?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const recordDocumentKey = (ownerType: RecordDocumentOwnerType, ownerId: string, documentId: string): string =>
  `RECORD_DOCUMENT#${ownerType}#${ownerId}#${documentId}`;
export const recordDocumentPrefix = (ownerType: RecordDocumentOwnerType, ownerId: string): string => `RECORD_DOCUMENT#${ownerType}#${ownerId}#`;
export const EXPIRY_PREFIX = 'DOC_EXPIRY#';

/** A school's staff list for names and warning recipients stops here rather than page on without end. */
const STAFF_PAGES_MAX = 20;

const ACTOR_ROLES = new Set<string>(['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff']);

interface Owner { ownerType: RecordDocumentOwnerType; ownerId: string }
interface Actor { role: DocumentActorRole; relation: DocumentRelation }

function dto(e: RecordDocumentEntity): RecordDocumentResponseDto {
  return {
    documentId: e.documentId,
    ownerType: e.ownerType,
    ownerId: e.ownerId,
    schoolId: e.schoolId,
    documentType: e.documentType,
    fileName: e.fileName,
    fileType: e.fileType,
    fileSize: e.fileSize,
    ...(e.issuerDocumentIdentificationCode && { issuerDocumentIdentificationCode: e.issuerDocumentIdentificationCode }),
    ...(e.documentTitle && { documentTitle: e.documentTitle }),
    ...(e.expiresOn && { expiresOn: e.expiresOn }),
    status: e.status,
    uploadedAt: e.createdAt,
    uploadedBy: e.createdBy,
  };
}

function disabled(ownerType: RecordDocumentOwnerType): ConflictException {
  return ownerType === 'vehicle'
    ? new ConflictException({ code: 'VEHICLE_DOCUMENTS_DISABLED', message: 'Vehicle documents are not turned on for this tenant', meta: { flag: 'acadVehicleDocuments' } })
    : new ConflictException({ code: 'RECORD_DOCUMENTS_DISABLED', message: 'Staff and school documents are not turned on for this tenant', meta: { flag: 'acadRecordDocuments' } });
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function warnStage(expiresOn: string, today: string): ExpiryWarnStage {
  if (expiresOn < today) return 'expired';
  const [last, first] = [PAPER_WARNING_STAGES[PAPER_WARNING_STAGES.length - 1], PAPER_WARNING_STAGES[0]];
  if (expiresOn <= addDays(today, last)) return '30';
  return expiresOn <= addDays(today, first) ? '60' : 'later';
}

@Injectable()
export class RecordDocumentsService {
  private readonly logger = new Logger(RecordDocumentsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identity: IdentityClientService,
    private readonly storage: DocumentObjectStorage,
    private readonly audit: AcademicAuditService,
  ) {}

  async list(schoolId: string, owner: Owner, context: RequestContext): Promise<RecordDocumentListDto> {
    const actor = await this.actor(schoolId, owner, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const rows = (await queryEveryPage<RecordDocumentEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<RecordDocumentEntity>(client, context.tenantId, recordDocumentPrefix(owner.ownerType, owner.ownerId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }))
      .filter((d) => d.isActive !== false && d.status !== 'pending' && d.schoolId === schoolId)
      .filter((d) => canReadDocument(d.documentType, [actor.role], actor.relation))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const settled: RecordDocumentEntity[] = [];
    for (const d of rows) settled.push(d.status === 'scanning' ? await this.settle(client, d, context).catch(() => d) : d);
    const ready = settled.filter((d) => d.status === 'ready');
    // One audit row per signed read, written before any URL is issued: no row, no URL.
    for (let i = 0; i < ready.length; i += 20) {
      await this.audit.commit(client, context, [], ready.slice(i, i + 20).map((d) => ({
        schoolId, action: `${owner.ownerType}_document.viewed`, target: { type: `${owner.ownerType}_document`, id: d.documentId }, after: { ownerId: owner.ownerId, documentType: d.documentType },
      })));
    }
    const items = await Promise.all(settled.map(async (d) => ({
      ...dto(d),
      ...(d.status === 'ready' && { downloadUrl: await this.storage.downloadUrl(context.jwtToken, d.storageKey, d.fileName) }),
    })));
    return { items };
  }

  async add(schoolId: string, owner: Owner, body: AddRecordDocumentDto, context: RequestContext): Promise<AddRecordDocumentResponseDto> {
    const actor = await this.writable(schoolId, owner, context);
    const documentType = body.documentType as DocumentTypeId;
    if (!documentTypesFor(owner.ownerType).includes(documentType) || !canUploadDocument(documentType, [actor.role])) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot add this kind of document', meta: { documentType } });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const documentId = randomUUID();
    const now = new Date().toISOString();
    const entity: RecordDocumentEntity = {
      tenantId: context.tenantId,
      entityKey: recordDocumentKey(owner.ownerType, owner.ownerId, documentId),
      entityType: 'RECORD_DOCUMENT',
      documentId, ownerType: owner.ownerType, ownerId: owner.ownerId, schoolId, documentType,
      fileName: body.fileName,
      fileType: body.fileType,
      fileSize: body.fileSize,
      ...(body.issuerDocumentIdentificationCode && { issuerDocumentIdentificationCode: body.issuerDocumentIdentificationCode }),
      ...(body.documentTitle && { documentTitle: body.documentTitle }),
      ...(body.expiresOn && {
        expiresOn: body.expiresOn,
        gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        gsi1sk: `${EXPIRY_PREFIX}${body.expiresOn}#${documentId}`,
      }),
      status: 'pending',
      storageKey: documentKey({ tenantId: context.tenantId, schoolId, ownerType: owner.ownerType, ownerId: owner.ownerId, documentId, version: 1 }),
      isActive: true,
      createdAt: now, updatedAt: now, createdBy: context.userId, updatedBy: context.userId, version: 1,
    };
    await this.dynamoDb.putItem(client, entity, 'attribute_not_exists(entityKey)');
    const uploadUrl = await this.storage.uploadUrl(context.jwtToken, entity.storageKey, body.fileType, body.fileSize);
    await this.audit.commit(client, context, await this.expiryWarnings(entity, context), [{
      schoolId, action: `${owner.ownerType}_document.added`, target: { type: `${owner.ownerType}_document`, id: documentId },
      after: { ownerId: owner.ownerId, documentType, ...(body.expiresOn && { expiresOn: body.expiresOn }) },
    }]);
    return { document: dto(entity), uploadUrl, uploadExpiresIn: UPLOAD_URL_SECONDS };
  }

  async complete(schoolId: string, owner: Owner, documentId: string, context: RequestContext): Promise<RecordDocumentResponseDto> {
    await this.writable(schoolId, owner, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const doc = await this.load(client, schoolId, owner, documentId, context);
    if (doc.status === 'ready') return dto(doc);
    return dto(await this.settle(client, doc, context));
  }

  async remove(schoolId: string, owner: Owner, documentId: string, context: RequestContext): Promise<void> {
    const actor = await this.writable(schoolId, owner, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const doc = await this.load(client, schoolId, owner, documentId, context);
    if (!canUploadDocument(doc.documentType, [actor.role])) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot remove this kind of document', meta: { documentType: doc.documentType } });
    }
    await this.set(client, doc, { isActive: false }, context);
    await this.audit.commit(client, context, [], [{
      schoolId, action: `${owner.ownerType}_document.removed`, target: { type: `${owner.ownerType}_document`, id: documentId }, before: { ownerId: owner.ownerId, documentType: doc.documentType },
    }]);
  }

  /** Staff, school and vehicle papers that expire on or before `withinDays` from today (expired ones too), soonest first, the kinds the caller may read. */
  async expiring(schoolId: string, withinDays: number | undefined, context: RequestContext): Promise<ExpiringDocumentsResponseDto> {
    const [recordsOn, vehiclesOn] = await Promise.all([
      academicFlagOn('acadRecordDocuments', context.tenantId),
      academicFlagOn('acadVehicleDocuments', context.tenantId),
    ]);
    if (!recordsOn && !vehiclesOn) throw disabled('staff');
    const role = await this.schoolRole(schoolId, context);
    if (!role) throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot read school documents' });
    const today = localIsoDate(await this.identity.getTenantTimezone(context).catch(() => null));
    const through = addDays(today, withinDays ?? EXPIRING_DEFAULT_DAYS);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<RecordDocumentEntity>(async (startKey, limit) => {
      const page = await this.dynamoDb.queryGSI<RecordDocumentEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), EXPIRY_PREFIX, 'begins_with',
        'entityType = :t AND isActive = :live AND expiresOn <= :through AND #status IN (:ready, :scanning)',
        { ':t': 'RECORD_DOCUMENT', ':live': true, ':through': through, ':ready': 'ready', ':scanning': 'scanning' }, { '#status': 'status' }, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const items = rows
      // A paper never uploaded, or refused by the scan, is not on file, so it cannot expire.
      .filter((d) => (d.ownerType === 'vehicle' ? vehiclesOn : recordsOn))
      .filter((d) => d.schoolId === schoolId && (d.status === 'ready' || d.status === 'scanning') && !!d.expiresOn && d.expiresOn <= through && canReadDocument(d.documentType, [role]))
      .sort((a, b) => a.expiresOn!.localeCompare(b.expiresOn!) || a.documentId.localeCompare(b.documentId));
    const names = await this.ownerNames(schoolId, items, context);
    return {
      schoolId, through,
      items: items.map((d) => {
        const ownerName = names.get(`${d.ownerType}:${d.ownerId}`);
        return {
          documentId: d.documentId, ownerType: d.ownerType, ownerId: d.ownerId, documentType: d.documentType,
          ...(d.documentTitle && { documentTitle: d.documentTitle }),
          expiresOn: d.expiresOn!, expired: d.expiresOn! < today,
          ...(ownerName && { ownerName }),
          warnStage: warnStage(d.expiresOn!, today),
        };
      }),
    };
  }

  /** Owner names for the expiring list in one read each: the school's staff list once, the school once. A failed lookup leaves the names out. */
  private async ownerNames(schoolId: string, rows: RecordDocumentEntity[], context: RequestContext): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const [staff, school] = await Promise.all([
      rows.some((d) => d.ownerType === 'staff') ? this.schoolStaff(schoolId, context).catch(() => []) : Promise.resolve([]),
      rows.some((d) => d.ownerType === 'school') ? Promise.resolve().then(() => this.identity.getSchool(schoolId, context)).catch(() => null) : Promise.resolve(null),
    ]);
    for (const s of staff) names.set(`staff:${s.staffId}`, `${s.firstName} ${s.lastSurname}`.trim());
    if (school?.name) names.set(`school:${schoolId}`, school.name);
    return names;
  }

  private async schoolStaff(schoolId: string, context: RequestContext): Promise<StaffResponse[]> {
    const out: StaffResponse[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < STAFF_PAGES_MAX; page++) {
      const res = await this.identity.getSchoolStaff(schoolId, context, { limit: 100, ...(cursor && { cursor }) });
      out.push(...res.items);
      if (!res.hasMore || !res.lastEvaluatedKey) break;
      cursor = res.lastEvaluatedKey;
    }
    return out;
  }

  /**
   * #2388 — the 60- and 30-day warnings, written with the paper's audit row.
   * The staff who manage the kind are read now, on the adder's token, since
   * the worker has none; a failed read still warns the owner.
   */
  private async expiryWarnings(entity: RecordDocumentEntity, context: RequestContext): Promise<Parameters<AcademicAuditService['commit']>[2]> {
    if (!entity.expiresOn || !(await academicFlagOn('acadPaperExpiryWarnings', context.tenantId))) return [];
    const timeZone = await this.identity.getTenantTimezone(context).catch(() => null);
    const managerStaffIds = await this.schoolStaff(entity.schoolId, context)
      .then((staff) => paperManagers(entity.documentType, entity.schoolId, staff))
      .catch((err: unknown) => {
        this.logger.warn({ action: 'record_documents.expiry_warning.managers_unread', documentId: entity.documentId, error: err instanceof Error ? err.message : String(err) });
        return [];
      });
    const items = paperExpiryItems(context.tenantId, {
      schoolId: entity.schoolId, ownerType: entity.ownerType, ownerId: entity.ownerId, documentId: entity.documentId,
      documentType: entity.documentType, expiresOn: entity.expiresOn, managerStaffIds,
    }, localIsoDate(timeZone), timeZone);
    const outbox = new AcademicsOutbox(this.dynamoDb);
    return items.map((item) => outbox.transactPut(item));
  }

  private async enabled(ownerType: RecordDocumentOwnerType, context: RequestContext): Promise<void> {
    if (!(await academicFlagOn(ownerType === 'vehicle' ? 'acadVehicleDocuments' : 'acadRecordDocuments', context.tenantId))) {
      throw disabled(ownerType);
    }
  }

  /** The caller's school-wide role, or undefined: staff and school papers are read by school-wide roles and by the staff member themselves. */
  private async schoolRole(schoolId: string, context: RequestContext): Promise<DocumentActorRole | undefined> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role;
    return role && ACTOR_ROLES.has(role) ? (role as DocumentActorRole) : undefined;
  }

  private async actor(schoolId: string, owner: Owner, context: RequestContext): Promise<Actor> {
    await this.enabled(owner.ownerType, context);
    if (owner.ownerType === 'school' && owner.ownerId !== schoolId) {
      throw new BadRequestException({ code: 'DOCUMENT_OWNER_MISMATCH', message: 'A school document belongs to the school in the query' });
    }
    if (owner.ownerType === 'staff' && !UUID.test(owner.ownerId)) {
      throw new BadRequestException({ code: 'INVALID_STAFF_ID', message: 'The staff id is not a valid id', meta: { staffId: owner.ownerId } });
    }
    const role = await this.schoolRole(schoolId, context);
    if (!role) throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot manage these documents' });
    if (owner.ownerType === 'school') return { role, relation: 'none' };
    if (owner.ownerType === 'vehicle') {
      await this.vehicleAtSchool(schoolId, owner.ownerId, context);
      return { role, relation: 'none' };
    }
    const staff = await this.identity.getStaffIfExists(owner.ownerId, context);
    const atSchool = !!staff && (staff.primarySchoolId === schoolId || (staff.schoolAssignments ?? []).some((a) => a.schoolId === schoolId));
    if (!atSchool) throw new NotFoundException({ code: 'STAFF_NOT_FOUND', message: 'No such staff member at the school', meta: { staffId: owner.ownerId } });
    const own = await this.identity.getOwnStaffId(context.userId, context).catch(() => ({ staffId: undefined }));
    return { role, relation: own.staffId === owner.ownerId ? 'self' : 'none' };
  }

  private async vehicleAtSchool(schoolId: string, vehicleId: string, context: RequestContext): Promise<void> {
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const vehicle = await this.dynamoDb.getItem<{ schoolId: string }>(client, context.tenantId, TransportKeys.vehicle(schoolId, vehicleId), true);
    if (!vehicle || vehicle.schoolId !== schoolId) {
      throw new NotFoundException({ code: 'TRANSPORT_VEHICLE_NOT_FOUND', message: 'No such vehicle at this school', meta: { vehicleId } });
    }
  }

  /** Writes need a role that uploads some kind for this owner type; the kind itself is checked again per document. */
  private async writable(schoolId: string, owner: Owner, context: RequestContext): Promise<Actor> {
    const actor = await this.actor(schoolId, owner, context);
    if (!documentTypesFor(owner.ownerType).some((t) => canUploadDocument(t, [actor.role]))) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot add or remove these documents' });
    }
    return actor;
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, owner: Owner, documentId: string, context: RequestContext): Promise<RecordDocumentEntity> {
    const doc = await this.dynamoDb.getItem<RecordDocumentEntity>(client, context.tenantId, recordDocumentKey(owner.ownerType, owner.ownerId, documentId), true);
    if (!doc || doc.isActive === false || doc.schoolId !== schoolId) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'No such document here', meta: { documentId } });
    }
    return doc;
  }

  private async settle(client: DynamoDBDocumentClient, doc: RecordDocumentEntity, context: RequestContext): Promise<RecordDocumentEntity> {
    const stored = await this.storage.inspect(context.jwtToken, doc.storageKey);
    if (!stored) throw new ConflictException({ code: 'DOCUMENT_NOT_UPLOADED', message: 'The file has not been uploaded yet', meta: { documentId: doc.documentId } });
    let status = statusFromScan(stored.scan);
    if (status === 'ready') {
      const announced = stored.contentType === doc.fileType && stored.contentLength === doc.fileSize;
      if (!announced || sniffContentType(await this.storage.firstBytes(context.jwtToken, doc.storageKey)) !== doc.fileType) status = 'quarantined';
    }
    return status === doc.status ? doc : this.set(client, doc, { status }, context);
  }

  private async set(client: DynamoDBDocumentClient, doc: RecordDocumentEntity, fields: Partial<Pick<RecordDocumentEntity, 'status' | 'isActive'>>, context: RequestContext): Promise<RecordDocumentEntity> {
    const names: Record<string, string> = { '#version': 'version' };
    const values: Record<string, unknown> = { ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':v': doc.version };
    const sets = Object.entries(fields).map(([k, v]) => {
      names[`#${k}`] = k;
      values[`:${k}`] = v;
      return `#${k} = :${k}`;
    });
    try {
      return await this.dynamoDb.updateItem<RecordDocumentEntity>(client, context.tenantId, doc.entityKey,
        `SET ${[...sets, 'updatedAt = :now', 'updatedBy = :by', '#version = #version + :one'].join(', ')}`, values, '#version = :v', names);
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'DOCUMENT_CHANGED', message: 'The document changed meanwhile; read it again and retry', meta: { documentId: doc.documentId } });
      }
      throw error;
    }
  }
}
