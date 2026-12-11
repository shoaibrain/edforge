/// <reference types="node" />
/**
 * The runtime half of the Wave 1 production QA scripts
 * (`academics-wave1-writes.ts`, `academics-wave1-behaviour.ts`): an HTTP
 * client that never parses an empty body, the test-tenant guard, role-token
 * checks, the check recorder and the sanitized report.
 *
 * Everything that reaches the report is a route template, a status code, an
 * error code or a count. Ids, hostnames, emails and tokens stay in memory:
 * the report is checked with the 10.B04 sanitizer (the same patterns as
 * `npm run lint:deploy-evidence`) before it is written or printed.
 */
import { createHash, randomBytes } from 'crypto';
import { ENVIRONMENTS, sanitizationIssues } from '../academics-core-smoke';

export { ENVIRONMENTS, sanitizationIssues };
export type Environment = (typeof ENVIRONMENTS)[number];

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export interface FetchResponse {
  status: number;
  text(): Promise<string>;
}
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<FetchResponse>;

export interface ApiResult<T = any> {
  status: number;
  /** The parsed JSON body; undefined for a 204, an empty body or a body that is not JSON. */
  body: T | undefined;
  /** The domain error code (`code`, else `errorCode`) of an error body. */
  code?: string;
  ms: number;
}

