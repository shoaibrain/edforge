/// <reference types="node" />
/**
 * Persona journeys and cross-role checks on the test tenant (#1774).
 *
 *   npx ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/persona-journeys.ts \
 *     --confirm-tenant <test tenant name> [--seed]
 *
 * The agent personas (edforge-saas-frontend `scripts/test-personas`) hold their
 * school roles at one QA school. This script makes them one family and checks
 * what each role sees of it:
 *
 *   --seed   idempotent link, refused off the test tenant:
 *            - the student persona becomes the portal login of the journey child
 *              (POST /academics/students/{id}/account with the persona's email:
 *              identity reuses the existing account, so its password is kept);
 *            - the parent persona becomes a guardian of the child, gets the Parent
 *              grant for it (POST /users/parent-accounts reuses the account) and
 *              is linked (link-guardian alone grants nothing);
 *            - the parent persona's guardian rows on any other student of the
 *              school are removed, so the parent has exactly one child (the
 *              role retest in post-deploy-roles.ts expects one).
 *   default  reads only: parent and student journeys, cross-role equality
 *            (teacher grades = parent grades; accountant balance and invoices =
 *            parent balance and invoices) and refusals for other families.
 *
 * Inputs (environment, never committed):
 *   PERSONA_TOKEN_DIR  directory of <persona>.json token files ({ IdToken }),
 *                      e.g. the cache `login.mjs all` writes
 *   EDFORGE_API_BASE   API base that serves /academics, /finance, /users
 *   JOURNEY_SCHOOL_ID  the personas' QA school
 *   JOURNEY_CHILD_ID   the journey child: an active student in a section the
 *                      teacher persona teaches, with a billing account
 *   JOURNEY_YEAR_ID    the school's current academic year (`yearId`)
 *
 * Output: one line per check and a sanitized summary; no id, email, host or
 * token is printed. Exit 1 when any check fails, 2 when a guard refuses.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  Api,
  assertTestTenant,
  claimsOf,
  digestOf,
  FetchLike,
  flagOf,
  hasFlag,
  itemsOf,
  ok,
  Recorder,
  renderChecks,
  statusText,
  tenantOfToken,
} from './lib/qa-harness';

export const PERSONAS = ['admin', 'principal', 'teacher', 'accountant', 'staff', 'parent', 'student'] as const;
export type Persona = (typeof PERSONAS)[number];
export type Tokens = Record<Persona, string>;

const AGENT_EMAIL = /^success\+edf-agent-[^@]+@simulator\.amazonses\.com$/;

interface Guardian {
  guardianId?: string;
  email?: string;
  userId?: string;
  hasPortalAccess?: boolean;
  [k: string]: unknown;
}
interface Student {
  studentId: string;
  status?: string;
  hasLogin?: boolean;
  guardians?: Guardian[];
}

export function emailOf(token: string): string {
  const email = claimsOf(token).email;
  if (typeof email !== 'string' || !AGENT_EMAIL.test(email)) throw new Error('Refusing: a token is not an agent persona');
  return email;
}

export function userIdOf(token: string): string {
  const sub = claimsOf(token).sub;
  if (typeof sub !== 'string' || !sub) throw new Error('A token carries no subject');
  return sub;
}

/** Every persona token is an agent persona of the admin's tenant. */
export function assertPersonaTokens(tokens: Tokens): void {
  const tenantId = tenantOfToken(tokens.admin);
  for (const p of PERSONAS) {
    emailOf(tokens[p]);
    if (tenantOfToken(tokens[p]) !== tenantId) throw new Error(`Refusing: the ${p} token belongs to another tenant`);
  }
}

/** Guardians the PATCH keeps: the stored rows minus those with `email`, payload-shaped. */
export function guardiansWithout(guardians: Guardian[], email: string): Guardian[] {
  return guardians
    .filter((g) => g.email?.toLowerCase() !== email.toLowerCase())
    .map(({ hasPortalAccess: _h, userId: _u, ...rest }) => rest);
}

export function hasGuardian(student: Student | undefined, email: string, userId: string): boolean {
  return !!student?.guardians?.some((g) => g.email?.toLowerCase() === email.toLowerCase() && g.hasPortalAccess === true && (!g.userId || g.userId === userId));
}

