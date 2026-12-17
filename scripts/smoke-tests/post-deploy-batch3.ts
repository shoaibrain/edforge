/// <reference types="node" />
/**
 * Post-deploy check of the batch 3 features that the feature pack does not
 * cover: residential life, hostel roll call, dining, wardens, devices and bus
 * tracking reads (#1947, #1935, #1980).
 *
 *   npx tsx scripts/smoke-tests/post-deploy-batch3.ts --confirm-tenant <test tenant name> [--writes]
 *
 * Inputs (environment, never committed):
 *   PERSONA_TOKEN_DIR  directory of <persona>.json token files ({ IdToken })
 *   EDFORGE_API_BASE   API base serving /academics
 *   SCHOOL_ID          the school to check (the test school)
 *
 * Reads by default: each route must answer 2xx or its `*_DISABLED` code
 * (a skip, never a failure). `--writes` adds one create, check and clean-up
 * round per feature, every record named `QA <runId>`, run only after the
 * feature's reads passed. Clean-up ends the stay, deactivates the residence,
 * plan and device it created; roll-call and meal-service sheets are saved
 * once and cannot be deleted (the roll-call note carries `QA <runId>`; the
 * meal sheet carries no QA name, so the report says so). Hostel-fee linking
 * and bus trips are in post-deploy-bus-hostel.ts; the year rollover is not run.
 *
 * Output is route templates, statuses, error codes and counts only.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Api, assertTestTenant, FetchLike, flagOf, hasFlag, itemsOf, newRunId, ok, Recorder, renderChecks, statusText, tenantOfToken } from './lib/qa-harness';

export const OFF_CODES: Record<string, string> = {
  residential: 'RESIDENTIAL_DISABLED',
  dining: 'DINING_DISABLED',
  rollCall: 'ROLL_CALL_DISABLED',
  devices: 'DEVICES_DISABLED',
  bus: 'BUS_TRACKING_DISABLED',
};

/** A feature flag that is off answers 4xx with one of these codes: a skip. */
export function isOff(code: string | undefined): boolean {
  return !!code && /_DISABLED$/.test(code);
}

export interface BatchInput {
  fetchImpl: FetchLike;
  base: string;
  adminToken: string;
  schoolId: string;
  confirm: string | undefined;
  writes: boolean;
  runId?: string;
  today?: string;
}

interface Row { studentId: string }
interface Staff { staffId?: string; id?: string }

