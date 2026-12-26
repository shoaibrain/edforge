/**
 * ACAD-8.B09 (#1260.5, #1262.2) over DynamoDB Local: a withdrawal and a
 * transfer record the transfer certificate on the ending association, in the
 * same transaction as the exit and its audit row; a TC number another
 * student at the school holds is refused with nothing written, and the same
 * student's retry keeps it. A student's documents go pending → ready → hidden
 * (S3 is stubbed).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { StudentDocumentsService } from '../../microservices/academics/src/students/student-documents.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('transfer certificate and student documents (DynamoDB Local, ACAD-8.B09)', () => {
  const table = uniqueTableName('student-documents');
  const tenantId = randomUUID();
  const [schoolId, otherSchool, year] = [randomUUID(), randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-principal', email: 'principal', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's', version: 1 };
  let ddb: DynamoDBClientService;
  let svc: EnrollmentService;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey } }))).Item;
  const enrolled = async () => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Asha', lastName: 'Rai', studentNumber: 'SN', status: 'active', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta,
    } as any);
    await put(s);
    await put(createEnrollmentEntity(tenantId, randomUUID(), s.studentId, schoolId, year, { gradeLevel: '5', status: 'enrolled', entryDate: '2026-04-14', ...meta } as any));
    return { id: s.studentId, key: EntityKeyBuilder.enrollment(schoolId, year, s.studentId) };
  };
  const withdraw = (n: string) => ({ withdrawalDate: '2026-09-01', reason: 'Family moved', exitWithdrawTypeDescriptor: 'Transferred', transferCertificate: { transferCertificateNumber: n, issueDate: '2026-09-02' } });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTransferCertificate: 'on', acadStudentDocuments: 'on' } });
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school', schoolId, role: 'Principal' }), isStudentInScope: () => true, checkStudentInScope: async () => true };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const identity: any = { getAcademicYears: async () => [{ yearId: year, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }] };
    svc = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
    svc.financeWebhooks = { send: jest.fn() } as never;
  });

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  it('withdraw records the TC; another student cannot reuse the number; the transfer path records its own', async () => {
    const a = await enrolled();
    const res = await svc.withdrawStudent(schoolId, year, a.id, withdraw('TC-2081-014') as never, ctx);
    expect(res).toMatchObject({ status: 'withdrawn', transferCertificateNumber: 'TC-2081-014', transferCertificateIssueDate: '2026-09-02' });
    expect(await get(a.key)).toMatchObject({ transferCertificateNumber: 'TC-2081-014' });

    const b = await enrolled();
    await expect(svc.withdrawStudent(schoolId, year, b.id, withdraw('tc-2081-014') as never, ctx)).rejects.toMatchObject({ response: { code: 'TRANSFER_CERTIFICATE_NUMBER_TAKEN' } });
    expect(await get(b.key)).toMatchObject({ status: 'enrolled' });
    expect(await get(EntityKeyBuilder.student(b.id))).toMatchObject({ status: 'active' });

    await svc.transferStudent(schoolId, year, b.id, { newSchoolId: otherSchool, effectiveDate: '2026-09-01', sendRecords: true, transferCertificate: { transferCertificateNumber: 'TC-2081-015', issueDate: '2026-09-01' } } as never, ctx);
    expect(await get(b.key)).toMatchObject({ status: 'transferred', transferCertificateNumber: 'TC-2081-015' });

    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentDocuments: 'on' } });
    const c = await enrolled();
    await expect(svc.withdrawStudent(schoolId, year, c.id, withdraw('TC-9') as never, ctx)).rejects.toMatchObject({ response: { code: 'TRANSFER_CERTIFICATE_DISABLED' } });
    expect(await get(c.key)).toMatchObject({ status: 'enrolled' });
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTransferCertificate: 'on', acadStudentDocuments: 'on' } });
  });

  it('a document goes pending, ready once uploaded, and hidden when removed', async () => {
    const storage = {
      uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put'),
      downloadUrl: jest.fn().mockResolvedValue('https://upload.example.test/get'),
      head: jest.fn().mockResolvedValue({ contentType: 'image/jpeg', contentLength: 5000 }),
      firstBytes: jest.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])),
      inspect: jest.fn().mockResolvedValue({ contentType: 'image/jpeg', contentLength: 5000, fileSize: 5000, scan: 'clean' }),
    };
    const docs = new StudentDocumentsService(ddb, { resolveScope: async () => ({ type: 'school', schoolId, role: 'Principal' }), checkStudentInScope: async () => true } as never, storage as never, new (require('../../microservices/academics/src/common/services/academic-audit.service').AcademicAuditService)(ddb));
    const { id } = await enrolled();
    const added = await docs.add(schoolId, id, { documentType: 'photo', fileName: 'asha.jpg', fileType: 'image/jpeg', fileSize: 5000 }, ctx);
    expect((await docs.list(schoolId, id, ctx)).items).toEqual([]);
    await docs.complete(schoolId, id, added.document.documentId, ctx);
    expect((await docs.list(schoolId, id, ctx)).items.map((d) => [d.documentType, d.downloadUrl])).toEqual([['photo', expect.any(String)]]);
    expect(storage.uploadUrl.mock.calls[0][1]).toBe(`tenants/${tenantId}/documents/${schoolId}/student/${id}/${added.document.documentId}/v1/original`);
    await docs.remove(schoolId, id, added.document.documentId, ctx);
    expect((await docs.list(schoolId, id, ctx)).items).toEqual([]);
    expect((await docs.list(otherSchool, id, ctx)).items).toEqual([]);
  });
});
