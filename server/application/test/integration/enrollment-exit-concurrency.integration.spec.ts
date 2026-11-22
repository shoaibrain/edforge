/**
 * ACAD-QA-1: two exits of one StudentSchoolAssociation sent at the same
 * moment, over DynamoDB Local. Both requests read the association before
 * either writes (a gate holds each transaction until both have arrived), so
 * the guards are the only thing between them. Exactly one exit commits, the
 * other is 409 ENROLLMENT_CHANGED, the association and the student hold the
 * winner's writes, and there is one exit audit row. A row written before the
 * association carried a version exits once as well, and two enrollments of
 * one student for one school year create one association.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

type Exit = 'withdraw' | 'transfer' | 'noShow';

const EXIT_ACTIONS = ['STUDENT_WITHDRAWN', 'STUDENT_TRANSFERRED_OUT', 'STUDENT_NO_SHOW'];
const STORED: Record<Exit, { status: string; action: string }> = {
  withdraw: { status: 'withdrawn', action: 'STUDENT_WITHDRAWN' },
  transfer: { status: 'transferred', action: 'STUDENT_TRANSFERRED_OUT' },
  noShow: { status: 'withdrawn', action: 'STUDENT_NO_SHOW' },
};

describe('concurrent exits of one association (DynamoDB Local, ACAD-QA-1)', () => {
  const table = uniqueTableName('exit-race');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const otherSchool = randomUUID();
  const year = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-registrar', email: 'registrar', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's' };
  let ddb: DynamoDBClientService;
  let svc: EnrollmentService;
  let gate: { arrive: (action: string) => Promise<void>; done: () => void } | undefined;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey }, ConsistentRead: true }))).Item;
  const exitAudits = async (key: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []).filter((a) => a.target.id === key && EXIT_ACTIONS.includes(a.action));

  /** Holds each exit's transaction until all have arrived, then commits them one at a time in `order` (by audit action). */
  const holdInOrder = (order: string[]) => {
    const waiting = new Map<string, Array<() => void>>();
    let arrived = 0;
    const next = () => {
      const action = order.shift();
      if (action) waiting.get(action)!.shift()!();
    };
    gate = {
      arrive: (action) => new Promise<void>((release) => {
        waiting.set(action, [...(waiting.get(action) ?? []), release]);
        if (++arrived === order.length) next();
      }),
      done: next,
    };
  };

  const enrolled = async (opts: { legacy?: boolean } = {}) => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Asha', lastName: 'Rai', studentNumber: 'SN', status: 'active', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta, version: 1,
    } as any);
    await put(s);
    const e = createEnrollmentEntity(tenantId, randomUUID(), s.studentId, schoolId, year, { gradeLevel: '5', status: 'enrolled', entryDate: '2026-04-14', ...meta, version: 3 } as any);
    if (opts.legacy) delete (e as { version?: number }).version;
    await put(e);
    return { id: s.studentId, key: EntityKeyBuilder.enrollment(schoolId, year, s.studentId) };
  };

  const run = (exit: Exit, studentId: string) => {
    if (exit === 'withdraw') {
      return svc.withdrawStudent(schoolId, year, studentId, { withdrawalDate: '2026-09-01', reason: 'Family moved', exitWithdrawTypeDescriptor: 'Withdrawn' } as never, ctx);
    }
    if (exit === 'transfer') {
      return svc.transferStudent(schoolId, year, studentId, { newSchoolId: otherSchool, effectiveDate: '2026-09-01', transferReason: 'Moved', sendRecords: true } as never, ctx);
    }
    return svc.markNoShow(schoolId, year, studentId, ctx);
  };

  const race = async (a: Exit, b: Exit, opts: { legacy?: boolean } = {}) => {
    const student = await enrolled(opts);
    holdInOrder([STORED[a].action, STORED[b].action]);
    const settled = await Promise.allSettled([run(a, student.id), run(b, student.id)]);
    gate = undefined;
    return { student, settled };
  };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExitReasonCatalog: 'off' } });
    for (const level of ['log', 'debug', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const transactWrite = ddb.transactWrite.bind(ddb);
    const putItem = ddb.putItem.bind(ddb);
    jest.spyOn(ddb, 'putItem').mockImplementation(async (c, item, condition?: string) => {
      const held = (item as { entityType?: string }).entityType === 'ENROLLMENT' ? gate : undefined;
      if (!held) return putItem(c, item, condition);
      await held.arrive('STUDENT_ENROLLED');
      try {
        return await putItem(c, item, condition);
      } finally {
        held.done();
      }
    });
    jest.spyOn(ddb, 'transactWrite').mockImplementation(async (c, items) => {
      const held = gate;
      if (!held) return transactWrite(c, items);
      await held.arrive(items.map((i) => (i.Put?.Item as { action?: string } | undefined)?.action).find((a) => a && EXIT_ACTIONS.includes(a)) ?? '');
      try {
        return await transactWrite(c, items);
      } finally {
        held.done();
      }
    });
    const dataScope: any = { resolveScope: async () => ({ type: 'school' }), isStudentInScope: () => true };
    const events: any = new Proxy({}, { get: () => async () => undefined });
    const identity: any = { getAcademicYears: async () => [{ yearId: year, status: 'active', startDate: '2026-04-01', endDate: '2027-03-31' }] };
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

  const pairs: Array<[Exit, Exit]> = [
    ['withdraw', 'noShow'], ['noShow', 'withdraw'],
    ['withdraw', 'transfer'], ['transfer', 'withdraw'],
    ['noShow', 'transfer'], ['transfer', 'noShow'],
    ['withdraw', 'withdraw'],
  ];

  it.each(pairs)('%s then %s: the first commits, the second is 409 ENROLLMENT_CHANGED, one exit audit row', async (a, b) => {
    const { student, settled } = await race(a, b);
    const won = settled.findIndex((r) => r.status === 'fulfilled');
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(settled[1 - won]).toMatchObject({ status: 'rejected', reason: { status: 409, response: { code: 'ENROLLMENT_CHANGED' } } });
    const winner = [a, b][won];
    expect(winner).toBe(a);
    const association = await get(student.key);
    expect(association).toMatchObject({ status: STORED[winner].status, exitWithdrawDate: expect.any(String), version: 4 });
    const studentRow = await get(EntityKeyBuilder.student(student.id));
    if (winner === 'withdraw') expect(studentRow).toMatchObject({ status: 'withdrawn', primarySchoolId: schoolId });
    if (winner === 'transfer') expect(studentRow).toMatchObject({ status: 'active', primarySchoolId: otherSchool });
    if (winner === 'noShow') expect(studentRow).toMatchObject({ status: 'active', primarySchoolId: schoolId, version: 1 });
    expect(Boolean(await get(EntityKeyBuilder.enrollment(otherSchool, year, student.id)))).toBe(winner === 'transfer');

    expect((await exitAudits(student.key)).map((r) => r.action)).toEqual([STORED[winner].action]);
  });

  it('a legacy association with no version exits once, takes version 1, and a second exit is refused', async () => {
    const { id, key } = await enrolled({ legacy: true });
    await svc.markNoShow(schoolId, year, id, ctx);
    expect(await get(key)).toMatchObject({ status: 'withdrawn', exitWithdrawTypeDescriptor: 'No show', version: 1 });
    await expect(run('withdraw', id)).rejects.toMatchObject({ status: 400 });
    expect(await exitAudits(key)).toHaveLength(1);
  });

  it('two concurrent exits of a legacy association: one commits', async () => {
    const { student, settled } = await race('withdraw', 'noShow', { legacy: true });
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.find((s) => s.status === 'rejected')).toMatchObject({ reason: { status: 409, response: { code: 'ENROLLMENT_CHANGED' } } });
    expect(await get(student.key)).toMatchObject({ version: 1 });
    expect(await exitAudits(student.key)).toHaveLength(1);
  });

  it('two enrollments of one student for one school year at once: one association, the other 409', async () => {
    const s = createStudentEntity(tenantId, randomUUID(), schoolId, {
      schoolId, primarySchoolId: schoolId, firstName: 'Bina', lastName: 'Rai', studentNumber: 'SN2', status: 'pending', currentGradeLevel: '5', dateOfBirth: '2015-01-01', gender: 'F', ...meta, version: 1,
    } as any);
    await put(s);
    const body = (gradeLevel: string) => ({ studentId: s.studentId, schoolId, academicYearId: year, gradeLevel, enrollmentDate: '2026-04-14' }) as never;
    holdInOrder(['STUDENT_ENROLLED', 'STUDENT_ENROLLED']);
    const settled = await Promise.allSettled([svc.createEnrollment(body('5'), ctx), svc.createEnrollment(body('6'), ctx)]);
    gate = undefined;
    const won = settled.find((r): r is PromiseFulfilledResult<Awaited<ReturnType<EnrollmentService['createEnrollment']>>> => r.status === 'fulfilled');
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(settled.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, year, s.studentId))).toMatchObject({ gradeLevel: won!.value.gradeLevel, enrollmentId: won!.value.enrollmentId });
  });
});
