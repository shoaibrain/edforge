/**
 * ACAD-9.B02 (#1251.2): texts to the guardians of absent students over
 * DynamoDB Local. The template and a consent are saved with their audit rows;
 * a send reads the students, the day's attendance and the consents, writes
 * one log with every student's outcome and its audit row, and a retry with
 * the same requestId writes nothing more. A changed number voids the consent.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { AbsenceTextsService } from '../../microservices/academics/src/messaging/absence-texts.service';
import { SmsWalletService } from '../../microservices/academics/src/messaging/sms-wallet.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('absence texts (DynamoDB Local, ACAD-9.B02)', () => {
  const table = uniqueTableName('absence-texts');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const date = '2026-11-20';
  const [asha, bikash, chandra] = [randomUUID(), randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', email: 'head@example.test', jwtToken: 'jwt', role: 'User' } as any;
  let svc: AbsenceTextsService;

  const guardian = (phone?: string) => ({ guardianId: 'g-1', relationship: 'mother', firstName: 'A', lastName: 'B', phone, isPrimary: true, hasPortalAccess: false, canPickup: true });

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: 'on' } });
    for (const level of ['log', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    jest.spyOn(ddb, 'getSystemClient').mockReturnValue(client);
    const dataScope: any = { resolveScope: async () => ({ type: 'school', schoolId }), checkStudentInScope: async () => true };
    svc = new AbsenceTextsService(ddb, dataScope, new AcademicAuditService(ddb), new SmsWalletService(ddb));
    for (const [studentId, phone] of [[asha, '9801234567'], [bikash, '9807654321'], [chandra, undefined]] as const) {
      await client.send(new PutCommand({ TableName: table, Item: { tenantId, entityKey: EntityKeyBuilder.student(studentId), entityType: 'STUDENT', studentId, firstName: 'S', guardians: [guardian(phone)] } }));
      await client.send(new PutCommand({ TableName: table, Item: { tenantId, entityKey: EntityKeyBuilder.schoolAttendance(date, studentId), entityType: 'SCHOOL_ATTENDANCE', studentId, schoolId, date, status: 'absent' } }));
    }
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

  const rows = async (prefix: string) => (await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': prefix },
  }))).Items ?? [];

  it('needs the template; then logs every student\'s outcome once, and a retry writes nothing more', async () => {
    await expect(svc.send({ schoolId, date, studentIds: [asha] }, ctx)).rejects.toMatchObject({ response: { code: 'ABSENCE_TEMPLATE_REQUIRED' } });
    await svc.saveTemplate(schoolId, { language: 'ne-NP', body: '{studentFirstName} was absent on {date}.' }, ctx);
    await svc.recordConsent({ schoolId, studentId: asha, guardianId: 'g-1', channel: 'sms', status: 'granted', evidence: { method: 'signed_form', reference: 'form 14' } }, ctx);

    const requestId = randomUUID();
    const first = await svc.send({ schoolId, date, studentIds: [asha, bikash, chandra], requestId }, ctx);
    expect(first.recipients.map((r) => r.reason)).toEqual(['channel_unavailable', 'no_consent', 'no_phone']);
    expect((await svc.send({ schoolId, date, studentIds: [asha, bikash, chandra], requestId }, ctx)).sendId).toBe(first.sendId);
    expect(await rows(`MESSAGE_SEND#${schoolId}#`)).toHaveLength(1);
    expect((await rows(`AUDIT#ACAD#${schoolId}#`)).map((a) => a.action).sort()).toEqual(['ABSENCE_TEMPLATE_APPROVED', 'ABSENCE_TEXT_SENT', 'MESSAGE_CONSENT_RECORDED']);
    expect(await svc.get(schoolId, first.sendId, ctx)).toMatchObject({ template: { language: 'ne-NP', templateVersion: 1 }, counts: { notSent: 1, suppressed: 2 } });
  });

  it('a changed number voids the consent until it is recorded again; a withdrawal holds it back', async () => {
    await client.send(new UpdateCommand({ TableName: table, Key: { tenantId, entityKey: EntityKeyBuilder.student(asha) }, UpdateExpression: 'SET guardians = :g', ExpressionAttributeValues: { ':g': [guardian('9811111111')] } }));
    expect((await svc.send({ schoolId, date, studentIds: [asha], dryRun: true }, ctx)).recipients[0].reason).toBe('consent_phone_changed');
    expect((await svc.consents(schoolId, asha, ctx)).items[0]).toMatchObject({ status: 'granted', coversCurrentPhone: false });
    await svc.recordConsent({ schoolId, studentId: asha, guardianId: 'g-1', channel: 'sms', status: 'granted', evidence: { method: 'phone_call' } }, ctx);
    expect((await svc.send({ schoolId, date, studentIds: [asha], dryRun: true }, ctx)).recipients[0].reason).toBe('channel_unavailable');
    await svc.recordConsent({ schoolId, studentId: asha, guardianId: 'g-1', channel: 'sms', status: 'withdrawn', evidence: { method: 'in_person' } }, ctx);
    expect((await svc.send({ schoolId, date, studentIds: [asha], dryRun: true }, ctx)).recipients[0].reason).toBe('consent_withdrawn');
    const stored = await rows(`MESSAGE_CONSENT#${asha}#`);
    expect(stored).toHaveLength(1);
    expect(stored[0].version).toBe(3);
    expect(JSON.stringify(stored)).not.toContain('9811111111');
  });
});
