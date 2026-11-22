import { readdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { ACADEMIC_FLAGS, academicFlag, academicFlagOn, type AcademicFlag } from './academic-flags';
import { flaggedRefusal } from './flag-enforcement';
import { flag } from './runtime-flags';

const KEYS = Object.keys(ACADEMIC_FLAGS) as AcademicFlag[];
const MICROSERVICES = resolve(__dirname, '../../../microservices');

function setFlag(key: AcademicFlag, mode: string | undefined): void {
  process.env.CORE_FLAGS_JSON = JSON.stringify(mode === undefined ? {} : { [ACADEMIC_FLAGS[key]]: { [key]: mode } });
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
      await expect(academicFlag(key)).resolves.toBe('enforce');
      await expect(academicFlagOn(key)).resolves.toBe(true);
      expect(flaggedRefusal(await academicFlag(key), 'M', {}, () => undefined)).toBe(true);
    });

    it('warn counts without refusing or switching the feature on', async () => {
      setFlag(key, 'warn');
      await expect(academicFlag(key)).resolves.toBe('warn');
      await expect(academicFlagOn(key)).resolves.toBe(false);
      expect(flaggedRefusal(await academicFlag(key), 'M', {}, () => undefined)).toBe(false);
    });

    it.each(['off', undefined, 'true', 'ON'])('%s leaves today\'s behaviour', async (mode) => {
      setFlag(key, mode);
      await expect(academicFlag(key)).resolves.toBe('off');
      await expect(academicFlagOn(key)).resolves.toBe(false);
      const lines: string[] = [];
      expect(flaggedRefusal(await academicFlag(key), 'M', {}, (l) => lines.push(l))).toBe(false);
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
      }
      expect([...read].filter((k) => !(k in ACADEMIC_FLAGS))).toEqual([]);
      expect(KEYS.filter((k) => !read.has(k))).toEqual([]);
    });
  });
});
