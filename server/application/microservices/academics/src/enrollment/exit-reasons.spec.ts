/**
 * ACAD-5.B11 (#1262.1, ADR-11) — exit types checked against the
 * ExitWithdrawTypeDescriptor catalog under `acadExitReasonCatalog`, and the
 * optional no-show body.
 */
import { markNoShowSchema } from '@aibrains/shared-types';
import { checkedExitType, exitTypeEntry } from './exit-reasons';

const MIGRATED = 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#Migrated';
const TRANSFERRED = 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#TransferredToOtherSchool';
const TENANT = 'tenant-a';

describe('exitTypeEntry', () => {
  it.each([[MIGRATED, 'Migrated'], ['Migrated', 'Migrated'], ['left country', 'Migrated'], ['Transferred', 'TransferredToOtherSchool'], ['  dropout ', 'DroppedOut']])(
    '%s → %s (the URI the UI sends, a code, or an alias)', (input, code) => expect(exitTypeEntry(input)?.code).toBe(code),
  );

  it('an unknown value, the legacy no-show marker and nothing resolve to none', () => {
    expect(exitTypeEntry('Something odd')).toBeNull();
    expect(exitTypeEntry('No show')).toBeNull();
    expect(exitTypeEntry(undefined)).toBeNull();
  });
});

describe('checkedExitType', () => {
  const env = process.env.CORE_FLAGS_JSON;
  const setMode = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExitReasonCatalog: mode } }); };
  let out: jest.SpyInstance;
  beforeEach(() => { out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true); });
  afterEach(() => out.mockRestore());
  afterAll(() => { if (env === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = env; });
  const metric = () => out.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('AcadExitReasonUnknown'));

  it('off: stores what was given, or the default, as today, with no check', async () => {
    setMode('off');
    expect(await checkedExitType('r', 'Something odd', 'Transferred', TENANT)).toBe('Something odd');
    expect(await checkedExitType('r', undefined, 'Transferred', TENANT)).toBe('Transferred');
    expect(metric()).toHaveLength(0);
  });

  it('warn: stores what was given and counts a value outside the catalog', async () => {
    setMode('warn');
    expect(await checkedExitType('enrollment.withdraw', 'Something odd', 'x', TENANT)).toBe('Something odd');
    expect(await checkedExitType('enrollment.withdraw', 'Migrated', 'x', TENANT)).toBe('Migrated');
    expect(metric()).toHaveLength(1);
  });

  it('enforce: refuses a value outside the catalog and stores the canonical URI', async () => {
    setMode('enforce');
    await expect(checkedExitType('enrollment.withdraw', 'Something odd', 'x', TENANT)).rejects.toMatchObject({ response: { code: 'EXIT_REASON_UNKNOWN', meta: { field: 'exitWithdrawTypeDescriptor' } } });
    expect(await checkedExitType('enrollment.withdraw', 'Migrated', 'x', TENANT)).toBe(MIGRATED);
    expect(await checkedExitType('enrollment.transfer', undefined, 'Transferred', TENANT)).toBe(TRANSFERRED);
  });

  it('enforce: the no-show default marker, not in the catalog, is kept rather than refused', async () => {
    setMode('enforce');
    expect(await checkedExitType('enrollment.noShow', undefined, 'No show', TENANT)).toBe('No show');
  });
});

describe('markNoShowSchema', () => {
  it('an empty body (the UI today) and a reason with a note both pass', () => {
    expect(markNoShowSchema.safeParse({}).success).toBe(true);
    expect(markNoShowSchema.safeParse({ exitWithdrawTypeDescriptor: MIGRATED, notes: 'Family moved abroad' }).success).toBe(true);
    expect(markNoShowSchema.safeParse({ notes: 'x'.repeat(501) }).success).toBe(false);
  });
});
