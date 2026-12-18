/// <reference types="node" />
/**
 * Write checks for the two batch 3 features the other packs leave out:
 * a live bus trip (#1935, #1980) and a hostel fee linked to a boarder (#1947).
 *
 *   npx tsx scripts/smoke-tests/post-deploy-bus-hostel.ts --confirm-tenant <test tenant name>
 *
 * Inputs (environment, never committed):
 *   PERSONA_TOKEN_DIR  directory of <persona>.json token files ({ IdToken }): admin, teacher, parent, student
 *   EDFORGE_API_BASE   API base serving /academics and /finance
 *   BUS_SCHOOL_ID      test school where the parent persona's child studies
 *   BUS_CHILD_ID       that child (the parent persona is its guardian, the student persona its login)
 *   BUS_DRIVER_STAFF_ID  staff id of the teacher persona (the driver)
 *   HOSTEL_SCHOOL_ID   test school for the hostel fee
 *   HOSTEL_YEAR_ID     its current academic year id
 *   HOSTEL_YEAR_LABEL  that year's label (the fee structure carries it)
 *
 * This script always writes (there is no read-only mode); the guard checks
 * the tenant, and that the driver, parent and student tokens belong to it and
 * are not TenantAdmin tokens, before any write. A feature flag that is off
 * answers `*_DISABLED` and is reported as a skip.
 *
 * Side effects that stay on the test tenant: clean-up removes the child's
 * existing bus assignment and the driver's bus consent, and one hostel charge
 * stays on the test boarder's account (a stay's fee line cannot be deleted).
 *
 * Every record is named `qa-<runId>`. Clean-up ends the trip, withdraws the
 * driver's consent, clears the assignment, ends the stay and deactivates the
 * route, vehicle, residence and fee structure. Output is route templates,
 * statuses, error codes and counts only.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { isOff } from './post-deploy-batch3';
import { Api, assertRoleToken, assertTestTenant, FetchLike, flagOf, itemsOf, newRunId, ok, Recorder, renderChecks, statusText, tenantOfToken } from './lib/qa-harness';

export interface BusHostelInput {
  fetchImpl: FetchLike;
  base: string;
  tokens: { admin: string; driver: string; parent: string; student: string };
  busSchoolId: string;
  childId: string;
  driverStaffId: string;
  hostelSchoolId: string;
  hostelYearId: string;
  hostelYearLabel: string;
  confirm: string | undefined;
  runId?: string;
  today?: string;
}

export async function runBusHostel(input: BusHostelInput): Promise<Recorder> {
  const rec = new Recorder();
  const runId = input.runId ?? newRunId();
  const name = `qa-${runId}`;
  const today = input.today ?? new Date().toISOString().slice(0, 10);
  const admin = new Api(input.fetchImpl, input.base, input.tokens.admin);
  const tenant = await admin.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(input.tokens.admin)}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, input.confirm);
  const tenantId = tenantOfToken(input.tokens.admin);
  for (const p of ['driver', 'parent', 'student'] as const) assertRoleToken(input.tokens[p], tenantId, p);

  await bus(rec, input, admin, name);
  await hostel(rec, input, admin, name, today);
  return rec;
}

async function bus(rec: Recorder, i: BusHostelInput, admin: Api, name: string): Promise<void> {
  rec.section('bus trip');
  const sid = i.busSchoolId;
  const driver = new Api(i.fetchImpl, i.base, i.tokens.driver);
  const parent = new Api(i.fetchImpl, i.base, i.tokens.parent);
  const student = new Api(i.fetchImpl, i.base, i.tokens.student);
  const q = { schoolId: sid };
  const t = '/academics/transport';

  const vehicle = await admin.post<{ vehicleId: string; version?: number }>(`${t}/vehicles`, { schoolId: sid, registrationNumber: name.toUpperCase(), label: name, seats: 20, driverStaffId: i.driverStaffId });
  if (isOff(vehicle.code)) { rec.skip('bus trip', `flag off (${vehicle.code})`); return; }
  if (!rec.status('POST /transport/vehicles (create)', vehicle, [200, 201]) || !vehicle.body?.vehicleId) return;
  const vehicleId = vehicle.body.vehicleId;
  const route = await admin.post<{ routeId: string; version?: number }>(`${t}/routes`, {
    schoolId: sid,
    name,
    vehicleId,
    driverStaffId: i.driverStaffId,
    stops: [
      { stopId: 'qa-stop-1', name: 'QA stop one', pickupTime: '07:00', dropTime: '15:30', latitude: 27.7, longitude: 85.3 },
      { stopId: 'qa-stop-2', name: 'QA stop two', pickupTime: '07:15', dropTime: '15:45', latitude: 27.71, longitude: 85.31 },
    ],
  });
  const routeId = route.body?.routeId;
  if (rec.status('POST /transport/routes (create)', route, [200, 201]) && routeId) {
    rec.status('PUT /transport/assignments/{studentId}', await admin.put(`${t}/assignments/${i.childId}`, { schoolId: sid, routeId, pickupStopId: 'qa-stop-1', dropStopId: 'qa-stop-2' }), [200, 201]);

    rec.status('PUT /transport/location-consent (driver)', await driver.put(`${t}/location-consent`, { schoolId: sid, consentVersion: 'bus-location-v1', accepted: true }), [200, 201, 204]);
    const trip = await driver.post<{ tripId: string }>(`${t}/routes/${routeId}/trips`, { schoolId: sid, direction: 'to_school' });
    const tripId = trip.body?.tripId;
    const started = rec.status('POST /transport/routes/{routeId}/trips (driver starts)', trip, [200, 201]) && !!tripId;
    if (started) {
      const fix = await driver.post(`${t}/routes/${routeId}/trips/${tripId}/locations`, {
        schoolId: sid,
        fixes: [{ latitude: 27.7005, longitude: 85.3005, recordedAt: new Date().toISOString() }],
      });
      rec.status('POST …/trips/{tripId}/locations (one fix)', fix, 200);
      const live = await admin.get(`${t}/live`, q);
      rec.expect('GET /transport/live shows the trip', ok(live) && JSON.stringify(live.body ?? {}).includes(tripId!), statusText(live));
      const forParent = await parent.get<{ bus?: unknown }>(`${t}/students/${i.childId}/bus`, q);
      rec.expect('guardian reads the child\'s bus (own child)', ok(forParent) && !!forParent.body?.bus, statusText(forParent));
      const forStudent = await student.get<{ bus?: unknown }>(`${t}/students/${i.childId}/bus`, q);
      rec.expect('student reads own bus', ok(forStudent) && !!forStudent.body?.bus, statusText(forStudent));
      const outsider = await parent.get(`${t}/live`, q);
      rec.expect('guardian cannot list every live bus', !ok(outsider) || itemsOf(outsider.body).length === 0, statusText(outsider));
      rec.status('DELETE …/trips/{tripId} (driver ends)', await driver.delete(`${t}/routes/${routeId}/trips/${tripId}`, q), [200, 204]);
      const after = await admin.get(`${t}/live`, q);
      rec.expect('GET /transport/live no longer shows the trip', ok(after) && !JSON.stringify(after.body ?? {}).includes(tripId!), statusText(after));
    }
    rec.status('DELETE /transport/location-consent (driver withdraws)', await driver.delete(`${t}/location-consent`, q), [200, 204]);
    rec.status('DELETE /transport/assignments/{studentId} (clean-up)', await admin.delete(`${t}/assignments/${i.childId}`, q), [200, 204]);
    rec.status('PATCH /transport/routes/{routeId} deactivate (clean-up)', await admin.patch(`${t}/routes/${routeId}`, { isActive: false, version: route.body?.version ?? 1 }, q), 200);
  }
  rec.status('PATCH /transport/vehicles/{vehicleId} deactivate (clean-up)', await admin.patch(`${t}/vehicles/${vehicleId}`, { isActive: false, version: vehicle.body.version ?? 1 }, q), 200);
}

async function hostel(rec: Recorder, i: BusHostelInput, admin: Api, name: string, today: string): Promise<void> {
  rec.section('hostel fee');
  const sid = i.hostelSchoolId;
  const s = `/academics/schools/${sid}`;
  const students = itemsOf<{ studentId: string }>((await admin.get('/academics/students', { schoolId: sid, status: 'active', limit: 2 })).body);
  if (!students[0]) { rec.skip('hostel fee', 'no active student'); return; }
  const studentId = students[0].studentId;

  const fee = await admin.post<{ id: string }>(`/finance/schools/${sid}/fee-structures`, {
    name,
    description: 'Post-deploy QA, safe to deactivate',
    academicYear: i.hostelYearLabel,
    academicYearId: i.hostelYearId,
    feeType: 'hostel',
    amount: 100,
    currency: 'NPR',
    taxRate: 0,
    frequency: 'monthly',
    gradeLevels: [],
    assignmentMode: 'opt_in',
    effectiveFrom: today,
  });
  const feeId = fee.body?.id;
  if (!rec.status('POST /finance/…/fee-structures (opt-in hostel fee)', fee, [200, 201]) || !feeId) return;

  const wrong = await admin.post(`${s}/residences`, { name: `${name}-bad`, hostelFeeStructureId: itemsOf<{ id: string }>((await admin.get(`/finance/schools/${sid}/fee-structures`, { feeType: 'admission', limit: 1 })).body)[0]?.id });
  rec.status('POST /residences linking a non-hostel fee is refused', wrong, 400);

  const made = await admin.post<{ residenceId: string }>(`${s}/residences`, { name, notes: 'Post-deploy QA, safe to deactivate', hostelFeeStructureId: feeId });
  if (isOff(made.code)) {
    rec.skip('hostel fee', `flag off (${made.code})`);
    await admin.patch(`/finance/schools/${sid}/fee-structures/${feeId}`, { isActive: false });
    return;
  }
  if (rec.status('POST /residences (with hostelFeeStructureId)', made, [200, 201]) && made.body?.residenceId) {
    const residenceId = made.body.residenceId;
    const roomId = '00000000-0000-4000-8000-' + name.replace(/\D/g, '').padEnd(12, '0').slice(0, 12);
    rec.status('PUT /residences/{id}/rooms/{roomId}', await admin.put(`${s}/residences/${residenceId}/rooms/${roomId}`, { name: 'QA room', beds: ['A'], status: 'available' }), [200, 201]);
    const stay = await admin.post<{ residencyId: string }>(`${s}/residencies`, { studentId, residenceId, roomId, bed: 'A', startDate: today, reason: name });
    const stayOk = rec.status('POST /residencies (boarder with fee)', stay, [200, 201]);
    const stayId = stay.body?.residencyId;
    if (stayOk && stayId) {
      const row = itemsOf<{ residencyId: string; fee?: { sync?: string } }>((await admin.get(`${s}/residencies`, { studentId })).body).find((r) => r.residencyId === stayId);
      rec.expect('the stay carries the fee and a sync state', !!row?.fee?.sync, `feeSync ${row?.fee?.sync ?? 'none'}`);
      rec.status('POST /residencies/{id}/fee-sync', await admin.post(`${s}/residencies/${stayId}/fee-sync`, {}), [200, 201]);
      const again = itemsOf<{ residencyId: string; fee?: { sync?: string } }>((await admin.get(`${s}/residencies`, { studentId })).body).find((r) => r.residencyId === stayId);
      rec.expect('the fee reaches finance (feeSync done)', again?.fee?.sync === 'done', `feeSync ${again?.fee?.sync ?? 'none'}`);
      await hostelProration(rec, i, admin, { sid, studentId, feeId, today });
      rec.status('POST /residencies/{id}/end (clean-up)', await admin.post(`${s}/residencies/${stayId}/end`, { endDate: today }), [200, 201]);
    }
    rec.status('PATCH /residences/{id} deactivate (clean-up)', await admin.patch(`${s}/residences/${residenceId}`, { isActive: false }), 200);
  }
  rec.status('PATCH /finance/…/fee-structures/{id} deactivate (clean-up)', await admin.patch(`/finance/schools/${sid}/fee-structures/${feeId}`, { isActive: false }), 200);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * Hostel proration (#1947): the boarder's stay starts today, so a bill for this
 * month is the fee in full while finHostelProration is off, and the days from
 * today to the month's end when it is on. Either is correct; anything else is
 * a failure. Read-only: a preview writes nothing.
 */