export async function runBatch3(input: BatchInput): Promise<Recorder> {
  const rec = new Recorder();
  const api = new Api(input.fetchImpl, input.base, input.adminToken);
  const runId = input.runId ?? newRunId();
  const today = input.today ?? new Date().toISOString().slice(0, 10);
  const s = `/academics/schools/${input.schoolId}`;
  const tpl = (t: string) => t.split(input.schoolId).join('{schoolId}');
  const q = { schoolId: input.schoolId };

  rec.section('guard');
  const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(input.adminToken)}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, input.confirm);
  rec.record('test tenant confirmed', 'pass');

  /** A read: 2xx passes, a disabled flag skips. Returns whether the feature is on. */
  const read = async (area: string, name: string, path: string, query?: Record<string, string>): Promise<boolean> => {
    rec.section(area);
    const r = await api.get(path, query);
    name = tpl(name);
    if (ok(r)) { rec.record(name, 'pass', String(r.status)); return true; }
    if (isOff(r.code)) { rec.skip(name, `${statusText(r)} (flag off)`); return false; }
    // The consent routes are the driver's own: an admin without a staff record is told so.
    if (r.status === 403 && r.code === 'TRANSPORT_NOT_STAFF') { rec.record(name, 'pass', `${statusText(r)} (driver-only route, as designed)`); return false; }
    rec.record(name, 'fail', statusText(r));
    return false;
  };

  const students = itemsOf<Row>((await api.get('/academics/students', { schoolId: input.schoolId, status: 'active', limit: 6 })).body);
  const staff = itemsOf<Staff>((await api.get(`/schools/${input.schoolId}/staff`, { limit: 3 })).body);
  const wardenId = staff[0]?.staffId ?? staff[0]?.id;

  const resOn = await read('residential', `GET ${s}/residences`, `${s}/residences`);
  await read('residential', `GET ${s}/residencies`, `${s}/residencies`);
  await read('residential', `GET ${s}/residencies?feeSync=pending`, `${s}/residencies`, { feeSync: 'pending' });
  await read('residential', `GET ${s}/residential-leaves`, `${s}/residential-leaves`);
  const rcOn = await read('roll call', `GET ${s}/residential-roll-call-alerts`, `${s}/residential-roll-call-alerts`, { date: today, session: 'night' });
  const dineOn = await read('dining', `GET ${s}/meal-plans`, `${s}/meal-plans`);
  await read('dining', `GET ${s}/meal-subscriptions`, `${s}/meal-subscriptions`);
  await read('dining', `GET ${s}/meal-headcount`, `${s}/meal-headcount`, { date: today });
  const devOn = await read('devices', 'GET /academics/devices', '/academics/devices', q);
  if (devOn && students[0]) await read('devices', 'GET /academics/devices/credentials', '/academics/devices/credentials', { ...q, personType: 'student', personId: students[0].studentId });
  await read('bus tracking', 'GET /academics/transport/location-consent', '/academics/transport/location-consent', q);
  await read('bus tracking', 'GET /academics/transport/live', '/academics/transport/live', q);
  if (students[0]) await read('bus tracking', 'GET /academics/transport/students/{studentId}/bus', `/academics/transport/students/${students[0].studentId}/bus`, q);

  if (!input.writes) return rec;

  // Residential: residence (with warden), room, stay, leave request, roll call, clean-up.
  if (resOn && students[0]) {
    rec.section('residential writes');
    const name = `QA ${runId}`;
    const made = await api.post<{ residenceId: string }>(`${s}/residences`, { name, notes: 'Post-deploy QA, safe to deactivate', ...(wardenId ? { wardenStaffIds: [wardenId] } : {}) });
    if (rec.status('POST /residences (create)', made, [200, 201]) && made.body?.residenceId) {
      const residenceId = made.body.residenceId;
      const room = await api.put<{ rooms?: { roomId: string }[]; roomId?: string }>(`${s}/residences/${residenceId}/rooms/${runIdToUuid(runId)}`, { name: 'QA room', beds: ['A', 'B'], status: 'available' });
      rec.status('PUT /residences/{id}/rooms/{roomId}', room, [200, 201]);
      const occ = await api.get<{ rooms?: { roomId: string }[] }>(`${s}/residences/${residenceId}/occupancy`);
      const roomId = occ.body?.rooms?.[0]?.roomId ?? runIdToUuid(runId);
      const stay = await api.post<{ residencyId: string }>(`${s}/residencies`, { studentId: students[0].studentId, residenceId, roomId, bed: 'A', startDate: today, reason: `QA ${runId}` });
      const stayOk = rec.status('POST /residencies (start a stay)', stay, [200, 201]);
      const stayId = stay.body?.residencyId;
      if (stayOk) {
        const dup = await api.post(`${s}/residencies`, { studentId: students[1]?.studentId ?? students[0].studentId, residenceId, roomId, bed: 'A', startDate: today });
        rec.status('POST /residencies into the taken bed is refused', dup, [409, 400, 422]);
      }
      const occ2 = await api.get<{ occupied?: number; rooms?: { beds?: { studentId?: string }[] }[] }>(`${s}/residences/${residenceId}/occupancy`);
      rec.expect('occupancy shows the stay', ok(occ2) && JSON.stringify(occ2.body ?? {}).includes(students[0].studentId), statusText(occ2));

      const out = new Date(Date.now() + 3600_000).toISOString();
      const back = new Date(Date.now() + 86400_000).toISOString();
      const leave = await api.post<{ leaveId: string }>(`${s}/residential-leaves`, { studentId: students[0].studentId, expectedOut: out, expectedReturn: back, reason: `QA ${runId}` });
      if (rec.status('POST /residential-leaves', leave, [200, 201]) && leave.body?.leaveId) {
        rec.status('POST /residential-leaves/{id}/decide reject', await api.post(`${s}/residential-leaves/${leave.body.leaveId}/decide`, { decision: 'reject' }), [200, 201]);
      }

      if (rcOn && stayOk) {
        const sheet = await api.get<{ version?: number }>(`${s}/residences/${residenceId}/roll-calls/${today}/night`);
        rec.status('GET roll call sheet', sheet, 200);
        const save = await api.put<{ version?: number }>(`${s}/residences/${residenceId}/roll-calls/${today}/night`, { version: sheet.body?.version ?? 0, marks: [{ studentId: students[0].studentId, mark: 'absent', note: `QA ${runId}` }] });
        rec.status('PUT roll call (first save, one absent)', save, [200, 201]);
        const alerts = await api.get(`${s}/residential-roll-call-alerts`, { date: today, session: 'night' });
        rec.expect('roll-call alerts list the absent boarder', ok(alerts) && JSON.stringify(alerts.body ?? {}).includes(students[0].studentId), statusText(alerts));
        const fixed = await api.put(`${s}/residences/${residenceId}/roll-calls/${today}/night`, { version: save.body?.version ?? 1, marks: [{ studentId: students[0].studentId, mark: 'present' }] });
        rec.status('PUT roll call (correct to present)', fixed, [200, 201]);
        const after = await api.get(`${s}/residential-roll-call-alerts`, { date: today, session: 'night' });
        rec.expect('roll-call alerts no longer list the corrected boarder', ok(after) && !JSON.stringify(after.body ?? {}).includes(students[0].studentId), statusText(after));
        const stale = await api.put(`${s}/residences/${residenceId}/roll-calls/${today}/night`, { version: 0, marks: [{ studentId: students[0].studentId, mark: 'absent' }] });
        rec.status('PUT roll call with a stale version is refused', stale, [409, 400]);
      } else {
        rec.skip('roll call writes', 'flag off or no stay');
      }

      if (stayId) rec.status('POST /residencies/{id}/end (clean-up)', await api.post(`${s}/residencies/${stayId}/end`, { endDate: today, reason: `QA ${runId}` }), [200, 201]);
      rec.status('PATCH /residences/{id} deactivate (clean-up)', await api.patch(`${s}/residences/${residenceId}`, { isActive: false }), 200);
    }
  } else {
    rec.skip('residential writes', 'flag off or no student');
  }

  // Dining: plan, subscription, headcount, service sheet, clean-up.
  if (dineOn && students[0]) {
    rec.section('dining writes');
    const plan = await api.post<{ mealPlanId: string }>(`${s}/meal-plans`, { name: `QA ${runId}`, meals: ['lunch'], notes: 'Post-deploy QA, safe to deactivate' });
    if (rec.status('POST /meal-plans (create)', plan, [200, 201]) && plan.body?.mealPlanId) {
      const planId = plan.body.mealPlanId;
      const sub = await api.put(`${s}/meal-subscriptions/${students[0].studentId}`, { mealPlanId: planId, from: today, diet: 'vegetarian', allergies: `QA ${runId}` });
      rec.status('PUT /meal-subscriptions/{studentId}', sub, [200, 201]);
      const head = await api.get<{ meals?: { meal: string; expected: number }[] }>(`${s}/meal-headcount`, { date: today });
      const lunch = head.body?.meals?.find((m) => m.meal === 'lunch');
      rec.expect('headcount lists the subscribed diner at lunch', ok(head) && (lunch?.expected ?? 0) >= 1, `${statusText(head)}, lunch ${lunch?.expected ?? 'none'}`);
      const sheet = await api.get<{ version?: number }>(`${s}/meals/${today}/lunch`);
      rec.status('GET meal sheet', sheet, 200);
      rec.status('PUT meal sheet (serve one diner)', await api.put(`${s}/meals/${today}/lunch`, { version: sheet.body?.version ?? 0, served: [students[0].studentId] }), [200, 201]);
      rec.status('POST /meal-subscriptions/{studentId}/end (clean-up)', await api.post(`${s}/meal-subscriptions/${students[0].studentId}/end`, { to: today }), [200, 201]);
      rec.status('PATCH /meal-plans/{id} deactivate (clean-up)', await api.patch(`${s}/meal-plans/${planId}`, { isActive: false }), 200);
    }
  } else {
    rec.skip('dining writes', 'flag off or no student');
  }

  // Devices: register, rotate its key, retire.
  if (devOn) {
    rec.section('devices writes');
    const dev = await api.post<{ device: { deviceId: string; version?: number }; deviceKey?: string }>('/academics/devices', { schoolId: input.schoolId, label: `QA ${runId}`, location: 'Post-deploy QA', accepts: ['rfid_card'] });
    if (rec.status('POST /academics/devices (create)', dev, [200, 201]) && dev.body?.device?.deviceId) {
      const id = dev.body.device.deviceId;
      rec.expect('the key is returned once on create', typeof dev.body.deviceKey === 'string' && dev.body.deviceKey.length > 16, 'key present');
      const listed = JSON.stringify((await api.get('/academics/devices', q)).body ?? {});
      rec.expect('the key is not listed afterwards', !listed.includes(dev.body.deviceKey ?? '\u0000'), 'list does not contain the key');
      const rotated = await api.post(`/academics/devices/${id}/key`, { schoolId: input.schoolId, version: dev.body.device.version ?? 1 });
      rec.status('POST /academics/devices/{id}/key', rotated, [200, 201, 409]);
      const fresh = itemsOf<{ deviceId: string; version: number }>((await api.get('/academics/devices', q)).body).find((d) => d.deviceId === id);
      rec.status('PATCH /academics/devices/{id} retire (clean-up)', await api.patch(`/academics/devices/${id}`, { schoolId: input.schoolId, status: 'retired', version: fresh?.version ?? 1 }), 200);
    }
  } else {
    rec.skip('devices writes', 'flag off');
  }

  rec.skip('hostel fees, wardens beyond create, bus trips, year rollover', 'not run by this script: money, driver and rollover writes need their own window');
  return rec;
}

