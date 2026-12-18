/// <reference types="node" />
/**
 * Post-deploy feature pack for the 2026-12-17 backend releases.
 * `npx ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/post-deploy-features.ts \
 *    [--through <step>] [--only a,b] [--writes] [--export]` (runbook: README.md)
 *
 * One entry per feature, in the order of the route merge order
 * (project file edforge-plan/2026-12-17-route-merge-order.md); features that
 * change no route run as step `F`. Run it after each deploy phase with
 * `--through` set to the last merged step.
 *
 * Safety:
 * - It signs in the test tenant's TenantAdmin and refuses any tenant that is
 *   not tagged internal-dev or whose name is not SMOKE_TENANT_NAME.
 * - By default it only reads. A POST that it sends without `--writes` is built
 *   to be refused (an empty body, or an id that does not exist), so it proves
 *   the route is deployed and writes nothing.
 * - `--writes` adds create, check and clean-up steps on the one school, each
 *   record named `QA <runId>`. They run only for a feature whose reads passed,
 *   so never while its flag is off. Clean-up runs even when a check fails.
 * - `--export` also asks for a full data export of the tenant (TenantAdmin
 *   only, once per 24 hours). It is never part of `--writes`.
 * - A feature behind a flag that is off answers its `*_DISABLED` code: that is
 *   a skip, not a failure.
 *
 * Output is route templates, statuses, error codes and counts only; it is
 * checked by the deploy-evidence sanitizer before it is printed.
 *
 * Inputs: the same environment as post-deploy-readonly.ts (EDFORGE_API_BASE,
 * SMOKE_USER_POOL_ID, SMOKE_CLIENT_ID, SMOKE_USERNAME, SMOKE_PASSWORD,
 * SMOKE_SCHOOL_ID, SMOKE_TENANT_NAME). Optional: SMOKE_PRINCIPAL_USERNAME and
 * SMOKE_PRINCIPAL_PASSWORD (a Principal of the same tenant, for the principal
 * checks) and SMOKE_SUBDOMAIN (the tenant's sign-in subdomain).
 */
import { randomUUID } from 'crypto';
import { Api, ApiResult, assertRoleToken, assertTestTenant, sanitizationIssues, Check, FetchLike, itemsOf, newRunId, ok, statusText, tenantOfToken } from './lib/qa-harness';
import { checkedOutput, signIn } from './post-deploy-readonly';

export type Step = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '9' | '9a' | '9c' | '9d' | '11' | '13' | '14' | '15' | 'F';
export const STEP_ORDER: readonly Step[] = ['1', '2', '3', '4', '5', '6', '7', '9', '9a', '9c', '9d', '11', '13', '14', '15', 'F'];

/** What the pack learns about the school before it starts. */
export interface Ctx {
  schoolId: string;
  studentId?: string;
  staffId?: string;
  gradeLevel?: string;
  runId: string;
  today: string;
  /** The test tenant's sign-in subdomain (SMOKE_SUBDOMAIN); a made-up one otherwise. */
  subdomain?: string;
}

export interface Probe {
  method: 'GET' | 'POST';
  /** Route template: `{schoolId}`, `{studentId}` and `{missing}` (a random id) are filled in. */
  path: string;
  query?: Record<string, string>;
  body?: (c: Ctx) => unknown;
  /** Statuses that pass. Default: any 2xx. */
  expect?: number[];
  /** Needs a student on the school; skipped when it has none. */
  needsStudent?: boolean;
  /** Needs a staff member on the school; skipped when it has none. */
  needsStaff?: boolean;
  /** Sent with the Principal's token (SMOKE_PRINCIPAL_*); skipped without one. */
  asPrincipal?: boolean;
  /** Sent with no token at all (a public route). */
  anonymous?: boolean;
  /** A problem with a passing answer's body, or undefined. */
  assert?: (body: any) => string | undefined;
  /** A note on a passing answer's body (shape only), printed after the status. */
  note?: (body: any) => string | undefined;
}

