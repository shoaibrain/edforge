/**
 * #1799 — seeds the GENERIC US test school "Juniper Ridge Microschool" (K to 8,
 * USD, gregorian, America/New_York) into a tenant on the Floci emulator and
 * saves a first day of attendance, the way the sign-up done-test (#1859) ends.
 *
 *   FLOCI_TENANT_TOKEN=<tenant admin id token> FLOCI_API_BASE=<tenant api base> \
 *     npx tsx scripts/smoke-tests/floci-us-microschool-seed.ts [--code JRM01]
 *
 * Floci only: refuses any base that is not localhost or floci. Students are
 * invented (no real people), guardians use example.com addresses and 555 phones.
 */
const FIRST = ['Olivia', 'Liam', 'Emma', 'Noah', 'Ava', 'Elijah', 'Sophia', 'Lucas', 'Mia', 'Mason', 'Harper', 'Ethan', 'Evelyn', 'Logan', 'Amelia', 'James', 'Ella', 'Henry', 'Grace', 'Owen', 'Chloe', 'Jack', 'Lily', 'Leo', 'Zoe', 'Wyatt', 'Nora'];
const LAST = ['Anderson', 'Brooks', 'Carter', 'Davis', 'Evans', 'Foster', 'Garcia', 'Hughes', 'Ingram', 'Jackson', 'Kim', 'Lopez', 'Miller', 'Nguyen', 'Ortiz', 'Patel', 'Quinn', 'Reed', 'Smith', 'Taylor'];
const GRADES = ['K', '1', '2', '3', '4', '5', '6', '7', '8'];

const base = process.env.FLOCI_API_BASE ?? '';
const token = process.env.FLOCI_TENANT_TOKEN ?? '';
if (!token || !/^https?:\/\/(localhost|127\.0\.0\.1|floci)[:/]/.test(base)) {
  console.error('Set FLOCI_TENANT_TOKEN and FLOCI_API_BASE (a localhost or floci address). Refusing to run elsewhere.');
  process.exit(2);
}
const codeArg = process.argv.indexOf('--code');
const code = codeArg > 0 ? process.argv[codeArg + 1] : 'JRM01';

async function api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}
function must<T>(label: string, r: { status: number; body: T }, ok: number[] = [200, 201, 202]): T {
  if (!ok.includes(r.status)) throw new Error(`${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  console.log(`ok  ${label} (${r.status})`);
  return r.body;
}

async function main(): Promise<void> {
  const school = must('create school', await api('POST', '/schools', { schoolCode: code, name: 'Juniper Ridge Microschool', schoolType: 'k12', gradeRange: { start: 'K', end: '8' }, country: 'USA' }));
  const schoolId: string = school.schoolId;
  const year = must('create academic year', await api('POST', `/schools/${schoolId}/academic-years`, { name: '2026-2027', startDate: '2026-08-24', endDate: '2027-06-11', setAsCurrent: true }));
  const yearId: string = year.yearId;
  must('activate year', await api('PUT', `/schools/${schoolId}/academic-years/${yearId}/status`, { status: 'active' }));

  const sectionByGrade = new Map<string, { id: string; version: number }>();
  for (const g of GRADES) {
    must(`course grade ${g}`, await api('POST', '/academics/courses', { courseCode: `HR-${g}`, courseName: `Homeroom Grade ${g}`, schoolId, gradeLevels: [g], credits: 1, courseType: 'required', typicalDuration: 'year', subjectArea: 'english_language_arts' }));
    const made = must(`classroom grade ${g}`, await api('POST', '/academics/sections?mode=bulk-by-grade', { schoolId, academicYearId: yearId, gradeLevel: g, count: 1, maxEnrollment: 20 }));
    const id: string = made.created[0].sectionId;
    const named = must(`name classroom grade ${g} "A"`, await api('PATCH', `/academics/sections/${id}?schoolId=${schoolId}`, { sectionName: 'A', version: 1 }));
    sectionByGrade.set(g, { id, version: named.version });
  }

  const rows = FIRST.map((firstName, i) => {
    const lastName = LAST[i % LAST.length];
    const age = 5 + Math.floor(i / 3);
    return {
      firstName, lastName, birthDate: `${2026 - age - 1}-0${1 + (i % 9)}-1${i % 9}`, gender: i % 2 ? 'Male' : 'Female', gradeLevel: GRADES[Math.floor(i / 3)], section: 'A',
      guardianName: `Pat ${lastName}`, guardianPhone: `+1 (212) 555-01${String(10 + i).slice(-2)}`, guardianEmail: `pat.${lastName.toLowerCase()}${i}@example.com`, guardianRelationship: 'Mother',
    };
  });
  const dry = must('import dry run', await api('POST', '/academics/students/import', { schoolId, students: rows, dryRun: true, enrollInAcademicYearId: yearId }));
  if (dry.rows.some((r: { outcome: string }) => r.outcome !== 'new')) throw new Error('dry run found rows that are not new');
  const job = must('import (background)', await api('POST', '/academics/students/import', { schoolId, students: rows, background: true, enrollInAcademicYearId: yearId }));
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const s = must('import job', await api('GET', `/academics/students/import/jobs/${job.jobId}?schoolId=${schoolId}`));
    if (s.status === 'succeeded') break;
    if (s.status === 'failed') throw new Error('import job failed');
  }

  const grade5 = must('students', await api('GET', `/academics/students?schoolId=${schoolId}&limit=100`)).items.filter((s: { currentGradeLevel: string }) => s.currentGradeLevel === '5');
  const saved = must('first saved attendance (grade 5, one absent)', await api('POST', '/academics/section-attendance/bulk', {
    sectionId: sectionByGrade.get('5')!.id, date: '2026-12-18', schoolId, academicYearId: yearId, mutationId: crypto.randomUUID(),
    records: grade5.map((s: { studentId: string }, i: number) => ({ studentId: s.studentId, status: i === 2 ? 'absent' : 'present' })),
  }));
  if (saved.recordsCreated !== grade5.length) throw new Error(`expected ${grade5.length} records, got ${saved.recordsCreated}`);

  must('USD fee', await api('POST', `/finance/schools/${schoolId}/fee-structures`, { name: 'Tuition 2026-27', academicYear: '2026-2027', academicYearId: yearId, feeType: 'tuition', amount: 450, currency: 'USD', taxRate: 0, frequency: 'monthly', gradeLevels: [], assignmentMode: 'grade', effectiveFrom: '2026-12-01' }));
  const refused = await api('POST', `/finance/schools/${schoolId}/fee-structures`, { name: 'Tuition NPR', academicYear: '2026-2027', academicYearId: yearId, feeType: 'tuition', amount: 100, currency: 'NPR', taxRate: 0, frequency: 'monthly', gradeLevels: [], assignmentMode: 'grade', effectiveFrom: '2026-12-01' });
  console.log(refused.status === 400 ? 'ok  an NPR fee is refused for a USD tenant' : `FAIL NPR fee answered ${refused.status}`);
  console.log(`seeded ${code}: 9 classrooms, ${rows.length} students, one saved attendance day`);
}

main().catch((e) => { console.error(String(e)); process.exit(1); });