export async function hostelProration(rec: Recorder, i: BusHostelInput, admin: Api, p: { sid: string; studentId: string; feeId: string; today: string }): Promise<void> {
  const [year, month, day] = p.today.split('-').map(Number);
  const monthDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const covered = monthDays - day + 1;
  const feePaisa = 100 * 100;
  const sharePaisa = Math.floor((2 * feePaisa * covered + monthDays) / (2 * monthDays));
  const res = await admin.post<{ total?: number; blockers?: Array<{ code: string }> }>(`/finance/schools/${p.sid}/invoices/preview`, {
    studentId: p.studentId,
    academicYear: i.hostelYearLabel,
    billingPeriod: `${MONTHS[month - 1]} ${year}`,
    feeStructureIds: [p.feeId],
    dueDate: p.today,
  });
  if (!rec.status('POST /finance/…/invoices/preview (boarder, hostel fee, this month)', res, [200, 201])) return;
  const total = res.body?.total;
  const blocked = res.body?.blockers?.map((b) => b.code).join(',') || 'none';
  rec.expect(
    'the hostel bill is the fee in full (proration off) or the days of the stay (proration on)',
    total === 100 || total === sharePaisa / 100,
    `total ${total ?? 'none'}, ${covered} of ${monthDays} days, blockers ${blocked}`,
  );
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const env = process.env;
  const need = ['PERSONA_TOKEN_DIR', 'EDFORGE_API_BASE', 'BUS_SCHOOL_ID', 'BUS_CHILD_ID', 'BUS_DRIVER_STAFF_ID', 'HOSTEL_SCHOOL_ID', 'HOSTEL_YEAR_ID', 'HOSTEL_YEAR_LABEL'];
  const missing = need.filter((k) => !env[k]);
  if (missing.length) {
    console.error(`Set ${missing.join(', ')} (header of this file).`);
    return 2;
  }
  const fetchImpl: FetchLike = async (url, init) => {
    const res = await fetch(url, init);
    return { status: res.status, text: () => res.text() };
  };
  const tok = (p: string) => (JSON.parse(readFileSync(join(env.PERSONA_TOKEN_DIR!, `${p}.json`), 'utf8')) as { IdToken: string }).IdToken;
  let rec: Recorder;
  try {
    rec = await runBusHostel({
      fetchImpl,
      base: env.EDFORGE_API_BASE!,
      tokens: { admin: tok('admin'), driver: tok('teacher'), parent: tok('parent'), student: tok('student') },
      busSchoolId: env.BUS_SCHOOL_ID!,
      childId: env.BUS_CHILD_ID!,
      driverStaffId: env.BUS_DRIVER_STAFF_ID!,
      hostelSchoolId: env.HOSTEL_SCHOOL_ID!,
      hostelYearId: env.HOSTEL_YEAR_ID!,
      hostelYearLabel: env.HOSTEL_YEAR_LABEL!,
      confirm: flagOf(argv, 'confirm-tenant'),
    });
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  console.log(renderChecks(rec.checks, { title: 'Bus trip and hostel fee checks', environment: 'unnamed', date: new Date().toISOString().slice(0, 10) }));
  return rec.failed() ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