/** A grade row's comparable part: what the teacher entered, never who saw it. */
export function gradeKey(row: Record<string, unknown>): string {
  const id = row.gradeId ?? row.id ?? row.assessmentId ?? row.examId ?? '';
  const score = row.score ?? row.numericGrade ?? row.marksObtained ?? row.letterGrade ?? row.grade ?? '';
  return `${String(id)}=${String(score)}`;
}

export function gradeDigest(body: unknown): { count: number; digest: string } {
  const rows = itemsOf<Record<string, unknown>>(body);
  const fallback = Array.isArray((body as { grades?: unknown })?.grades) ? ((body as { grades: Record<string, unknown>[] }).grades) : rows;
  const keys = fallback.map(gradeKey).sort();
  return { count: keys.length, digest: digestOf(keys) };
}

export function invoiceDigest(body: unknown): { count: number; digest: string; due: number } {
  const rows = itemsOf<Record<string, unknown>>(body);
  const keys = rows.map((r) => `${String(r.id ?? r.invoiceId)}:${String(r.status)}:${String(r.balanceDue ?? r.amountDue ?? '')}`).sort();
  const due = rows.reduce((sum, r) => sum + Number(r.balanceDue ?? r.amountDue ?? 0), 0);
  return { count: rows.length, digest: digestOf(keys), due };
}

export interface JourneyInput {
  fetchImpl: FetchLike;
  base: string;
  tokens: Tokens;
  schoolId: string;
  childId: string;
  yearId: string;
  confirm: string | undefined;
  seed: boolean;
}

export async function seedFamily(input: JourneyInput, api: (p: Persona) => Api, rec: Recorder): Promise<void> {
  const { schoolId, childId } = input;
  const admin = api('admin');
  const parentEmail = emailOf(input.tokens.parent);
  const parentUserId = userIdOf(input.tokens.parent);
  const studentEmail = emailOf(input.tokens.student);
  rec.section('seed');

  const child = await admin.get<Student>(`/academics/students/${childId}`, { schoolId });
  if (!rec.status('read journey child', child, 200) || !child.body) return;
  rec.expect('journey child is active', child.body.status === 'active', child.body.status);

  if (child.body.hasLogin) {
    rec.skip('student login', 'already linked');
  } else {
    const r = await admin.post(`/academics/students/${childId}/account`, { email: studentEmail }, { schoolId });
    rec.status('POST /academics/students/{id}/account (existing persona)', r, [200, 201]);
  }

  if (hasGuardian(child.body, parentEmail, parentUserId)) {
    rec.skip('parent guardian link', 'already linked');
  } else {
    if (!child.body.guardians?.some((g) => g.email?.toLowerCase() === parentEmail.toLowerCase())) {
      const guardians = [
        ...guardiansWithout(child.body.guardians ?? [], parentEmail),
        { relationship: 'mother', firstName: 'Agent', lastName: 'Parent', email: parentEmail, isPrimary: false, canPickup: true, isEmergencyContact: false },
      ];
      const r = await admin.patch(`/academics/students/${childId}`, { guardians }, { schoolId });
      rec.status('PATCH /academics/students/{id} add parent guardian', r, 200);
    }
    // link-guardian only writes the academics link; the Parent grant for this child comes from identity, which reuses the existing account.
    const fresh = await admin.get<Student>(`/academics/students/${childId}`, { schoolId });
    const guardianId = fresh.body?.guardians?.find((g) => g.email?.toLowerCase() === parentEmail.toLowerCase())?.guardianId;
    const grant = await admin.post('/users/parent-accounts', { email: parentEmail, firstName: 'Agent', lastName: 'Parent', schoolId, studentId: childId, guardianId });
    rec.status('POST /users/parent-accounts (existing persona, grant for the child)', grant, [200, 201]);
    const r = await admin.post(`/academics/students/${childId}/link-guardian`, { userId: parentUserId, guardianId, guardianEmail: parentEmail }, { schoolId });
    rec.status('POST /academics/students/{id}/link-guardian', r, [200, 201]);
  }

  const seen = await api('parent').get('/academics/students', { schoolId, limit: 50 });
  for (const other of itemsOf<Student>(seen.body).filter((s) => s.studentId !== childId)) {
    const full = await admin.get<Student>(`/academics/students/${other.studentId}`, { schoolId });
    if (!ok(full) || !full.body) {
      rec.record('read other child for unlink', 'fail', statusText(full));
      continue;
    }
    const kept = guardiansWithout(full.body.guardians ?? [], parentEmail);
    // A student keeps at least one guardian; a QA record whose only guardian was the persona gets a placeholder without a login.
    const guardians = kept.length ? kept : [{ relationship: 'father', firstName: 'QA', lastName: 'Placeholder', isPrimary: true, canPickup: false, isEmergencyContact: false }];
    const r = await admin.patch(`/academics/students/${other.studentId}`, { guardians }, { schoolId });
    rec.status('PATCH /academics/students/{id} remove parent from another child', r, 200);
  }
}