export interface Feature {
  key: string;
  step: Step;
  title: string;
  prs: string;
  /** Codes the feature answers while its flag is off. */
  offCodes?: string[];
  probes: Probe[];
  /** With --writes: create, check and clean up. Returns its checks. */
  write?: (api: Api, c: Ctx) => Promise<Check[]>;
}

const school = { schoolId: '{schoolId}' };
export const QA_TAG = 'QA post-deploy';

// ---------------------------------------------------------------------------
// Writes: every record is named `QA <runId>` and is cleaned up in `finally`
// ---------------------------------------------------------------------------

function check(area: string, name: string, r: ApiResult | boolean, want?: number[]): Check {
  if (typeof r === 'boolean') return { area, name, verdict: r ? 'pass' : 'fail' };
  const pass = want ? want.includes(r.status) : ok(r);
  return { area, name, verdict: pass ? 'pass' : 'fail', detail: statusText(r) };
}

async function tagsWrite(api: Api, c: Ctx): Promise<Check[]> {
  const base = `/academics/schools/${encodeURIComponent(c.schoolId)}`;
  const out: Check[] = [];
  // One fixed QA tag, reused across runs: archived tags keep their name and count toward the school's 200.
  const all = await api.get(`${base}/tags`, { includeArchived: 'true' });
  const existing = itemsOf<{ tagId: string; name: string }>(all.body).find((t) => t.name === QA_TAG);
  const tag = existing
    ? await api.patch<{ tagId?: string }>(`${base}/tags/${existing.tagId}`, { status: 'active' })
    : await api.post<{ tagId?: string }>(`${base}/tags`, { name: QA_TAG, color: '#336699', description: 'Post-deploy QA checks; archived between runs.' });
  out.push(check('tags', existing ? 'PATCH /tags/{tagId} reactivate the QA tag' : 'POST /tags (create the QA tag)', tag));
  const tagId = tag.body?.tagId ?? existing?.tagId;
  if (tagId && ok(tag)) {
    try {
      const list = await api.get(`${base}/tags`);
      out.push(check('tags', 'GET /tags lists the QA tag', itemsOf<{ tagId: string }>(list.body).some((t) => t.tagId === tagId)));
    } finally {
      out.push(check('tags', 'PATCH /tags/{tagId} archive (clean-up)', await api.patch(`${base}/tags/${tagId}`, { status: 'archived' })));
    }
  }
  if (!c.gradeLevel) {
    out.push({ area: 'groups', name: 'rule group checks', verdict: 'skip', detail: 'school has no grade levels' });
    return out;
  }
  const rule = { gradeLevels: [c.gradeLevel] };
  const preview = await api.post<{ count?: number }>(`${base}/groups/preview`, { rule });
  out.push(check('groups', 'POST /groups/preview', preview));
  const group = await api.post<{ groupId?: string }>(`${base}/groups`, { kind: 'rule', name: `QA ${c.runId}`, rule });
  out.push(check('groups', 'POST /groups (create rule group)', group));
  const groupId = group.body?.groupId;
  if (groupId) {
    try {
      out.push(check('groups', 'GET /groups/{groupId}/members', await api.get(`${base}/groups/${groupId}/members`)));
    } finally {
      out.push(check('groups', 'DELETE /groups/{groupId} (clean-up)', await api.delete(`${base}/groups/${groupId}`)));
    }
  }
  return out;
}

async function inquiryLinkWrite(api: Api, c: Ctx): Promise<Check[]> {
  const q = { schoolId: c.schoolId };
  const status = await api.get<{ active?: boolean }>('/academics/inquiries/public-link', q);
  if (!ok(status)) return [check('inquiry-public-link', 'GET /inquiries/public-link', status)];
  // A live link may already be printed or shared by the school: never rotate it from here.
  if (status.body?.active) return [{ area: 'inquiry-public-link', name: 'make and revoke a link', verdict: 'skip', detail: 'the school already has a live link' }];
  const out: Check[] = [];
  const made = await api.post<{ path?: string }>('/academics/inquiries/public-link', q);
  out.push(check('inquiry-public-link', 'POST /inquiries/public-link (make)', made));
  if (made.body?.path) {
    out.push(check('inquiry-public-link', 'DELETE /inquiries/public-link (clean-up)', await api.delete('/academics/inquiries/public-link', q), [204]));
  }
  return out;
}

