/// <reference types="node" />
/**
 * Post-deploy feature pack for the 2026-12-17 backend releases.
 * `npx ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/post-deploy-features.ts \
 *    [--through <step>] [--only a,b] [--writes] [--export] [--expect-on a,b] [--expect-off c,d]`
 *    (runbook: README.md)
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
 *   a skip, not a failure. `--expect-off <features>` turns that answer into the
 *   pass and anything else into a failure (the flag-off path, before a flag is
 *   turned on); `--expect-on <features>` makes the off code a failure.
 *
 * Output is route templates, statuses, error codes and counts only; it is
 * checked by the deploy-evidence sanitizer before it is printed.
 *
 * Inputs: the same environment as post-deploy-readonly.ts (EDFORGE_API_BASE,
 * SMOKE_USER_POOL_ID, SMOKE_CLIENT_ID, SMOKE_USERNAME, SMOKE_PASSWORD,
 * SMOKE_SCHOOL_ID, SMOKE_TENANT_NAME). Optional: SMOKE_PRINCIPAL_USERNAME and
 * SMOKE_PRINCIPAL_PASSWORD (a Principal of the same tenant, for the principal
 * checks), SMOKE_TEACHER_USERNAME and SMOKE_TEACHER_PASSWORD (a Teacher of the
 * same tenant, for the role denials) and SMOKE_SUBDOMAIN (the tenant's sign-in
 * subdomain).
 */
import { randomUUID } from 'crypto';
import { Api, ApiResult, assertRoleToken, assertTestTenant, sanitizationIssues, Check, FetchLike, itemsOf, newRunId, ok, statusText, tenantOfToken } from './lib/qa-harness';
import { checkedOutput, signIn } from './post-deploy-readonly';

export type Step = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '9' | '9a' | '9c' | '9d' | '11' | '13' | '14'
  | '14b' | '14c' | '14c2' | '14c3' | '14c4' | '14e' | '14f' | '14g' | '14h' | '15' | 'F';
export const STEP_ORDER: readonly Step[] = [
  '1', '2', '3', '4', '5', '6', '7', '9', '9a', '9c', '9d', '11', '13', '14',
  '14b', '14c', '14c2', '14c3', '14c4', '14e', '14f', '14g', '14h', '15', 'F',
];

/** What the pack learns about the school before it starts. */
export interface Ctx {
  schoolId: string;
  studentId?: string;
  staffId?: string;
  sectionId?: string;
  gradeLevel?: string;
  runId: string;
  today: string;
  /** The test tenant's sign-in subdomain (SMOKE_SUBDOMAIN); a made-up one otherwise. */
  subdomain?: string;
  /** Features whose flag the run was told is on (`--expect-on`) or off (`--expect-off`). */
  expectOn?: readonly string[];
  expectOff?: readonly string[];
}

