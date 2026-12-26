/**
 * ACAD-6.B06 (#1263.1, ADR-08) — the generic import's one row classifier,
 * its response, the dry-run / synchronous / background routing, the job
 * read and its role table, and the worker's generic job. The full runs are
 * proven over DynamoDB Local (generic-import.integration.spec.ts).
 */
import { genericStudentImportSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { classifyGenericRows, genericImportResult, genericJobCounts } from './generic-import';
import { StudentsController } from './students.controller';
import { createWorkerHandler } from '../worker';
import { StudentsService } from './students.service';
import { IemisImportJobsService } from './iemis-import-jobs.service';
import { IemisImportStagingService } from './iemis-import-staging.service';

const row = (over: Record<string, unknown> = {}) => ({ firstName: 'Asha', lastName: 'Rai', birthDate: '2016-03-04', gender: 'F', gradeLevel: '3', guardianName: 'Sita Rai', guardianPhone: '9801234567', ...over });
const onRoster = (over: Record<string, unknown> = {}) => ({ studentId: 'here-1', firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2016-03-04', status: 'active', guardians: [], ...over }) as any;

describe('classifyGenericRows', () => {
  it('fix rows say what to fix; an empty row is skipped; the same child twice in the file is a fix naming the first row when held', () => {
    const out = classifyGenericRows([
      row(), {}, row({ firstName: '' }), row({ birthDate: '04/03/2016' }), row({ gender: 'x' }), row({ gradeLevel: '' }), row({ firstName: 'ASHA ' }),
    ], SCHOOL, [], { holdRepeatedRows: true });
    expect(out.map((r) => [r.outcome, r.reasons[0]?.code])).toEqual([
      ['new', undefined], ['skip', 'empty_row'], ['fix', 'first_name_required'], ['fix', 'birth_date_invalid'], ['fix', 'gender_unknown'], ['fix', 'grade_required'], ['fix', 'repeated_in_file'],
    ]);
    expect(out[6].reasons[0].otherRow).toBe(1);
    expect(out[0].dto).toMatchObject({ firstName: 'Asha', gender: 'female', currentGradeLevel: '3', schoolId: SCHOOL, guardians: [{ firstName: 'Sita', lastName: 'Rai', phone: '9801234567', isPrimary: true }] });
  });

  it('without the hold (acadImportRepeatedRows not enforce) a repeated row is imported as before, with the reason', () => {
    const out = classifyGenericRows([row(), row({ firstName: 'asha' })], SCHOOL, []);
    expect(out.map((r) => [r.outcome, r.reasons[0]?.code])).toEqual([['new', undefined], ['new', 'repeated_in_file']]);
  });

  it('a child already on the roster is skipped with the record; a similar one is new with a possible_duplicate reason; merged records are not candidates', () => {
    const roster = [onRoster(), onRoster({ studentId: 'near-1', firstName: 'Bina', lastName: 'Thapa', dateOfBirth: '2015-01-01' }), onRoster({ studentId: 'gone', firstName: 'Chandra', lastName: 'Rai', mergedIntoStudentId: 'x' })];
    const out = classifyGenericRows([row(), row({ firstName: 'Binaa', lastName: 'Thapa', birthDate: '2015-01-01' }), row({ firstName: 'Chandra' })], SCHOOL, roster);
    expect(out.map((r) => [r.outcome, r.reasons[0]?.code, r.studentId ?? r.reasons[0]?.studentIds?.[0]])).toEqual([
      ['skip', 'already_here', 'here-1'], ['new', 'possible_duplicate', 'near-1'], ['new', undefined, undefined],
    ]);
  });

  it('a guardian on a number marked contactRestricted at the school keeps the mark, cannot pick up and is not primary', () => {
    const roster = [onRoster({ studentId: 'sib', firstName: 'Ravi', dateOfBirth: '2013-01-01', guardians: [{ firstName: 'Hari', lastName: 'Rai', phone: '+977 980-9999999', contactRestricted: true }] })];
    const [out] = classifyGenericRows([row({ guardianName: 'Hari Rai', guardianPhone: '9809999999', guardian2Name: 'Sita Rai', guardian2Phone: '9801234567' })], SCHOOL, roster);
    expect(out.dto?.guardians).toMatchObject([
      { firstName: 'Hari', contactRestricted: true, canPickup: false, isPrimary: false },
      { firstName: 'Sita', canPickup: true, isPrimary: true },
    ]);
    expect(out.dto?.guardians?.[1]).not.toHaveProperty('contactRestricted');
    expect(classifyGenericRows([row()], SCHOOL, roster)[0].dto?.guardians?.[0]).not.toHaveProperty('contactRestricted');
  });

  it.each(['N/A', '-', '12345'])('a guardian phone of "%s" imports and carries no mark', (phone) => {
    const roster = [onRoster({ studentId: 'sib', firstName: 'Ravi', dateOfBirth: '2013-01-01', guardians: [{ firstName: 'Hari', lastName: 'Rai', phone: '9809999999', contactRestricted: true }] })];
    const [out] = classifyGenericRows([row({ guardianPhone: phone })], SCHOOL, roster);
    expect(out.outcome).toBe('new');
    expect(out.dto?.guardians?.[0]).not.toHaveProperty('contactRestricted');
  });

  it.each(['N/A', '-', '12345'])('a marked guardian on the roster with the phone "%s" does not stop the import', (phone) => {
    const roster = [onRoster({ studentId: 'sib', firstName: 'Ravi', dateOfBirth: '2013-01-01', guardians: [{ firstName: 'Hari', lastName: 'Rai', phone, alternatePhone: phone, contactRestricted: true }] })];
    const [out] = classifyGenericRows([row()], SCHOOL, roster);
    expect(out.outcome).toBe('new');
    expect(out.dto?.guardians?.[0]).not.toHaveProperty('contactRestricted');
  });

  it('a leaver who matches is also skipped (the returning match is ACAD-6.B07)', () => {
    expect(classifyGenericRows([row()], SCHOOL, [onRoster({ status: 'withdrawn' })])[0]).toMatchObject({ outcome: 'skip', studentId: 'here-1' });
  });
});

describe('genericImportResult', () => {
  it('keeps today\'s counters and lists, adds the rows and counts; a dry run imports nothing', () => {
    const rows = classifyGenericRows([row(), row({ firstName: 'Bina' }), row({ lastName: '' }), {}], SCHOOL, [onRoster()], { holdRepeatedRows: true });
    const dry = genericImportResult(rows, true, 0);
    expect(dry).toMatchObject({ dryRun: true, imported: 0, skipped: 2, counts: { new: 1, update: 0, fix: 1, skip: 2 } });
    expect(dry.errors).toEqual([{ row: 3, field: 'lastName', message: 'Last name is required' }]);
    expect(dry.duplicates).toEqual([{ row: 1, matches: [{ studentId: 'here-1', name: 'Asha Rai', confidence: 'high' }] }]);
    expect(dry.rows[1]).toEqual({ row: 2, outcome: 'new', reasons: [] });
    rows[1].studentId = 'created-1';
    expect(genericImportResult(rows, false, 0)).toMatchObject({ dryRun: false, imported: 1 });
  });

  it('the job records fixes as errors and duplicates and enrollment failures as warnings, with every row', () => {
    const rows = classifyGenericRows([row({ firstName: 'Binaa', lastName: 'Thapa', birthDate: '2015-01-01' }), row({ gender: '' })], SCHOOL, [onRoster({ studentId: 'near-1', firstName: 'Bina', lastName: 'Thapa', dateOfBirth: '2015-01-01' })]);
    const job = genericJobCounts(genericImportResult(rows, false, 0));
    expect(job.findings.map((f) => [f.row, f.level, f.field])).toEqual([[1, 'warn', 'possible_duplicate'], [2, 'error', 'gender']]);
    expect(job).toMatchObject({ failed: 1, rowOutcomes: [{ row: 1 }, { row: 2 }] });
  });
});

describe('POST /academics/students/import routing', () => {
  function build() {
    const service = {
      importStudents: jest.fn().mockResolvedValue({ dryRun: true }),
      startGenericImportJob: jest.fn().mockResolvedValue({ jobId: 'job-1', totalRows: 2, schoolId: SCHOOL, enrollInAcademicYearId: 'y1' }),
      executeGenericImportAsync: jest.fn(),
    };
    const dispatcher = { dispatch: jest.fn().mockResolvedValue({ transport: 'inline' }) };
    const ctrl = new (StudentsController as any)(service, {}, {}, {}, {}, {}, {}, dispatcher);
    ctrl.buildContext = () => ({ tenantId: 't', userId: 'u' });
    return { ctrl: ctrl as StudentsController, service, dispatcher };
  }
  const res = () => ({ status: jest.fn() }) as any;
  const tenant = {} as any;
  const req = { headers: {} } as any;
  const body = { students: [row(), row({ firstName: 'Bina' })], schoolId: SCHOOL };

  it('the body schema caps at 1000 rows and takes the new switches', () => {
    expect(genericStudentImportSchema.safeParse({ ...body, dryRun: true, background: true, enrollInAcademicYearId: 'y1' }).success).toBe(true);
    expect(genericStudentImportSchema.safeParse({ students: Array.from({ length: 1001 }, () => ({})), schoolId: SCHOOL }).success).toBe(false);
  });

  it('dryRun goes to the dry run; neither switch keeps the synchronous import; enrolling needs background', async () => {
    const { ctrl, service } = build();
    await ctrl.importStudents({ ...body, dryRun: true } as any, tenant, req, res());
    expect(service.importStudents).toHaveBeenLastCalledWith(body.students, SCHOOL, expect.anything(), { dryRun: true });
    await ctrl.importStudents(body as any, tenant, req, res());
    expect(service.importStudents).toHaveBeenLastCalledWith(body.students, SCHOOL, expect.anything());
    await expect(ctrl.importStudents({ ...body, enrollInAcademicYearId: 'y1' } as any, tenant, req, res())).rejects.toMatchObject({ response: { code: 'IMPORT_ENROLL_NEEDS_BACKGROUND' } });
  });

  it('background queues a generic job and answers 202 with its id', async () => {
    const { ctrl, service, dispatcher } = build();
    const r = res();
    const ack = await ctrl.importStudents({ ...body, background: true, enrollInAcademicYearId: 'y1' } as any, tenant, req, r);
    expect(ack).toEqual({ jobId: 'job-1', status: 'queued', totalRows: 2, schoolId: SCHOOL, enrollInAcademicYearId: 'y1' });
    expect(r.status).toHaveBeenCalledWith(202);
    expect(dispatcher.dispatch.mock.calls[0][0]).toMatchObject({ jobId: 'job-1', jobType: 'generic_import', schoolId: SCHOOL, enrollInAcademicYearId: 'y1' });
    await dispatcher.dispatch.mock.calls[0][0].run();
    expect(service.executeGenericImportAsync).toHaveBeenCalledWith('job-1', body.students, SCHOOL, expect.anything(), 'y1');
  });
});

describe('IemisImportJobsService', () => {
  it('a generic job is read only by its school; the register list leaves generic jobs out', async () => {
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue({ jobId: 'j', schoolId: SCHOOL, importSource: 'generic', createdAt: 'x' }), query: jest.fn().mockResolvedValue({ items: [] }) };
    const jobs = new IemisImportJobsService(ddb);
    await expect(jobs.getGeneric('j', SCHOOL, { tenantId: 't', jwtToken: 'j' })).resolves.toMatchObject({ jobId: 'j' });
    await expect(jobs.getGeneric('j', 'other', { tenantId: 't', jwtToken: 'j' })).rejects.toMatchObject({ response: { code: 'IMPORT_JOB_NOT_FOUND' } });
    ddb.getItem.mockResolvedValue({ jobId: 'j', schoolId: SCHOOL });
    await expect(jobs.getGeneric('j', SCHOOL, { tenantId: 't', jwtToken: 'j' })).rejects.toMatchObject({ response: { code: 'IMPORT_JOB_NOT_FOUND' } });
    await jobs.list(SCHOOL, {}, { tenantId: 't', jwtToken: 'j' });
    expect(ddb.query.mock.calls[0][3]).toContain('attribute_not_exists(importSource)');
  });
});

describe('GET /academics/students/import/jobs/:jobId role table', () => {
  it('needs students:view, as the register job read', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: StudentsController, handler: StudentsController.prototype.getGenericImportJob, params: { jobId: 'j' }, query: { schoolId: SCHOOL },
    }, async () => undefined);
    const iemis = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: StudentsController, handler: StudentsController.prototype.getIemisImportJob, params: { jobId: 'j' }, query: { schoolId: SCHOOL },
    }, async () => undefined);
    expect(PERSONAS.filter((p) => out[p] === 'allow')).toEqual(PERSONAS.filter((p) => iemis[p] === 'allow'));
  });
});

