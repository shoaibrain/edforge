/**
 * #2380 — an in-memory single table for the score-sheet specs: key and GSI
 * reads, and puts, updates, condition checks and transactions with the
 * condition expressions the exam score and score sheet code writes.
 */
import { ExamScoresService } from '../../exam-scores.service';
import { ScoreSheetsService } from '../score-sheets.service';
import { AcademicAuditService } from '../../../common/services/academic-audit.service';
import type { RequestContext } from '../../../common/entities/base.entity';

type Item = Record<string, any>;
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function resolve(token: string, names: Record<string, string> = {}): string {
  return token.startsWith('#') ? names[token] ?? token : token;
}

function holds(item: Item | undefined, expr: string | undefined, values: Record<string, unknown> = {}, names: Record<string, string> = {}): boolean {
  if (!expr) return true;
  let rest = expr;
  if (rest.includes('(attribute_not_exists(isActive) OR isActive = :live)')) {
    if (!item || item.isActive === false) return false;
    rest = rest.replace('(attribute_not_exists(isActive) OR isActive = :live)', '').replace(/^\s*AND\s*/, '');
  }
  const unwrap = (c: string): string => (c.startsWith('(') && c.endsWith(')') ? unwrap(c.slice(1, -1).trim()) : c);
  const clauses = unwrap(rest.trim()).split(/\s+AND\s+/).map((c) => unwrap(c.trim())).filter(Boolean);
  return clauses.every((clause) => {
    const notExists = clause.match(/^attribute_not_exists\((.+)\)$/);
    if (notExists) return !item || item[resolve(notExists[1], names)] === undefined;
    const eq = clause.match(/^(\S+)\s*=\s*(:\S+)$/);
    if (eq) return !!item && JSON.stringify(item[resolve(eq[1], names)]) === JSON.stringify(values[eq[2]]);
    throw new Error(`fake table cannot read the condition "${clause}"`);
  });
}

function applyUpdate(item: Item, expr: string, values: Record<string, unknown>, names: Record<string, string> = {}): Item {
  const next = clone(item);
  const [setPart, removePart] = expr.split(/\s+REMOVE\s+/);
  for (const assignment of setPart.replace(/^SET\s+/, '').split(/,\s*/)) {
    const [lhs, rhs] = assignment.split(/\s*=\s*/);
    const field = resolve(lhs.trim(), names);
    const plus = rhs.match(/^(\S+)\s*\+\s*(:\S+)$/);
    next[field] = plus ? (next[resolve(plus[1], names)] ?? 0) + (values[plus[2]] as number) : clone(values[rhs.trim()]);
  }
  for (const field of removePart ? removePart.split(/,\s*/) : []) delete next[resolve(field.trim(), names)];
  return next;
}

const conditionalFailure = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

export class FakeTable {
  readonly rows = new Map<string, Item>();
  /** Every committed transaction, in order. */
  readonly transactions: Item[][] = [];
  /** Runs before each transaction commits (to simulate a concurrent writer). */
  beforeCommit?: () => void;

  constructor(readonly tenantId = 't') {}

  key(entityKey: string, tenantId = this.tenantId): string {
    return `${tenantId}|${entityKey}`;
  }

  seed(...items: Item[]): void {
    for (const item of items) this.rows.set(this.key(item.entityKey, item.tenantId ?? this.tenantId), clone({ tenantId: this.tenantId, ...item }));
  }

  get(entityKey: string): Item | undefined {
    return clone(this.rows.get(this.key(entityKey)));
  }

  all(prefix: string): Item[] {
    return [...this.rows.values()].filter((r) => String(r.entityKey).startsWith(prefix)).map(clone);
  }