export interface Probe {
  method: 'GET' | 'POST';
  /** Route template: `{schoolId}`, `{studentId}`, `{staffId}`, `{sectionId}` and `{missing}` (a random id) are filled in. */
  path: string;
  query?: Record<string, string>;
  body?: (c: Ctx) => unknown;
  /** Statuses that pass. Default: any 2xx. */
  expect?: number[];
  /** The handler's own error code an error answer must carry: /academics is a catch-all prefix, so a route that is not deployed also answers a bare 404. */
  expectCode?: string;
  /** Needs a student on the school; skipped when it has none. */
  needsStudent?: boolean;
  /** Needs a staff member on the school; skipped when it has none. */
  needsStaff?: boolean;
  /** Needs a classroom on the school; skipped when it has none. */
  needsSection?: boolean;
  /** Asks for a PDF (`Accept: application/pdf`); a 2xx must be a binary PDF, not base64 text. */
  pdf?: boolean;
  /** Sent with the Teacher's token (SMOKE_TEACHER_*); skipped without one. */
  asTeacher?: boolean;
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
  /** Its flag has no off code; the write checks both paths itself (`--expect-on/-off` still apply there). */
  flagInWrite?: boolean;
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

const dayFrom = (today: string, days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const flagState = (c: Ctx, key: string): 'on' | 'off' | undefined => (c.expectOn?.includes(key) ? 'on' : c.expectOff?.includes(key) ? 'off' : undefined);

/**
 * #2141: the open-slots call on a QA draft meeting (closed by the same run). The
 * teacher is a random user id with no login, so no real teacher gets slots.
 */
async function ptmOwnTeachersWrite(api: Api, c: Ctx): Promise<Check[]> {
  const q = { schoolId: c.schoolId };
  const out: Check[] = [];
  const date = dayFrom(c.today, 365);
  const created = await api.post<{ ptmId?: string; version?: number }>('/academics/ptm', { title: `QA ${c.runId}`, date, open: false }, q);
  if (created.code === 'PTM_DISABLED') return [{ area: 'ptm-own-teachers', name: 'POST /ptm', verdict: 'skip', detail: `${statusText(created)} (meetings flag off)` }];
  out.push(check('ptm-own-teachers', 'POST /ptm (draft a year ahead)', created));
  const id = created.body?.ptmId;
  if (!id) return out;
  const slots = `/academics/ptm/${id}/slots`;
  const window = { from: '09:00', to: '09:10', slotMinutes: 10 };
  try {
    const wrongStaff = await api.post(slots, { ...window, teacherUserId: randomUUID(), teacherStaffId: randomUUID() }, q);
    out.push({
      area: 'ptm-own-teachers', name: 'POST /ptm/{ptmId}/slots naming a staff id not at the school is refused',
      verdict: wrongStaff.status === 400 && wrongStaff.code === 'PTM_TEACHER_STAFF_INVALID' ? 'pass' : 'fail', detail: statusText(wrongStaff),
    });
    const unlinked = await api.post(slots, { ...window, teacherUserId: randomUUID() }, q);
    const refused = unlinked.status === 400 && unlinked.code === 'PTM_TEACHER_STAFF_REQUIRED';
    const want = flagState(c, 'ptm-own-teachers');
    const verdict = want === 'on' ? refused : want === 'off' ? ok(unlinked) : refused || ok(unlinked);
    out.push({
      area: 'ptm-own-teachers',
      name: `POST /ptm/{ptmId}/slots with no staff link (${refused ? 'refused: flag on' : ok(unlinked) ? 'opened: flag off' : 'unexpected'}${want ? `, expected ${want}` : ''})`,
      verdict: verdict ? 'pass' : 'fail', detail: statusText(unlinked),
    });
    if (c.staffId) {
      out.push(check('ptm-own-teachers', 'POST /ptm/{ptmId}/slots naming a staff id at the school',
        await api.post(slots, { from: '09:10', to: '09:20', slotMinutes: 10, teacherUserId: randomUUID(), teacherStaffId: c.staffId }, q)));
    } else {
      out.push({ area: 'ptm-own-teachers', name: 'linked slot check', verdict: 'skip', detail: 'school has no staff' });
    }
  } finally {
    const got = await api.get<{ version?: number }>(`/academics/ptm/${id}`, q);
    out.push(check('ptm-own-teachers', 'PATCH /ptm/{ptmId} retire the draft (clean-up)',
      await api.patch(`/academics/ptm/${id}`, { title: `QA ${c.runId} retired`, version: got.body?.version ?? created.body?.version ?? 1 }, q)));
  }
  return out;
}

async function residentialWrite(api: Api, c: Ctx): Promise<Check[]> {
  const base = `/academics/schools/${encodeURIComponent(c.schoolId)}`;
  const out: Check[] = [];
  const created = await api.post<{ residenceId?: string }>(`${base}/residences`, { name: `QA ${c.runId}`, notes: 'Post-deploy QA check; closed by the same run.' });
  out.push(check('residential', 'POST /residences (create)', created));
  const id = created.body?.residenceId;
  if (id) {
    try {
      out.push(check('residential', 'GET /residences/{residenceId}/occupancy', await api.get(`${base}/residences/${id}/occupancy`)));
    } finally {
      out.push(check('residential', 'PATCH /residences/{residenceId} close (clean-up)', await api.patch(`${base}/residences/${id}`, { isActive: false })));
    }
  }
  return out;
}

/** A note on a day six days ahead; a day that already has a note is left alone. */
async function diaryWrite(api: Api, c: Ctx): Promise<Check[]> {
  if (!c.sectionId) return [{ area: 'diary', name: 'diary writes', verdict: 'skip', detail: 'school has no classroom' }];
  const q = { schoolId: c.schoolId };
  const date = dayFrom(c.today, 6);
  const path = `/academics/sections/${encodeURIComponent(c.sectionId)}/diary`;
  const out: Check[] = [];
  const saved = await api.put(`${path}/${date}`, { note: `QA ${c.runId}`, homework: 'Post-deploy QA check; removed by the same run.' }, q);
  if (saved.code === 'DIARY_ENTRY_EXISTS') return [{ area: 'diary', name: 'PUT /diary/{date}', verdict: 'skip', detail: `${statusText(saved)} (that day has a note; left alone)` }];
  out.push(check('diary', 'PUT /diary/{date} (new note)', saved));
  if (!ok(saved)) return out;
  try {
    const list = await api.get(path, { ...q, from: date, to: date });
    out.push(check('diary', 'GET /diary lists the note', ok(list) && itemsOf<{ date: string }>(list.body).some((e) => e.date === date)));
    const stale = await api.put(`${path}/${date}`, { note: `QA ${c.runId}` }, q);
    out.push(check('diary', 'PUT /diary/{date} without the version read is refused', stale, [409]));
  } finally {
    out.push(check('diary', 'DELETE /diary/{date} (clean-up)', await api.delete(`${path}/${date}`, q)));
  }
  return out;
}

async function lessonLogWrite(api: Api, c: Ctx): Promise<Check[]> {
  if (!c.sectionId) return [{ area: 'lesson-log', name: 'lesson writes', verdict: 'skip', detail: 'school has no classroom' }];
  const q = { schoolId: c.schoolId };
  const path = `/academics/sections/${encodeURIComponent(c.sectionId)}/lessons`;
  const out: Check[] = [];
  const created = await api.post<{ lessonId?: string; version?: number }>(path, { title: `QA ${c.runId}`, plannedOn: c.today, notes: 'Post-deploy QA check; removed by the same run.' }, q);
  out.push(check('lesson-log', 'POST /lessons (plan)', created));
  const id = created.body?.lessonId;
  if (id) {
    try {
      const covered = await api.patch<{ coveredOn?: string }>(`${path}/${id}`, { version: created.body?.version ?? 1, coveredOn: c.today }, q);
      out.push(check('lesson-log', 'PATCH /lessons/{lessonId} mark covered', ok(covered) && covered.body?.coveredOn === c.today));
      out.push(check('lesson-log', 'PATCH /lessons/{lessonId} with a stale version is refused',
        await api.patch(`${path}/${id}`, { version: created.body?.version ?? 1, coveredOn: null }, q), [409]));
      out.push(check('lesson-log', 'PATCH /lessons/{lessonId} covered in the future is refused',
        await api.patch(`${path}/${id}`, { version: (created.body?.version ?? 1) + 1, coveredOn: dayFrom(c.today, 3) }, q), [400]));
    } finally {
      out.push(check('lesson-log', 'DELETE /lessons/{lessonId} (clean-up)', await api.delete(`${path}/${id}`, q)));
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
    key: 'ptm-own-teachers', step: '9c', title: 'Meeting slots linked to a teacher (writes only; flag acadPtmOwnTeachers)', prs: '#2141, #2142',
    probes: [],
    flagInWrite: true,
    write: ptmOwnTeachersWrite,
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
    probes: [
      // 404 is the answer before the tenant's first export.
      { method: 'GET', path: '/data-exports/latest', expect: [200], assert: (b) => (typeof b?.state === 'string' ? undefined : 'no state in the answer') },
      { method: 'GET', path: '/data-exports/latest', asPrincipal: true, expect: [403] },
      { method: 'GET', path: '/data-exports/latest', asTeacher: true, expect: [403] },
    ],
  },
  {
    key: 'record-documents', step: '14', title: 'Staff and school documents', prs: '#2101', offCodes: ['RECORD_DOCUMENTS_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/school-documents', query: school },
      { method: 'GET', path: '/academics/school-documents/expiring', query: school },
      { method: 'GET', path: '/academics/staff/{staffId}/documents', query: school, needsStaff: true },
    ],
  },
  // Exam printing: an exam or room id that does not exist answers 404 after the
  // flag and role checks, so these prove the route without printing a real exam.
  {
    key: 'id-cards', step: '14b', title: 'Student ID cards PDF', prs: '#2122', offCodes: ['ID_CARDS_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/sections/{sectionId}/id-cards.pdf', query: { ...school, layout: 'single' }, pdf: true, needsSection: true },
      { method: 'GET', path: '/academics/sections/{sectionId}/id-cards.pdf', query: school, pdf: true, needsSection: true, asTeacher: true, expect: [403] },
    ],
  },
  {
    key: 'staff-id-cards', step: '14c', title: 'Staff ID cards PDF', prs: '#2124, #2140, #2143', offCodes: ['ID_CARDS_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/staff-id-cards.pdf', query: { ...school, staff: '{staffId}', layout: 'single' }, pdf: true, needsStaff: true },
      { method: 'GET', path: '/academics/staff-id-cards.pdf', query: school, pdf: true, asTeacher: true, expect: [403] },
    ],
  },
  {
    key: 'admit-cards', step: '14c2', title: 'Exam admit cards PDF', prs: '#2128', offCodes: ['ADMIT_CARDS_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/exams/{missing}/admit-cards.pdf', query: { ...school, sectionId: '{missing}' }, pdf: true, expect: [404], expectCode: 'EXAM_NOT_FOUND' },
      { method: 'GET', path: '/academics/exams/{missing}/admit-cards.pdf', query: { ...school, sectionId: '{missing}' }, pdf: true, asTeacher: true, expect: [403] },
    ],
  },
  {
    key: 'seat-plans', step: '14c3', title: 'Exam seat plans PDF', prs: '#2129', offCodes: ['SEAT_PLANS_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/exams/{missing}/seat-plan.pdf', query: { ...school, rooms: '{missing}' }, pdf: true, expect: [404], expectCode: 'EXAM_NOT_FOUND' },
      { method: 'GET', path: '/academics/exams/{missing}/seat-plan.pdf', query: { ...school, rooms: '{missing}' }, pdf: true, asTeacher: true, expect: [403] },
    ],
  },
  {
    key: 'invigilation', step: '14c4', title: 'Exam invigilation roster PDF', prs: '#2130, #2131, #2133', offCodes: ['INVIGILATION_ROSTER_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/exams/{missing}/invigilation.pdf', query: { ...school, rooms: '{missing}' }, pdf: true, expect: [404], expectCode: 'EXAM_NOT_FOUND' },
      { method: 'GET', path: '/academics/exams/{missing}/invigilation.pdf', query: { ...school, rooms: '{missing}' }, pdf: true, asTeacher: true, expect: [403] },
    ],
  },
  {
    key: 'residential', step: '14e', title: 'Residential life: residences, stays and leave of absence', prs: '#2134, #2136-#2139', offCodes: ['RESIDENTIAL_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/schools/{schoolId}/residences' },
      { method: 'GET', path: '/academics/schools/{schoolId}/residencies' },
      { method: 'GET', path: '/academics/schools/{schoolId}/residential-leaves', query: { status: 'open' } },
      { method: 'GET', path: '/academics/schools/{schoolId}/residences', asPrincipal: true },
      { method: 'GET', path: '/academics/schools/{schoolId}/residences', asTeacher: true, expect: [403] },
    ],
    write: residentialWrite,
  },
  {
    key: 'diary', step: '14g', title: 'Class daily diary', prs: '#2144', offCodes: ['DIARY_DISABLED'],
    probes: [
      { method: 'GET', path: '/academics/sections/{sectionId}/diary', query: { ...school, from: '{today-7}', to: '{today}' }, needsSection: true },
      { method: 'GET', path: '/academics/sections/{sectionId}/diary', query: { ...school, from: '{today-40}', to: '{today}' }, needsSection: true, expect: [400] },
    ],
    write: diaryWrite,
  },
  {
    key: 'lesson-log', step: '14h', title: 'Lesson plan and syllabus coverage', prs: '#2145', offCodes: ['LESSON_LOG_DISABLED'],
    probes: [{
      method: 'GET', path: '/academics/sections/{sectionId}/lessons', query: school, needsSection: true,
      assert: (b) => (['total', 'covered', 'overdue'].every((k) => typeof b?.coverage?.[k] === 'number') ? undefined : 'coverage is not { total, covered, overdue }'),
      note: (b) => (b?.coverage ? `covered ${b.coverage.covered}/${b.coverage.total}` : undefined),
    }],
    write: lessonLogWrite,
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
  /** Features whose flag should be on: their off code fails. */
  expectOn?: string[];
  /** Features whose flag should be off: their off code passes and any other answer fails. */
  expectOff?: string[];
}

