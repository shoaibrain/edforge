/// <reference types="node" />
/**
 * Student documents, live-shaped: add, upload to the signed link, complete,
 * wait for the scan, read it back, and the same for a virus test file, which
 * must end quarantined with no link. `npm run smoke:documents`.
 *
 * Unit tests mock the bucket, so only this run can see the role/tag/URL
 * contract that PR 1855 broke (complete refused every fresh upload). Writes
 * two small documents on the student you name and deletes both at the end.
 * Test tenant only: it refuses any tenant not tagged internal-dev.
 *
 *   export EDFORGE_API_BASE=<api gateway invoke url>   # never committed
 *   export EDFORGE_JWT=<TenantAdmin or Principal id token>   # never committed
 *   export EDFORGE_TENANT_ID=<tenant id>   # only when going through the site's /api proxy, which wants X-Tenant-Id
 *   npm run smoke:documents -- --school <id> --student <id> --confirm-tenant <tenant name>
 * Exit 1 when any check fails, 2 on a usage error.
 */
import { Api, Recorder, apiBaseFromEnv, assertTestTenant, flagOf, ok, pollUntil, tenantOfToken, type FetchLike } from './lib/qa-harness';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
// The standard antivirus test string, split so this file is not itself flagged. ClamAV matches it only when it is the whole file: wrapped in a PDF it is NOT detected (checked with ClamAV 1.5.5), so the virus file is the bare string, announced as a PDF.
const EICAR = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''));

interface Doc { documentId: string; status: string; downloadUrl?: string }

async function upload(api: Api, rec: Recorder, base: string, q: { schoolId: string }, label: string, bytes: Buffer): Promise<string | undefined> {
  const added = await api.post<{ document: Doc; uploadUrl: string }>(base, { documentType: 'birth_certificate', fileName: `${label}.pdf`, fileType: 'application/pdf', fileSize: bytes.length }, q);
  if (!rec.status(`${label}: add`, added, 201)) return undefined;
  const put = await fetch(added.body!.uploadUrl, { method: 'PUT', headers: { 'content-type': 'application/pdf' }, body: bytes });
  rec.expect(`${label}: signed upload`, put.ok, `HTTP ${put.status}`);
  const id = added.body!.document.documentId;
  const done = await api.post<Doc>(`${base}/${id}/complete`, undefined, q);
  rec.status(`${label}: complete right after the upload`, done, 200);
  return id;
}

async function main(argv: string[]): Promise<number> {
  const api0 = apiBaseFromEnv();
  const jwt = process.env.EDFORGE_JWT;
  const school = flagOf(argv, 'school');
  const student = flagOf(argv, 'student');
  if (!api0 || !jwt || !school || !student) {
    console.error('usage: EDFORGE_API_BASE and EDFORGE_JWT set; --school <id> --student <id> --confirm-tenant <name>');
    return 2;
  }
  const tenantId = process.env.EDFORGE_TENANT_ID;
  const withTenant: FetchLike = (url, init) => fetch(url, tenantId ? { ...init, headers: { ...init.headers, 'X-Tenant-Id': tenantId } } : init) as ReturnType<FetchLike>;
  const api = new Api(withTenant, api0, jwt);
  const rec = new Recorder();
  const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(jwt)}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, flagOf(argv, 'confirm-tenant'));

  const base = `/academics/students/${student}/documents`;
  const q = { schoolId: school };
  rec.section('documents');
  const clean = await upload(api, rec, base, q, 'qa-clean', PDF);
  const virus = await upload(api, rec, base, q, 'qa-virus', EICAR);

  const settled = await pollUntil(
    () => api.get<{ items: Doc[] }>(base, q),
    (r) => ok(r) && [clean, virus].every((id) => !id || (r.body?.items.find((d) => d.documentId === id)?.status ?? 'scanning') !== 'scanning'),
    120_000,
    10_000,
  );
  const rows = settled.value.body?.items ?? [];
  const cleanRow = rows.find((d) => d.documentId === clean);
  const virusRow = rows.find((d) => d.documentId === virus);
  rec.expect('clean file becomes ready with a signed link', cleanRow?.status === 'ready' && Boolean(cleanRow.downloadUrl), cleanRow?.status ?? 'missing');
  if (cleanRow?.downloadUrl) {
    const got = Buffer.from(await (await fetch(cleanRow.downloadUrl)).arrayBuffer());
    rec.expect('the signed link returns the same bytes', got.equals(PDF));
  }
  rec.expect('virus test file is quarantined and gets no link', virusRow?.status === 'quarantined' && !virusRow.downloadUrl, virusRow?.status ?? 'missing');

  for (const id of [clean, virus]) if (id) rec.status(`cleanup: delete ${id === clean ? 'clean' : 'virus'} file`, await api.delete(`${base}/${id}`, q), 204);
  return rec.failed() ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(`smoke: ${err instanceof Error ? err.message : 'unknown error'}`);
      process.exit(1);
    },
  );
}