async function transportWrite(api: Api, c: Ctx): Promise<Check[]> {
  const q = { schoolId: c.schoolId };
  const out: Check[] = [];
  const v = await api.post<{ vehicleId?: string; version?: number }>('/academics/transport/vehicles', {
    schoolId: c.schoolId, registrationNumber: `QA-${c.runId}`, label: `QA ${c.runId}`, seats: 10,
  });
  out.push(check('transport', 'POST /transport/vehicles (create)', v));
  if (v.body?.vehicleId) {
    out.push(check('transport', 'PATCH /transport/vehicles/{vehicleId} deactivate (clean-up)',
      await api.patch(`/academics/transport/vehicles/${v.body.vehicleId}`, { isActive: false, version: v.body.version ?? 1 }, q)));
  }
  return out;
}

async function inquiriesWrite(api: Api, c: Ctx): Promise<Check[]> {
  const q = { schoolId: c.schoolId };
  const out: Check[] = [];
  const created = await api.post<{ inquiryId?: string; version?: number }>('/academics/inquiries', {
    schoolId: c.schoolId,
    child: { givenName: 'QA', familyName: c.runId },
    gradeSought: c.gradeLevel ?? '1',
    guardian: { name: `QA ${c.runId}`, phone: '9800000000' },
    source: 'other',
    note: 'Post-deploy QA check; closed as lost by the same run.',
    confirmNew: true,
  });
  out.push(check('inquiries', 'POST /inquiries (create)', created));
  const id = created.body?.inquiryId;
  if (id) {
    let version = created.body?.version ?? 1;
    try {
      const got = await api.get<{ version?: number }>(`/academics/inquiries/${id}`, q);
      out.push(check('inquiries', 'GET /inquiries/{inquiryId}', got));
      version = got.body?.version ?? version;
    } finally {
      out.push(check('inquiries', 'PATCH /inquiries/{inquiryId} stage lost (clean-up)',
        await api.patch(`/academics/inquiries/${id}`, { stage: 'lost', lostReason: 'Post-deploy QA record', version }, q)));
    }
  }
  return out;
}

async function noticesWrite(api: Api, c: Ctx): Promise<Check[]> {
  const q = { schoolId: c.schoolId };
  const out: Check[] = [];
  // Published a year ahead, so no reader sees it before the run withdraws it.
  const publishAt = new Date(Date.parse(`${c.today}T00:00:00Z`) + 365 * 86_400_000).toISOString();
  const created = await api.post<{ noticeId?: string; version?: number; status?: string }>('/academics/notices', {
    title: `QA ${c.runId}`, body: 'Post-deploy QA check. Withdrawn by the same run.', audience: 'staff', publish: true, publishAt,
  }, q);
  out.push(check('notices', 'POST /notices (scheduled a year ahead)', created));
  const id = created.body?.noticeId;
  if (id) {
    try {
      const mine = await api.get('/academics/notices', { ...q, view: 'mine' });
      out.push(check('notices', 'GET /notices?view=mine hides the scheduled notice',
        ok(mine) && !itemsOf<{ noticeId: string }>(mine.body).some((n) => n.noticeId === id)));
    } finally {
      out.push(check('notices', 'PATCH /notices/{noticeId} withdraw (clean-up)',
        await api.patch(`/academics/notices/${id}`, { action: 'withdraw', version: created.body?.version ?? 1 }, q)));
    }
  }
  return out;
}

