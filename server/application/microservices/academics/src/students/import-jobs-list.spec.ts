/**
 * ACAD-6.B09 (#1263.4) — the school's generic import jobs: the source split,
 * every page read, row outcomes left to the job read, and the role table.
 * Proven over DynamoDB Local in import-jobs-list.integration.spec.ts.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { IemisImportJobsService } from './iemis-import-jobs.service';

const ctx = { tenantId: 't', jwtToken: 'j' };

describe('IemisImportJobsService.list by source', () => {
  it('generic reads generic jobs, the register reads the rest; every page; row outcomes left out', async () => {
    const page = (items: unknown[], next?: object) => ({ items, hasMore: !!next, lastEvaluatedKey: next && Buffer.from(JSON.stringify(next)).toString('base64') });
    const query = jest.fn()
      .mockResolvedValueOnce(page([{ jobId: 'a', createdAt: '2026-11-01', importSource: 'generic', rowOutcomes: [{ row: 1 }] }], { tenantId: 't', entityKey: 'IEMIS_JOB#a' }))
      .mockResolvedValueOnce(page([{ jobId: 'b', createdAt: '2026-11-02', importSource: 'generic' }]));
    const jobs = new IemisImportJobsService({ getClient: jest.fn().mockResolvedValue({}), query } as any);
    const out = await jobs.list(SCHOOL, {}, ctx, 'generic');
    expect(out.items.map((j) => j.jobId)).toEqual(['b', 'a']);
    expect(out.items[1].rowOutcomes).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][3]).toContain('importSource = :generic');
    expect(query.mock.calls[1][7]).toEqual({ tenantId: 't', entityKey: 'IEMIS_JOB#a' });
  });
});

describe('GET /academics/students/import/jobs', () => {
  it('needs schoolId and a positive limit, and asks for the generic list', async () => {
    const jobs = { list: jest.fn().mockResolvedValue({ items: [] }) };
    const ctrl = new (StudentsController as any)({}, jobs);
    ctrl.buildContext = () => ({ tenantId: 't', jwtToken: 'j' });
    await expect(ctrl.listGenericImportJobs(undefined, undefined, undefined, undefined, {}, {})).rejects.toThrow('schoolId');
    await expect(ctrl.listGenericImportJobs(SCHOOL, undefined, '0', undefined, {}, {})).rejects.toThrow('limit');
    await ctrl.listGenericImportJobs(SCHOOL, '2026-11-01', '10', 'Mg==', {}, {});
    expect(jobs.list).toHaveBeenCalledWith(SCHOOL, { since: '2026-11-01', limit: 10, cursor: 'Mg==' }, { tenantId: 't', jwtToken: 'j' }, 'generic');
  });

  it('role table: the same as the register job list (students:view)', async () => {
    const run = (handler: any) => roleTable(createAccessHarness({ service: 'academics' }), { controller: StudentsController, handler, query: { schoolId: SCHOOL } }, async () => undefined);
    const generic = await run(StudentsController.prototype.listGenericImportJobs);
    const register = await run(StudentsController.prototype.listIemisImportJobs);
    expect(PERSONAS.filter((p) => generic[p] === 'allow')).toEqual(PERSONAS.filter((p) => register[p] === 'allow'));
  });
});
