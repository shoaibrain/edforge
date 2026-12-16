/**
 * GSI partition-key tenant-prefix invariant (edforge#1971).
 *
 * The tenant ABAC policy cannot apply `dynamodb:LeadingKeys` to index queries
 * (docs/alpha-launch/gsi-tenant-isolation-audit.md), so isolation on every GSI
 * read depends on the `gsi{N}pk` value the code builds. This spec reads every
 * non-test source file and finds each place a `gsi{N}pk` value is written. A
 * write passes when its value starts with `TENANT#${...}` / `tenant#${...}`
 * directly or through a helper whose return value does. Every other write must
 * be listed in BASELINE with the reason it is safe; the list may only shrink.
 *
 * A new tenant-less key fails here. Either put the tenant id first, or add a
 * BASELINE row and have the reviewer sign off on why the value cannot cross
 * tenants (and the lookup post-filters by tenantId).
 */
import * as fs from 'fs';
import * as path from 'path';

type Category =
  | 'login-lookup' // resolved before a tenant is known (email, token, subdomain)
  | 'uuid-unique' // bare id that is unique by construction; reads must post-filter tenantId
  | 'external-code' // value issued outside EdForge, uniqueness not guaranteed by the key
  | 'global-sparse'; // sparse janitor index scanned across tenants on purpose

interface Exemption {
  file: string;
  value: string;
  category: Category;
}

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIRS = ['microservices', 'libs'];

export const BASELINE: Exemption[] = [
  { file: 'microservices/academics/src/common/entities/contact.entity.ts', value: 'studentContactGsi2pk(contactId),', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/enrollment.entity.ts', value: 'studentId,', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/exam-course.entity.ts', value: 'examCourseExamGsi2pk(examId),', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/exam-score.entity.ts', value: 'examScoreStudentGsi2pk(data.studentId),', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/exam-score.entity.ts', value: 'examScoreEnrollmentGsi3pk(enrollmentId),', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/exam.entity.ts', value: 'examTermGsi2pk(data.termId),', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/family.entity.ts', value: 'studentId,', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/grade.entity.ts', value: 'studentId,', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/result-card.entity.ts', value: 'resultCardEnrollmentGsi2pk(data.enrollmentId),', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/result-card.entity.ts', value: 'resultCardExamGsi3pk(data.examId),', category: 'uuid-unique' },
  { file: 'microservices/academics/src/common/entities/section-enrollment.entity.ts', value: 'studentId,', category: 'uuid-unique' },
  { file: 'microservices/academics/src/repairs/academic-repairs.service.ts', value: "examScoreStudentGsi2pk(enrollment.studentId), ':unknown': PLACEHOLDER_STUDENT,", category: 'uuid-unique' },
  { file: 'microservices/finance/src/common/entities/finance-job.entity.ts', value: "GSIKeyBuilder.queuedJob('FINANCE_JOB'),", category: 'global-sparse' },
  { file: 'microservices/identity/src/auth/auth.service.ts', value: '`TOKEN#${newAccessTokenHash}`,', category: 'login-lookup' },
  { file: 'microservices/identity/src/auth/auth.service.ts', value: 'GSIKeyBuilder.emailLookup(email),', category: 'login-lookup' },
  { file: 'microservices/identity/src/common/entities/calendar-date.entity.ts', value: 'CalendarDateKeyBuilder.blockLookup(data.blockId),', category: 'uuid-unique' },
  { file: 'microservices/identity/src/common/entities/calendar-date.entity.ts', value: 'CalendarDateKeyBuilder.academicYearLookup(data.academicYearId),', category: 'uuid-unique' },
  { file: 'microservices/identity/src/common/entities/session.entity.ts', value: '`TOKEN#${accessTokenHash}`,', category: 'login-lookup' },
  { file: 'microservices/identity/src/common/entities/staff.entity.ts', value: 'StaffKeyBuilder.emailLookup(data.email.trim()),', category: 'login-lookup' },
  { file: 'microservices/identity/src/common/entities/tenant.entity.ts', value: 'GSIKeyBuilder.subdomain(data.subdomain),', category: 'login-lookup' },
  { file: 'microservices/identity/src/common/entities/user.entity.ts', value: '`EMAIL#${data.email.toLowerCase()}`,', category: 'login-lookup' },
  { file: 'microservices/identity/src/schools/schools.service.ts', value: 'emisSchoolCode,', category: 'external-code' },
  { file: 'microservices/identity/src/security/security.service.ts', value: '`TOKEN#${accessTokenHash}`,', category: 'login-lookup' },
  { file: 'microservices/identity/src/users/email-change.ts', value: "GSIKeyBuilder.emailLookup(email), ':at': at, ':by': EMAIL_SYNC_ACTOR, ':old': user.email },", category: 'login-lookup' },
  { file: 'microservices/identity/src/users/email-change.ts', value: "StaffKeyBuilder.emailLookup(email), ':at': at, ':by': EMAIL_SYNC_ACTOR, ':userId': user.userId },", category: 'login-lookup' },
  { file: 'microservices/identity/src/users/login-reissue.service.ts', value: 'GSIKeyBuilder.emailLookup(email),', category: 'login-lookup' },
  { file: 'microservices/identity/src/users/login-reissue.service.ts', value: "StaffKeyBuilder.emailLookup(moved.email), ':at': at, ':by': context.userId,", category: 'login-lookup' },
  { file: 'microservices/identity/src/users/users.service.ts', value: 'GSIKeyBuilder.emailLookup(email),', category: 'login-lookup' },
  { file: 'libs/common-utils/src/outbox.ts', value: 'OUTBOX_PENDING_PK,', category: 'global-sparse' },
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'dist-lambda'].includes(entry.name)) continue;
      sourceFiles(full, out);
    } else if (full.endsWith('.ts') && !/\.(spec|integration\.spec|e2e\.spec)\.ts$/.test(full)) {
      out.push(full);
    }
  }
  return out;
}