export async function runJourneys(input: JourneyInput): Promise<Recorder> {
  const rec = new Recorder();
  const { schoolId, childId, yearId } = input;
  const api = (p: Persona) => new Api(input.fetchImpl, input.base, input.tokens[p]);

  rec.section('guard');
  assertPersonaTokens(input.tokens);
  const tenant = await api('admin').get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(input.tokens.admin)}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, input.confirm);
  rec.record('test tenant confirmed', 'pass');

  if (input.seed) await seedFamily(input, api, rec);

  // Parent journey: sees exactly the child, and the child's day.
  rec.section('parent');
  const kids = await api('parent').get('/academics/students', { schoolId, limit: 50 });
  const kidIds = itemsOf<Student>(kids.body).map((s) => s.studentId);
  rec.expect('GET /academics/students shows exactly the linked child', ok(kids) && kidIds.length === 1 && kidIds[0] === childId, `${statusText(kids)}, rows ${kidIds.length}`);
  for (const path of ['grades', 'attendance/summary', 'enrollment'] as const) {
    rec.status(`GET /academics/students/{child}/${path}`, await api('parent').get(`/academics/students/${childId}/${path}`, { schoolId }), 200);
  }
  const parentSections = await api('parent').get(`/academics/students/${childId}/sections`, { schoolId, academicYearId: yearId });
  rec.expect('GET /academics/students/{child}/sections lists the classrooms', ok(parentSections) && itemsOf(parentSections.body).length > 0, `${statusText(parentSections)}, rows ${itemsOf(parentSections.body).length}`);

  // Student journey: sees itself only.
  rec.section('student');
  const self = await api('student').get('/academics/students', { schoolId, limit: 50 });
  const selfIds = itemsOf<Student>(self.body).map((s) => s.studentId);
  rec.expect('GET /academics/students shows only self', ok(self) && selfIds.length === 1 && selfIds[0] === childId, `${statusText(self)}, rows ${selfIds.length}`);
  for (const path of ['grades', 'attendance/summary'] as const) {
    rec.status(`GET /academics/students/{self}/${path}`, await api('student').get(`/academics/students/${childId}/${path}`, { schoolId }), 200);
  }
  const ownSections = await api('student').get(`/academics/students/${childId}/sections`, { schoolId, academicYearId: yearId });
  rec.expect('GET /academics/students/{self}/sections lists the classrooms', ok(ownSections) && itemsOf(ownSections.body).length > 0, `${statusText(ownSections)}, rows ${itemsOf(ownSections.body).length}`);

  // Someone else's child, taken from the roster of the child's classroom.
  rec.section('other family');
  let otherId: string | undefined;
  for (const s of itemsOf<{ sectionId: string }>(parentSections.body)) {
    const roster = itemsOf<{ studentId: string }>((await api('admin').get(`/academics/sections/${s.sectionId}/students`, { schoolId })).body);
    otherId = roster.find((r) => r.studentId !== childId)?.studentId;
    if (otherId) break;
  }
  if (!otherId) {
    rec.skip('other family refusals', 'no classmate found');
  } else {
    for (const p of ['parent', 'student'] as const) {
      const r = await api(p).get<{ grades?: unknown[] }>(`/academics/students/${otherId}/grades`, { schoolId });
      const empty = ok(r) && (r.body?.grades?.length ?? 0) === 0;
      rec.expect(`${p} GET /academics/students/{classmate}/grades shows nothing`, r.status === 403 || r.status === 404 || empty, `${statusText(r)}, rows ${r.body?.grades?.length ?? 0}`);
      const inv = await api(p).get(`/finance/schools/${schoolId}/invoices`, { studentId: otherId });
      rec.expect(`${p} GET /finance/schools/{s}/invoices?studentId={classmate} shows nothing`, inv.status === 403 || inv.status === 404 || (ok(inv) && itemsOf(inv.body).length === 0), `${statusText(inv)}, rows ${itemsOf(inv.body).length}`);
    }
  }

  // Teacher ↔ parent: the same grades.
  rec.section('teacher ↔ parent');
  const teacherGrades = await api('teacher').get(`/academics/students/${childId}/grades`, { schoolId });
  const parentGrades = await api('parent').get(`/academics/students/${childId}/grades`, { schoolId });
  if (ok(teacherGrades) && ok(parentGrades)) {
    const t = gradeDigest(teacherGrades.body);
    const p = gradeDigest(parentGrades.body);
    rec.expect('parent sees the grades the teacher sees', t.digest === p.digest, `teacher rows ${t.count}, parent rows ${p.count}`);
  } else {
    rec.record('parent sees the grades the teacher sees', 'fail', `teacher ${statusText(teacherGrades)}, parent ${statusText(parentGrades)}`);
  }

  // Accountant ↔ parent: the same invoices and balance.
  rec.section('accountant ↔ parent');
  const accInv = await api('accountant').get(`/finance/schools/${schoolId}/invoices`, { studentId: childId });
  const parInv = await api('parent').get(`/finance/schools/${schoolId}/invoices`, { studentId: childId });
  if (ok(accInv) && ok(parInv)) {
    const a = invoiceDigest(accInv.body);
    const p = invoiceDigest(parInv.body);
    rec.expect('parent sees the invoices the accountant sees', a.digest === p.digest, `accountant rows ${a.count}, parent rows ${p.count}`);
    const account = itemsOf<{ id: string; balance?: number }>((await api('accountant').get(`/finance/schools/${schoolId}/student-accounts`, { studentId: childId })).body)[0];
    if (!account) {
      rec.skip('balance reconciles', 'the child has no billing account');
    } else {
      rec.expect('account balance = sum of open invoice balances', Math.abs(Number(account.balance ?? 0) - a.due) < 0.005, `balance vs invoices ${a.due === Number(account.balance) ? 'equal' : 'differ'}`);
      const st = await api('parent').get(`/finance/schools/${schoolId}/student-accounts/${account.id}/statement`);
      rec.status('parent GET statement of own child', st, 200);
    }
  } else {
    rec.record('parent sees the invoices the accountant sees', 'fail', `accountant ${statusText(accInv)}, parent ${statusText(parInv)}`);
  }

  // Roles that must not read the family's money.
  rec.section('refusals');
  for (const p of ['teacher', 'staff', 'student'] as const) {
    const r = await api(p).get(`/finance/schools/${schoolId}/student-accounts`, { studentId: childId });
    rec.status(`${p} GET /finance/schools/{s}/student-accounts refused`, r, 403);
  }
  for (const p of ['parent', 'student'] as const) {
    const r = await api(p).get(`/academics/students/${childId}/account-status`, { schoolId });
    rec.expect(`${p} cannot read login admin for the child`, !ok(r) || r.status === 404, statusText(r));
  }
  return rec;
}