describe('worker: a generic_import message', () => {
  it('runs the generic import with the staged rows and the message context', async () => {
    const rows = [row()];
    const students = { executeGenericImportAsync: jest.fn().mockResolvedValue(undefined), executeIemisImportAsync: jest.fn() };
    const jobs = { get: jest.fn().mockResolvedValueOnce({ status: 'queued' }).mockResolvedValueOnce({ status: 'succeeded' }) };
    const staging = { get: jest.fn().mockResolvedValue(rows), delete: jest.fn().mockResolvedValue(undefined) };
    const app: any = { get: (token: unknown) => (token === StudentsService ? students : token === IemisImportJobsService ? jobs : token === IemisImportStagingService ? staging : undefined) };
    const handler = createWorkerHandler({ getApp: async () => app, logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as any });
    const msg = { version: 1, jobId: 'j1', jobType: 'generic_import', tenantId: 't', schoolId: SCHOOL, stagingKey: 'k', enrollInAcademicYearId: 'y1', context: { tenantId: 't', userId: 'u', jwtToken: 'jwt' } };
    const out = await handler({ Records: [{ messageId: 'm1', body: JSON.stringify(msg) }] } as any);
    expect(out).toEqual({ batchItemFailures: [] });
    expect(students.executeGenericImportAsync).toHaveBeenCalledWith('j1', rows, SCHOOL, expect.objectContaining({ tenantId: 't', userId: 'u' }), 'y1');
    expect(students.executeIemisImportAsync).not.toHaveBeenCalled();
    expect(staging.delete).toHaveBeenCalledWith('k', expect.anything());
  });
});
