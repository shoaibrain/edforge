import { countOf, derivedCalendarMonth, failed, parseArgs, PROBES, renderReport, runProbes, sanitizationIssues, urlOf } from './academics-core-smoke';

const SCHOOL = '0b3c7d9e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const YEAR = '1c4d8e0f-2a3b-4c5d-9e6f-8091a2b3c4d5';

describe('academics core smoke (ACAD-10.B04)', () => {
  it('probes only reads, plus the repair dry run, which sends no apply', () => {
    for (const p of PROBES) {
      if (p.method === 'POST') {
        expect(p.path).toMatch(/^\/academics\/repairs\//);
        expect(Object.keys(p.body ?? {})).not.toContain('apply');
      } else {
        expect(p.method).toBe('GET');
      }
    }
    expect(PROBES.map((p) => p.ticket)).toContain('ACAD-10.B01');
  });

  it('fills the route and query from the arguments', () => {
    const movements = PROBES.find((p) => p.ticket === 'ACAD-5.B12')!;
    expect(urlOf('https://api.example.test/prod/', movements, { school: SCHOOL, from: '2026-01-01', to: '2026-02-01' }))
      .toBe(`https://api.example.test/prod/academics/schools/${SCHOOL}/movements?from=2026-01-01&to=2026-02-01`);
  });

  it('skips a probe whose arguments are missing, runs the rest, and records status, rows and time', async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth: string }> = [];
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, method: init.method, body: init.body, auth: init.headers.Authorization });
      return { status: url.includes('/audit') ? 403 : 200, json: async () => ({ items: [1, 2, 3] }) };
    };
    let t = 0;
    const results = await runProbes(fetchImpl, 'https://api.example.test', 'tok', { school: SCHOOL }, PROBES, () => (t += 5));
    expect(results.find((r) => r.ticket === 'ACAD-2.B04')).toMatchObject({ status: 'skipped', note: 'needs --year' });
    expect(results.find((r) => r.ticket === 'ACAD-10.B01')).toMatchObject({ status: 403, count: 3, ms: 5 });
    expect(results.find((r) => r.ticket === 'ACAD-3.B08')).toMatchObject({ status: 200, count: 3 });
    expect(calls.every((c) => c.auth === 'Bearer tok')).toBe(true);
    expect(JSON.parse(calls.find((c) => c.method === 'POST')!.body!)).toEqual({ schoolId: SCHOOL });
    expect(calls.some((c) => c.url.includes(YEAR))).toBe(false);
  });

  it('the report keeps route templates, statuses and counts, and no id, host, token or url', async () => {
    const fetchImpl = async () => ({ status: 200, json: async () => [{ studentId: SCHOOL }] });
    const results = await runProbes(fetchImpl, 'https://abc123.execute-api.ap-south-1.amazonaws.com/prod', 'eyJhbGciOiJIUzI1NiJ9.payload', { school: SCHOOL, year: YEAR });
    const report = renderReport(results, { environment: 'non-prod', date: '2026-11-20', commit: '2d082c59' });
    expect(report).toContain('| ACAD-5.B12 | GET /academics/schools/{school}/movements | skipped |');
    expect(report).toContain('| ACAD-10.B01 | GET /academics/audit | 200 | 1 |');
    expect(sanitizationIssues(report)).toEqual([]);
    expect(report).not.toContain(SCHOOL);
  });

  it('refuses to render a report that would carry an identifier', () => {
    expect(() => renderReport([{ ticket: 'x', method: 'GET', path: '/x', status: 200, note: `school ${SCHOOL}` }], { environment: 'prod', date: '2026-11-20' }))
      .toThrow(/not sanitized: it contains a UUID/);
    expect(sanitizationIssues('mail ops@example.com, arn:aws:iam::x, 123456789012, eyJhbGciOiJIUzI1NiJ9, x.amazonaws.com, https://h'))
      .toEqual(['an ARN', 'an account id', 'an email', 'a JWT', 'an AWS host', 'a URL']);
  });

  it('while messaging is parked its probes are skipped, never sent, and the run passes; --include messaging probes them', async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(url);
      return { status: url.includes('/messages/') ? 404 : 200, json: async () => ({}) };
    };
    const args = { school: SCHOOL, year: YEAR, calendarMonth: '2083-07', from: '2026-01-01', to: '2026-02-01' };
    const parked = await runProbes(fetchImpl, 'https://api.example.test', 'tok', args);
    expect(parked.filter((r) => r.ticket.startsWith('ACAD-9.')).map((r) => [r.status, r.note])).toEqual([
      ['skipped', 'skipped (messaging parked)'], ['skipped', 'skipped (messaging parked)'],
    ]);
    expect(calls.some((u) => u.includes('/messages/'))).toBe(false);
    expect(failed(parked)).toBe(false);
    expect(renderReport(parked, { environment: 'prod', date: '2026-11-20' })).toContain('| ACAD-9.B02 | GET /messages/guardians/absence/template | skipped |');

    const included = await runProbes(fetchImpl, 'https://api.example.test', 'tok', args, PROBES, Date.now, parseArgs(['--include', 'messaging']).include);
    expect(included.find((r) => r.ticket === 'ACAD-9.B02')?.status).toBe(404);
    expect(failed(included)).toBe(true);
  });

  it('the environment label is non-prod or prod only, so a hostname cannot reach the report', () => {
    expect(parseArgs(['--environment', 'prod']).environment).toBe('prod');
    expect(parseArgs(['--environment', 'non-prod']).environment).toBe('non-prod');
    expect(parseArgs(['--environment', 'api.school.example']).environment).toBeUndefined();
  });

  it('counts list answers in their usual shapes', () => {
    expect(countOf([1, 2])).toBe(2);
    expect(countOf({ sections: [1] })).toBe(1);
    expect(countOf({ groups: [] })).toBe(0);
    expect(countOf({ total: 3 })).toBeUndefined();
  });

  it('without --calendar-month, the month holding the date in the school\'s calendar system, inside --year', async () => {
    const asked: string[] = [];
    const answer = (calendarSystem: string, status = 200, bounds = { startDate: '2026-04-14', endDate: '2027-04-13' }) => async (url: string) => {
      asked.push(url);
      return { status, json: async () => ({ calendarSystem, ...bounds }) };
    };
    expect(await derivedCalendarMonth(answer('bikram_sambat'), 'https://api.example.test/', 'tok', { school: SCHOOL, year: YEAR }, '2026-11-22')).toBe('2083-08');
    expect(asked[0]).toBe(`https://api.example.test/academics/attendance/school-calendar?schoolId=${SCHOOL}&academicYearId=${YEAR}`);
    expect(await derivedCalendarMonth(answer('gregorian'), 'https://api.example.test', 'tok', { school: SCHOOL, year: YEAR }, '2026-11-22')).toBe('2026-11');
    expect(await derivedCalendarMonth(answer('bikram_sambat', 403), 'https://api.example.test', 'tok', { school: SCHOOL, year: YEAR }, '2026-11-22')).toBeUndefined();
    expect(await derivedCalendarMonth(answer('bikram_sambat'), 'https://api.example.test', 'tok', { school: SCHOOL }, '2026-11-22')).toBeUndefined();
  });

  it('a past or future --year derives one of its own months, not today\'s', async () => {
    const year = (startDate: string, endDate: string) => async () => ({ status: 200, json: async () => ({ calendarSystem: 'gregorian', startDate, endDate }) });
    expect(await derivedCalendarMonth(year('2025-04-14', '2026-04-13'), 'https://api.example.test', 'tok', { school: SCHOOL, year: YEAR }, '2026-11-22')).toBe('2026-04');
    expect(await derivedCalendarMonth(year('2027-04-14', '2028-04-12'), 'https://api.example.test', 'tok', { school: SCHOOL, year: YEAR }, '2026-11-22')).toBe('2027-04');
  });
});