  readonly ddb = {
    getClient: jest.fn(async () => ({})),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, tenantId: string, entityKey: string) => clone(this.rows.get(this.key(entityKey, tenantId))) ?? null),
    query: jest.fn(async (_c: unknown, tenantId: string, prefix?: string) => ({
      items: [...this.rows.values()].filter((r) => r.tenantId === tenantId && (!prefix || String(r.entityKey).startsWith(prefix))).map(clone),
      lastEvaluatedKey: undefined,
    })),
    queryGSI: jest.fn(async (_c: unknown, index: string, pk: string, sk: string, op: string, filter?: string, values?: Record<string, unknown>) => {
      const n = index.replace(/^GSI/i, '');
      const items = [...this.rows.values()].filter((r) => r[`gsi${n}pk`] === pk
        && (op === 'eq' ? r[`gsi${n}sk`] === sk : String(r[`gsi${n}sk`] ?? '').startsWith(sk))
        && holds(r, filter, values));
      return { items: items.map(clone), lastEvaluatedKey: undefined };
    }),
    putItem: jest.fn(async (_c: unknown, item: Item, condition?: string) => {
      if (!holds(this.rows.get(this.key(item.entityKey, item.tenantId)), condition)) throw conditionalFailure();
      this.rows.set(this.key(item.entityKey, item.tenantId), clone(item));
    }),
    updateItem: jest.fn(async (_c: unknown, tenantId: string, entityKey: string, expr: string, values: Record<string, unknown>, condition?: string, names?: Record<string, string>) => {
      const k = this.key(entityKey, tenantId);
      const current = this.rows.get(k);
      if (!holds(current, condition, values, names)) throw conditionalFailure();
      const next = applyUpdate(current ?? { tenantId, entityKey }, expr, values, names);
      this.rows.set(k, next);
      return clone(next);
    }),
    transactWrite: jest.fn(async (_c: unknown, items: Item[]) => {
      this.beforeCommit?.();
      const reasons = items.map((op) => {
        const body = op.Put ?? op.Update ?? op.ConditionCheck;
        const entityKey = op.Put ? op.Put.Item.entityKey : body.Key.entityKey;
        const tenantId = op.Put ? op.Put.Item.tenantId : body.Key.tenantId;
        const ok = holds(this.rows.get(this.key(entityKey, tenantId)), body.ConditionExpression, body.ExpressionAttributeValues, body.ExpressionAttributeNames);
        return { Code: ok ? 'None' : 'ConditionalCheckFailed' };
      });
      if (reasons.some((r) => r.Code !== 'None')) {
        throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
      }
      for (const op of items) {
        if (op.Put) this.rows.set(this.key(op.Put.Item.entityKey, op.Put.Item.tenantId), clone(op.Put.Item));
        if (op.Update) {
          const k = this.key(op.Update.Key.entityKey, op.Update.Key.tenantId);
          this.rows.set(k, applyUpdate(this.rows.get(k) ?? { ...op.Update.Key }, op.Update.UpdateExpression, op.Update.ExpressionAttributeValues, op.Update.ExpressionAttributeNames));
        }
      }
      this.transactions.push(clone(items));
    }),
  };
}

// ----------------------------------------------------------------------------
// Fixtures: one school, one exam, a whole paper and a split paper, two classrooms
// ----------------------------------------------------------------------------

export const T = 't';
export const S = 's';
export const EXAM = 'x';
export const AY = 'ay';
export const MATH = 'ec-math';
export const SCI = 'ec-sci';
export const SEC_A = 'sec-a';
export const SEC_B = 'sec-b';

export const users = {
  teacherA: 'u-teacher-a',
  teacherB: 'u-teacher-b',
  vp: 'u-vp',
  vp2: 'u-vp2',
  principal: 'u-principal',
  admin: 'u-admin',
  accountant: 'u-accountant',
  parent: 'u-parent',
};

/** Students: stu-1, stu-2 in classroom A; stu-3 in B; stu-9 in no classroom. */
export const students = { a: ['stu-1', 'stu-2'], b: ['stu-3'], loose: ['stu-9'] };
export const enrollmentOf = (studentId: string): string => `en-${studentId}`;

