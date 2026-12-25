/**
 * ACAD-3 roster writes over DynamoDB Local: the real sections controller,
 * enrollment service and audit writer; identity is a stub. Each ticket adds
 * its case here (3.B01 roster checks, 3.B02 batch, 3.B03 move, 3.B04 drop,
 * 3.B06 close and reopen, 3.B10 write lock).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BatchWriteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { GlobalExceptionFilter } from '@app/exceptions';
import request = require('supertest');
import { ZodValidationPipe } from 'nestjs-zod';
import { PermissionGuard } from '../../microservices/academics/src/common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../../microservices/academics/src/common/guards/academic-aggregates-staff-only.guard';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../../microservices/academics/src/common/services/academics-events.service';
import { IdentityClientService } from '../../microservices/academics/src/common/services/identity-client.service';
import { DataScopeService } from '../../microservices/academics/src/common/services/data-scope.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { SectionsController } from '../../microservices/academics/src/sections/sections.controller';
import { SectionsService } from '../../microservices/academics/src/sections/sections.service';
import { SectionEnrollmentService } from '../../microservices/academics/src/sections/section-enrollment.service';
import { SectionRulesService } from '../../microservices/academics/src/sections/section-rules.service';
import { SectionLifecycleService } from '../../microservices/academics/src/sections/section-lifecycle.service';
import { SectionRosterPdfService } from '../../microservices/academics/src/sections/section-roster-pdf.service';
import { SectionsSummaryService } from '../../microservices/academics/src/sections/sections-summary.service';
import { SectionTimetableService } from '../../microservices/academics/src/sections/section-timetable.service';
import { SectionAttentionService } from '../../microservices/academics/src/sections/section-attention.service';
import { SectionCopyYearService } from '../../microservices/academics/src/sections/section-copy-year.service';
import { createCourseEntity, createSectionEntity } from '../../microservices/academics/src/common/entities/course.entity';
import { createSectionEnrollmentEntity } from '../../microservices/academics/src/common/entities/section-enrollment.entity';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('classroom roster writes (DynamoDB Local, ACAD-3)', () => {
  const table = uniqueTableName('section-roster');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const [p1, p2] = [randomUUID(), randomUUID()];
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const oldTable = process.env.TABLE_NAME;
  const oldFlags = process.env.CORE_FLAGS_JSON;
  let app: INestApplication;
  let ddb: DynamoDBClientService;
  const http = () => request(app.getHttpServer());
  const meta = { createdAt: 'now', createdBy: 'op', updatedAt: 'now', updatedBy: 'op', version: 1 };
  const course = (code: string) => createCourseEntity(tenantId, randomUUID(), schoolId, {
    courseCode: code, courseName: code, gradeLevels: ['6'], credits: 1, subjectArea: 'science', courseType: 'required',
    typicalDuration: 'year', isActive: true, ...meta,
  } as never);
  const science = course('SCI-6');
  const maths = course('MATH-6');
  const section = (c: { courseId: string; courseName: string }, n: string, o: Record<string, unknown> = {}) =>
    createSectionEntity(tenantId, randomUUID(), schoolId, {
      courseId: c.courseId, courseName: c.courseName, academicYearId: year, sectionNumber: n, primaryTeacherId: randomUUID(),
      maxEnrollment: 30, currentEnrollment: 0, isActive: true, ...meta, ...o,
    } as never);
  const sciA = section(science, 'A', { classPeriodId: p1 });
  const sciB = section(science, 'B', { meetings: [{ dayOfWeek: 2, classPeriodId: p2 }] });
  const mathA = section(maths, 'A', { meetings: [{ dayOfWeek: 3, classPeriodId: p1 }] });
  const mathB = section(maths, 'B', { meetings: [{ dayOfWeek: 3, classPeriodId: p2 }] });
  const students = Array.from({ length: 4 }, () => randomUUID());
  const studentRows = students.flatMap((id, i) => [
    { tenantId, entityKey: EntityKeyBuilder.student(id), entityType: 'STUDENT', studentId: id, firstName: `Pupil${i}`, lastName: 'Rai', status: 'active', currentGradeLevel: '6' },
    {
      tenantId, entityKey: EntityKeyBuilder.enrollment(schoolId, year, id), entityType: 'ENROLLMENT', status: 'enrolled', studentId: id,
      studentName: `Pupil${i} Rai`, gradeLevel: '6', gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `ENROLLMENT#${year}#6`,
    },
  ]);

  const row = async (key: string) => (await client.send(new GetCommand({ TableName: table, Key: { tenantId, entityKey: key } }))).Item;
  const enrolled = async (sectionId: string) => (await row(EntityKeyBuilder.section(schoolId, sectionId)))?.currentEnrollment;
  const audits = async () => ((await client.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
    ExpressionAttributeValues: { ':t': tenantId, ':p': 'AUDIT#' },
  }))).Items ?? []);
  const association = (sectionId: string, studentId: string) => row(`SEC_ENROLL#${schoolId}#${sectionId}#${studentId}`);
  const setFlags = (flags: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: flags }); };

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    setFlags({});
    const rows = [science, maths, sciA, sciB, mathA, mathB, ...studentRows];
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) } }));
    }
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const identity = {
      getSchoolConfiguration: async () => ({ schoolDays: [0, 1, 2, 3, 4, 5] }),
      getBranding: async () => ({ branding: { formalName: 'Sample Secondary School', addressLines: ['Ward 4'] } }),
      getCurrentTemplate: async () => { throw new Error('no template'); },
      getSchool: async () => ({ name: 'Sample' }),
      getAcademicYears: async () => [{ yearId: year, name: '2083' }],
    };
    const module = await Test.createTestingModule({
      controllers: [SectionsController],
      providers: [
        SectionsService, SectionRulesService, SectionEnrollmentService, SectionLifecycleService, SectionRosterPdfService, AcademicAuditService,
        { provide: SectionsSummaryService, useValue: {} },
        { provide: SectionTimetableService, useValue: {} },
        { provide: SectionAttentionService, useValue: {} },
        { provide: SectionCopyYearService, useValue: {} },
        { provide: DynamoDBClientService, useValue: ddb },
        { provide: AcademicsEventsService, useValue: {} },
        { provide: IdentityClientService, useValue: identity },
        { provide: DataScopeService, useValue: { resolveScope: async () => ({ type: 'school', schoolId }), isSectionInScope: () => true, isStudentInScope: () => true } },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard).useValue({ canActivate: () => true })
      .overrideGuard(AcademicAggregatesStaffOnlyGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = { tenantId, userId: 'fixture-operator', email: 'operator@school.test', globalRole: 'TenantAdmin' };
      next();
    });
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await deleteCoreTable(raw, table);
    raw.destroy();
    if (oldTable === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = oldTable;
    if (oldFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = oldFlags;
  });

  const enroll = (sectionId: string, studentId: string) =>
    http().post(`/academics/sections/${sectionId}/students`).query({ schoolId }).send({ studentId });

  describe('roster checks (ACAD-3.B01)', () => {
    it('flag off: a second classroom of the same course is accepted as today', async () => {
      await enroll(sciA.sectionId, students[0]).expect(201);
      await enroll(sciB.sectionId, students[0]).expect(201);
      expect([await enrolled(sciA.sectionId), await enrolled(sciB.sectionId)]).toEqual([1, 1]);
    });

    it('enforce: refuses the same course twice and a clash with a legacy every-day period, and changes no counter', async () => {
      setFlags({ acadEnrollRosterChecks: 'enforce' });
      await enroll(sciA.sectionId, students[1]).expect(201);
      const twice = await enroll(sciB.sectionId, students[1]).expect(409);
      expect(twice.body).toMatchObject({ code: 'SECTION_COURSE_ALREADY_TAKEN', meta: { sectionId: sciA.sectionId } });
      const clash = await enroll(mathA.sectionId, students[1]).expect(409);
      expect(clash.body).toMatchObject({ code: 'SECTION_STUDENT_CLASH', meta: { sectionId: sciA.sectionId, dayOfWeek: 3, classPeriodId: p1 } });
      await enroll(mathB.sectionId, students[1]).expect(201);
      expect([await enrolled(sciB.sectionId), await enrolled(mathA.sectionId), await enrolled(mathB.sectionId)]).toEqual([1, 0, 1]);
      setFlags({});
    });
  });
  describe('batch enroll (ACAD-3.B02)', () => {
    it('enrolls who can join, refuses the rest with their codes, and counts only the enrolled', async () => {
      setFlags({ acadEnrollRosterChecks: 'enforce' });
      const before = await enrolled(sciB.sectionId);
      const res = await http().post(`/academics/sections/${sciB.sectionId}/students/batch`).query({ schoolId })
        .send({ studentIds: [students[1], students[2], students[2], students[0]] }).expect(200);
      expect(res.body.results).toEqual([
        expect.objectContaining({ studentId: students[1], status: 'refused', code: 'SECTION_COURSE_ALREADY_TAKEN' }),
        { studentId: students[2], status: 'enrolled' },
        expect.objectContaining({ studentId: students[0], status: 'refused', code: 'SECTION_STUDENT_ALREADY_ENROLLED' }),
      ]);
      expect(await enrolled(sciB.sectionId)).toBe(before + 1);
      setFlags({});
    });
  });
  describe('drop with reason and end date (ACAD-3.B04)', () => {
    it('stores the reason and end date and its audit row, and decrements the counter', async () => {
      const before = await enrolled(sciB.sectionId);
      await http().delete(`/academics/sections/${sciB.sectionId}/students/${students[2]}`).query({ schoolId })
        .send({ reason: 'added_by_mistake', endDate: new Date().toISOString().slice(0, 10) }).expect(204);
      expect(await association(sciB.sectionId, students[2])).toMatchObject({ isActive: false, dropReason: 'added_by_mistake', endDate: expect.any(String) });
      expect(await enrolled(sciB.sectionId)).toBe(before - 1);
      expect((await audits()).filter((a) => a.action === 'SECTION_STUDENT_DROPPED')).toEqual([
        expect.objectContaining({ reason: 'added_by_mistake', target: { type: 'StudentSectionAssociation', id: `SEC_ENROLL#${schoolId}#${sciB.sectionId}#${students[2]}` } }),
      ]);
    });

    it("today's DELETE with no body still drops, as reason other", async () => {
      await http().delete(`/academics/sections/${mathB.sectionId}/students/${students[1]}`).query({ schoolId }).expect(204);
      expect(await association(mathB.sectionId, students[1])).toMatchObject({ isActive: false, dropReason: 'other' });
    });

    it('refuses an unknown reason', async () => {
      await http().delete(`/academics/sections/${sciA.sectionId}/students/${students[1]}`).query({ schoolId }).send({ reason: 'expelled' }).expect(400);
      expect(await association(sciA.sectionId, students[1])).toMatchObject({ isActive: true });
    });
  });
  describe('move between classrooms (ACAD-3.B03)', () => {
    it('ends here and begins there with both counters and one audit row, in one transaction', async () => {
      await enroll(sciA.sectionId, students[3]).expect(201);
      const [a, b] = [await enrolled(sciA.sectionId), await enrolled(sciB.sectionId)];
      const res = await http().post(`/academics/sections/${sciA.sectionId}/students/${students[3]}/move`).query({ schoolId })
        .send({ toSectionId: sciB.sectionId, reason: 'Timetable change' }).expect(200);
      expect(res.body).toMatchObject({ fromSectionId: sciA.sectionId, toSectionId: sciB.sectionId });
      expect([await enrolled(sciA.sectionId), await enrolled(sciB.sectionId)]).toEqual([a - 1, b + 1]);
      expect(await association(sciA.sectionId, students[3])).toMatchObject({ isActive: false, dropReason: 'moved', endDate: res.body.effectiveDate });
      expect(await association(sciB.sectionId, students[3])).toMatchObject({ isActive: true, beginDate: res.body.effectiveDate });
      expect((await audits()).filter((x) => x.action === 'SECTION_STUDENT_MOVED')).toEqual([expect.objectContaining({ reason: 'Timetable change' })]);
    });

    it('refuses a classroom of another course and leaves both rosters as they were', async () => {
      const res = await http().post(`/academics/sections/${sciB.sectionId}/students/${students[3]}/move`).query({ schoolId })
        .send({ toSectionId: mathA.sectionId }).expect(400);
      expect(res.body.code).toBe('SECTION_MOVE_DIFFERENT_COURSE');
      expect(await association(sciB.sectionId, students[3])).toMatchObject({ isActive: true });
    });

    it('a move into a classroom the student is already in fails as a whole', async () => {
      const before = [await enrolled(sciA.sectionId), await enrolled(sciB.sectionId)];
      const res = await http().post(`/academics/sections/${sciA.sectionId}/students/${students[0]}/move`).query({ schoolId })
        .send({ toSectionId: sciB.sectionId }).expect(409);
      expect(res.body.code).toBe('SECTION_STUDENT_ALREADY_ENROLLED');
      expect([await enrolled(sciA.sectionId), await enrolled(sciB.sectionId)]).toEqual(before);
      expect(await association(sciA.sectionId, students[0])).toMatchObject({ isActive: true });
    });
  });
  describe('close and reopen (ACAD-3.B06)', () => {
    it('moves the listed students, ends the rest, closes with audit rows, and lists it as Closed', async () => {
      const [stayed, moving] = [students[0], students[1]];
      const b = await enrolled(sciB.sectionId);
      const res = await http().post(`/academics/sections/${sciA.sectionId}/close`).query({ schoolId })
        .send({ reason: 'merged', note: 'Merged into B', moves: [{ studentIds: [moving], toSectionId: sciB.sectionId }] }).expect(200);
      expect(res.body).toMatchObject({ moved: 1, ended: 1, section: { status: 'closed', closeReason: 'merged', currentEnrollment: 0 } });
      expect(await association(sciB.sectionId, moving)).toMatchObject({ isActive: true });
      expect(await association(sciA.sectionId, stayed)).toMatchObject({ isActive: false, dropReason: 'section_closed' });
      expect(await enrolled(sciB.sectionId)).toBe(b + 1);
      const actions = (await audits()).map((a) => a.action);
      expect(actions.filter((a) => a === 'SECTION_CLOSED')).toHaveLength(1);
      const closed = await http().get('/academics/sections').query({ schoolId, status: 'closed' }).expect(200);
      expect(closed.body.items.map((x: { sectionId: string }) => x.sectionId)).toEqual([sciA.sectionId]);
      const open = await http().get('/academics/sections').query({ schoolId, status: 'open' }).expect(200);
      expect(open.body.items.map((x: { sectionId: string }) => x.sectionId)).not.toContain(sciA.sectionId);
    });

    it('a second close keeps the first one and has nothing left to do', async () => {
      const res = await http().post(`/academics/sections/${sciA.sectionId}/close`).query({ schoolId }).send({ reason: 'other' }).expect(200);
      expect(res.body).toMatchObject({ moved: 0, ended: 0, section: { closeReason: 'merged' } });
      expect((await audits()).filter((a) => a.action === 'SECTION_CLOSED')).toHaveLength(1);
    });

    it('a student who joins after the roster read is ended too, not left active in the closed classroom (ACAD-REVIEW-24)', async () => {
      const room = section(maths, 'C', { meetings: [{ dayOfWeek: 4, classPeriodId: p2 }] });
      await client.send(new PutCommand({ TableName: table, Item: room }));
      await enroll(room.sectionId, students[2]).expect(201);
      const late = students[3];
      const queryGSI = ddb.queryGSI.bind(ddb);
      let rosterReads = 0;
      const spy = jest.spyOn(ddb, 'queryGSI').mockImplementation(async (...args: Parameters<typeof queryGSI>) => {
        const page = await queryGSI(...args);
        if (args[3] === `SEC_ENROLL#${room.sectionId}#` && ++rosterReads === 1) {
          await client.send(new PutCommand({ TableName: table, Item: createSectionEnrollmentEntity(tenantId, schoolId, room.sectionId, late, {
            courseId: maths.courseId, academicYearId: year, studentName: 'Late Joiner', enrolledBy: 'other-operator',
          }) }));
          await client.send(new UpdateCommand({
            TableName: table, Key: { tenantId, entityKey: room.entityKey },
            UpdateExpression: 'SET currentEnrollment = currentEnrollment + :one', ExpressionAttributeValues: { ':one': 1 },
          }));
        }
        return page;
      });
      const res = await http().post(`/academics/sections/${room.sectionId}/close`).query({ schoolId }).send({ reason: 'other' }).expect(200);
      spy.mockRestore();
      expect(res.body).toMatchObject({ moved: 0, ended: 2, section: { status: 'closed', currentEnrollment: 0 } });
      expect(await association(room.sectionId, late)).toMatchObject({ isActive: false, dropReason: 'section_closed' });
    });

    it('reopens with an audit row; ended memberships stay ended', async () => {
      const res = await http().post(`/academics/sections/${sciA.sectionId}/reopen`).query({ schoolId }).send({}).expect(200);
      expect(res.body).toMatchObject({ status: 'open' });
      expect(res.body.closeReason).toBeUndefined();
      expect(await association(sciA.sectionId, students[0])).toMatchObject({ isActive: false });
      expect((await audits()).filter((a) => a.action === 'SECTION_REOPENED')).toHaveLength(1);
      await http().post(`/academics/sections/${sciA.sectionId}/reopen`).query({ schoolId }).send({}).expect(409);
    });
  });
  describe('eligible students (ACAD-3.B07)', () => {
    it('gives each of the year\'s students whether they can join and the enroll\'s reason when not', async () => {
      await enroll(mathB.sectionId, students[2]).expect(201);
      await enroll(sciA.sectionId, students[3]).expect(201);
      const res = await http().get(`/academics/sections/${mathA.sectionId}/eligible-students`).query({ schoolId }).expect(200);
      const byId = Object.fromEntries(res.body.items.map((i: { studentId: string; eligible: boolean; reason?: string; meta?: object }) => [i.studentId, i]));
      expect(res.body.total).toBe(4);
      expect(byId[students[2]]).toMatchObject({ eligible: false, reason: 'SECTION_COURSE_ALREADY_TAKEN', meta: { sectionId: mathB.sectionId } });
      expect(byId[students[3]]).toMatchObject({ eligible: false, reason: 'SECTION_STUDENT_CLASH', meta: { sectionId: sciA.sectionId, dayOfWeek: 3, classPeriodId: p1 } });
      expect(byId[students[0]]).toMatchObject({ eligible: true, studentName: 'Pupil0 Rai', currentGradeLevel: '6' });
      const found = await http().get(`/academics/sections/${mathA.sectionId}/eligible-students`).query({ schoolId, search: 'pupil1' }).expect(200);
      expect(found.body.items.map((i: { studentId: string }) => i.studentId)).toEqual([students[1]]);
    });

    it('agrees with the enroll: an inactive student, an ended year and the student\'s current grade (ACAD-REVIEW-23)', async () => {
      const [inactive, exited, moved] = [randomUUID(), randomUUID(), randomUUID()];
      const rows = ([[inactive, 'withdrawn', '6', undefined], [exited, 'active', '6', '2020-01-31'], [moved, 'active', '9', undefined]] as const)
        .flatMap(([id, status, grade, exitWithdrawDate]) => [
          { tenantId, entityKey: EntityKeyBuilder.student(id), entityType: 'STUDENT', studentId: id, firstName: 'Late', lastName: id.slice(0, 4), status, currentGradeLevel: grade },
          {
            tenantId, entityKey: EntityKeyBuilder.enrollment(schoolId, year, id), entityType: 'ENROLLMENT', status: 'enrolled', studentId: id, gradeLevel: '6',
            ...(exitWithdrawDate && { exitWithdrawDate }), gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `ENROLLMENT#${year}#6`,
          },
        ]);
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.map((Item) => ({ PutRequest: { Item } })) } }));
      const res = await http().get(`/academics/sections/${mathA.sectionId}/eligible-students`).query({ schoolId }).expect(200);
      const byId = Object.fromEntries(res.body.items.map((i: { studentId: string }) => [i.studentId, i]));
      expect(byId[inactive]).toMatchObject({ eligible: false, reason: 'STUDENT_NOT_ACTIVE' });
      expect(byId[exited]).toMatchObject({ eligible: false, reason: 'STUDENT_NOT_ENROLLED_FOR_YEAR' });
      expect(byId[moved]).toBeUndefined();
      await enroll(mathA.sectionId, inactive).expect(400).expect((r) => expect(r.body.code ?? r.body.error?.code).toBe('STUDENT_NOT_ACTIVE'));
      await enroll(mathA.sectionId, exited).expect(400).expect((r) => expect(r.body.code ?? r.body.error?.code).toBe('STUDENT_NOT_ENROLLED_FOR_YEAR'));
    });
  });
  describe('class list PDF (ACAD-3.B05)', () => {
    it('serves the classroom\'s class list as application/pdf', async () => {
      const res = await http().get(`/academics/sections/${sciB.sectionId}/roster.pdf`)
        .query({ schoolId, include: 'studentId,grade', order: 'name', printedOn: '2026-11-20' })
        .set('Accept', 'application/pdf').buffer(true).parse((r, cb) => { const chunks: Buffer[] = []; r.on('data', (c: Buffer) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); })
        .expect(200);
      expect(res.headers['content-type']).toBe('application/pdf');
      expect(res.headers['content-disposition']).toContain('class-list_2026-11-20.pdf');
      expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    }, 30_000);

    it('refuses an unknown column', async () => {
      await http().get(`/academics/sections/${sciB.sectionId}/roster.pdf`).query({ schoolId, include: 'phone' }).expect(400);
    });
  });
});
