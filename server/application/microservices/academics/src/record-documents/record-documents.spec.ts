/**
 * #1847 (D6) — staff and school documents: bodies, the catalog roles, the
 * `self` read, the expiry index and the expiring list.
 */
import 'reflect-metadata';
import { addSchoolDocumentSchema, addStaffDocumentSchema, addVehicleDocumentSchema, expiringDocumentsQuerySchema } from '@aibrains/shared-types';
import { localIsoDate } from '@app/common-utils';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { RecordDocumentsService, recordDocumentKey } from './record-documents.service';
import { SchoolDocumentsController, StaffDocumentsController, VehicleDocumentsController } from './record-documents.controller';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const STAFF = 'bbbbbbbb-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

describe('bodies', () => {
  it('each owner takes only its own kinds; a number and an expiry only where the kind has one', () => {
    const pdf = { fileName: 'x.pdf', fileType: 'application/pdf', fileSize: 1000 };
    expect(addStaffDocumentSchema.safeParse({ ...pdf, documentType: 'licence', issuerDocumentIdentificationCode: 'L-1', expiresOn: '2027-03-01' }).success).toBe(true);
    expect(addStaffDocumentSchema.safeParse({ ...pdf, documentType: 'school_registration' }).success).toBe(false);
    expect(addStaffDocumentSchema.safeParse({ ...pdf, documentType: 'qualification', expiresOn: '2027-03-01' }).success).toBe(false);
    expect(addStaffDocumentSchema.safeParse({ ...pdf, documentType: 'staff_photo' }).success).toBe(false);
    expect(addSchoolDocumentSchema.safeParse({ ...pdf, documentType: 'agreement', expiresOn: '2027-03-01' }).success).toBe(true);
    expect(addSchoolDocumentSchema.safeParse({ ...pdf, documentType: 'licence' }).success).toBe(false);
    expect(addSchoolDocumentSchema.safeParse({ ...pdf, documentType: 'school_other', extra: 1 }).success).toBe(false);
    expect(expiringDocumentsQuerySchema.safeParse({ schoolId: SCHOOL, withinDays: '121' }).success).toBe(false);
    expect(expiringDocumentsQuerySchema.parse({ schoolId: SCHOOL, withinDays: '60' }).withinDays).toBe(60);
  });
});

describe('routes', () => {
  const perm = (c: any, m: string) => Reflect.getMetadata(PERMISSION_KEY, c.prototype[m]);
  it('reads are decided in the service; writes need teachers:edit (staff) or education-organizations:edit (school)', () => {
    expect(perm(StaffDocumentsController, 'list')).toBeUndefined();
    for (const m of ['add', 'complete', 'remove']) expect(perm(StaffDocumentsController, m)).toEqual({ resource: 'teachers', action: 'edit' });
    expect(perm(SchoolDocumentsController, 'list')).toBeUndefined();
    expect(perm(SchoolDocumentsController, 'expiring')).toBeUndefined();
    for (const m of ['add', 'complete', 'remove']) expect(perm(SchoolDocumentsController, m)).toEqual({ resource: 'education-organizations', action: 'edit' });
  });
});

