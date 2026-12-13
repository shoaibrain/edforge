/**
 * Read-only API client for the source (pilot) tenant. It can only send GET:
 * there is no code path that issues another method, and `request` refuses one
 * if a caller ever passes it.
 */

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface ReadClientOptions {
  baseUrl: string;
  token: string;
  tenantId: string;
  fetch: FetchLike;
  /** Pause between requests so a full export never bursts the API. */
  delayMs?: number;
  maxPages?: number;
}

export class ReadOnlyViolation extends Error {}

const CURSOR_KEYS = ['nextCursor', 'cursor', 'lastEvaluatedKey', 'nextToken', 'nextKey'] as const;
const ITEM_KEYS = ['items', 'data', 'results', 'students', 'staff', 'sections', 'records', 'rows'] as const;

export function itemsOf(body: unknown): unknown[] | undefined {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') {
    for (const k of ITEM_KEYS) {
      const v = (body as Record<string, unknown>)[k];
      if (Array.isArray(v)) return v;
    }
  }
  return undefined;
}

export function nextCursorOf(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const b = body as Record<string, unknown>;
  if (b.hasMore === false) return undefined;
  for (const k of CURSOR_KEYS) {
    const v = b[k];
    if (typeof v === 'string' && v) return v;
    if (v && typeof v === 'object') return JSON.stringify(v);
  }
  return undefined;
}

export class ReadClient {
  constructor(private readonly opts: ReadClientOptions) {}

  async request(path: string, method = 'GET'): Promise<{ status: number; body: unknown }> {
    if (method !== 'GET') throw new ReadOnlyViolation(`refused ${method}: the source tenant is read-only`);
    const res = await this.opts.fetch(this.opts.baseUrl.replace(/\/$/, '') + path, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        'X-Tenant-Id': this.opts.tenantId,
        Accept: 'application/json',
      },
    });
    if (this.opts.delayMs) await new Promise((r) => setTimeout(r, this.opts.delayMs));
    const body = res.ok ? await res.json().catch(() => undefined) : undefined;
    return { status: res.status, body };
  }

  /** Follows cursor pagination and returns every item, or the single body when the endpoint is not a list. */
  async getAll(path: string): Promise<{ status: number; items?: unknown[]; body?: unknown; pages: number }> {
    const sep = path.includes('?') ? '&' : '?';
    const first = await this.request(path);
    if (first.status !== 200) return { status: first.status, pages: 1 };
    const items = itemsOf(first.body);
    if (!items) return { status: 200, body: first.body, pages: 1 };
    const all = [...items];
    let cursor = nextCursorOf(first.body);
    let pages = 1;
    while (cursor && pages < (this.opts.maxPages ?? 200)) {
      const page = await this.request(`${path}${sep}cursor=${encodeURIComponent(cursor)}`);
      pages++;
      if (page.status !== 200) break;
      const more = itemsOf(page.body) ?? [];
      all.push(...more);
      const next = nextCursorOf(page.body);
      if (!more.length || next === cursor) break;
      cursor = next;
    }
    return { status: 200, items: all, pages };
  }
}

/** Tenant id from the Cognito ID token, the same claim the app sends as X-Tenant-Id. */
export function tenantIdFromToken(token: string): string {
  const payload = token.split('.')[1] ?? '';
  const json = typeof atob === 'function'
    ? atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    : Buffer.from(payload, 'base64url').toString('utf8');
  const tid = (JSON.parse(json) as Record<string, unknown>)['custom:tenantId'];
  if (typeof tid !== 'string' || !tid) throw new Error('token carries no custom:tenantId');
  return tid;
}