export function seedSchool(table: FakeTable, opts: { examStatus?: string } = {}): void {
  const schoolPk = `TENANT#${T}#SCHOOL#${S}`;
  table.seed(
    {
      entityKey: `EXAM#${S}#${EXAM}`, entityType: 'EXAM', examId: EXAM, schoolId: S, status: opts.examStatus ?? 'in_progress',
      academicYearId: AY, termId: 'tm', isActive: true, version: 1,
    },
    {
      entityKey: `EXAM_COURSE#${EXAM}#${MATH}`, entityType: 'EXAM_COURSE', examCourseId: MATH, examId: EXAM, schoolId: S,
      courseId: 'course-math', courseName: 'Mathematics', maxMarks: 100, passingMarks: 35, gsi2pk: `exam#${EXAM}`, gsi2sk: 'course#MATH',
    },
    {
      entityKey: `EXAM_COURSE#${EXAM}#${SCI}`, entityType: 'EXAM_COURSE', examCourseId: SCI, examId: EXAM, schoolId: S,
      courseId: 'course-sci', courseName: 'Science', maxMarks: 100, passingMarks: 35, gsi2pk: `exam#${EXAM}`, gsi2sk: 'course#SCI',
      components: [{ code: 'theory', label: 'Theory', fullMarks: 75, passMarks: 27 }, { code: 'practical', label: 'Practical', fullMarks: 25, passMarks: 9 }],
    },
    { entityKey: `COURSE#${S}#course-math`, entityType: 'COURSE', courseId: 'course-math', gradeLevels: [] },
    { entityKey: `COURSE#${S}#course-sci`, entityType: 'COURSE', courseId: 'course-sci', gradeLevels: [] },
  );
  for (const [sectionId, courseId, number, ids] of [
    [SEC_A, 'course-math', '001', students.a], [SEC_B, 'course-math', '002', students.b],
    ['sec-sci-a', 'course-sci', '001', students.a], ['sec-sci-b', 'course-sci', '002', students.b],
  ] as Array<[string, string, string, string[]]>) {
    table.seed({
      entityKey: `SECTION#${S}#${sectionId}`, entityType: 'SECTION', sectionId, courseId, schoolId: S, academicYearId: AY, sectionNumber: number,
      sectionName: `${courseId} ${number}`, isActive: true, gsi1pk: schoolPk, gsi1sk: `SECTION#${courseId}#${number}`,
    });
    for (const studentId of ids) {
      table.seed({ entityKey: `SEC_ENROLL#${S}#${sectionId}#${studentId}`, entityType: 'SEC_ENROLL', sectionId, studentId, isActive: true, gsi1pk: schoolPk, gsi1sk: `SEC_ENROLL#${sectionId}#${studentId}` });
    }
  }
  for (const studentId of [...students.a, ...students.b, ...students.loose]) {
    table.seed({
      entityKey: `ENROLLMENT#${S}#${enrollmentOf(studentId)}`, entityType: 'ENROLLMENT', enrollmentId: enrollmentOf(studentId), studentId, academicYearId: AY,
      status: 'active', gradeLevel: '5', gsi1pk: schoolPk, gsi1sk: `ENROLLMENT#${AY}#${studentId}`,
    });
  }
}

export type Actor = keyof typeof users;

/** The data scope each actor resolves to (a teacher teaches classroom A, or B, of both papers' courses). */
export function scopeOf(actor: Actor): Record<string, unknown> {
  switch (actor) {
    case 'teacherA':
      return { type: 'section', schoolId: S, role: 'Teacher', sections: [
        { sectionId: SEC_A, courseId: 'course-math', studentIds: students.a },
        { sectionId: 'sec-sci-a', courseId: 'course-sci', studentIds: students.a },
      ] };
    case 'teacherB':
      return { type: 'section', schoolId: S, role: 'Teacher', sections: [
        { sectionId: SEC_B, courseId: 'course-math', studentIds: students.b },
        { sectionId: 'sec-sci-b', courseId: 'course-sci', studentIds: students.b },
      ] };
    case 'vp':
    case 'vp2':
      return { type: 'school', schoolId: S, role: 'VicePrincipal' };
    case 'principal':
      return { type: 'school', schoolId: S, role: 'Principal' };
    case 'admin':
      return { type: 'school', schoolId: S, role: 'TenantAdmin' };
    case 'accountant':
      return { type: 'school', schoolId: S, role: 'Accountant' };
    case 'parent':
      return { type: 'student', schoolId: S, role: 'Parent', studentIds: ['stu-1'] };
  }
}

export function ctx(actor: Actor): RequestContext {
  return { tenantId: T, userId: users[actor], email: '', jwtToken: 'j', role: actor === 'admin' ? 'TenantAdmin' : undefined } as RequestContext;
}

export function build(table: FakeTable) {
  const dataScope = {
    resolveScope: jest.fn(async (userId: string) => scopeOf((Object.keys(users) as Actor[]).find((a) => users[a] === userId)!)),
  };
  const audit = new AcademicAuditService(table.ddb as never);
  const sheets = new ScoreSheetsService(table.ddb as never, dataScope as never, audit, {
    staffNamesAtSchool: async (_school: string, ids: string[]) => new Map(ids.map((id) => [id, `Staff ${id}`])),
    getUserDisplayName: async (userId: string) => `User ${userId}`,
    getTenantTimezone: async () => null,
  } as never);
  const events = new Proxy({}, { get: () => () => Promise.resolve() }) as never;
  const scores = new ExamScoresService(table.ddb as never, events, dataScope as never, sheets);
  return { sheets, scores, dataScope };
}

export function flags(on: boolean): void {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadScoreSheets: on ? 'on' : 'off', acadExamScoreEnrollment: 'off' } });
}
