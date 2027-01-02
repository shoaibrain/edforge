import { readdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { Logger } from '@nestjs/common';
import { ACADEMIC_FLAGS, NEVER_ALL_ON, TEST_TENANTS_ALL_ON_KEY, academicFlag, academicFlagOn, setAllOnTagReader, tenantFlagKey, type AcademicFlag } from './academic-flags';
import { flaggedRefusal } from './flag-enforcement';
import { flag } from './runtime-flags';

const KEYS = Object.keys(ACADEMIC_FLAGS) as AcademicFlag[];
const MICROSERVICES = resolve(__dirname, '../../../microservices');
const TENANT_A = '11111111-aaaa-4aaa-8aaa-111111111111';
const TENANT_B = '22222222-bbbb-4bbb-8bbb-222222222222';

function setFlag(key: AcademicFlag, mode: string | undefined): void {
  process.env.CORE_FLAGS_JSON = JSON.stringify(mode === undefined ? {} : { [ACADEMIC_FLAGS[key]]: { [key]: mode } });
}

function setFlags(byService: Record<string, Record<string, unknown>>): void {
  process.env.CORE_FLAGS_JSON = JSON.stringify(byService);
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return /\.ts$/.test(name) && !/\.spec\.ts$/.test(name) ? [path] : [];
  });
}