async function ptmWrite(api: Api, c: Ctx): Promise<Check[]> {
  const q = { schoolId: c.schoolId };
  const out: Check[] = [];
  // A draft a year ahead: families never see a meeting that is not opened. A draft cannot be closed and there is no delete, so clean-up retitles it and leaves it a draft.
  const date = new Date(Date.parse(`${c.today}T00:00:00Z`) + 365 * 86_400_000).toISOString().slice(0, 10);
  const created = await api.post<{ ptmId?: string; version?: number }>('/academics/ptm', { title: `QA ${c.runId}`, date, open: false }, q);
  out.push(check('ptm', 'POST /ptm (draft a year ahead)', created));
  const id = created.body?.ptmId;
  if (id) {
    let version = created.body?.version ?? 1;
    try {
      const got = await api.get<{ version?: number }>(`/academics/ptm/${id}`, q);
      out.push(check('ptm', 'GET /ptm/{ptmId}', got));
      version = got.body?.version ?? version;
    } finally {
      out.push(check('ptm', 'PATCH /ptm/{ptmId} retire the draft (clean-up)', await api.patch(`/academics/ptm/${id}`, { title: `QA ${c.runId} retired`, version }, q)));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The features, by merge-order step
// ---------------------------------------------------------------------------

export const FEATURES: readonly Feature[] = [
  {
    key: 'library', step: '1', title: 'Library v1', prs: '#2057', offCodes: ['LIBRARY_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/library/settings', query: school },
      { method: 'GET', path: '/academics/library/titles', query: school },
      { method: 'GET', path: '/academics/library/loans/overdue', query: school },
      { method: 'GET', path: '/academics/library/fines', query: school },
    ],
  },
  {
    key: 'transport', step: '2', title: 'Transport slice 1', prs: '#2061', offCodes: ['TRANSPORT_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/transport/vehicles', query: school },
      { method: 'GET', path: '/academics/transport/routes', query: school },
    ],
    write: transportWrite,
  },
  {
    key: 'inquiries', step: '3', title: 'Admissions inquiries', prs: '#2062', offCodes: ['INQUIRIES_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/inquiries', query: school },
      { method: 'GET', path: '/academics/inquiries/summary', query: school },
    ],
    write: inquiriesWrite,
  },
  {
    key: 'inquiry-public-link', step: 'F', title: 'Inquiry public link, follow-up reminders and one-click admit (#1938)', prs: '#2320, #2321, #2325',
    offCodes: ['INQUIRIES_DISABLED', 'INQUIRY_PUBLIC_LINK_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/inquiries/public-link', query: school, expect: [200, 409] },
      // Unknown tokens: the public routes are deployed with no authorizer and answer a bare 404.
      { method: 'GET', path: '/public-inquiries/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', anonymous: true, expect: [404] },
      { method: 'POST', path: '/public-inquiries/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', anonymous: true, body: () => ({}), expect: [404] },
      // fromLead is accepted by the admit body: an unknown inquiry is 404 (409 while inquiries are off), never 400.
      { method: 'POST', path: '/academics/inquiries/{missing}/admit', query: school, body: () => ({ academicYearId: '00000000-0000-4000-8000-000000000000', fromLead: { enrollmentDate: '2026-04-14' } }), expect: [404, 409] },
    ],
    write: inquiryLinkWrite,
  },
  {
    key: 'onboarding', step: '4', title: 'Import undo and first-day setup steps', prs: '#2047',
    probes: [
      {
        method: 'GET', path: '/academics/dashboard/overview', query: { ...school, include: 'setup' },
        assert: (b) => (Array.isArray(b?.setup?.steps) && b.setup.steps.length === 8 ? undefined : 'setup.steps is not 8 steps'),
        note: (b) => (b?.setup ? `steps done ${b.setup.doneCount}/8` : undefined),
      },
      // An unknown job: refused with 404, so nothing is checked or removed.
      { method: 'POST', path: '/academics/students/import/jobs/{missing}/undo', body: (c) => ({ schoolId: c.schoolId, dryRun: true }), expect: [404] },
    ],
  },
  {
    key: 'consent', step: '5', title: 'Guardian consent records', prs: '#2048',
    probes: [{ method: 'GET', path: '/academics/students/{studentId}/consents', query: school, needsStudent: true }],
  },
  {
    key: 'qr-scan', step: '6', title: 'QR scan-station attendance', prs: '#2056', offCodes: ['ATTENDANCE_SCAN_OFF'],
    // An empty batch fails validation (400): the route is there and nothing is marked.
    probes: [{ method: 'POST', path: '/academics/section-attendance/scans', body: () => ({}), expect: [400] }],
  },
  {
    key: 'tags-groups', step: '7', title: 'Tags and saved groups (with follow-ups)', prs: '#2051, #2072',
    probes: [
      { method: 'GET', path: '/academics/schools/{schoolId}/tags' },
      { method: 'GET', path: '/academics/schools/{schoolId}/groups' },
      { method: 'GET', path: '/academics/schools/{schoolId}/students/{studentId}/tags', needsStudent: true },
    ],
    write: tagsWrite,
  },
  {
    key: 'student-leave', step: '9', title: 'Student leave requests', prs: '#2098', offCodes: ['STUDENT_LEAVE_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/leave-requests', query: school },
      { method: 'GET', path: '/academics/students/{studentId}/leave-requests', query: school, needsStudent: true },
    ],
  },
  {
    key: 'notices', step: '9a', title: 'Notice board (and notices to a group, #2104)', prs: '#2102, #2104', offCodes: ['NOTICES_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/notices', query: { ...school, view: 'manage' } },
      { method: 'GET', path: '/academics/notices', query: { ...school, view: 'mine' } },
    ],
    write: noticesWrite,
  },
  {
    key: 'ptm', step: '9c', title: 'Parent-teacher meetings', prs: '#2109', offCodes: ['PTM_DISABLED'],
    probes: [{ method: 'GET', path: '/academics/ptm', query: school }],
    write: ptmWrite,
  },
  {
    key: 'guardian-forms', step: '9d', title: 'Guardian forms', prs: '#2115', offCodes: ['FORMS_DISABLED'],
    probes: [{ method: 'GET', path: '/academics/forms', query: school }],
  },
  {
    key: 'student-documents', step: '11', title: 'Document legal hold, replace and restore', prs: '#2074, #2088, #2103',
    // A document that does not exist: 404 proves the route without touching a file.
    probes: [{ method: 'POST', path: '/academics/students/{studentId}/documents/{missing}/restore', body: () => ({}), expect: [400, 404], needsStudent: true }],
  },
  {
    key: 'data-export', step: '13', title: 'School data export (offboarding itself is not run here)', prs: '#2052, #2073',
    // 404 is the answer before the tenant's first export.
    probes: [{ method: 'GET', path: '/data-exports/latest', expect: [200, 404] }],
  },
  {
    key: 'record-documents', step: '14', title: 'Staff and school documents', prs: '#2101', offCodes: ['RECORD_DOCUMENTS_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/school-documents', query: school },
      { method: 'GET', path: '/academics/school-documents/expiring', query: school },
      { method: 'GET', path: '/academics/staff/{staffId}/documents', query: school, needsStaff: true },
    ],
  },
  {
    key: 'sign-in-config', step: '15', title: 'Public sign-in config (which pool a school signs in with)', prs: '#1785 (#2110)',
    probes: [
      {
        method: 'GET', path: '/tenants/sign-in-config', query: { subdomain: '{subdomain}' }, anonymous: true,
        assert: (b) => (['userPoolId', 'appClientId', 'region'].every((k) => typeof b?.[k] === 'string') && b?.tenantId === undefined
          ? undefined : 'answer is not { userPoolId, appClientId, region } alone'),
      },
      { method: 'GET', path: '/tenants/sign-in-config', query: { subdomain: 'Not A Slug!' }, anonymous: true, expect: [400] },
    ],
  },
  {
    key: 'student-photo', step: 'F', title: 'Student photo read and own-photo upload (routes only; no file is sent)', prs: '#2241, #2269',
    // 404 (no photo yet) and 409 (flag off) are fine; a body that is refused proves the upload route is deployed.
    probes: [
      { method: 'GET', path: '/academics/students/{studentId}/photo', query: { ...school, size: '96' }, expect: [200, 302, 404, 409], needsStudent: true },
      { method: 'POST', path: '/academics/students/{studentId}/photo', query: school, body: () => ({}), expect: [400, 403, 409], needsStudent: true },
    ],
  },
  {
    key: 'grade-sheet-batch', step: 'F', title: 'Class grade-sheet print (an empty body is refused; nothing is issued)', prs: '#2296',
    offCodes: ['RESULT_PAPERS_DISABLED'],
    probes: [{ method: 'POST', path: '/academics/sections/{missing}/grade-sheets', query: school, body: () => ({}), expect: [400, 403] }],
  },
  {
    key: 'missing-papers', step: 'F', title: 'Documents on file per student for the missing-papers report', prs: '#2097',
    probes: [{
      method: 'GET', path: '/academics/students', query: { ...school, include: 'documents', limit: '5' },
      assert: (b) => (itemsOf<{ documentTypes?: unknown }>(b).every((st) => Array.isArray(st.documentTypes)) ? undefined : 'a student has no documentTypes list'),
    }],
  },
  {
    key: 'principal-staff', step: 'F', title: 'Principals add and edit staff at their school (read as the Principal)', prs: '#2105, #2114',
    probes: [
      { method: 'GET', path: '/schools/{schoolId}/staff', asPrincipal: true },
      { method: 'GET', path: '/staff/{staffId}', asPrincipal: true, needsStaff: true },
    ],
  },
  {
    key: 'function-only', step: 'F', title: 'Changes with no new route: streaks, readiness, term fees, agreements, finance dashboard',
    prs: '#2093, #2079, #2064, #2066, #2068, #2069, #2065',
    probes: [
      {
        method: 'GET', path: '/academics/attendance/overview', query: school,
        note: (b) => (Array.isArray(b?.attendanceStreaks) ? `attendanceStreaks ${b.attendanceStreaks.length}` : 'attendanceStreaks absent'),
      },
      {
        method: 'GET', path: '/academics/sections', query: { ...school, view: 'attention' },
        note: (b) => (b?.readiness ? 'readiness present' : 'readiness absent'),
      },
      { method: 'GET', path: '/finance/schools/{schoolId}/fee-structures' },
      { method: 'GET', path: '/finance/schools/{schoolId}/agreements' },
      { method: 'GET', path: '/finance/schools/{schoolId}/dashboard/summary' },
    ],
  },
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface RunOptions {
  through?: Step;
  only?: string[];
  writes?: boolean;
  exportRun?: boolean;
}

