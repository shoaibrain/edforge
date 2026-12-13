import { runExport, keysOf, pickCurrentYear, LeakDetected, type Endpoint } from './export';
import { ReadClient, ReadOnlyViolation, nextCursorOf, tenantIdFromToken, type FetchLike } from './read-client';

function fakeApi(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const path = url.replace('https://api.test', '');
    const body = routes[path];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, json: async () => body };
  };
  return { calls, client: new ReadClient({ baseUrl: 'https://api.test', token: 't', tenantId: 'tid', fetch }) };
}

const KEY = 'k'.repeat(40);

describe('ReadClient', () => {
  it('refuses any method but GET', async () => {
    const { client, calls } = fakeApi({});
    await expect(client.request('/x', 'POST')).rejects.toBeInstanceOf(ReadOnlyViolation);
    await expect(client.request('/x', 'DELETE')).rejects.toBeInstanceOf(ReadOnlyViolation);
    expect(calls).toEqual([]);
  });

  it('follows cursors until hasMore is false', async () => {
    const { client, calls } = fakeApi({
      '/s': { items: [1, 2], nextCursor: 'c1', hasMore: true },
      '/s?cursor=c1': { items: [3], hasMore: false, nextCursor: 'c2' },
    });
    expect(await client.getAll('/s')).toEqual({ status: 200, items: [1, 2, 3], pages: 2 });
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(nextCursorOf({ lastEvaluatedKey: { a: 1 } })).toBe('{"a":1}');
  });

  it('reads the tenant claim from the token', () => {
    const payload = Buffer.from(JSON.stringify({ 'custom:tenantId': 'abc' })).toString('base64url');
    expect(tenantIdFromToken(`h.${payload}.s`)).toBe('abc');
  });
});

describe('runExport', () => {
  const plan: Endpoint[] = [
    { name: 'school', path: '/schools/{schoolId}', kind: 'structure' },
    { name: 'academicYears', path: '/schools/{schoolId}/academic-years', kind: 'structure' },
    { name: 'sections', path: '/sec?schoolId={schoolId}&academicYearId={yearId}', kind: 'structure' },
    { name: 'sectionRosters', path: '/sec/{itemId}/students', kind: 'person', each: 'sections' },
    { name: 'students', path: '/stu?schoolId={schoolId}', kind: 'person' },
  ];
  const routes = {
    '/schools/S1': { schoolId: 'S1', name: 'Real School', phone: '014000000', gradeLevels: ['1', '2'] },
    '/schools/S1/academic-years': { items: [{ yearId: 'Y0', isCurrent: false }, { yearId: 'Y1', isCurrent: true }] },
    '/sec?schoolId=S1&academicYearId=Y1': { items: [{ sectionId: 'SEC1', name: '1A', teacherName: 'Gita Sharma' }] },
    '/sec/SEC1/students': { items: [{ studentId: 'ST1', firstName: 'Ram', lastName: 'Karki', status: 'active' }] },
    '/stu?schoolId=S1': { items: [{ studentId: 'ST1', firstName: 'Ram', lastName: 'Karki', secret: 'x' }], hasMore: false },
  };

  it('probe reads one page per endpoint and returns key names and counts only', async () => {
    const { client } = fakeApi(routes);
    const b = await runExport({ client, schoolId: 'S1', mode: 'probe', mappingKey: KEY, mirrorSchoolName: 'Mirror', plan });
    expect(b.data).toEqual({});
    expect(b.probe.find((l) => l.name === 'students')).toEqual({ name: 'students', status: 200, count: 1, pages: 1, keys: ['firstName', 'lastName', 'secret', 'studentId'] });
    expect(JSON.stringify(b)).not.toMatch(/Ram|Karki|Gita/);
  });

  it('export pseudonymizes, renames the school and passes the leak check', async () => {
    const { client } = fakeApi(routes);
    const b = await runExport({ client, schoolId: 'S1', mode: 'export', mappingKey: KEY, mirrorSchoolName: 'Mirror', plan });
    expect((b.data.school as Record<string, unknown>).name).toBe('Mirror');
    expect(JSON.stringify(b.data)).not.toMatch(/Ram|Karki|Gita|Sharma|014000000/);
    expect((b.data.sections as unknown[]).length).toBe(1);
    expect(b.report.droppedKeys).toMatchObject({ secret: 1 });
  });

  it('refuses to emit a bundle when a real value survives', async () => {
    const { client } = fakeApi({ ...routes, '/schools/S1': { schoolId: 'S1', principalName: 'Gita Sharma', motto: 'Gita Sharma' } });
    await expect(runExport({ client, schoolId: 'S1', mode: 'export', mappingKey: KEY, mirrorSchoolName: 'Mirror', plan })).rejects.toBeInstanceOf(LeakDetected);
  });

  it('helpers', () => {
    expect(pickCurrentYear([{ id: 'a' }, { id: 'b', isCurrent: true }])).toBe('b');
    expect(keysOf(undefined, { 'Ram Karki': 1, total: 2 })).toEqual(['total', '(1 non-identifier keys)']);
  });
});