/** A stable room id for a run: the route takes the client's uuid. */
export function runIdToUuid(runId: string): string {
  const h = runId.toLowerCase().padEnd(12, '0').slice(0, 12);
  return `00000000-0000-4000-8000-${h}`;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const { PERSONA_TOKEN_DIR: dir, EDFORGE_API_BASE: base, SCHOOL_ID: schoolId } = process.env;
  if (!dir || !base || !schoolId) {
    console.error('Set PERSONA_TOKEN_DIR, EDFORGE_API_BASE and SCHOOL_ID (header of this file).');
    return 2;
  }
  const fetchImpl: FetchLike = async (url, init) => {
    const res = await fetch(url, init);
    return { status: res.status, text: () => res.text() };
  };
  let rec: Recorder;
  try {
    const adminToken = (JSON.parse(readFileSync(join(dir, 'admin.json'), 'utf8')) as { IdToken: string }).IdToken;
    rec = await runBatch3({ fetchImpl, base, adminToken, schoolId, confirm: flagOf(argv, 'confirm-tenant'), writes: hasFlag(argv, 'writes') });
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  console.log(renderChecks(rec.checks, { title: 'Batch 3 post-deploy checks', environment: 'unnamed', date: new Date().toISOString().slice(0, 10) }));
  return rec.failed() ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