export function selected(opts: RunOptions): Feature[] {
  const limit = opts.through ? STEP_ORDER.indexOf(opts.through) : STEP_ORDER.length - 1;
  if (limit < 0) throw new Error(`--through must be one of ${STEP_ORDER.join(', ')}`);
  const unknown = (opts.only ?? []).filter((k) => !FEATURES.some((f) => f.key === k));
  if (unknown.length) throw new Error(`--only: unknown feature ${unknown.join(', ')}`);
  return FEATURES.filter((f) => (opts.only?.length ? opts.only.includes(f.key) : f.step === 'F' || STEP_ORDER.indexOf(f.step) <= limit));
}

function fill(template: string, c: Ctx): string {
  return template
    .replace('{schoolId}', encodeURIComponent(c.schoolId))
    .replace('{studentId}', encodeURIComponent(c.studentId ?? ''))
    .replace('{staffId}', encodeURIComponent(c.staffId ?? ''))
    .replace('{subdomain}', c.subdomain ?? 'qa-pack-check')
    .replace('{missing}', randomUUID());
}

/** A fetch that sends no Authorization header, for public routes. */
export function anonymousFetch(fetchImpl: FetchLike): FetchLike {
  return (url, init) => {
    const headers = { ...init.headers };
    delete headers.Authorization;
    return fetchImpl(url, { ...init, headers });
  };
}

