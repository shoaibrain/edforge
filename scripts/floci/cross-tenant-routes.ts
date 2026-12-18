/**
 * Cross-tenant route sweep (#1969), generated from the tenant API spec. Every
 * operation in server/lib/tenant-api-prod.json is called with tenant A's token
 * and tenant B's ids in the path. A route fails when any response to A shows
 * B's marker, or when B's fixtures differ afterwards. Routes added to the spec
 * are swept without any change here.
 *
 * Run by scripts/floci/isolation-suite.sh after onboard.sh.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { staffBody, studentBody, schoolGrade } from '../smoke-tests/lib/academics-contracts';

const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set: source $FLOCI_STATE/tenants.env first`);
  return v;
};
const BASE = env('BASE');
const TA = env('TA');
const TB = env('TB');
const MARK = env('MARK');
const SA = env('SA');
const SB = env('SB');
const TENANT_B = env('TENANT_B');
// The sweep sends every DELETE in the spec, so it never runs against a real stage.
if (!['localhost', '127.0.0.1', 'floci', 'host.docker.internal'].includes(new URL(BASE).hostname)) {
  throw new Error(`refusing to sweep ${new URL(BASE).hostname}: only a local Floci emulator is allowed`);
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type Method = (typeof METHODS)[number];
// /auth/logout and /auth/refresh act on the caller's own session, not on ids.
const EXCLUDED = new Set(['post /auth/logout', 'post /auth/refresh']);

interface Res { status: number; body: string }
async function call(method: string, path: string, token: string, body?: unknown): Promise<Res> {
  const r = await fetch(`${BASE}${path}`, {
    method: method.toUpperCase(),
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.text() };
}
async function create<T>(path: string, body: unknown, field: string): Promise<T> {
  const r = await call('post', path, TB, body);
  if (r.status >= 300) throw new Error(`fixture ${path}: ${r.status} ${r.body.slice(0, 300)}`);
  return JSON.parse(r.body)[field] as T;
}

async function fixtures(): Promise<Record<string, string>> {
  const school = JSON.parse((await call('get', `/schools/${SB}`, TB)).body);
  const yearId = await create<string>(`/schools/${SB}/academic-years`, {
    name: `AY ${MARK}`, shortName: 'XT', startDate: '2031-04-14', endDate: '2032-04-12', calendarType: 'semester',
  }, 'yearId');
  const departmentId = await create<string>(`/schools/${SB}/departments`, {
    code: `D${MARK.slice(-6)}`, name: `Dept ${MARK}`, description: MARK,
  }, 'departmentId');
  const staffId = await create<string>('/staff', staffBody({
    schoolId: SB, staffUniqueId: `S${MARK.slice(-8)}`, firstName: 'Leak', lastSurname: `Staff ${MARK}`,
    email: `staff-${MARK}@example.com`,
  }), 'staffId');
  const studentId = await create<string>('/academics/students', studentBody({
    schoolId: SB, grade: schoolGrade(school.enabledGradeLevels), firstName: 'Leak', lastName: `Student ${MARK}`,
    dateOfBirth: '2015-03-15', gender: 'female',
  }, { studentNumber: `N${MARK.slice(-8)}` }), 'studentId');
  return { schoolId: SB, yearId, departmentId, staffId, studentId, tenantId: TENANT_B };
}

const reads = (f: Record<string, string>) => [
  `/schools/${f.schoolId}`,
  `/schools/${f.schoolId}/academic-years/${f.yearId}`,
  `/schools/${f.schoolId}/departments/${f.departmentId}`,
  `/staff/${f.staffId}`,
  `/academics/students/${f.studentId}`,
];
const VOLATILE = /"(updatedAt|lastModified|version|lastLoginAt|etag)":("[^"]*"|\d+),?/g;
async function snapshot(f: Record<string, string>): Promise<string[]> {
  return Promise.all(reads(f).map(async (p) => {
    const r = await call('get', p, TB);
    return `${p} ${r.status} ${r.body.replace(VOLATILE, '')}`;
  }));
}

function fakeId(name: string): string {
  const h = createHash('sha256').update(`${MARK}:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function main(): Promise<void> {
  const spec = JSON.parse(readFileSync(join(__dirname, '../../server/lib/tenant-api-prod.json'), 'utf8'));
  const f = await fixtures();
  const before = await snapshot(f);
  // Positive control: B sees its own marker, so a missing marker in A's responses means something.
  const unreadable = before.filter((b) => !b.split(' ')[1].startsWith('2') || !b.includes(MARK));
  if (unreadable.length) throw new Error(`B cannot read its own fixtures: ${unreadable.map((u) => u.slice(0, 120)).join('; ')}`);
  // Reachability control: if the gateway stopped routing (a catch-all that does not
  // match, a missing authorizer), every call below would come back 403/404 and the
  // sweep would pass while testing nothing.
  const own = await call('get', `/schools/${SA}`, TA);
  if (own.status >= 300) throw new Error(`A cannot read its own school through the gateway: ${own.status} ${own.body.slice(0, 200)}`);

  const ops: { method: Method; path: string; url: string; realIds: boolean }[] = [];
  for (const [path, item] of Object.entries<Record<string, unknown>>(spec.paths)) {
    for (const method of METHODS) {
      if (!item[method] || EXCLUDED.has(`${method} ${path}`)) continue;
      let realIds = true;
      const url = path.replace(/\{(\w+)\}/g, (_, n: string) => {
        if (f[n]) return f[n];
        realIds = false;
        return fakeId(n);
      });
      ops.push({ method, path, url, realIds });
    }
  }
  const order: Method[] = ['get', 'post', 'put', 'patch', 'delete'];
  ops.sort((a, b) => order.indexOf(a.method) - order.indexOf(b.method));

  const leaks: string[] = [];
  const acceptedWrites: string[] = [];
  const serverErrors: string[] = [];
  const statuses = new Map<number, number>();
  for (const op of ops) {
    const body = op.method === 'get' || op.method === 'delete' ? undefined : { name: 'changed by A' };
    const r = await call(op.method, op.url, TA, body);
    statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
    const label = `${op.method.toUpperCase()} ${op.path} -> ${r.status}`;
    if (r.body.includes(MARK)) leaks.push(label);
    if (r.status >= 500) serverErrors.push(label);
    if (op.method !== 'get' && op.realIds && op.path.includes('{') && r.status < 300) acceptedWrites.push(label);
  }

  const after = await snapshot(f);
  const changed = before.filter((b, i) => b !== after[i]).map((b) => b.split(' ')[0]);

  const total = Object.values<Record<string, unknown>>(spec.paths)
    .reduce((n, item) => n + METHODS.filter((m) => item[m]).length, 0);
  console.log(`swept ${ops.length} of ${total} operations (${EXCLUDED.size} excluded); ${ops.filter((o) => o.realIds).length} with only real B ids`);
  console.log(`statuses: ${[...statuses].sort((a, b) => a[0] - b[0]).map(([s, n]) => `${s}x${n}`).join(' ')}`);
  for (const w of acceptedWrites) console.log(`WARN  write accepted with B's id in the path: ${w}`);
  for (const e of serverErrors) console.log(`WARN  server error: ${e}`);
  for (const l of leaks) console.log(`FAIL  B's data in a response to A: ${l}`);
  for (const c of changed) console.log(`FAIL  B's fixture changed or gone after the sweep: ${c}`);
  const reached = ops.length - (statuses.get(403) ?? 0) - (statuses.get(404) ?? 0);
  if (reached === 0) console.log('FAIL  every operation returned 403/404: the gateway did not route the sweep');
  const ok = leaks.length === 0 && changed.length === 0 && reached > 0 && ops.length === total - EXCLUDED.size;
  console.log(ok ? 'ok    route sweep: no cross-tenant read or write' : 'FAIL  route sweep');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