describe('vehicle papers (#2387)', () => {
  const VEHICLE = 'cccccccc-0000-4000-8000-000000000001';
  const vehicle = { ownerType: 'vehicle' as const, ownerId: VEHICLE };
  const insurance = { documentType: 'vehicle_insurance' as const, fileName: 'i.pdf', fileType: 'application/pdf' as const, fileSize: 1000, issuerDocumentIdentificationCode: 'P-1', expiresOn: '2027-01-10' };
  const paper = (patch: Record<string, unknown> = {}) => ({
    entityType: 'RECORD_DOCUMENT', documentId: 'dddddddd-0000-4000-8000-000000000009', ownerType: 'vehicle', ownerId: VEHICLE, schoolId: SCHOOL,
    documentType: 'vehicle_insurance', fileName: 'i.pdf', fileType: 'application/pdf', fileSize: 1000, status: 'ready', storageKey: 'k', isActive: true,
    expiresOn: '2000-01-01', version: 1, entityKey: 'RECORD_DOCUMENT#vehicle#x', createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'u-1', ...patch,
  });
  function build(opts: { role?: string; vehicleSchool?: string | null; rows?: any[] } = {}) {
    const rows = opts.rows ?? [];
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      putItem: jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('RECORD_DOCUMENT#')
        ? rows[0] ?? null
        : opts.vehicleSchool === null ? null : { vehicleId: VEHICLE, schoolId: opts.vehicleSchool ?? SCHOOL })),
      updateItem: jest.fn(async () => rows[0]),
      query: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }) };
    const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('UTC') };
    const storage: any = { uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put'), downloadUrl: jest.fn().mockResolvedValue('https://upload.example.test/get') };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new RecordDocumentsService(ddb, scope, identity, storage, audit), ddb, audit };
  }

  it('takes only vehicle kinds, and no expiry or number on the other kind', () => {
    const pdf = { fileName: 'x.pdf', fileType: 'application/pdf', fileSize: 1000 };
    expect(addVehicleDocumentSchema.safeParse({ ...pdf, documentType: 'vehicle_permit', expiresOn: '2027-03-01' }).success).toBe(true);
    expect(addVehicleDocumentSchema.safeParse({ ...pdf, documentType: 'licence' }).success).toBe(false);
    expect(addVehicleDocumentSchema.safeParse({ ...pdf, documentType: 'vehicle_other', expiresOn: '2027-03-01' }).success).toBe(false);
    expect(addSchoolDocumentSchema.safeParse({ ...pdf, documentType: 'vehicle_permit' }).success).toBe(false);
    expect(addSchoolDocumentSchema.safeParse({ ...pdf, documentType: 'fire_safety', expiresOn: '2027-03-01' }).success).toBe(true);
  });

  it('every route asks for transport:manage', () => {
    for (const m of ['list', 'add', 'complete', 'remove']) {
      expect(Reflect.getMetadata(PERMISSION_KEY, (VehicleDocumentsController.prototype as any)[m])).toEqual({ resource: 'transport', action: 'manage' });
    }
  });

  it('is refused while acadVehicleDocuments is off, even with staff and school documents on', async () => {
    flags({ acadRecordDocuments: 'on' });
    const { svc, ddb } = build();
    expect(await code(svc.add(SCHOOL, vehicle, insurance, ctx))).toBe('VEHICLE_DOCUMENTS_DISABLED');
    expect(await code(svc.list(SCHOOL, vehicle, ctx))).toBe('VEHICLE_DOCUMENTS_DISABLED');
    expect(await code(svc.remove(SCHOOL, vehicle, 'd', ctx))).toBe('VEHICLE_DOCUMENTS_DISABLED');
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('adds under the vehicle prefix and indexes the expiry', async () => {
    flags({ acadVehicleDocuments: 'on' });
    const { svc, ddb, audit } = build();
    await svc.add(SCHOOL, vehicle, insurance, ctx);
    const entity = ddb.putItem.mock.calls[0][1];
    expect(entity.entityKey).toBe(recordDocumentKey('vehicle', VEHICLE, entity.documentId));
    expect(entity.gsi1sk).toBe(`DOC_EXPIRY#2027-01-10#${entity.documentId}`);
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'vehicle_document.added' });
  });

  it('refuses other roles and a vehicle that is not at the school', async () => {
    flags({ acadVehicleDocuments: 'on' });
    for (const role of ['Teacher', 'Staff', 'Accountant']) {
      expect(await code(build({ role }).svc.add(SCHOOL, vehicle, insurance, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
      expect((await build({ role, rows: [paper()] }).svc.list(SCHOOL, vehicle, ctx)).items).toEqual([]);
    }
    expect(await code(build({ vehicleSchool: null }).svc.add(SCHOOL, vehicle, insurance, ctx))).toBe('TRANSPORT_VEHICLE_NOT_FOUND');
    expect(await code(build({ vehicleSchool: 'other-school' }).svc.list(SCHOOL, vehicle, ctx))).toBe('TRANSPORT_VEHICLE_NOT_FOUND');
    expect(await code(build({ rows: [paper({ schoolId: 'other-school' })] }).svc.remove(SCHOOL, vehicle, 'dddddddd-0000-4000-8000-000000000009', ctx))).toBe('DOCUMENT_NOT_FOUND');
  });

  it('the expiring list carries vehicle and school papers each only while its flag is on', async () => {
    const rows = [paper(), paper({ ownerType: 'school', ownerId: SCHOOL, documentType: 'fire_safety', documentId: 'dddddddd-0000-4000-8000-00000000000a' })];
    const owners = async () => (await build({ rows }).svc.expiring(SCHOOL, 10, ctx)).items.map((d) => d.ownerType);
    flags({ acadRecordDocuments: 'on' });
    expect(await owners()).toEqual(['school']);
    flags({ acadVehicleDocuments: 'on' });
    expect(await owners()).toEqual(['vehicle']);
    flags({ acadRecordDocuments: 'on', acadVehicleDocuments: 'on' });
    expect(await owners()).toEqual(['vehicle', 'school']);
  });
});

describe('RecordDocumentsService', () => {
  const licence = { documentType: 'licence' as const, fileName: 'l.pdf', fileType: 'application/pdf' as const, fileSize: 1000, expiresOn: '2027-01-10' };
  const row = (patch: Record<string, unknown> = {}) => ({
    entityType: 'RECORD_DOCUMENT', documentId: 'dddddddd-0000-4000-8000-000000000001', ownerType: 'staff', ownerId: STAFF, schoolId: SCHOOL,
    documentType: 'licence', fileName: 'l.pdf', fileType: 'application/pdf', fileSize: 1000, status: 'ready', storageKey: 'k', isActive: true,
    version: 1, entityKey: 'RECORD_DOCUMENT#staff#x', createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'u-1', ...patch,
  });
  function build(opts: { role?: string; rows?: any[]; own?: string; staffSchool?: string; tz?: string } = {}) {
    const rows = opts.rows ?? [];
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      putItem: jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn().mockResolvedValue(rows[0] ?? null),
      updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, values: Record<string, unknown>) => ({ ...rows[0], status: values[':status'] ?? rows[0]?.status, isActive: values[':isActive'] ?? rows[0]?.isActive })),
      query: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }) };
    const identity: any = {
      getStaffIfExists: jest.fn().mockResolvedValue({ staffId: STAFF, primarySchoolId: opts.staffSchool ?? SCHOOL }),
      getOwnStaffId: jest.fn().mockResolvedValue({ staffId: opts.own, failed: false }),
      getTenantTimezone: jest.fn().mockResolvedValue(opts.tz ?? 'Asia/Kathmandu'),
    };
    const storage: any = {
      uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put'),
      downloadUrl: jest.fn().mockResolvedValue('https://upload.example.test/get'),
      inspect: jest.fn().mockResolvedValue({ contentType: 'application/pdf', contentLength: 1000, scan: 'clean' }),
      firstBytes: jest.fn().mockResolvedValue(PDF_BYTES),
    };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new RecordDocumentsService(ddb, scope, identity, storage, audit), ddb, identity, storage, audit };
  }
  const staff = { ownerType: 'staff' as const, ownerId: STAFF };
  const school = { ownerType: 'school' as const, ownerId: SCHOOL };

  it('everything is refused while acadRecordDocuments is off', async () => {
    flags({});
    const { svc } = build();
    expect(await code(svc.add(SCHOOL, staff, licence, ctx))).toBe('RECORD_DOCUMENTS_DISABLED');
    expect(await code(svc.list(SCHOOL, staff, ctx))).toBe('RECORD_DOCUMENTS_DISABLED');
    expect(await code(svc.expiring(SCHOOL, undefined, ctx))).toBe('RECORD_DOCUMENTS_DISABLED');
  });

  it('add stores a pending row under the staff prefix, indexes the expiry on the school partition, and audits it', async () => {
    flags({ acadRecordDocuments: 'on' });
    const { svc, ddb, audit } = build();
    const res = await svc.add(SCHOOL, staff, licence, ctx);
    expect(res.document).toMatchObject({ status: 'pending', ownerType: 'staff', ownerId: STAFF, expiresOn: '2027-01-10' });
    const [, entity, condition] = ddb.putItem.mock.calls[0];
    expect(entity.entityKey).toBe(recordDocumentKey('staff', STAFF, entity.documentId));
    expect(entity.storageKey).toMatch(new RegExp(`^tenants/t/documents/${SCHOOL}/staff/${STAFF}/[0-9a-f-]+/v1/original$`));
    expect(entity.gsi1pk).toContain(SCHOOL);
    expect(entity.gsi1sk).toBe(`DOC_EXPIRY#2027-01-10#${entity.documentId}`);
    expect(condition).toBe('attribute_not_exists(entityKey)');
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'staff_document.added' });
  });

  it('a kind with no expiry is not indexed', async () => {
    flags({ acadRecordDocuments: 'on' });
    const { svc, ddb } = build();
    await svc.add(SCHOOL, staff, { documentType: 'qualification', fileName: 'q.pdf', fileType: 'application/pdf', fileSize: 1000 } as any, ctx);
    expect(ddb.putItem.mock.calls[0][1].gsi1pk).toBeUndefined();
  });

  it('writes follow the catalog: the vice principal adds a licence but not an appointment letter; a teacher adds nothing', async () => {
    flags({ acadRecordDocuments: 'on' });
    expect(await code(build({ role: 'VicePrincipal' }).svc.add(SCHOOL, staff, licence, ctx))).toBe('ok');
    expect(await code(build({ role: 'VicePrincipal' }).svc.add(SCHOOL, staff, { ...licence, documentType: 'appointment_letter', expiresOn: undefined } as any, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(await code(build({ role: 'Teacher', own: STAFF }).svc.add(SCHOOL, staff, licence, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(await code(build({ role: 'Principal' }).svc.add(SCHOOL, school, { ...licence } as any, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
  });

  it('parents, students and staff from another school are refused', async () => {
    flags({ acadRecordDocuments: 'on' });
    expect(await code(build({ role: 'Parent' }).svc.list(SCHOOL, staff, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(await code(build({ role: 'Student' }).svc.list(SCHOOL, school, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(await code(build({ staffSchool: 'other-school' }).svc.list(SCHOOL, staff, ctx))).toBe('STAFF_NOT_FOUND');
    expect(await code(build().svc.list(SCHOOL, { ownerType: 'school', ownerId: 'other-school' }, ctx))).toBe('DOCUMENT_OWNER_MISMATCH');
  });

  it('a teacher reads their own licence through self, not a colleague\'s; each signed read is audited first', async () => {
    flags({ acadRecordDocuments: 'on' });
    const own = build({ role: 'Teacher', own: STAFF, rows: [row()] });
    expect((await own.svc.list(SCHOOL, staff, ctx)).items).toEqual([expect.objectContaining({ documentType: 'licence', downloadUrl: 'https://upload.example.test/get' })]);
    expect(own.audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'staff_document.viewed' });
    const other = build({ role: 'Teacher', own: 'someone-else', rows: [row()] });
    expect((await other.svc.list(SCHOOL, staff, ctx)).items).toEqual([]);
    expect(other.storage.downloadUrl).not.toHaveBeenCalled();
  });

  it('the accountant reads the tax registration but not the agreement', async () => {
    flags({ acadRecordDocuments: 'on' });
    const rows = [row({ ownerType: 'school', ownerId: SCHOOL, documentType: 'tax_registration' }), row({ ownerType: 'school', ownerId: SCHOOL, documentType: 'agreement', documentId: 'dddddddd-0000-4000-8000-000000000002' })];
    const { svc } = build({ role: 'Accountant', rows });
    expect((await svc.list(SCHOOL, school, ctx)).items.map((d) => d.documentType)).toEqual(['tax_registration']);
  });

  it('remove hides the row and audits it', async () => {
    flags({ acadRecordDocuments: 'on' });
    const { svc, ddb, audit } = build({ rows: [row()] });
    await svc.remove(SCHOOL, staff, 'dddddddd-0000-4000-8000-000000000001', ctx);
    expect(ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':isActive': false });
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'staff_document.removed' });
  });

  it('expiring reads the school expiry index through the window, marks expired ones, and keeps only kinds the caller reads', async () => {
    flags({ acadRecordDocuments: 'on' });
    const today = localIsoDate('Asia/Kathmandu');
    const rows = [
      row({ documentType: 'licence', expiresOn: '2000-01-01' }),
      row({ documentType: 'agreement', ownerType: 'school', ownerId: SCHOOL, expiresOn: today, documentId: 'dddddddd-0000-4000-8000-000000000002' }),
    ];
    const principal = build({ rows });
    const res = await principal.svc.expiring(SCHOOL, 10, ctx);
    const [, index, pk, sk, op, filter, values] = principal.ddb.queryGSI.mock.calls[0];
    expect([index, sk, op]).toEqual(['GSI1', 'DOC_EXPIRY#', 'begins_with']);
    expect(pk).toContain(SCHOOL);
    expect(filter).toContain('expiresOn <= :through');
    expect(values[':through']).toBe(res.through);
    expect(res.items.map((d) => [d.documentType, d.expired])).toEqual([['licence', true], ['agreement', false]]);
    const vp = build({ role: 'VicePrincipal', rows });
    expect((await vp.svc.expiring(SCHOOL, 10, ctx)).items.map((d) => d.documentType)).toEqual(['licence']);
    expect(await code(build({ role: 'Parent' }).svc.expiring(SCHOOL, 10, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
  });

  it('expiring leaves out papers that are not on file: never uploaded, or refused by the scan', async () => {
    flags({ acadRecordDocuments: 'on' });
    const rows = [
      row({ documentType: 'licence', expiresOn: '2000-01-01', status: 'pending', documentId: 'dddddddd-0000-4000-8000-000000000003' }),
      row({ documentType: 'licence', expiresOn: '2000-01-01', status: 'quarantined', documentId: 'dddddddd-0000-4000-8000-000000000004' }),
      row({ documentType: 'licence', expiresOn: '2000-01-01', status: 'scanning', documentId: 'dddddddd-0000-4000-8000-000000000005' }),
      row({ documentType: 'licence', expiresOn: '2000-01-02' }),
    ];
    const principal = build({ rows });
    const res = await principal.svc.expiring(SCHOOL, 10, ctx);
    const [, , , , , filter, values, names] = principal.ddb.queryGSI.mock.calls[0];
    expect(filter).toContain('#status IN (:ready, :scanning)');
    expect(values).toMatchObject({ ':ready': 'ready', ':scanning': 'scanning' });
    expect(names).toEqual({ '#status': 'status' });
    expect(res.items.map((d) => d.documentId)).toEqual(['dddddddd-0000-4000-8000-000000000005', 'dddddddd-0000-4000-8000-000000000001']);
  });

  it('a staff id that is not a uuid is refused before any lookup', async () => {
    flags({ acadRecordDocuments: 'on' });
    const { svc, identity } = build();
    expect(await code(svc.list(SCHOOL, { ownerType: 'staff', ownerId: 'not-a-uuid' }, ctx))).toBe('INVALID_STAFF_ID');
    expect(identity.getStaffIfExists).not.toHaveBeenCalled();
  });
});