/** API Gateway's answer for a path it does not have: the route is not deployed yet. */
export function notDeployed(r: ApiResult): boolean {
  const message = (r.body as { message?: string } | undefined)?.message ?? '';
  return r.status === 403 && /Missing Authentication Token|Invalid key=value pair/.test(message);
}

export interface Apis { admin: Api; principal?: Api; anonymous: Api }

async function probe(apis: Apis, f: Feature, p: Probe, c: Ctx): Promise<Check> {
  const name = `${p.method} ${p.path}${p.query ? `?${Object.keys(p.query).map((k) => (k === 'schoolId' ? k : `${k}=${p.query![k]}`)).join('&')}` : ''}`;
  if (p.needsStudent && !c.studentId) return { area: f.key, name, verdict: 'skip', detail: 'school has no student' };
  if (p.needsStaff && !c.staffId) return { area: f.key, name, verdict: 'skip', detail: 'school has no staff' };
  if (p.asPrincipal && !apis.principal) return { area: f.key, name, verdict: 'skip', detail: 'no principal token (SMOKE_PRINCIPAL_*)' };
  const api = p.anonymous ? apis.anonymous : p.asPrincipal ? apis.principal! : apis.admin;
  const query = p.query ? Object.fromEntries(Object.entries(p.query).map(([k, v]) => [k, fill(v, c)])) : undefined;
  const r = p.method === 'GET' ? await api.get(fill(p.path, c), query) : await api.post(fill(p.path, c), p.body?.(c), query);
  if (notDeployed(r)) return { area: f.key, name, verdict: 'fail', detail: `${r.status} NOT_DEPLOYED` };
  if (r.code && f.offCodes?.includes(r.code)) return { area: f.key, name, verdict: 'skip', detail: `${statusText(r)} (flag off)` };
  const pass = p.expect ? p.expect.includes(r.status) : ok(r);
  if (!pass) return { area: f.key, name, verdict: 'fail', detail: statusText(r) };
  const problem = ok(r) ? p.assert?.(r.body) : undefined;
  if (problem) return { area: f.key, name, verdict: 'fail', detail: `${r.status} ${problem}` };
  const note = ok(r) ? p.note?.(r.body) : undefined;
  return { area: f.key, name, verdict: 'pass', detail: note ? `${r.status} ${note}` : String(r.status) };
}