describe('academic flags: on and enforce both mean the full behaviour', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  describe.each(KEYS)('%s', (key) => {
    it.each(['on', 'enforce'])('%s activates it', async (mode) => {
      setFlag(key, mode);
      await expect(academicFlag(key, TENANT_A)).resolves.toBe('enforce');
      await expect(academicFlagOn(key, TENANT_A)).resolves.toBe(true);
      await expect(academicFlag(key, '')).resolves.toBe('enforce');
      expect(flaggedRefusal(await academicFlag(key, TENANT_A), 'M', {}, () => undefined)).toBe(true);
    });

    it('warn counts without refusing or switching the feature on', async () => {
      setFlag(key, 'warn');
      await expect(academicFlag(key, TENANT_A)).resolves.toBe('warn');
      await expect(academicFlagOn(key, TENANT_A)).resolves.toBe(false);
      expect(flaggedRefusal(await academicFlag(key, TENANT_A), 'M', {}, () => undefined)).toBe(false);
    });

    it.each(['off', undefined, 'true', 'ON'])('%s leaves today\'s behaviour', async (mode) => {
      setFlag(key, mode);
      await expect(academicFlag(key, TENANT_A)).resolves.toBe('off');
      await expect(academicFlagOn(key, TENANT_A)).resolves.toBe(false);
      const lines: string[] = [];
      expect(flaggedRefusal(await academicFlag(key, TENANT_A), 'M', {}, (l) => lines.push(l))).toBe(false);
      expect(lines).toEqual([]);
    });
  });

  it('leaves Platform Core flag reads and refusals as they were', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { guardianAccessLifecycle: 'on', acadStandards: 'on' }, identity: { inviteOnlyAccounts: 'on' } });
    await expect(flag('academics', 'guardianAccessLifecycle')).resolves.toBe('on');
    await expect(flag('identity', 'inviteOnlyAccounts')).resolves.toBe('on');
    await expect(flag('academics', 'acadStandards')).resolves.toBe('on');
    expect(flaggedRefusal('on', 'M', {}, () => undefined)).toBe(false);
    expect(flaggedRefusal('warn', 'M', {}, () => undefined)).toBe(false);
    expect(flaggedRefusal('enforce', 'M', {}, () => undefined)).toBe(true);
  });

  describe('every acad* flag in the services goes through the normaliser', () => {
    const files = sources(MICROSERVICES).map((path) => ({ path, text: readFileSync(path, 'utf8') }));

    it('no service reads an acad* flag with the raw flag()', () => {
      const raw = files.flatMap(({ path, text }) =>
        text.split('\n').filter((line) => /(?<![\w.])flag\(\s*'[a-z]+'\s*,\s*(?:'acad[A-Z]|key\b)/.test(line)).map((line) => `${path}: ${line.trim()}`),
      );
      expect(raw).toEqual([]);
    });

    it('every acad* key read in the services is in ACADEMIC_FLAGS, and every listed key is read', () => {
      const read = new Set<string>();
      for (const { text } of files) {
        for (const m of text.matchAll(/academicFlag(?:On)?\(\s*'(acad[A-Za-z]+)'/g)) read.add(m[1]);
        for (const m of text.matchAll(/requireMessaging\(\s*'(acad[A-Za-z]+)'/g)) read.add(m[1]);
        for (const m of text.matchAll(/testSinkActive\(\s*'(acad[A-Za-z]+)'/g)) read.add(m[1]);
        if (/\bsharedContactsEnabled\(/.test(text)) read.add('acadSharedContacts');
        if (/\bguardianDocumentsEnabled\(/.test(text)) read.add('acadGuardianDocuments');
        if (/\bSchoolSearchSwitchGuard\(/.test(text)) read.add('acadSchoolSearch');
      }
      expect([...read].filter((k) => !(k in ACADEMIC_FLAGS))).toEqual([]);
      expect(KEYS.filter((k) => !read.has(k))).toEqual([]);
    });
  });
});

describe('academic flags: the per-tenant override', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  describe.each(KEYS)('%s', (key) => {
    const service = ACADEMIC_FLAGS[key];

    it('a tenant key on switches it on for that tenant only', async () => {
      setFlags({ [service]: { [key]: 'off', [tenantFlagKey(key, TENANT_A)]: 'on' } });
      await expect(academicFlag(key, TENANT_A)).resolves.toBe('enforce');
      await expect(academicFlagOn(key, TENANT_A)).resolves.toBe(true);
      await expect(academicFlag(key, TENANT_B)).resolves.toBe('off');
      await expect(academicFlag(key, '')).resolves.toBe('off');
    });

    it('a tenant key off under a global on turns it off for that tenant only', async () => {
      setFlags({ [service]: { [key]: 'on', [tenantFlagKey(key, TENANT_A)]: 'off' } });
      await expect(academicFlag(key, TENANT_A)).resolves.toBe('off');
      await expect(academicFlag(key, TENANT_B)).resolves.toBe('enforce');
    });

    it('a tenant key warn over a global off counts for that tenant only', async () => {
      setFlags({ [service]: { [tenantFlagKey(key, TENANT_A)]: 'warn' } });
      await expect(academicFlag(key, TENANT_A)).resolves.toBe('warn');
      await expect(academicFlag(key, TENANT_B)).resolves.toBe('off');
    });
  });

  it('an empty or non-string tenant value falls back to the global value', async () => {
    setFlags({ academics: { acadRollNumbers: 'on', [tenantFlagKey('acadRollNumbers', TENANT_A)]: '' } });
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('enforce');
    for (const value of [true, 1, null, { mode: 'off' }, ['off']]) {
      setFlags({ academics: { acadRollNumbers: 'on', [tenantFlagKey('acadRollNumbers', TENANT_A)]: value } });
      await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('enforce');
    }
  });

  it('an empty tenant id reads the global value only', async () => {
    setFlags({ academics: { acadStrictDtos: 'warn', 'acadStrictDtos@tenant:': 'on', [tenantFlagKey('acadStrictDtos', TENANT_A)]: 'on' } });
    await expect(academicFlag('acadStrictDtos', '')).resolves.toBe('warn');
    await expect(academicFlag('acadStrictDtos', undefined as unknown as string)).resolves.toBe('warn');
  });

  it('matches the tenant id exactly: no prefix, suffix, case or space match', async () => {
    const near = [TENANT_A.slice(0, -1), `${TENANT_A}0`, TENANT_A.toUpperCase(), ` ${TENANT_A}`, `${TENANT_A} `];
    setFlags({ academics: Object.fromEntries(near.map((id) => [tenantFlagKey('acadRollNumbers', id), 'on'])) });
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
    setFlags({ academics: { [tenantFlagKey('acadRollNumbers', TENANT_A)]: 'on' } });
    for (const id of near) await expect(academicFlag('acadRollNumbers', id)).resolves.toBe('off');
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('enforce');
  });

  it('a tenant key is read from the flag\'s own service parameter only', async () => {
    setFlags({ academics: { [tenantFlagKey('acadGradeBandOverlap', TENANT_A)]: 'on' }, identity: { [tenantFlagKey('acadStrictDtos', TENANT_A)]: 'on' } });
    await expect(academicFlag('acadGradeBandOverlap', TENANT_A)).resolves.toBe('off');
    await expect(academicFlag('acadStrictDtos', TENANT_A)).resolves.toBe('off');
    setFlags({ identity: { [tenantFlagKey('acadGradeBandOverlap', TENANT_A)]: 'on' } });
    await expect(academicFlag('acadGradeBandOverlap', TENANT_A)).resolves.toBe('enforce');
    await expect(academicFlag('acadGradeBandOverlap', TENANT_B)).resolves.toBe('off');
  });

  it('an unknown tenant value reads off and logs once, under its tenant-qualified key', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    setFlags({ academics: { acadSharedContacts: 'on', [tenantFlagKey('acadSharedContacts', TENANT_A)]: 'yes-please', [tenantFlagKey('acadSharedContacts', TENANT_B)]: 'yes-please' } });
    await expect(academicFlag('acadSharedContacts', TENANT_A)).resolves.toBe('off');
    await expect(academicFlag('acadSharedContacts', TENANT_A)).resolves.toBe('off');
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining(`acadSharedContacts@tenant:${TENANT_A} has the unknown value "yes-please"`)]);
    await expect(academicFlag('acadSharedContacts', TENANT_B)).resolves.toBe('off');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toContain(`acadSharedContacts@tenant:${TENANT_B}`);
  });

  it('leaves Platform Core flags as they were: a tenant key on a Core flag has no effect', async () => {
    setFlags({
      academics: { versionCheck: 'warn', [`versionCheck@tenant:${TENANT_A}`]: 'on', [`guardianAccessLifecycle@tenant:${TENANT_A}`]: 'on' },
      identity: { [`inviteOnlyAccounts@tenant:${TENANT_A}`]: 'on' },
    });
    await expect(flag('academics', 'versionCheck')).resolves.toBe('warn');
    await expect(flag('academics', 'guardianAccessLifecycle')).resolves.toBe('off');
    await expect(flag('identity', 'inviteOnlyAccounts')).resolves.toBe('off');
  });
});

/**
 * Every read of an acad* flag, and every helper that forwards a tenant to
 * one, is given the verified tenant: the request context or token user, or
 * the job item. `req.tenantId` and the AsyncLocalStorage tenant come from the
 * unverified x-tenant-id header, so a caller could borrow another tenant's
 * override. There is no allowlist.
 */
describe('academic flags: the test-tenant all-on list (#2394)', () => {
  const tags: Record<string, string> = { [TENANT_A]: 'internal-dev', [TENANT_B]: 'production' };
  beforeEach(() => setAllOnTagReader(async (id) => tags[id]));
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; setAllOnTagReader(undefined); });
  const LISTABLE = KEYS.filter((k) => !NEVER_ALL_ON.has(k));
  const both = (byTenantKey: Record<string, string>, list: string) =>
    Object.fromEntries(['academics', 'identity'].map((svc) => [svc, { ...byTenantKey, [TEST_TENANTS_ALL_ON_KEY]: list }]));

  it.each(LISTABLE)('%s reads enforce for a listed test tenant, and only for it', async (key) => {
    setFlags(both({}, `${TENANT_B}, ${TENANT_A}`));
    await expect(academicFlag(key, TENANT_A)).resolves.toBe('enforce');
    setFlags(both({}, TENANT_B));
    await expect(academicFlag(key, TENANT_A)).resolves.toBe('off');
    await expect(academicFlag(key, '')).resolves.toBe('off');
  });

  it('a tenant key still wins over the list', async () => {
    setFlags(both({ [tenantFlagKey('acadRollNumbers', TENANT_A)]: 'off' }, TENANT_A));
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
  });

  it('matches whole ids only, never a prefix or a near id', async () => {
    setFlags(both({}, `${TENANT_A.slice(0, 20)},${TENANT_A}x, ${TENANT_A.toUpperCase()}`));
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
  });

  it('ignores a list that is not a string', async () => {
    setFlags({ academics: { [TEST_TENANTS_ALL_ON_KEY]: [TENANT_A] } });
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
  });

  it("is read from the flag's own service parameter", async () => {
    setFlags({ identity: { [TEST_TENANTS_ALL_ON_KEY]: TENANT_A } });
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
    await expect(academicFlag('acadSchoolPaper', TENANT_A)).resolves.toBe('enforce');
  });

  it('the never-on set holds every switch that sends outside the app, cannot be undone, or waits for a ruling', () => {
    expect([...NEVER_ALL_ON].sort()).toEqual(['acadAbsenceTexts', 'acadHealthRoom', 'acadIncidents', 'acadInquiryPublicLink', 'acadInquiryReminders', 'acadResidenceRoomRules', 'acadRollCallAlerts', 'acadRolloverSections', 'acadSmsWallet', 'acadStaffMessages', 'acadStudentMerge', 'acadSystemMessages', 'acadTransportHandovers', 'acadTransportPlanChanges', 'acadTransportPush', 'acadTransportTripEvents', 'acadWhatsappQueue', 'acadYearRollover']);
  });

  it.each([...NEVER_ALL_ON])('never turns on %s from the list; a tenant key still can', async (key) => {
    expect(KEYS).toContain(key);
    setFlags(both({}, TENANT_A));
    await expect(academicFlag(key as AcademicFlag, TENANT_A)).resolves.toBe('off');
    setFlags(both({ [tenantFlagKey(key as AcademicFlag, TENANT_A)]: 'on' }, TENANT_A));
    await expect(academicFlag(key as AcademicFlag, TENANT_A)).resolves.toBe('enforce');
  });

  it('ignores a listed tenant whose tag is not internal-*: a production or untagged id listed by mistake reads off', async () => {
    setFlags(both({}, `${TENANT_A},${TENANT_B}`));
    await expect(academicFlag('acadRollNumbers', TENANT_B)).resolves.toBe('off');
    setAllOnTagReader(async () => undefined);
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
  });

  it('reads off when the service has no tag reader, or the tag read fails', async () => {
    setFlags(both({}, TENANT_A));
    setAllOnTagReader(undefined);
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
    setAllOnTagReader(async () => { throw new Error('denied'); });
    await expect(academicFlag('acadRollNumbers', TENANT_A)).resolves.toBe('off');
  });
});

describe('academic flags: every read passes the verified tenant', () => {
  const TENANT_ARG: Record<string, number> = {
    academicFlag: 1,
    academicFlagOn: 1,
    assertSchoolPaperOn: 0,
    docVerifyOn: 0,
    sectionLockEnforced: 0,
    lockMode: 0,
    assertCourseOpen: 2,
    auditCoverageOn: 0,
    checkedExitType: 3,
    transferCertificateWrite: 1,
    scheduleChange: 3,
    messagingOn: 1,
    requireMessaging: 1,
    assertStandardsOn: 0,
    checkCopiedCourseStandards: 2,
    rederiveLettersQueued: 0,
    rederiveItem: 0,
    courseRulesOn: 0,
    assertArchiveEnabled: 1,
    importReturningMatch: 0,
    applyRegisterPolicy: 2,
    checkBandOverlap: 4,
    check: 1,
    switchesFor: 0,
    identitySwitches: 0,
    absenceAutoNoticeOn: 0,
    teacherNoticesOn: 0,
    resolvedSwitches: 0,
    scoreSheetsOn: 0,
  };
  const VERIFIED = /^(?:context|ctx|item|user|tenant)\.tenantId$|^req\?\.user\?\.tenantId$|^tenantId$/;
  const files = sources(MICROSERVICES).map((path) => ({ path, text: readFileSync(path, 'utf8') }));

  function args(text: string, open: number): string[] {
    const out: string[] = [];
    let depth = 0;
    let quote: string | undefined;
    let start = open + 1;
    for (let i = open; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === '\\') i++;
        else if (c === quote) quote = undefined;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') quote = c;
      else if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) {
        depth--;
        if (depth === 0) {
          out.push(text.slice(start, i).trim());
          return out.filter((a, n) => a !== '' || n < out.length - 1);
        }
      } else if (c === ',' && depth === 1) {
        out.push(text.slice(start, i).trim());
        start = i + 1;
      }
    }
    throw new Error('unbalanced call');
  }

  const NOT_A_FUNCTION = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'await', 'function', 'constructor']);
  /** The name of the function or method whose body holds `at`. */
  function enclosing(text: string, at: number): string | undefined {
    const lines = text.slice(0, at).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/^\s*(?:export\s+)?(?:(?:private|public|protected|static|readonly)\s+)*(?:async\s+)?(?:function\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/)
        ?? lines[i].match(/^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]*)?=>/);
      if (m && !NOT_A_FUNCTION.has(m[1])) return m[1];
    }
    return undefined;
  }

  function calls(name: string) {
    const found: Array<{ at: string; args: string[]; within?: string }> = [];
    for (const { path, text } of files) {
      if (name === 'check' && !path.endsWith('strict-body.ts')) continue;
      for (const m of text.matchAll(new RegExp(`(?<![\\w$])${name}\\(`, 'g'))) {
        const before = text.slice(Math.max(0, m.index! - 16), m.index);
        if (/(?:function|async)\s+$/.test(before)) continue;
        const line = text.slice(0, m.index).split('\n').length;
        found.push({ at: `${path.slice(MICROSERVICES.length + 1)}:${line}`, args: args(text, m.index! + m[0].length - 1), within: enclosing(text, m.index!) });
      }
    }
    return found;
  }

  it('every academicFlag and academicFlagOn call is found', () => {
    expect(calls('academicFlag').length + calls('academicFlagOn').length).toBeGreaterThanOrEqual(34);
  });

  it.each(Object.entries(TENANT_ARG))('%s is given the verified tenant, never a header, an empty id or undefined', (name, index) => {
    const found = calls(name);
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((c) => !VERIFIED.test(c.args[index] ?? '')).map((c) => `${c.at}: ${c.args.join(', ')}`)).toEqual([]);
  });

  it('a bare tenantId is only forwarded from a helper whose own callers are checked above', () => {
    const forwarded = Object.entries(TENANT_ARG).flatMap(([name, index]) => calls(name)
      .filter((c) => c.args[index] === 'tenantId')
      .filter((c) => !c.within || !(c.within in TENANT_ARG))
      .map((c) => `${c.at}: ${name}(…) inside ${c.within ?? 'an unknown function'}`));
    expect(forwarded).toEqual([]);
  });

  it('no service reads a tenant id from the request header or the log context next to a flag read', () => {
    const bad = files.flatMap(({ path, text }) => text.split('\n')
      .filter((line) => /academicFlag|sectionLockEnforced|requireMessaging|assertStandardsOn|auditCoverageOn/.test(line))
      .filter((line) => /req(?:uest)?\.tenantId|x-tenant-id|headers\[|getLogContext|asyncLocalStorage/i.test(line))
      .map((line) => `${path}: ${line.trim()}`));
    expect(bad).toEqual([]);
  });
});