export function loadTokens(dir: string): Tokens {
  const out = {} as Tokens;
  for (const p of PERSONAS) {
    const parsed = JSON.parse(readFileSync(join(dir, `${p}.json`), 'utf8')) as { IdToken?: string };
    if (!parsed.IdToken) throw new Error(`No IdToken for ${p}`);
    out[p] = parsed.IdToken;
  }
  return out;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const { PERSONA_TOKEN_DIR: dir, EDFORGE_API_BASE: base, JOURNEY_SCHOOL_ID: schoolId, JOURNEY_CHILD_ID: childId, JOURNEY_YEAR_ID: yearId } = process.env;
  if (!dir || !base || !schoolId || !childId || !yearId) {
    console.error('Set PERSONA_TOKEN_DIR, EDFORGE_API_BASE, JOURNEY_SCHOOL_ID, JOURNEY_CHILD_ID and JOURNEY_YEAR_ID (header of this file).');
    return 2;
  }
  const fetchImpl: FetchLike = async (url, init) => {
    const res = await fetch(url, init);
    return { status: res.status, text: () => res.text() };
  };
  let rec: Recorder;
  try {
    rec = await runJourneys({ fetchImpl, base, tokens: loadTokens(dir), schoolId, childId, yearId, confirm: flagOf(argv, 'confirm-tenant'), seed: hasFlag(argv, 'seed') });
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  console.log(renderChecks(rec.checks, { title: 'Persona journeys (#1774)', environment: 'unnamed', date: new Date().toISOString().slice(0, 10) }));
  return rec.failed() ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
