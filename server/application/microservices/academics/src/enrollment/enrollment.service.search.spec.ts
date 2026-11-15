import { BadRequestException } from '@nestjs/common';
import { EnrollmentService } from './enrollment.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const YEAR = 'year-1';
const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const gsi1pk = GSIKeyBuilder.schoolScope(TENANT, SCHOOL);

const NAMES = ['Ram Thapa', 'Sita Rai', 'Hari Bhattarai', 'Gita Thapa', 'Sunita Gurung', 'Sītā Sharma'];

/** `n` enrollments in GSI1 order; the student row carries the name, the enrollment only sometimes does. */
function roster(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const [firstName, lastName] = NAMES[i % NAMES.length].split(' ');
    const id = `s-${String(i).padStart(4, '0')}`;
    return {
      enrollment: {
        tenantId: TENANT,
        entityKey: `ENROLLMENT#${SCHOOL}#${YEAR}#${id}`,
        entityType: 'ENROLLMENT',
        gsi1pk,
        gsi1sk: `ENROLLMENT#${YEAR}#${id}`,
        studentId: id,
        schoolId: SCHOOL,
        academicYearId: YEAR,
        status: 'enrolled',
        gradeLevel: '5',
        ...(i % 2 === 0 ? { studentName: `${firstName} ${lastName}` } : {}),
      },
      student: { studentId: id, firstName, lastName, studentNumber: `SN-${i}` },
    };
  });
}

function harness(rows: ReturnType<typeof roster>, scope: Record<string, unknown> = { type: 'school' }) {
  const enrollments = rows.map((r) => r.enrollment);
  const students = new Map(rows.map((r) => [`STUDENT#${r.student.studentId}`, r.student]));
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c, _i, _pk, _sk, _op, _f, _v, _n, limit: number, _fwd, startKey?: Record<string, unknown>) => {
      const from = startKey ? enrollments.findIndex((e) => e.entityKey === startKey.entityKey) + 1 : 0;
      const items = enrollments.slice(from, from + limit);
      const last = items[items.length - 1];
      const more = from + limit < enrollments.length;
      return {
        items: items.map((e) => ({ ...e })),
        lastEvaluatedKey: more
          ? Buffer.from(JSON.stringify({ tenantId: TENANT, entityKey: last.entityKey, gsi1pk, gsi1sk: last.gsi1sk })).toString('base64')
          : undefined,
        hasMore: more,
      };
    }),
    batchGetItems: jest.fn(async (_c, keys: Array<{ entityKey: string }>) =>
      keys.map((k) => students.get(k.entityKey)).filter(Boolean)),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue(scope) };
  const service = new EnrollmentService(ddb as any, {} as any, dataScope as any, {} as any, {} as any);
  return { service, ddb };
}

async function drain(service: EnrollmentService, search: string, limit = 20) {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 500; i++) {
    const page = await service.listEnrollments(SCHOOL, YEAR, ctx, limit, cursor, { search });
    ids.push(...page.items.map((e) => e.studentId));
    if (page.hasMore) expect(page.lastEvaluatedKey).toBeDefined();
    if (!page.hasMore) return ids;
    cursor = page.lastEvaluatedKey;
  }
  throw new Error('did not terminate');
}

describe('EnrollmentService.listEnrollments search', () => {
  it('matches the student record, not only the enrollment snapshot, and pages to the ground truth', async () => {
    const rows = roster(700);
    const { service } = harness(rows);
    const truth = rows
      .filter((r) => `${r.student.firstName} ${r.student.lastName}`.toLowerCase().includes('thapa'))
      .map((r) => r.student.studentId);
    expect(await drain(service, 'thapa')).toEqual(truth);
  });

  it('is case- and diacritic-insensitive and matches a student number', async () => {
    const rows = roster(12);
    const { service } = harness(rows);
    const sita = await drain(service, 'SITA');
    expect(sita).toEqual(rows.filter((r) => /^S[iī]t[aā]$/.test(r.student.firstName)).map((r) => r.student.studentId));
    expect(await drain(service, 'sn-11')).toEqual(['s-0011']);
  });

  it('a single character is ignored (no search)', async () => {
    const { service } = harness(roster(30));
    const page = await service.listEnrollments(SCHOOL, YEAR, ctx, 50, undefined, { search: 'r' });
    expect(page.items).toHaveLength(30);
  });

  it('names a row whose enrollment carries no studentName from the student row', async () => {
    const { service } = harness(roster(4));
    const page = await service.listEnrollments(SCHOOL, YEAR, ctx, 10, undefined, { search: 'sita' });
    expect(page.items.map((e) => e.studentName)).toEqual(['Sita Rai']);
  });

  it('a section scope applies with the search', async () => {
    const rows = roster(60);
    const inScope = rows.filter((_, i) => i % 3 === 0).map((r) => r.student.studentId);
    const { service } = harness(rows, { type: 'section', studentIds: inScope });
    const ids = await drain(service, 'thapa', 5);
    expect(ids.every((id) => inScope.includes(id))).toBe(true);
    expect(ids).toEqual(rows.filter((r, i) => i % 3 === 0 && r.student.lastName === 'Thapa').map((r) => r.student.studentId));
  });

  it('a tampered cursor is a 400', async () => {
    const { service } = harness(roster(3));
    const extra = Buffer.from(JSON.stringify({ tenantId: TENANT, entityKey: 'x', gsi1pk, gsi1sk: 'y', other: 'z' })).toString('base64');
    await expect(service.listEnrollments(SCHOOL, YEAR, ctx, 10, extra, { search: 'ram' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