/** A 204 or an empty body is not JSON: answer undefined instead of throwing. */
export function parseBody(text: string): unknown {
  if (!text || !text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The academics and identity error envelope carries `code` (domain) and `errorCode` (domain or status-derived). */
export function errorCodeOf(body: unknown): string | undefined {
  const b = body as { code?: unknown; errorCode?: unknown } | null | undefined;
  if (b && typeof b.code === 'string') return b.code;
  if (b && typeof b.errorCode === 'string') return b.errorCode;
  return undefined;
}

export type Query = Record<string, string | number | boolean | undefined>;

export class Api {
  constructor(
    private readonly fetchImpl: FetchLike,
    private readonly base: string,
    private readonly token: string,
    private readonly now: () => number = Date.now,
  ) {}

  url(path: string, query?: Query): string {
    const qs = new URLSearchParams(
      Object.entries(query ?? {}).filter((e): e is [string, string | number | boolean] => e[1] !== undefined).map(([k, v]): [string, string] => [k, String(v)]),
    ).toString();
    return `${this.base.replace(/\/$/, '')}${path}${qs ? `?${qs}` : ''}`;
  }

  async call<T = any>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<ApiResult<T>> {
    const started = this.now();
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}`, Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const res = await this.fetchImpl(this.url(path, opts.query), {
        method,
        headers,
        ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
      });
      const body = parseBody(await res.text()) as T | undefined;
      return { status: res.status, body, code: res.status >= 400 ? errorCodeOf(body) : undefined, ms: this.now() - started };
    } catch (err) {
      return { status: 0, body: undefined, code: (err as { name?: string })?.name ?? 'NETWORK_ERROR', ms: this.now() - started };
    }
  }

  get<T = any>(path: string, query?: Query) { return this.call<T>('GET', path, { query }); }
  post<T = any>(path: string, body?: unknown, query?: Query) { return this.call<T>('POST', path, { body, query }); }
  put<T = any>(path: string, body?: unknown, query?: Query) { return this.call<T>('PUT', path, { body, query }); }
  patch<T = any>(path: string, body?: unknown, query?: Query) { return this.call<T>('PATCH', path, { body, query }); }
  delete<T = any>(path: string, query?: Query, body?: unknown) { return this.call<T>('DELETE', path, { query, body }); }
}

export const ok = (r: { status: number }): boolean => r.status >= 200 && r.status < 300;

/** Rows of a list answer in its usual shapes (bare array, `items`, `students`, `results`, `data`). */
export function itemsOf<T = any>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  const b = body as Record<string, unknown> | null | undefined;
  for (const k of ['items', 'students', 'results', 'data', 'sections']) if (b && Array.isArray(b[k])) return b[k] as T[];
  return [];
}

// ---------------------------------------------------------------------------
// Tokens and the test-tenant guard
// ---------------------------------------------------------------------------

export function claimsOf(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('A token is not a JWT');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

export function tenantOfToken(jwt: string): string {
  const tenantId = claimsOf(jwt)['custom:tenantId'];
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('The token carries no tenant claim');
  return tenantId;
}

const PRODUCTION_TAG = 'production';
export const TEST_TAGS: ReadonlySet<string> = new Set(['internal-dev', 'internal-dev-rehearsal']);

/**
 * The scripts write: they run only on the tenant the operator names. The
 * tenant's own name (GET /tenants/:id, the token's tenant) must equal
 * `--confirm-tenant`, and a tenant whose answer carries a tag other than the
 * internal-dev ones is refused.
 */
export function assertTestTenant(tenant: { name?: string; tenantTag?: string } | undefined, confirm: string | undefined): void {
  if (!tenant) throw new Error('Refusing: the token tenant could not be read (GET /tenants/:id)');
  if (tenant.tenantTag === PRODUCTION_TAG) throw new Error('Refusing: the tenant is tagged production');
  if (tenant.tenantTag && !TEST_TAGS.has(tenant.tenantTag)) throw new Error('Refusing: the tenant is not tagged internal-dev');
  if (!confirm || confirm !== tenant.name) throw new Error('Refusing: --confirm-tenant must be the tenant name exactly');
}

/**
 * A role token must belong to the admin's tenant and must not be a
 * TenantAdmin, or its refusals would prove nothing.
 */
export function assertRoleToken(token: string, adminTenantId: string, label: string): void {
  if (tenantOfToken(token) !== adminTenantId) throw new Error(`Refusing: the ${label} token belongs to another tenant`);
  if (claimsOf(token)['custom:userRole'] === 'TenantAdmin') throw new Error(`Refusing: the ${label} token is a TenantAdmin`);
}

/** A short run id: every record the scripts create carries `W1QA-<runId>`. */
export function newRunId(bytes = randomBytes(4)): string {
  return bytes.toString('hex').slice(0, 6).toUpperCase();
}

/** A stable digest of an answer body, so a before/after comparison never prints the body. */
export function digestOf(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');
}

// ---------------------------------------------------------------------------
// Checks and the report
// ---------------------------------------------------------------------------

export type Verdict = 'pass' | 'fail' | 'skip';

export interface Check {
  area: string;
  /** Route template or the behaviour checked; never an id. */
  name: string;
  verdict: Verdict;
  /** e.g. `200`, `409 SECTION_NOT_CLOSED`, `rows 30`. Statuses, codes and counts only. */
  detail?: string;
}

/** `409 CODE` or `204`: the evidence form of one answer. */
export function statusText(r: Pick<ApiResult, 'status' | 'code'>): string {
  return r.code ? `${r.status} ${r.code}` : String(r.status);
}

export class Recorder {
  readonly checks: Check[] = [];
  private area = 'setup';

  section(area: string): void {
    this.area = area;
  }

  record(name: string, verdict: Verdict, detail?: string): Verdict {
    this.checks.push({ area: this.area, name, verdict, ...(detail !== undefined && { detail }) });
    const tag = verdict === 'pass' ? 'PASS' : verdict === 'fail' ? 'FAIL' : 'SKIP';
    process.stdout.write(`  [${tag}] ${this.area}: ${name}${detail ? ` (${detail})` : ''}\n`);
    return verdict;
  }

  /** Pass when `cond`; the detail is kept either way. */
  expect(name: string, cond: boolean, detail?: string): boolean {
    this.record(name, cond ? 'pass' : 'fail', detail);
    return cond;
  }

  /** Pass when the answer's status is one of `statuses` (and its code is `code`, when given). */
  status(name: string, r: Pick<ApiResult, 'status' | 'code'>, statuses: number | number[], code?: string | string[]): boolean {
    const want = Array.isArray(statuses) ? statuses : [statuses];
    const codes = code === undefined ? undefined : Array.isArray(code) ? code : [code];
    const cond = want.includes(r.status) && (!codes || (r.code !== undefined && codes.includes(r.code)));
    return this.expect(name, cond, `${statusText(r)}; expected ${want.join('/')}${codes ? ` ${codes.join('/')}` : ''}`);
  }

  skip(name: string, reason: string): void {
    this.record(name, 'skip', reason);
  }

  failed(): boolean {
    return this.checks.some((c) => c.verdict === 'fail');
  }
}

export interface ReportMeta {
  title: string;
  environment: Environment | 'unnamed';
  date: string;
  commit?: string;
  /** Things the run could not exercise, said once in the header. */
  notes?: string[];
}

const cell = (s: string | undefined) => (s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderChecks(checks: Check[], meta: ReportMeta): string {
  const count = (v: Verdict) => checks.filter((c) => c.verdict === v).length;
  const lines = [
    `# ${meta.title} — ${meta.environment}, ${meta.date}${meta.commit ? `, ${meta.commit}` : ''}`,
    '',
    `${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped.`,
    ...(meta.notes?.length ? ['', ...meta.notes.map((n) => `- ${n}`)] : []),
    '',
    '| Area | Check | Result | Detail |',
    '|---|---|---|---|',
    ...checks.map((c) => `| ${cell(c.area)} | ${cell(c.name)} | ${c.verdict} | ${cell(c.detail)} |`),
    '',
  ];
  const text = lines.join('\n');
  const issues = sanitizationIssues(text);
  if (issues.length) throw new Error(`QA report is not sanitized: it contains ${issues.join(', ')}`);
  return text;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export function flagOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
}

export function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

export function environmentOf(argv: string[]): Environment | undefined {
  return ENVIRONMENTS.find((e) => e === flagOf(argv, 'environment'));
}

/** EDFORGE_API_BASE as the 10.B04 smoke names it, else API_BASE_URL as the older suites do; never a default host. */
export function apiBaseFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.EDFORGE_API_BASE || env.API_BASE_URL || undefined;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `read` until `done` holds or `timeoutMs` passes; answers the last value read. */
export async function pollUntil<T>(read: () => Promise<T>, done: (v: T) => boolean, timeoutMs: number, everyMs = 5000): Promise<{ value: T; met: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(everyMs);
    value = await read();
  }
  return { value, met: done(value) };
}
