/**
 * ACAD-QA-1: two exits of one StudentSchoolAssociation sent at the same
 * moment, over DynamoDB Local. Both requests read the association before
 * either writes (a gate holds each transaction until both have arrived), so
 * the guards are the only thing between them. Exactly one exit commits, the
 * other is 409 ENROLLMENT_CHANGED, the association and the student hold the
 * winner's writes, and there is one exit audit row. A row written before the
 * association carried a version exits once as well, and two enrollments of
 * one student for one school year create one association. The year-end
 * close, the promotion commit and the enrollment edit hold the same token
 * against an exit, and two exits sent at once with no gate still give one.
 * A promotion after the close records the year's outcome without a second
 * exit, and a multi-row chunk whose middle row a withdraw changed commits the
 * other rows on its retry. DynamoDB Local runs transactions one at a time, so
 * a race here resolves through a failed condition; the TransactionConflict
 * mappings (withdraw, no-show, transfer, promotion retry, roster add) are
 * covered by the unit specs only.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@nestjs/common';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { PromotionCommitService } from '../../microservices/academics/src/promotion/promotion-commit.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { EntityKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

type Exit = 'withdraw' | 'transfer' | 'noShow';

const EXIT_ACTIONS = ['STUDENT_WITHDRAWN', 'STUDENT_TRANSFERRED_OUT', 'STUDENT_NO_SHOW', 'STUDENT_GRADUATED'];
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
  const otherYear = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'fixture-registrar', email: 'registrar', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
  const meta = { createdAt: 'now', updatedAt: 'now', createdBy: 's', updatedBy: 's' };
  let ddb: DynamoDBClientService;
  let svc: EnrollmentService;
  let promotion: PromotionCommitService;
  /** The association whose single updates the gate holds: a close also writes the year's other associations. */
  let gatedKey: string | undefined;
  let gate: { arrive: (action: string) => Promise<void>; done: () => void } | undefined;

  const put = (Item: unknown) => client.send(new PutCommand({ TableName: table, Item: JSON.parse(JSON.stringify(Item)) }));
  const get = async (entityKey: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey }, ConsistentRead: true }))).Item;
  const exitAudits = async (key: string) => ((await client.send(new QueryCommand({
    TableName: table, KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#ACAD#' },
  }))).Items ?? []).filter((a) => a.target.id === key && EXIT_ACTIONS.includes(a.action));

  /**
   * Holds each exit's transaction until all have arrived, then commits them one
   * at a time in `order` (by audit action). A later one (a retry) is not held.
   */
  const holdInOrder = (order: string[]) => {
    const waiting = new Map<string, Array<() => void>>();
    const total = order.length;
    let arrived = 0;
    const next = () => {
      const action = order.shift();
      if (action) waiting.get(action)!.shift()!();
    };
    gate = {
      arrive: (action) => new Promise<void>((release) => {
        if (arrived >= total) return release();
        waiting.set(action, [...(waiting.get(action) ?? []), release]);
        if (++arrived === total) next();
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
    return { id: s.studentId, key: EntityKeyBuilder.enrollment(schoolId, year, s.studentId), enrollmentId: e.enrollmentId };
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
    const updateItem = ddb.updateItem.bind(ddb);
    // The year-end close and the edit write the association with a single update.
    jest.spyOn(ddb, 'updateItem').mockImplementation(async (...args: Parameters<DynamoDBClientService['updateItem']>) => {
      const [, , key, expression, values] = args;
      const held = key === gatedKey && !expression.includes('auditTrail') ? gate : undefined;
      if (!held) return updateItem(...args);
      await held.arrive((values as Record<string, unknown>)[':status'] === 'graduated' ? 'YEAR_END_CLOSE' : 'ENROLLMENT_EDIT');
      try {
        return await updateItem(...args);
      } finally {
        held.done();
      }
    });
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
    const identity: any = { getTenantTimezone: async () => 'Asia/Kathmandu', getAcademicYears: async () => [{ yearId: year, status: 'active', startDate: '2026-04-01', endDate: '2027-03-31' }] };
    svc = new EnrollmentService(ddb, identity, dataScope, events, {} as never, new AcademicAuditService(ddb));
    svc.financeWebhooks = { send: jest.fn() } as never;
    promotion = new PromotionCommitService(ddb, events, new AcademicAuditService(ddb));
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
  const graduate = (enrollmentId: string) => promotion.commit(schoolId, year, otherYear, { decisions: [{ enrollmentId, decision: 'graduated' }] }, ctx);
  const close = () => svc.closeAcademicYearEnrollments(schoolId, year, '2027-03-31', ctx);
  const edit = (studentId: string) => svc.updateEnrollment(schoolId, year, studentId, { gradeLevel: '6' } as never, ctx);
  const ORDER = { withdraw: 'STUDENT_WITHDRAWN', noShow: 'STUDENT_NO_SHOW', close: 'YEAR_END_CLOSE', promotion: 'STUDENT_GRADUATED', edit: 'ENROLLMENT_EDIT' } as const;
  const conflict = { status: 'rejected', reason: { status: 409, response: { code: 'ENROLLMENT_CHANGED' } } };

  describe('the year-end close, the promotion commit and the edit against an exit', () => {
    it('withdraw then year-end close: the close counts an error and the association stays withdrawn with one exit audit row', async () => {
      const student = await enrolled();
      gatedKey = student.key;
      holdInOrder([ORDER.withdraw, ORDER.close]);
      const [w, c] = await Promise.allSettled([run('withdraw', student.id), close()]);
      gate = undefined;
      gatedKey = undefined;
      expect(w.status).toBe('fulfilled');
      expect(c).toMatchObject({ status: 'fulfilled', value: { errors: 1 } });
      expect(await get(student.key)).toMatchObject({ status: 'withdrawn', version: 4 });
      expect((await exitAudits(student.key)).map((r) => r.action)).toEqual(['STUDENT_WITHDRAWN']);
    });

    it('year-end close then withdraw: the association graduates and the withdraw is 409 ENROLLMENT_CHANGED', async () => {
      const student = await enrolled();
      gatedKey = student.key;
      holdInOrder([ORDER.close, ORDER.withdraw]);
      const [c, w] = await Promise.allSettled([close(), run('withdraw', student.id)]);
      gate = undefined;
      gatedKey = undefined;
      expect(c).toMatchObject({ status: 'fulfilled', value: { errors: 0 } });
      expect(w).toMatchObject(conflict);
      expect(await get(student.key)).toMatchObject({ status: 'graduated', exitWithdrawTypeDescriptor: 'End of school year', version: 4 });
      expect(await exitAudits(student.key)).toEqual([]);
      expect(await get(EntityKeyBuilder.student(student.id))).toMatchObject({ status: 'active' });
    });

    it('promotion graduated then withdraw: the association graduates through the exit transition with its audit row; the withdraw is 409', async () => {
      const student = await enrolled();
      holdInOrder([ORDER.promotion, ORDER.withdraw]);
      const [p, w] = await Promise.allSettled([graduate(student.enrollmentId), run('withdraw', student.id)]);
      gate = undefined;
      gatedKey = undefined;
      expect(p).toMatchObject({ status: 'fulfilled', value: { committedCount: 1 } });
      expect(w).toMatchObject(conflict);
      expect(await get(student.key)).toMatchObject({ status: 'graduated', promotionDecision: 'graduated', exitWithdrawDate: expect.any(String), exitWithdrawTypeDescriptor: 'Graduated', version: 4 });
      expect((await exitAudits(student.key)).map((r) => r.action)).toEqual(['STUDENT_GRADUATED']);
    });

    it('withdraw then promotion graduated: the decision is a per-row failure and the association stays withdrawn', async () => {
      const student = await enrolled();
      holdInOrder([ORDER.withdraw, ORDER.promotion]);
      const [w, p] = await Promise.allSettled([run('withdraw', student.id), graduate(student.enrollmentId)]);
      gate = undefined;
      gatedKey = undefined;
      expect(w.status).toBe('fulfilled');
      expect(p).toMatchObject({ status: 'fulfilled', value: { committedCount: 0, failures: [{ enrollmentId: student.enrollmentId, reason: expect.stringContaining('changed meanwhile') }] } });
      const row = await get(student.key);
      expect(row).toMatchObject({ status: 'withdrawn', version: 4 });
      expect(row).not.toHaveProperty('promotionDecision');
      expect((await exitAudits(student.key)).map((r) => r.action)).toEqual(['STUDENT_WITHDRAWN']);
    });

    it('a promotion commit after a withdraw is refused and leaves the row unchanged; no provisional association is opened', async () => {
      const student = await enrolled();
      await run('withdraw', student.id);
      // The legacy auditTrail append is fire-and-forget after the withdraw; it is not part of the association's state.
      const state = async () => ({ ...(await get(student.key)), auditTrail: undefined });
      const before = await state();
      const graduated = await graduate(student.enrollmentId);
      const promoted = await promotion.commit(schoolId, year, otherYear, { decisions: [{ enrollmentId: student.enrollmentId, decision: 'promoted', targetGradeLevel: '6' }] }, ctx);
      for (const result of [graduated, promoted]) {
        expect(result).toMatchObject({ committedCount: 0, failures: [{ enrollmentId: student.enrollmentId, reason: expect.stringContaining('the enrollment has already ended (withdrawn)') }] });
      }
      expect(await state()).toEqual(before);
      expect(await get(EntityKeyBuilder.enrollment(schoolId, otherYear, student.id))).toBeUndefined();
      expect((await exitAudits(student.key)).map((r) => r.action)).toEqual(['STUDENT_WITHDRAWN']);
    });

    it.each([['edit', 'noShow'], ['noShow', 'edit']] as const)('%s then %s: the first commits, the second is 409 ENROLLMENT_CHANGED', async (first, second) => {
      const student = await enrolled();
      gatedKey = student.key;
      holdInOrder([ORDER[first], ORDER[second]]);
      const act = (w: 'edit' | 'noShow') => (w === 'edit' ? edit(student.id) : run('noShow', student.id));
      const settled = await Promise.allSettled([act(first), act(second)]);
      gate = undefined;
      gatedKey = undefined;
      expect(settled[0].status).toBe('fulfilled');
      expect(settled[1]).toMatchObject(conflict);
      const row = await get(student.key);
      expect(row).toMatchObject({ version: 4, status: first === 'noShow' ? 'withdrawn' : 'enrolled', gradeLevel: first === 'edit' ? '6' : '5' });
      expect(await exitAudits(student.key)).toHaveLength(first === 'noShow' ? 1 : 0);
    });
  });

  describe('promote, then close (owner decision on the deployer review)', () => {
    const commit = (decisions: Array<{ enrollmentId: string; decision: string; targetGradeLevel?: string }>) =>
      promotion.commit(schoolId, year, otherYear, { decisions } as never, ctx);

    it.each(['promoted', 'conditional', 'retained', 'graduated', 'withdrawn', 'transferred_out'])(
      'close then %s: refused per row with the order named; the closed row is unchanged and no provisional row is opened',
      async (decision) => {
        const student = await enrolled();
        await close();
        // The close's legacy auditTrail append is fire-and-forget; it is not part of the association's state.
        const state = async () => ({ ...(await get(student.key)), auditTrail: undefined });
        const before = await state();
        const result = await commit([{ enrollmentId: student.enrollmentId, decision, ...(decision === 'promoted' || decision === 'conditional' ? { targetGradeLevel: '6' } : {}) }]);
        expect(result).toMatchObject({
          committedCount: 0,
          failures: [{ enrollmentId: student.enrollmentId, reason: 'the enrollment has already ended (graduated); promote before closing the year' }],
        });
        expect(await state()).toEqual(before);
        expect(before).toMatchObject({ status: 'graduated', exitWithdrawTypeDescriptor: 'End of school year' });
        expect(before).not.toHaveProperty('promotionDecision');
        expect(await get(EntityKeyBuilder.enrollment(schoolId, otherYear, student.id))).toBeUndefined();
        expect(await exitAudits(student.key)).toEqual([]);
      },
    );

    it('promoted, retained and conditional, then close: each decision stays, the close graduates each row at year end, and the next-year rows stand', async () => {
      const students = [await enrolled(), await enrolled(), await enrolled()];
      const decisions = [
        { enrollmentId: students[0]!.enrollmentId, decision: 'promoted', targetGradeLevel: '6' },
        { enrollmentId: students[1]!.enrollmentId, decision: 'retained' },
        { enrollmentId: students[2]!.enrollmentId, decision: 'conditional', targetGradeLevel: '6' },
      ];
      expect(await commit(decisions)).toMatchObject({ committedCount: 3, chunksTotal: 1, chunksSucceeded: 1, failures: undefined });
      expect(await close()).toMatchObject({ errors: 0 });
      for (const [i, student] of students.entries()) {
        expect(await get(student.key)).toMatchObject({
          status: 'graduated', exitWithdrawDate: '2027-03-31', exitWithdrawTypeDescriptor: 'End of school year', promotionDecision: decisions[i]!.decision, version: 5,
        });
        expect(await exitAudits(student.key)).toEqual([]);
        const next = await get(EntityKeyBuilder.enrollment(schoolId, otherYear, student.id));
        if (decisions[i]!.targetGradeLevel) expect(next).toMatchObject({ status: 'provisional', gradeLevel: '6', priorEnrollmentId: student.enrollmentId });
        else expect(next).toBeUndefined();
      }
    });

    it('a row with no status takes a decision under the guard that it still has none, as on main', async () => {
      const student = await enrolled();
      const row = { ...(await get(student.key))! };
      delete row.status;
      await put(row);
      expect(await commit([{ enrollmentId: student.enrollmentId, decision: 'promoted', targetGradeLevel: '6' }])).toMatchObject({ committedCount: 1, failures: undefined });
      expect(await get(student.key)).toMatchObject({ promotionDecision: 'promoted', version: 4 });
      expect(await get(student.key)).not.toHaveProperty('status');
      expect(await get(EntityKeyBuilder.enrollment(schoolId, otherYear, student.id))).toMatchObject({ status: 'provisional', priorEnrollmentId: student.enrollmentId });
    });

    it('a student who already has a next-year row: the reason says so, and the decision is not written', async () => {
      const student = await enrolled();
      await put(createEnrollmentEntity(tenantId, randomUUID(), student.id, schoolId, otherYear, { gradeLevel: '6', status: 'enrolled', entryDate: '2027-04-14', ...meta, version: 1 } as any));
      const result = await commit([{ enrollmentId: student.enrollmentId, decision: 'promoted', targetGradeLevel: '6' }]);
      expect(result).toMatchObject({
        committedCount: 0,
        chunksSucceeded: 0,
        failures: [{ enrollmentId: student.enrollmentId, reason: 'the student already has an enrollment in the target year; retrying will not help' }],
      });
      expect(await get(student.key)).not.toHaveProperty('promotionDecision');
    });

    it('a graduated decision, then close: the row exited once, by the promotion, and the close skips it', async () => {
      const student = await enrolled();
      expect(await commit([{ enrollmentId: student.enrollmentId, decision: 'graduated' }])).toMatchObject({ committedCount: 1 });
      await close();
      expect(await get(student.key)).toMatchObject({ status: 'graduated', promotionDecision: 'graduated', exitWithdrawTypeDescriptor: 'Graduated', version: 4 });
      expect((await exitAudits(student.key)).map((r) => r.action)).toEqual(['STUDENT_GRADUATED']);
    });
  });

  it('a three-decision chunk whose middle row a withdraw changes: the other two commit on the retry and the middle is reported (re-review finding 2)', async () => {
    const [first, middle, last] = [await enrolled(), await enrolled(), await enrolled()];
    holdInOrder([ORDER.withdraw, ORDER.promotion]);
    const [w, p] = await Promise.allSettled([
      run('withdraw', middle.id),
      promotion.commit(schoolId, year, otherYear, { decisions: [
        { enrollmentId: first.enrollmentId, decision: 'promoted', targetGradeLevel: '6' },
        { enrollmentId: middle.enrollmentId, decision: 'promoted', targetGradeLevel: '6' },
        { enrollmentId: last.enrollmentId, decision: 'graduated' },
      ] }, ctx),
    ]);
    gate = undefined;
    expect(w.status).toBe('fulfilled');
    // The chunk committed in part, so it is not counted as succeeded.
    expect(p).toMatchObject({ status: 'fulfilled', value: { committedCount: 2, chunksTotal: 1, chunksSucceeded: 0, failures: [{ enrollmentId: middle.enrollmentId, reason: expect.stringContaining('changed meanwhile') }] } });

    expect(await get(first.key)).toMatchObject({ status: 'enrolled', promotionDecision: 'promoted', version: 4 });
    expect(await get(EntityKeyBuilder.enrollment(schoolId, otherYear, first.id))).toMatchObject({ status: 'provisional', priorEnrollmentId: first.enrollmentId });
    expect(await exitAudits(first.key)).toEqual([]);

    const changed = await get(middle.key);
    expect(changed).toMatchObject({ status: 'withdrawn', version: 4 });
    expect(changed).not.toHaveProperty('promotionDecision');
    expect(await get(EntityKeyBuilder.enrollment(schoolId, otherYear, middle.id))).toBeUndefined();
    expect((await exitAudits(middle.key)).map((r) => r.action)).toEqual(['STUDENT_WITHDRAWN']);

    expect(await get(last.key)).toMatchObject({ status: 'graduated', promotionDecision: 'graduated', exitWithdrawTypeDescriptor: 'Graduated', version: 4 });
    expect((await exitAudits(last.key)).map((r) => r.action)).toEqual(['STUDENT_GRADUATED']);
  });

  it.each([['withdraw', 'noShow'], ['withdraw', 'transfer'], ['noShow', 'transfer']] as const)(
    '%s and %s sent at once with no gate: exactly one exit commits, whichever it is',
    async (a, b) => {
      const student = await enrolled();
      const settled = await Promise.allSettled([run(a, student.id), run(b, student.id)]);
      const won = settled.findIndex((r) => r.status === 'fulfilled');
      expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      // The loser either read after the winner wrote (400, no transition from an exited status) or lost the write (409).
      expect([400, 409]).toContain((settled[1 - won] as PromiseRejectedResult).reason.status);
      const winner = [a, b][won]!;
      expect(await get(student.key)).toMatchObject({ status: STORED[winner].status, version: 4 });
      expect((await exitAudits(student.key)).map((r) => r.action)).toEqual([STORED[winner].action]);
    },
  );
});