/** The school's first student and first grade level, read-only. */
export async function discover(api: Api, schoolId: string, runId: string, today: string): Promise<Ctx> {
  const [students, schoolRow, staff] = await Promise.all([
    api.get('/academics/students', { schoolId, limit: 1 }),
    api.get<{ enabledGradeLevels?: string[] }>(`/schools/${encodeURIComponent(schoolId)}`),
    api.get(`/schools/${encodeURIComponent(schoolId)}/staff`, { limit: 1 }),
  ]);
  const first = itemsOf<{ studentId?: string }>(students.body)[0];
  const firstStaff = itemsOf<{ staffId?: string }>(staff.body)[0];
  return { schoolId, runId, today, studentId: first?.studentId, staffId: firstStaff?.staffId, gradeLevel: schoolRow.body?.enabledGradeLevels?.[0] };
}

export interface FeatureInput extends RunOptions {
  fetchImpl: FetchLike;
  base: string;
  token: string;
  /** A Principal (TenantUser) of the same tenant, for the principal checks. */
  principalToken?: string;
  subdomain?: string;
  schoolId: string;
  tenantName: string;
  runId?: string;
  today?: string;
}

export interface FeatureOutcome {
  lines: string[];
  checks: Check[];
  failed: number;
}

export async function runFeatures(input: FeatureInput): Promise<FeatureOutcome> {
  const api = new Api(input.fetchImpl, input.base, input.token);
  const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(input.token)}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, input.tenantName);

  const features = selected(input);
  if (input.principalToken) assertRoleToken(input.principalToken, tenantOfToken(input.token), 'principal');
  const apis: Apis = {
    admin: api,
    anonymous: new Api(anonymousFetch(input.fetchImpl), input.base, ''),
    ...(input.principalToken && { principal: new Api(input.fetchImpl, input.base, input.principalToken) }),
  };
  const c = { ...(await discover(api, input.schoolId, input.runId ?? newRunId(), input.today ?? new Date().toISOString().slice(0, 10))), subdomain: input.subdomain };
  const checks: Check[] = [];
  const lines: string[] = [`run QA ${c.runId}  writes=${input.writes ? 'on' : 'off'}  export=${input.exportRun ? 'on' : 'off'}`];
  for (const f of features) {
    lines.push(`step ${f.step}  ${f.key}  ${f.title} (${f.prs})`);
    const own: Check[] = [];
    for (const p of f.probes) own.push(await probe(apis, f, p, c));
    const readsPassed = own.every((k) => k.verdict === 'pass');
    if (input.writes && f.write) {
      if (readsPassed) own.push(...(await f.write(api, c)));
      else own.push({ area: f.key, name: 'writes', verdict: 'skip', detail: 'reads did not all pass' });
    }
    if (input.exportRun && f.key === 'data-export') {
      own.push(check('data-export', 'POST /data-exports (request a full export)', await api.post('/data-exports', {}), [200, 201, 202, 409, 429]));
    }
    for (const k of own) lines.push(`  ${k.verdict === 'pass' ? 'pass' : k.verdict === 'skip' ? 'skip' : 'FAIL'} ${k.name} ${k.detail ?? ''}`.trimEnd());
    checks.push(...own);
  }
  const count = (v: Check['verdict']) => checks.filter((k) => k.verdict === v).length;
  lines.push(`FEATURES_RESULT passed=${count('pass')} failed=${count('fail')} skipped=${count('skip')} total=${checks.length}`);
  return { lines, checks, failed: count('fail') };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv: string[]): RunOptions {
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    through: value('--through') as Step | undefined,
    only: value('--only')?.split(',').map((s) => s.trim()).filter(Boolean),
    writes: argv.includes('--writes'),
    exportRun: argv.includes('--export'),
  };
}

