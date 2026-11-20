/// <reference types="node" />
/**
 * Platform Core IAM probe runner — `npm run core:smoke` (CORE-0.B07).
 *
 * Signs in each synthetic persona seeded by core-seed-personas.ts over Cognito
 * SRP, runs the walkthrough probes, and prints persona × probe → status/count.
 * Compares with core-iam-smoke.expected.json and exits 1 on any difference.
 *
 * Expected cells are `{ status, count?, known? }` or "unverified":
 *   - `count` is compared only when present;
 *   - `known: "<finding>"` marks today's leak, printed as KNOWN:<finding>;
 *   - "unverified" cells are printed but never fail the run; `--record <path>`
 *     writes the observed matrix in the expected format so a reviewed run can
 *     replace them.
 *
 * Read-only: every probe is a GET. Output carries route keys, statuses and
 * counts only; no ids, emails or tokens.
 *
 * Usage (where the seeded internal-dev tenant is reachable):
 *   export EDFORGE_API_BASE=<api gateway invoke url>        # never committed
 *   export EDFORGE_JWT=<TenantAdmin id token>               # context discovery + tenant-admin row
 *   export CORE_PERSONA_SECRETS=<path outside the repo>     # same file as the seeder
 *   npm run core:smoke -- --school-a <schoolId> --school-b <schoolId> \
 *     --user-pool-id <pool> --client-id <app client> [--region ap-south-1] \
 *     [--state dark] [--expected <path>] [--record <path outside the repo>]
 */

import { createHash, createHmac, randomBytes } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
} from '@aws-sdk/client-cognito-identity-provider';

// ---------------------------------------------------------------------------
// SRP (RFC 5054 3072-bit group, as Cognito's USER_SRP_AUTH uses it)
// ---------------------------------------------------------------------------

export const SRP_N = BigInt(
  '0x' +
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74' +
    '020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437' +
    '4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
    'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05' +
    '98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB' +
    '9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
    'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718' +
    '3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33' +
    'A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
    'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864' +
    'D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2' +
    '08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF',
);
export const SRP_G = 2n;

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** Cognito's padding: even length, plus a 00 byte when the top bit is set (a positive two's-complement value). */
export function padHex(value: bigint | string): string {
  let hex = typeof value === 'bigint' ? value.toString(16) : value.toLowerCase();
  if (hex.length % 2 === 1) hex = `0${hex}`;
  else if ('89abcdef'.includes(hex[0])) hex = `00${hex}`;
  return hex;
}

const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const hexHash = (hex: string) => sha256Hex(Buffer.from(hex, 'hex'));
const toBig = (hex: string) => BigInt(`0x${hex}`);

export const SRP_K = toBig(hexHash(`${padHex(SRP_N)}${padHex(SRP_G)}`));

export function srpEphemeral(a: bigint = toBig(randomBytes(128).toString('hex'))): { a: bigint; A: bigint } {
  const A = modPow(SRP_G, a, SRP_N);
  if (A % SRP_N === 0n) throw new Error('SRP: bad ephemeral');
  return { a, A };
}

export function srpU(A: bigint, B: bigint): bigint {
  return toBig(hexHash(padHex(A) + padHex(B)));
}

export function srpX(poolName: string, userId: string, password: string, saltHex: string): bigint {
  return toBig(hexHash(padHex(saltHex) + sha256Hex(`${poolName}${userId}:${password}`)));
}

/** HKDF-SHA256 with Cognito's fixed info string, 16 bytes. */
export function srpKey(S: bigint, u: bigint): Buffer {
  const prk = createHmac('sha256', Buffer.from(padHex(u), 'hex')).update(Buffer.from(padHex(S), 'hex')).digest();
  return createHmac('sha256', prk)
    .update(Buffer.concat([Buffer.from('Caldera Derived Key', 'utf8'), Buffer.from([1])]))
    .digest()
    .subarray(0, 16);
}

