/**
 * CORE-13.B04 (DATA-06) — R8 counts staff whose embedded assignments and
 * STAFF_ASSIGNMENT rows disagree, and the repair settles them from an
 * owner-reviewed list: dry run by default, idempotent, counts only.
 */
import { reconcile, type ReconcileInput } from './core-iam-reconcile';
import { planRepair, R8_CODES, runRepair, summarize, exitCode, type StaffState, type Store } from './core-staff-assignment-repair';
import { readReviewedList } from './core-staff-lifecycle-repair';

const T = 'tenant-1';
const NOW = new Date('2026-11-17T00:00:00Z');
const base = (over: Partial<ReconcileInput> = {}): ReconcileInput => ({ tenantId: T, users: [], roles: [], staff: [], students: [], now: NOW, ...over });
let n = 0;
const row = (schoolId: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `STAFF#s1#ASSIGN#r${++n}`, entityType: 'STAFF_ASSIGNMENT' as const, id: `r${n}`, staffId: 's1', schoolId, role: 'teacher',
  isPrimary: false, beginDate: '2026-04-01', assignmentStatus: 'active' as const, createdAt: 't', updatedAt: 't', createdBy: 'a', updatedBy: 'a', version: 1, ...over,
});
const emb = (schoolId: string, over: Record<string, unknown> = {}) => ({ schoolId, role: 'teacher' as const, isPrimary: false, beginDate: '2026-04-01', ...over });

describe('R8 staff assignments (CORE-13.B04)', () => {
  it('flags an embedded-only school, a row the copy lacks, two primaries and a primary school with no active row', () => {
    const res = reconcile(base({
      staff: [{ staffId: 's1', primarySchoolId: 'Z', schoolAssignments: [emb('A'), emb('B')] }],
      assignments: [
        { staffId: 's1', schoolId: 'A', assignmentStatus: 'active', isPrimary: true },
        { staffId: 's1', schoolId: 'C', assignmentStatus: 'active', isPrimary: true },
      ],
    }));
    expect(res.findings.map((f) => [f.code, f.schoolId]).sort()).toEqual([
      ['R8_ASSIGN_EMBEDDED_ONLY', 'B'], ['R8_ASSIGN_ROW_ONLY', 'C'], ['R8_MULTI_PRIMARY', undefined], ['R8_PRIMARY_NOT_ASSIGNED', 'Z'],
    ]);
  });

  it('agreeing data is clean; an ended embedded entry or an ended row is not drift; R8 is skipped without rows', () => {
    const clean = reconcile(base({
      staff: [{ staffId: 's1', primarySchoolId: 'A', schoolAssignments: [emb('A', { isPrimary: true }), emb('B', { endDate: '2026-01-01' })] }],
      assignments: [{ staffId: 's1', schoolId: 'A', assignmentStatus: 'active', isPrimary: true }, { staffId: 's1', schoolId: 'B', assignmentStatus: 'ended' }],
    }));
    expect(clean.findings.filter((f) => f.code.startsWith('R8'))).toEqual([]);
    expect(reconcile(base({ staff: [{ staffId: 's1', schoolAssignments: [emb('A')] }] })).skipped).toContain('R8 (assignment rows not loaded)');
  });
});

