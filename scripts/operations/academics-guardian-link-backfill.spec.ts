import {
  applyPlan,
  assertTenant,
  BACKFILL_ACTOR,
  loadLinks,
  parseArgs,
  planBackfill,
  putFor,
  type StudentRow,
} from './academics-guardian-link-backfill';

const T = 't-1';
const NOW = '2026-11-17T00:00:00.000Z';
const student = (studentId: string, guardians: StudentRow['guardians'], over: Partial<StudentRow> = {}): StudentRow => ({
  tenantId: T, entityKey: `STUDENT#${studentId}`, studentId, primarySchoolId: 'school-1', guardians, ...over,
});
const link = (userId: string, studentId: string) => ({ tenantId: T, entityKey: `GUARDIAN_LINK#${userId}#${studentId}` });

describe('academics guardian link backfill (CORE-5.B04)', () => {
  it('plans a row for each linked guardian without one, and counts the rest', () => {
    const plan = planBackfill(
      T,
      [
        student('s1', [{ guardianId: 'g1', userId: 'u1', hasPortalAccess: true }, { guardianId: 'g2', hasPortalAccess: true }]),
        student('s2', [{ guardianId: 'g3', userId: 'u1', hasPortalAccess: false }]),
        student('s3', [{ guardianId: 'g4', userId: 'u2', hasPortalAccess: true }]),
        student('gone', [{ guardianId: 'g5', userId: 'u3', hasPortalAccess: true }], { isActive: false }),
        student('none', undefined),
      ],
      [link('u2', 's3'), link('u9', 's1')],
      NOW,
    );
    expect(plan).toMatchObject({ linked: 3, present: 1, flagWithoutUser: 1, userWithoutFlag: 1, orphanRows: 1 });
    expect(plan.toWrite).toEqual([
      { tenantId: T, entityKey: 'GUARDIAN_LINK#u1#s1', entityType: 'GUARDIAN_LINK', userId: 'u1', studentId: 's1', guardianId: 'g1', schoolId: 'school-1', linkedAt: NOW, linkedBy: BACKFILL_ACTOR },
      { tenantId: T, entityKey: 'GUARDIAN_LINK#u1#s2', entityType: 'GUARDIAN_LINK', userId: 'u1', studentId: 's2', guardianId: 'g3', schoolId: 'school-1', linkedAt: NOW, linkedBy: BACKFILL_ACTOR },
    ]);
  });

  it('two guardians of one student naming the same user plan one row', () => {
    const plan = planBackfill(T, [student('s1', [{ guardianId: 'g1', userId: 'u1' }, { guardianId: 'g2', userId: 'u1' }])], [], NOW);
    expect(plan.toWrite.map((l) => l.guardianId)).toEqual(['g1']);
    expect(plan.linked).toBe(1);
  });

  it('a re-run after apply plans nothing', () => {
    const students = [student('s1', [{ guardianId: 'g1', userId: 'u1', hasPortalAccess: true }])];
    const first = planBackfill(T, students, [], NOW);
    expect(planBackfill(T, students, first.toWrite, NOW).toWrite).toEqual([]);
  });

  it('each put writes only a row that does not exist', () => {
    const [row] = planBackfill(T, [student('s1', [{ guardianId: 'g1', userId: 'u1' }])], [], NOW).toWrite;
    expect(putFor('tbl', row).input).toEqual({ TableName: 'tbl', Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' });
  });

  it('apply counts a row that appeared meanwhile and rethrows anything else', async () => {
    const rows = planBackfill(T, [student('s1', [{ guardianId: 'g1', userId: 'u1' }, { guardianId: 'g2', userId: 'u2' }])], [], NOW).toWrite;
    const send = jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' }));
    await expect(applyPlan({ send } as never, 'tbl', rows)).resolves.toEqual({ written: 1, appeared: 1 });
    const boom = jest.fn().mockRejectedValue(new Error('AccessDenied'));
    await expect(applyPlan({ send: boom } as never, 'tbl', rows)).rejects.toThrow('AccessDenied');
  });

  it('reads every page of link rows', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ Items: [link('u1', 's1')], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [link('u2', 's2')] });
    await expect(loadLinks({ send } as never, { table: 'tbl', tenant: T })).resolves.toHaveLength(2);
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: 1 });
    expect(send.mock.calls[0][0].input.ExpressionAttributeValues).toEqual({ ':tenant': T, ':p': 'GUARDIAN_LINK#', ':t': 'GUARDIAN_LINK' });
  });

  describe('guards', () => {
    it('dry run by default; --apply needs --confirm', () => {
      expect(parseArgs(['--tenant', T, '--region', 'r'])).toMatchObject({ apply: false, production: false, table: 'edforge-academics-basic' });
      expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply'])).toThrow('--confirm');
      expect(() => parseArgs(['--region', 'r'])).toThrow('--tenant');
    });

    it('no METADATA or no tenantTag is refused, even for a dry run', () => {
      expect(() => assertTenant(undefined, { apply: false, production: false })).toThrow('METADATA');
      expect(() => assertTenant({ name: 'A' }, { apply: false, production: false })).toThrow('tenantTag');
    });

    it('apply needs the exact tenant name, and a production tenant also needs --production', () => {
      const dev = { name: 'Dev School', tenantTag: 'internal-dev' };
      expect(() => assertTenant(dev, { apply: true, confirm: 'dev school', production: false })).toThrow('--confirm');
      expect(() => assertTenant(dev, { apply: true, confirm: 'Dev School', production: false })).not.toThrow();
      const prod = { name: 'Live School', tenantTag: 'production' };
      expect(() => assertTenant(prod, { apply: false, production: false })).not.toThrow();
      expect(() => assertTenant(prod, { apply: true, confirm: 'Live School', production: false })).toThrow('--production');
      expect(() => assertTenant(prod, { apply: true, confirm: 'Live School', production: true })).not.toThrow();
    });
  });
});