export function srpClientKey(input: {
  a: bigint;
  A: bigint;
  B: bigint;
  saltHex: string;
  poolName: string;
  userId: string;
  password: string;
}): Buffer {
  const B = input.B;
  if (B % SRP_N === 0n) throw new Error('SRP: server sent an invalid B');
  const u = srpU(input.A, B);
  if (u === 0n) throw new Error('SRP: u is zero');
  const x = srpX(input.poolName, input.userId, input.password, input.saltHex);
  const base = (((B - SRP_K * modPow(SRP_G, x, SRP_N)) % SRP_N) + SRP_N) % SRP_N;
  const S = modPow(base, input.a + u * x, SRP_N);
  return srpKey(S, u);
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Cognito wants e.g. "Tue Nov 17 03:51:32 UTC 2026" — day of month not zero-padded. */
export function srpTimestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC ${d.getUTCFullYear()}`;
}

export function srpSignature(key: Buffer, poolName: string, userId: string, secretBlock: string, timestamp: string): string {
  return createHmac('sha256', key)
    .update(
      Buffer.concat([
        Buffer.from(poolName, 'utf8'),
        Buffer.from(userId, 'utf8'),
        Buffer.from(secretBlock, 'base64'),
        Buffer.from(timestamp, 'utf8'),
      ]),
    )
    .digest('base64');
}

export interface CognitoLike {
  send(command: unknown): Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** USER_SRP_AUTH → PASSWORD_VERIFIER; returns the ID token (it carries custom:tenantId). */
export async function srpSignIn(
  cognito: CognitoLike,
  cfg: { userPoolId: string; clientId: string },
  username: string,
  password: string,
  now: () => Date = () => new Date(),
): Promise<string> {
  const poolName = cfg.userPoolId.split('_')[1];
  if (!poolName) throw new Error('--user-pool-id must look like <region>_<id>');
  const { a, A } = srpEphemeral();
  const init = await cognito.send(
    new InitiateAuthCommand({
      AuthFlow: 'USER_SRP_AUTH',
      ClientId: cfg.clientId,
      AuthParameters: { USERNAME: username, SRP_A: A.toString(16) },
    }),
  );
  if (init?.ChallengeName !== 'PASSWORD_VERIFIER') throw new Error(`SRP: unexpected challenge ${init?.ChallengeName}`);
  const params = init.ChallengeParameters as Record<string, string>;
  const userId = params.USER_ID_FOR_SRP;
  const key = srpClientKey({ a, A, B: toBig(params.SRP_B), saltHex: params.SALT, poolName, userId, password });
  const timestamp = srpTimestamp(now());
  const res = await cognito.send(
    new RespondToAuthChallengeCommand({
      ChallengeName: 'PASSWORD_VERIFIER',
      ClientId: cfg.clientId,
      Session: init.Session,
      ChallengeResponses: {
        USERNAME: userId,
        PASSWORD_CLAIM_SECRET_BLOCK: params.SECRET_BLOCK,
        TIMESTAMP: timestamp,
        PASSWORD_CLAIM_SIGNATURE: srpSignature(key, poolName, userId, params.SECRET_BLOCK, timestamp),
      },
    }),
  );
  const idToken = res?.AuthenticationResult?.IdToken;
  if (!idToken) throw new Error(`SRP: no token (challenge ${res?.ChallengeName ?? 'none'})`);
  return idToken;
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

export const PERSONAS = [
  'tenant-admin',
  'parent',
  'student',
  'teacher',
  'teacher-parent',
  'principal',
  'vp',
  'accountant',
  'no-role',
  'terminated',
] as const;
export type Persona = (typeof PERSONAS)[number];
export const personaEmail = (key: string) => `success+core-${key}@simulator.amazonses.com`;

/** Ids found once with the TenantAdmin token; never printed. */
export interface ProbeContext {
  schoolA: string;
  schoolB: string;
  childA?: string;
  familyId?: string;
  yearId?: string;
  principalUserId?: string;
  principalStaffId?: string;
}

export type CountKind = 'items' | 'siblings' | 'enrollments' | 'array' | 'csv' | 'schoolRoles' | 'schoolPermissions' | 'object';

export interface Probe {
  key: string;
  count: CountKind;
  path: (c: ProbeContext) => string | undefined;
}

const q = encodeURIComponent;
export const PROBES: Probe[] = [
  { key: 'children.linked', count: 'items', path: (c) => `/academics/students?schoolId=${c.schoolA}&linked=true&limit=50` },
  { key: 'students.list', count: 'items', path: (c) => `/academics/students?schoolId=${c.schoolA}&limit=50` },
  { key: 'families.list', count: 'items', path: (c) => `/academics/schools/${c.schoolA}/families?limit=50` },
  { key: 'families.members', count: 'items', path: (c) => c.familyId && `/academics/schools/${c.schoolA}/families/${c.familyId}/members` },
  { key: 'student.siblings', count: 'siblings', path: (c) => c.childA && `/academics/students/${c.childA}/family?schoolId=${c.schoolA}` },
  { key: 'timeline.own-school', count: 'enrollments', path: (c) => c.childA && `/academics/students/${c.childA}/timeline?schoolId=${c.schoolA}` },
  { key: 'timeline.cross-school', count: 'enrollments', path: (c) => c.childA && `/academics/students/${c.childA}/timeline?schoolId=${c.schoolB}` },
  { key: 'sections.own-school', count: 'array', path: (c) => c.childA && `/academics/students/${c.childA}/sections?schoolId=${c.schoolA}` },
  { key: 'sections.cross-school', count: 'array', path: (c) => c.childA && `/academics/students/${c.childA}/sections?schoolId=${c.schoolB}` },
  { key: 'enrollments.export', count: 'csv', path: (c) => c.yearId && `/academics/schools/${c.schoolA}/years/${c.yearId}/enrollments/export` },
  { key: 'users.roles.other', count: 'schoolRoles', path: (c) => c.principalUserId && `/users/${c.principalUserId}/roles` },
  { key: 'staff.list', count: 'items', path: (c) => `/staff?schoolId=${c.schoolA}&limit=100` },
  { key: 'staff.detail', count: 'object', path: (c) => c.principalStaffId && `/staff/${c.principalStaffId}` },
  { key: 'users.list', count: 'items', path: () => '/users?limit=100' },
  { key: 'users.security.other', count: 'object', path: (c) => c.principalUserId && `/users/${c.principalUserId}/security` },
  { key: 'users.me.permissions', count: 'schoolPermissions', path: () => '/users/me/permissions' },
  { key: 'dashboard.overview', count: 'object', path: (c) => `/academics/dashboard/overview?schoolId=${c.schoolA}` },
  { key: 'finance.billing-account', count: 'items', path: (c) => c.childA && `/finance/schools/${c.schoolA}/student-accounts?studentId=${q(c.childA)}` },
];

export function countOf(kind: CountKind, text: string): number | undefined {
  if (kind === 'csv') return text.split(/\r?\n/).filter((l) => l.trim()).length - 1;
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
  if (body === undefined || body === null) return undefined;
  const field = (name: string) => {
    const v = (body as Record<string, unknown>)[name];
    return Array.isArray(v) ? v.length : undefined;
  };
  switch (kind) {
    case 'array':
      return Array.isArray(body) ? body.length : undefined;
    case 'object':
      return typeof body === 'object' ? 1 : undefined;
    default:
      return field(kind);
  }
}

// ---------------------------------------------------------------------------
// Matrix
// ---------------------------------------------------------------------------

export type Observed = { status: number | 'skip' | 'signin-failed'; count?: number };
export type ExpectedCell = { status: number; count?: number; known?: string } | 'unverified';
export type Matrix<T> = Partial<Record<string, Partial<Record<string, T>>>>;

export interface Comparison {
  diffs: string[];
  known: string[];
  unverified: string[];
}

export function compare(expected: Matrix<ExpectedCell>, observed: Matrix<Observed>): Comparison {
  const out: Comparison = { diffs: [], known: [], unverified: [] };
  for (const [persona, row] of Object.entries(observed)) {
    for (const [probe, got] of Object.entries(row ?? {})) {
      if (!got) continue;
      const want = expected[persona]?.[probe];
      const cell = `${persona} × ${probe}`;
      const shown = `${got.status}${got.count !== undefined ? `/${got.count}` : ''}`;
      if (want === undefined || want === 'unverified') {
        out.unverified.push(`${cell}: ${shown}`);
        continue;
      }
      if (got.status !== want.status) {
        out.diffs.push(`${cell}: expected ${want.status}, got ${shown}`);
      } else if (want.count !== undefined && got.count !== want.count) {
        out.diffs.push(`${cell}: expected count ${want.count}, got ${shown}`);
      } else if (want.known) {
        out.known.push(`${cell}: ${shown} KNOWN:${want.known}`);
      }
    }
  }
  for (const [persona, row] of Object.entries(expected)) {
    for (const [probe, want] of Object.entries(row ?? {})) {
      if (want !== 'unverified' && observed[persona]?.[probe] === undefined) out.diffs.push(`${persona} × ${probe}: not probed`);
    }
  }
  return out;
}

/** The observed matrix in the expected-file format, carrying over existing `known` tags. */
export function toExpected(observed: Matrix<Observed>, previous: Matrix<ExpectedCell>): Matrix<ExpectedCell> {
  const out: Matrix<ExpectedCell> = {};
  for (const [persona, row] of Object.entries(observed)) {
    out[persona] = {};
    for (const [probe, got] of Object.entries(row ?? {})) {
      if (!got || typeof got.status !== 'number') {
        out[persona]![probe] = 'unverified';
        continue;
      }
      const prev = previous[persona]?.[probe];
      const known = prev && prev !== 'unverified' ? prev.known : undefined;
      out[persona]![probe] = { status: got.status, ...(got.count !== undefined ? { count: got.count } : {}), ...(known ? { known } : {}) };
    }
  }
  return out;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL = /[^\s"'<>@]+@[^\s"'<>@]+\.[a-z]{2,}/gi;
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;

export function sanitize(text: string): string {
  return text.replace(JWT, '<token>').replace(EMAIL, '<email>').replace(UUID, '<id>');
}

export function renderMatrix(observed: Matrix<Observed>, probes: Probe[]): string {
  const personas = Object.keys(observed);
  const width = Math.max(...probes.map((p) => p.key.length));
  const lines = [`${'probe'.padEnd(width)}  ${personas.map((p) => p.padEnd(14)).join('')}`];
  for (const p of probes) {
    const cells = personas.map((persona) => {
      const o = observed[persona]?.[p.key];
      return (o ? `${o.status}${o.count !== undefined ? `/${o.count}` : ''}` : '-').padEnd(14);
    });
    lines.push(`${p.key.padEnd(width)}  ${cells.join('')}`);
  }
  return sanitize(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// IO
// ---------------------------------------------------------------------------

export type Get = (path: string, token: string) => Promise<{ status: number; text: string }>;

function getter(base: string): Get {
  return async (path, token) => {
    const res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/csv' },
    });
    return { status: res.status, text: await res.text() };
  };
}

export async function discoverContext(get: Get, adminToken: string, schoolA: string, schoolB: string): Promise<ProbeContext> {
  const ctx: ProbeContext = { schoolA, schoolB };
  const json = async <T>(path: string): Promise<T | undefined> => {
    const r = await get(path, adminToken);
    return r.status === 200 && r.text ? (JSON.parse(r.text) as T) : undefined;
  };
  const students = await json<{ items: Array<{ studentId: string; studentNumber?: string }> }>(
    `/academics/students?schoolId=${schoolA}&search=CORESEED-A&limit=100`,
  );
  ctx.childA = students?.items.find((s) => s.studentNumber === 'CORESEED-A')?.studentId;
  if (ctx.childA) {
    const fam = await json<{ family: { id?: string } | null }>(`/academics/students/${ctx.childA}/family?schoolId=${schoolA}`);
    ctx.familyId = fam?.family?.id;
  }
  ctx.yearId = (await json<{ yearId?: string }>(`/schools/${schoolA}/academic-years/current`))?.yearId;
  const users = await json<{ items: Array<{ userId: string; email: string }> }>(`/users?search=${q(personaEmail('principal'))}&limit=100`);
  ctx.principalUserId = users?.items.find((u) => u.email?.toLowerCase() === personaEmail('principal'))?.userId;
  ctx.principalStaffId = (await json<{ staffId?: string }>(`/staff/by-email?email=${q(personaEmail('principal'))}`))?.staffId;
  return ctx;
}

export async function runProbes(get: Get, token: string, ctx: ProbeContext, probes: Probe[] = PROBES): Promise<Record<string, Observed>> {
  const row: Record<string, Observed> = {};
  for (const p of probes) {
    const path = p.path(ctx);
    if (!path) {
      row[p.key] = { status: 'skip' };
      continue;
    }
    const r = await get(path, token);
    row[p.key] = r.status >= 200 && r.status < 300 ? { status: r.status, count: countOf(p.count, r.text) } : { status: r.status };
  }
  return row;
}

export function parseArgs(argv: string[]) {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const required = (flag: string): string => {
    const v = get(flag);
    if (!v) throw new Error(`Missing required arg: ${flag}`);
    return v;
  };
  return {
    schoolA: required('--school-a'),
    schoolB: required('--school-b'),
    userPoolId: required('--user-pool-id'),
    clientId: required('--client-id'),
    region: get('--region') ?? 'ap-south-1',
    state: get('--state') ?? 'dark',
    expected: get('--expected') ?? join(__dirname, 'core-iam-smoke.expected.json'),
    record: get('--record'),
  };
}

const log = (line: string) => process.stderr.write(`${sanitize(line)}\n`);

async function main(): Promise<number> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    log(`[core-smoke] ${(e as Error).message}`);
    return 2;
  }
  const base = process.env.EDFORGE_API_BASE;
  const adminToken = process.env.EDFORGE_JWT;
  const secretsPath = process.env.CORE_PERSONA_SECRETS;
  if (!base || !adminToken || !secretsPath) {
    log('[core-smoke] set EDFORGE_API_BASE, EDFORGE_JWT and CORE_PERSONA_SECRETS');
    return 2;
  }
  const secrets = JSON.parse(readFileSync(secretsPath, 'utf8')) as Record<string, string>;
  const expectedFile = JSON.parse(readFileSync(args.expected, 'utf8')) as Record<string, Matrix<ExpectedCell>>;
  const expected = expectedFile[args.state];
  if (!expected) {
    log(`[core-smoke] no '${args.state}' block in the expected file`);
    return 2;
  }

  const get = getter(base);
  const cognito = new CognitoIdentityProviderClient({ region: args.region });
  const ctx = await discoverContext(get, adminToken, args.schoolA, args.schoolB);
  const missing = (['childA', 'familyId', 'yearId', 'principalUserId', 'principalStaffId'] as const).filter((k) => !ctx[k]);
  if (missing.length) log(`[core-smoke] context not found (probes skipped): ${missing.join(', ')}`);

  const observed: Matrix<Observed> = {};
  for (const persona of PERSONAS) {
    let token: string | undefined = persona === 'tenant-admin' ? adminToken : undefined;
    if (!token && secrets[persona]) {
      try {
        token = await srpSignIn(cognito, args, personaEmail(persona), secrets[persona]);
      } catch (e) {
        log(`[core-smoke] ${persona}: sign-in failed (${(e as { name?: string }).name ?? 'error'})`);
      }
    }
    observed[persona] = token
      ? await runProbes(get, token, ctx)
      : Object.fromEntries(PROBES.map((p) => [p.key, { status: 'signin-failed' } as Observed]));
  }

  log(renderMatrix(observed, PROBES));
  const result = compare(expected, observed);
  for (const k of result.known) log(`  known    ${k}`);
  for (const u of result.unverified) log(`  unverif. ${u}`);
  for (const d of result.diffs) log(`  DIFF     ${d}`);
  log(`[core-smoke] state=${args.state} diffs=${result.diffs.length} known=${result.known.length} unverified=${result.unverified.length}`);

  if (args.record) {
    writeFileSync(args.record, `${JSON.stringify({ ...expectedFile, [args.state]: toExpected(observed, expected) }, null, 2)}\n`);
    log('[core-smoke] observed matrix written to --record path');
  }
  return result.diffs.length ? 1 : 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      log(`[core-smoke] FATAL: ${(e as Error)?.message ?? e}`);
      process.exit(1);
    },
  );
}