const REQUIRED = ['EDFORGE_API_BASE', 'SMOKE_USER_POOL_ID', 'SMOKE_CLIENT_ID', 'SMOKE_USERNAME', 'SMOKE_PASSWORD', 'SMOKE_SCHOOL_ID', 'SMOKE_TENANT_NAME'] as const;

async function principalToken(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!env.SMOKE_PRINCIPAL_USERNAME || !env.SMOKE_PRINCIPAL_PASSWORD) return undefined;
  return signIn(env.SMOKE_USER_POOL_ID!, env.SMOKE_CLIENT_ID!, env.SMOKE_PRINCIPAL_USERNAME, env.SMOKE_PRINCIPAL_PASSWORD);
}

async function main(): Promise<number> {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`features: missing ${missing.join(', ')}`);
    return 1;
  }
  const env = process.env as Record<(typeof REQUIRED)[number], string>;
  const opts = parseArgs(process.argv.slice(2));
  const token = await signIn(env.SMOKE_USER_POOL_ID, env.SMOKE_CLIENT_ID, env.SMOKE_USERNAME, env.SMOKE_PASSWORD);
  const outcome = await runFeatures({
    ...opts,
    fetchImpl: fetch as unknown as FetchLike,
    base: env.EDFORGE_API_BASE,
    token,
    principalToken: await principalToken(process.env),
    subdomain: process.env.SMOKE_SUBDOMAIN,
    schoolId: env.SMOKE_SCHOOL_ID,
    tenantName: env.SMOKE_TENANT_NAME,
  });
  console.log(checkedOutput(outcome.lines));
  return outcome.failed === 0 ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : 'unknown error';
      console.error(`features: ${sanitizationIssues(message).length ? 'failed (message withheld: not sanitized)' : message}`);
      process.exit(1);
    },
  );
}