export function selected(opts: RunOptions): Feature[] {
  const limit = opts.through ? STEP_ORDER.indexOf(opts.through) : STEP_ORDER.length - 1;
  if (limit < 0) throw new Error(`--through must be one of ${STEP_ORDER.join(', ')}`);
  for (const [name, keys] of [['--only', opts.only], ['--expect-on', opts.expectOn], ['--expect-off', opts.expectOff]] as const) {
    const unknown = (keys ?? []).filter((k) => !FEATURES.some((f) => f.key === k));
    if (unknown.length) throw new Error(`${name}: unknown feature ${unknown.join(', ')}`);
  }
  const both = (opts.expectOn ?? []).filter((k) => opts.expectOff?.includes(k));
  if (both.length) throw new Error(`--expect-on and --expect-off both name ${both.join(', ')}`);
  return FEATURES.filter((f) => (opts.only?.length ? opts.only.includes(f.key) : f.step === 'F' || STEP_ORDER.indexOf(f.step) <= limit));
}

function fill(template: string, c: Ctx): string {
  return template
    .replace('{schoolId}', encodeURIComponent(c.schoolId))
    .replace('{studentId}', encodeURIComponent(c.studentId ?? ''))
    .replace('{staffId}', encodeURIComponent(c.staffId ?? ''))
    .replace('{sectionId}', encodeURIComponent(c.sectionId ?? ''))
    .replace(/\{today(?:-(\d+))?\}/, (_m, days?: string) => dayFrom(c.today, -Number(days ?? 0)))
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

/**
 * A fetch that asks for a PDF. A 2xx body is replaced by what it was, since the
 * pack prints shapes, not bytes: `%PDF` is a binary PDF, `JVBER` is the same
 * PDF left base64 by API Gateway (the binary media type was not honoured).
 */
export function pdfFetch(fetchImpl: FetchLike): FetchLike {
  return async (url, init) => {
    const res = await fetchImpl(url, { ...init, headers: { ...init.headers, Accept: 'application/pdf' } });
    if (res.status < 200 || res.status >= 300) return res;
    const text = await res.text();
    return { status: res.status, text: async () => JSON.stringify({ pdf: text.startsWith('%PDF'), base64: text.startsWith('JVBER') }) };
  };
}

const pdfProblem = (b: { pdf?: boolean; base64?: boolean } | undefined) =>
  (b?.pdf ? undefined : b?.base64 ? 'PDF arrived as base64 text' : 'answer is not a PDF');

/** API Gateway's answer for a path it does not have: the route is not deployed yet. */
export function notDeployed(r: ApiResult): boolean {
  const message = (r.body as { message?: string } | undefined)?.message ?? '';
  return r.status === 403 && /Missing Authentication Token|Invalid key=value pair/.test(message);
}

export interface Apis { admin: Api; principal?: Api; teacher?: Api; anonymous: Api; adminPdf: Api; teacherPdf?: Api }

async function probe(apis: Apis, f: Feature, p: Probe, c: Ctx): Promise<Check> {
  const name = `${p.method} ${p.path}${p.query ? `?${Object.keys(p.query).map((k) => (k === 'schoolId' ? k : `${k}=${p.query![k]}`)).join('&')}` : ''}`;
  if (p.needsStudent && !c.studentId) return { area: f.key, name, verdict: 'skip', detail: 'school has no student' };
  if (p.needsStaff && !c.staffId) return { area: f.key, name, verdict: 'skip', detail: 'school has no staff' };
  if (p.needsSection && !c.sectionId) return { area: f.key, name, verdict: 'skip', detail: 'school has no classroom' };
  if (p.asPrincipal && !apis.principal) return { area: f.key, name, verdict: 'skip', detail: 'no principal token (SMOKE_PRINCIPAL_*)' };
  if (p.asTeacher && !apis.teacher) return { area: f.key, name, verdict: 'skip', detail: 'no teacher token (SMOKE_TEACHER_*)' };
  const api = p.anonymous ? apis.anonymous
    : p.asPrincipal ? apis.principal!
      : p.asTeacher ? (p.pdf ? apis.teacherPdf! : apis.teacher!)
        : p.pdf ? apis.adminPdf : apis.admin;
  const query = p.query ? Object.fromEntries(Object.entries(p.query).map(([k, v]) => [k, fill(v, c)])) : undefined;
  const r = p.method === 'GET' ? await api.get(fill(p.path, c), query) : await api.post(fill(p.path, c), p.body?.(c), query);
  if (notDeployed(r)) return { area: f.key, name, verdict: 'fail', detail: `${r.status} NOT_DEPLOYED` };
  const isOff = !!r.code && !!f.offCodes?.includes(r.code);
  const want = flagState(c, f.key);
  if (isOff) {
    if (want === 'on') return { area: f.key, name, verdict: 'fail', detail: `${statusText(r)} (flag off, expected on)` };
    return { area: f.key, name, verdict: want === 'off' ? 'pass' : 'skip', detail: `${statusText(r)} (flag off${want === 'off' ? ', as expected' : ''})` };
  }
  // A role denial may be refused before the flag is read; with the flag off it still passes.
  const denial = r.status >= 400 && !!p.expect?.includes(r.status);
  if (want === 'off' && !denial) return { area: f.key, name, verdict: 'fail', detail: `${statusText(r)} (expected the flag-off answer)` };
  const pass = p.expect ? p.expect.includes(r.status) : ok(r);
  if (!pass) return { area: f.key, name, verdict: 'fail', detail: statusText(r) };
  if (p.expectCode && r.status >= 400 && r.code !== p.expectCode) return { area: f.key, name, verdict: 'fail', detail: `${statusText(r)} (expected ${p.expectCode} from the handler)` };
  const problem = ok(r) ? (p.pdf ? pdfProblem(r.body) : undefined) ?? p.assert?.(r.body) : undefined;
  if (problem) return { area: f.key, name, verdict: 'fail', detail: `${r.status} ${problem}` };
  const note = ok(r) ? p.note?.(r.body) : undefined;
  return { area: f.key, name, verdict: 'pass', detail: note ? `${r.status} ${note}` : String(r.status) };
}

/** The school's first student, staff member, classroom and grade level, read-only. */
export async function discover(api: Api, schoolId: string, runId: string, today: string): Promise<Ctx> {
  const [students, schoolRow, staff, sections] = await Promise.all([
    api.get('/academics/students', { schoolId, limit: 1 }),
    api.get<{ enabledGradeLevels?: string[] }>(`/schools/${encodeURIComponent(schoolId)}`),
    api.get(`/schools/${encodeURIComponent(schoolId)}/staff`, { limit: 100 }),
    api.get('/academics/sections', { schoolId, limit: 1 }),
  ]);
  const first = itemsOf<{ studentId?: string }>(students.body)[0];
  const staffRows = itemsOf<{ staffId?: string; status?: string }>(staff.body);
  const firstStaff = staffRows.find((r) => r.status === 'active') ?? staffRows[0];
  const firstSection = itemsOf<{ sectionId?: string }>(sections.body)[0];
  return {
    schoolId, runId, today, studentId: first?.studentId, staffId: firstStaff?.staffId, sectionId: firstSection?.sectionId,
    gradeLevel: schoolRow.body?.enabledGradeLevels?.[0],
  };
}

export interface FeatureInput extends RunOptions {
  fetchImpl: FetchLike;
  base: string;
  token: string;
  /** A Principal (TenantUser) of the same tenant, for the principal checks. */
  principalToken?: string;
  /** A Teacher (TenantUser) of the same tenant, for the role denials. */
  teacherToken?: string;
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
  if (input.teacherToken) assertRoleToken(input.teacherToken, tenantOfToken(input.token), 'teacher');
  const apis: Apis = {
    admin: api,
    anonymous: new Api(anonymousFetch(input.fetchImpl), input.base, ''),
    adminPdf: new Api(pdfFetch(input.fetchImpl), input.base, input.token),
    ...(input.principalToken && { principal: new Api(input.fetchImpl, input.base, input.principalToken) }),
    ...(input.teacherToken && {
      teacher: new Api(input.fetchImpl, input.base, input.teacherToken),
      teacherPdf: new Api(pdfFetch(input.fetchImpl), input.base, input.teacherToken),
    }),
  };
  const c: Ctx = {
    ...(await discover(api, input.schoolId, input.runId ?? newRunId(), input.today ?? new Date().toISOString().slice(0, 10))),
    subdomain: input.subdomain, expectOn: input.expectOn, expectOff: input.expectOff,
  };
  const checks: Check[] = [];
  const lines: string[] = [`run QA ${c.runId}  writes=${input.writes ? 'on' : 'off'}  export=${input.exportRun ? 'on' : 'off'}`
    + `${c.expectOn?.length ? `  expect-on=${c.expectOn.join(',')}` : ''}${c.expectOff?.length ? `  expect-off=${c.expectOff.join(',')}` : ''}`];
  for (const f of features) {
    lines.push(`step ${f.step}  ${f.key}  ${f.title} (${f.prs})`);
    const own: Check[] = [];
    for (const p of f.probes) own.push(await probe(apis, f, p, c));
    // A role check skipped for want of that role's sign-in does not hold back the admin's writes.
    const readsPassed = own.every((k) => k.verdict === 'pass' || (k.verdict === 'skip' && /^no (principal|teacher) token/.test(k.detail ?? '')));
    if (input.writes && f.write) {
      if (flagState(c, f.key) === 'off' && !f.flagInWrite) own.push({ area: f.key, name: 'writes', verdict: 'skip', detail: 'flag expected off' });
      else if (readsPassed) own.push(...(await f.write(api, c)));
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
  const list = (name: string) => value(name)?.split(',').map((s) => s.trim()).filter(Boolean);
  return {
    through: value('--through') as Step | undefined,
    only: list('--only'),
    writes: argv.includes('--writes'),
    exportRun: argv.includes('--export'),
    expectOn: list('--expect-on'),
    expectOff: list('--expect-off'),
  };
}

const REQUIRED = ['EDFORGE_API_BASE', 'SMOKE_USER_POOL_ID', 'SMOKE_CLIENT_ID', 'SMOKE_USERNAME', 'SMOKE_PASSWORD', 'SMOKE_SCHOOL_ID', 'SMOKE_TENANT_NAME'] as const;

async function roleToken(env: NodeJS.ProcessEnv, role: 'PRINCIPAL' | 'TEACHER'): Promise<string | undefined> {
  const user = env[`SMOKE_${role}_USERNAME`];
  const password = env[`SMOKE_${role}_PASSWORD`];
  if (!user || !password) return undefined;
  return signIn(env.SMOKE_USER_POOL_ID!, env.SMOKE_CLIENT_ID!, user, password);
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
    principalToken: await roleToken(process.env, 'PRINCIPAL'),
    teacherToken: await roleToken(process.env, 'TEACHER'),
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
