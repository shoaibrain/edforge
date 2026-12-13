/**
 * Browser entry, bundled by `npm run mirror:build` into dist/mirror-export.js.
 * Runs inside an edforge.app tab signed in to the SOURCE tenant. Raw records stay
 * in the tab's memory; only the pseudonymized bundle is downloaded, and the
 * caller gets key names, counts and leak status, never values.
 */
import { runExport, type ProbeLine } from './export';
import { ReadClient, tenantIdFromToken, type FetchLike } from './read-client';

interface BrowserOptions {
  apiBaseUrl: string;
  expectedTenantName: string;
  schoolId?: string;
  yearId?: string;
  mode: 'probe' | 'export';
  mirrorSchoolName?: string;
  only?: string[];
}

const KEY_STORE = 'edforgeMirrorKey';

function idTokenFromStorage(): string {
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i) ?? '';
    if (k.startsWith('CognitoIdentityServiceProvider.') && k.endsWith('.idToken')) {
      const v = localStorage.getItem(k);
      if (v) return v;
    }
  }
  throw new Error('no signed-in session in this tab');
}

/** One random key per browser profile, never shown; the same key keeps the mapping stable across runs. */
function mappingKey(): string {
  let k = localStorage.getItem(KEY_STORE);
  if (!k) {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    k = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(KEY_STORE, k);
  }
  return k;
}

async function run(o: BrowserOptions): Promise<{ tenantOk: true; schools: number; probe: ProbeLine[]; report?: unknown; downloaded?: string }> {
  const token = idTokenFromStorage();
  const tenantId = tenantIdFromToken(token);
  const getOnly: FetchLike = (url, init) => {
    if (init.method !== 'GET') throw new Error('read-only');
    return fetch(url, { method: 'GET', headers: init.headers, credentials: 'omit' });
  };
  const client = new ReadClient({ baseUrl: o.apiBaseUrl, token, tenantId, fetch: getOnly, delayMs: 150 });

  const tenant = await client.request(`/tenants/${tenantId}`);
  const t = tenant.body as Record<string, unknown> | undefined;
  const name = (t?.tenantName ?? t?.name ?? (t?.data as Record<string, unknown> | undefined)?.tenantName) as string | undefined;
  if (name !== o.expectedTenantName) throw new Error('signed-in tenant is not the expected source tenant; nothing was read');

  const schools = await client.getAll('/schools');
  const list = (schools.items ?? []) as Array<Record<string, unknown>>;
  const schoolId = o.schoolId ?? (list.length === 1 ? (list[0].schoolId ?? list[0].id) as string : undefined);
  if (!schoolId) throw new Error(`source has ${list.length} schools; pass schoolId`);

  const bundle = await runExport({
    client,
    schoolId,
    yearId: o.yearId,
    mode: o.mode,
    mappingKey: mappingKey(),
    mirrorSchoolName: o.mirrorSchoolName ?? 'Mirror School',
    only: o.only,
  });

  if (o.mode === 'probe') return { tenantOk: true, schools: list.length, probe: bundle.probe };

  const file = `edforge-mirror-${bundle.exportedAt.slice(0, 10)}.json`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { tenantOk: true, schools: list.length, probe: bundle.probe, report: bundle.report, downloaded: file };
}

(globalThis as unknown as { edforgeMirror: { run: typeof run } }).edforgeMirror = { run };
