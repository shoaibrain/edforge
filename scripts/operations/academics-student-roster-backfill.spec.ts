import {
  findRosterFixes,
  updateFor,
  applyFixes,
  parseArgs,
  loadStudents,
  schoolScope,
  type StudentRow,
} from './academics-student-roster-backfill';

const T = 't-1';
const row = (over: Partial<StudentRow>): StudentRow => ({
  tenantId: T,
  entityKey: `STUDENT#${over.studentId ?? 's-1'}`,
  studentId: 's-1',
  primarySchoolId: 'school-b',
  gsi1pk: schoolScope(T, 'school-b'),
  ...over,
});

describe('academics student roster backfill', () => {
  it('lists students whose roster key names another school, or none', () => {
    const fixes = findRosterFixes([
      row({ studentId: 'ok' }),
      row({ studentId: 'moved', gsi1pk: schoolScope(T, 'school-a') }),
      row({ studentId: 'no-key', gsi1pk: undefined }),
      row({ studentId: 'no-school', primarySchoolId: undefined }),
    ]);
    expect(fixes.map((f) => [f.studentId, f.oldGsi1pk, f.newGsi1pk])).toEqual([
      ['moved', schoolScope(T, 'school-a'), schoolScope(T, 'school-b')],
      ['no-key', '', schoolScope(T, 'school-b')],
    ]);
  });

  it('each write is conditional on the row still holding what was read', () => {
    const [moved, noKey] = findRosterFixes([
      row({ studentId: 'moved', gsi1pk: schoolScope(T, 'school-a') }),
      row({ studentId: 'no-key', gsi1pk: undefined }),
    ]);
    expect(updateFor('tbl', moved).input).toMatchObject({
      UpdateExpression: 'SET gsi1pk = :new',
      ConditionExpression: 'primarySchoolId = :school AND gsi1pk = :old',
      ExpressionAttributeValues: { ':new': schoolScope(T, 'school-b'), ':school': 'school-b', ':old': schoolScope(T, 'school-a') },
    });
    expect(updateFor('tbl', noKey).input.ConditionExpression).toBe('primarySchoolId = :school AND attribute_not_exists(gsi1pk)');
  });

  it('apply reports a row changed meanwhile as skipped, and rethrows anything else', async () => {
    const fixes = findRosterFixes([
      row({ studentId: 'a', gsi1pk: schoolScope(T, 'x') }),
      row({ studentId: 'b', gsi1pk: schoolScope(T, 'x') }),
    ]);
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' }));
    const results = await applyFixes({ send } as any, 'tbl', fixes);
    expect([...results.values()]).toEqual(['updated', 'skipped-changed']);

    const boom = jest.fn().mockRejectedValue(new Error('AccessDenied'));
    await expect(applyFixes({ send: boom } as any, 'tbl', fixes)).rejects.toThrow('AccessDenied');
  });

  it('dry run by default, one tenant per run', () => {
    const base = ['--table', 'tbl', '--region', 'r'];
    expect(() => parseArgs(base)).toThrow('--tenant');
    expect(parseArgs([...base, '--tenant', T])).toMatchObject({ apply: false });
    expect(parseArgs([...base, '--tenant', T, '--apply'])).toMatchObject({ apply: true });
  });

  it('reads students page by page with queries only', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ Items: [row({ studentId: 'a' })], LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: [row({ studentId: 'b' })] });
    const rows = await loadStudents({ send } as any, { table: 'tbl', region: 'r', tenant: T, apply: false });
    expect(rows.map((r) => r.studentId)).toEqual(['a', 'b']);
    for (const [cmd] of send.mock.calls) expect(cmd.constructor.name).toBe('QueryCommand');
  });
});