const TENANT_TEMPLATE = /^`(TENANT|tenant)#\$\{/;
const HELPER_DEFINITION =
  /(?:function\s+(\w+)\s*\([^)]*\)[^{]*\{\s*(?:\/\/[^\n]*\n\s*)*return\s*([^;]+);)|(?:(?:const\s+(\w+)|^\s{2}(\w+)\s*:)\s*=?\s*\([^)]*\)\s*(?::\s*[\w| ]+)?\s*=>\s*(?:\{?\s*(?:warnIfMissingGSI\([^;]*\);\s*)?return\s*)?([^;\n]+(?:\n[^;\n]+)?))/gm;
const KEY_WRITE = /(?:^|[\s{,(])(['"`]?:?gsi(\d+)pk['"`]?)\s*[:=]\s*(.+)$/i;

function tenantScopedHelpers(files: string[]): Set<string> {
  const helpers = new Set<string>();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(HELPER_DEFINITION)) {
      const name = m[1] || m[3] || m[4];
      const body = (m[2] || m[5] || '').trim();
      if (name && (TENANT_TEMPLATE.test(body) || /\?\s*`(TENANT|tenant)#\$\{/.test(body))) helpers.add(name);
    }
  }
  return helpers;
}

function isNotAKeyValue(rhs: string, line: string): boolean {
  return (
    /^string\b/.test(rhs) ||
    /^undefined\b/.test(rhs) ||
    /KeyCondition|SET |UpdateExpression|begins_with|gsi\d+pk\s*=\s*:/.test(line) ||
    /^(partition\b|e\.gsi)/.test(rhs)
  );
}

/** A write `gsi1pk: cond \n ? a \n : b,` is judged on both branches, not on the condition. */
function valueOf(lines: string[], at: number, rhs: string): string[] {
  if (!/^\s*\?/.test(lines[at + 1] ?? '')) return [rhs];
  const joined = [rhs, ...lines.slice(at + 1, at + 6)].join(' ');
  const branches = /\?\s*(.+?)\s+:\s*(.+?),?\s*$/.exec(joined.replace(/\s+/g, ' '));
  return branches ? [branches[1], branches[2]] : [rhs];
}

export function findUnscopedGsiKeyWrites(files: string[], root: string): Exemption[] {
  const helpers = tenantScopedHelpers(files);
  const found: Exemption[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      const m = KEY_WRITE.exec(line);
      if (!m) return;
      const rhs = m[3].trim();
      if (isNotAKeyValue(rhs, line)) return;
      for (const value of valueOf(lines, i, rhs)) {
        if (/^undefined\b/.test(value.trim())) continue;
        const called = [...value.matchAll(/(\w+)\s*\(/g)].map((x) => x[1]);
        if (TENANT_TEMPLATE.test(value.trim()) || called.some((n) => helpers.has(n))) continue;
        found.push({ file: path.relative(root, file), value: rhs, category: 'uuid-unique' });
        break;
      }
    });
  }
  return found;
}

describe('GSI partition keys carry the tenant id (#1971)', () => {
  const files = SOURCE_DIRS.flatMap((d) => sourceFiles(path.join(ROOT, d)));
  const found = findUnscopedGsiKeyWrites(files, ROOT);
  const keyOf = (e: { file: string; value: string }) => `${e.file} | ${e.value}`;

  it('finds the source tree (guards against an empty scan)', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(found.length).toBeGreaterThan(10);
  });

  it('every gsi pk written without a tenant prefix is in the reviewed baseline', () => {
    const allowed = new Set(BASELINE.map(keyOf));
    const fresh = found.map(keyOf).filter((k) => !allowed.has(k));
    expect(fresh).toEqual([]);
  });

  it('the baseline holds no stale rows, so it can only shrink', () => {
    const present = new Set(found.map(keyOf));
    const stale = BASELINE.map(keyOf).filter((k) => !present.has(k));
    expect(stale).toEqual([]);
  });

  it('flags a tenant-less key (self-test)', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gsi-'));
    const file = path.join(dir, 'bad.entity.ts');
    fs.writeFileSync(
      file,
      [
        'export const ok = (t: string) => ({ gsi1pk: `TENANT#${t}#SCHOOL#x` });',
        'export const bad = (id: string) => ({ gsi2pk: `STUDENT#${id}` });',
        'export const tern = (t: string, x?: string) => ({',
        '  gsi1pk: x',
        '    ? `TENANT#${t}#SEA#${x}`',
        '    : undefined,',
        '});',
        'export const badTern = (x?: string) => ({',
        '  gsi1pk: x',
        '    ? `SEA#${x}`',
        '    : undefined,',
        '});',
      ].join('\n'),
    );
    const hits = findUnscopedGsiKeyWrites([file], dir).map((e) => e.value);
    expect(hits).toEqual(['`STUDENT#${id}` });', 'x']);
  });
});