describe('planRepair (CORE-13.B04)', () => {
  const ids = () => { let i = 0; return () => `new-${++i}`; };

  it('creates the missing row, makes the primary-school row the only primary, points the marker at it and rewrites the copy', () => {
    const extra = row('C', { isPrimary: true });
    const state: StaffState = {
      staff: { staffId: 's1', firstName: 'Asha', lastSurname: 'Rai', primarySchoolId: 'A', schoolAssignments: [emb('A', { isPrimary: true })] },
      rows: [extra],
      markerAssignmentId: extra.id,
    };
    const plan = planRepair(T, state, NOW, ids());
    const created = plan.actions.find((a) => a.kind === 'create-row');
    expect(created).toMatchObject({ row: { schoolId: 'A', isPrimary: true, assignmentStatus: 'active', staffName: 'Asha Rai', id: 'new-1' } });
    expect(plan.actions).toEqual(expect.arrayContaining([
      { kind: 'set-primary', assignmentId: extra.id, isPrimary: false },
      { kind: 'set-marker', assignmentId: 'new-1' },
      expect.objectContaining({ kind: 'refresh-embedded' }),
    ]));
    expect(plan.actions.find((a) => a.kind === 'set-primary-school')).toBeUndefined();
    expect(plan.review).toBeUndefined();
  });

  it('with no row at the primary school, the only active primary wins and primarySchoolId follows it', () => {
    const only = row('B', { isPrimary: true });
    const plan = planRepair(T, { staff: { staffId: 's1', primarySchoolId: 'GONE', schoolAssignments: [emb('B', { isPrimary: true })] }, rows: [only], markerAssignmentId: only.id }, NOW, ids());
    expect(plan.actions).toEqual([{ kind: 'set-primary-school', schoolId: 'B' }]);
  });

  it('two primaries and none at the primary school: left for review, the primary untouched', () => {
    const plan = planRepair(T, { staff: { staffId: 's1', primarySchoolId: 'GONE', schoolAssignments: [emb('B', { isPrimary: true }), emb('C', { isPrimary: true })] }, rows: [row('B', { isPrimary: true }), row('C', { isPrimary: true })] }, NOW, ids());
    expect(plan.review).toBe('primary-ambiguous');
    expect(plan.actions.filter((a) => a.kind === 'set-primary' || a.kind === 'set-marker' || a.kind === 'set-primary-school')).toEqual([]);
  });

  it('agreeing rows and copy need nothing (idempotent)', () => {
    const r = row('A', { isPrimary: true });
    expect(planRepair(T, { staff: { staffId: 's1', primarySchoolId: 'A', schoolAssignments: [emb('A', { isPrimary: true })] }, rows: [r], markerAssignmentId: r.id }, NOW).actions).toEqual([]);
  });

  it('a copy read back from DynamoDB (keys sorted) still agrees (CORE-DEPLOY-11)', () => {
    const r = row('A', { isPrimary: true });
    const stored = Object.fromEntries(Object.entries(emb('A', { isPrimary: true })).sort(([x], [y]) => x.localeCompare(y)));
    expect(planRepair(T, { staff: { staffId: 's1', primarySchoolId: 'A', schoolAssignments: [stored as ReturnType<typeof emb>] }, rows: [r], markerAssignmentId: r.id }, NOW).actions).toEqual([]);
  });
});

describe('runRepair (CORE-13.B04)', () => {
  function store(states: Record<string, StaffState | undefined>) {
    const applied: Array<{ staffId: string; kinds: string[] }> = [];
    const s: Store = {
      load: async (id) => { if (id === 'boom') throw new Error('x'); return states[id]; },
      apply: async (id, actions) => { applied.push({ staffId: id, kinds: actions.map((a) => a.kind) }); },
    };
    return { s, applied };
  }
  const drifted = (): StaffState => ({ staff: { staffId: 's1', primarySchoolId: 'A', schoolAssignments: [emb('A', { isPrimary: true })] }, rows: [] });

  it('dry run writes nothing; apply writes; counts carry no identifiers; exit codes follow the outcome', async () => {
    const dry = store({ s1: drifted() });
    const sumDry = await runRepair(T, ['s1', 'missing', 'boom'], false, dry.s, NOW);
    expect(dry.applied).toEqual([]);
    expect(sumDry).toMatchObject({ staff: 3, changed: 1, missing: 1, failed: 1 });
    expect(exitCode(sumDry, false)).toBe(1);
    const wet = store({ s1: drifted() });
    const sumWet = await runRepair(T, ['s1'], true, wet.s, NOW);
    // The new row's embedded copy is what the staff row already holds, so no refresh.
    expect(wet.applied).toEqual([{ staffId: 's1', kinds: ['create-row', 'set-marker'] }]);
    expect(exitCode(sumWet, true)).toBe(0);
    const lines = summarize(sumWet, { staffIds: ['s1'], rows: 1, ignored: 0 }, true).join('\n');
    expect(lines).not.toContain('s1');
    expect(lines).toContain('action create-row=1');
  });

  it('reads only R8 rows of the reviewed list, for this tenant only', () => {
    const csv = ['code,tenantId,userId,staffId,studentId,guardianId,schoolId,detail', `R8_MULTI_PRIMARY,${T},,s1,,,,2`, `R3_ACTIVE_ROLE_ENDED_STAFF,${T},u1,s2,,,A,`].join('\n');
    expect(readReviewedList(csv, T, R8_CODES)).toEqual({ staffIds: ['s1'], rows: 2, ignored: 1 });
    expect(() => readReviewedList(csv.replace(`R8_MULTI_PRIMARY,${T}`, 'R8_MULTI_PRIMARY,other'), T, R8_CODES)).toThrow('another tenant');
  });
});
