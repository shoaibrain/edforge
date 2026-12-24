import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { ACADEMIC_FLAGS, TEST_SINK_FLAGS, type AcademicFlag } from '@app/common-utils';
import { FeatureSwitchesService } from './flags.service';
import { FeatureSwitchesController } from './flags.controller';

const TENANT_A = '11111111-aaaa-4aaa-8aaa-111111111111';
const TENANT_B = '22222222-bbbb-4bbb-8bbb-222222222222';
const ACADEMICS_KEYS = (Object.keys(ACADEMIC_FLAGS) as AcademicFlag[]).filter((k) => ACADEMIC_FLAGS[k] === 'academics' && !TEST_SINK_FLAGS.has(k));

function setFlags(byService: Record<string, Record<string, unknown>>): void {
  process.env.CORE_FLAGS_JSON = JSON.stringify(byService);
}

describe('FeatureSwitchesService (#2200 decision 5)', () => {
  const service = new FeatureSwitchesService();
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; delete process.env.ACAD_SHARED_CONTACTS_ENABLED; });

  it('answers every academics-owned acad* switch and nothing else', async () => {
    setFlags({});
    const { switches } = await service.switchesFor(TENANT_A);
    expect(Object.keys(switches).sort()).toEqual([...ACADEMICS_KEYS].sort());
    expect(Object.keys(switches).every((k) => k.startsWith('acad'))).toBe(true);
    expect(switches.acadYearRollover).toBeUndefined();
    expect(switches.acadSchoolPaper).toBeUndefined();
  });

  it('never lists the operator-only test sink switch, even when it is on for the tenant (#2398)', async () => {
    setFlags({ academics: { acadTestSinkPush: 'on', [`acadTestSinkPush@tenant:${TENANT_A}`]: 'on' } });
    const { switches } = await service.switchesFor(TENANT_A);
    expect(switches).not.toHaveProperty('acadTestSinkPush');
  });

  it('unset reads off for every switch except shared contacts, which is on unless switched off', async () => {
    setFlags({});
    const { switches } = await service.switchesFor(TENANT_A);
    for (const k of ACADEMICS_KEYS) expect(switches[k]).toBe(k === 'acadSharedContacts');
  });

  it('only on/enforce read true; warn and unknown values read false', async () => {
    setFlags({ academics: { acadLibrary: 'on', acadInquiries: 'enforce', acadTransport: 'warn', acadDevices: 'yes', acadSharedContacts: 'off' } });
    const { switches } = await service.switchesFor(TENANT_A);
    expect(switches.acadLibrary).toBe(true);
    expect(switches.acadInquiries).toBe(true);
    expect(switches.acadTransport).toBe(false);
    expect(switches.acadDevices).toBe(false);
    expect(switches.acadSharedContacts).toBe(false);
  });

  it("uses the caller's tenant override and never another tenant's", async () => {
    setFlags({ academics: { [`acadLibrary@tenant:${TENANT_B}`]: 'on', [`acadDining@tenant:${TENANT_A}`]: 'on', acadDevices: 'on', [`acadDevices@tenant:${TENANT_A}`]: 'off' } });
    const a = await service.switchesFor(TENANT_A);
    expect(a.switches.acadLibrary).toBe(false);
    expect(a.switches.acadDining).toBe(true);
    expect(a.switches.acadDevices).toBe(false);
    const b = await service.switchesFor(TENANT_B);
    expect(b.switches.acadLibrary).toBe(true);
    expect(b.switches.acadDining).toBe(false);
    expect(b.switches.acadDevices).toBe(true);
  });

  it('returns only booleans keyed by flag name: no raw values and no tenant-qualified keys', async () => {
    setFlags({ academics: { acadLibrary: 'on', [`acadLibrary@tenant:${TENANT_B}`]: 'off', someSecretish: 'x' } });
    const body = await service.switchesFor(TENANT_A);
    expect(Object.values(body.switches).every((v) => typeof v === 'boolean')).toBe(true);
    expect(JSON.stringify(body)).not.toContain('@tenant:');
    expect(JSON.stringify(body)).not.toContain(TENANT_B);
    expect(JSON.stringify(body)).not.toContain('someSecretish');
  });
});

describe('FeatureSwitchesController', () => {
  it('is behind JwtAuthGuard and reads the tenant from the verified token only', async () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, FeatureSwitchesController)).toEqual([JwtAuthGuard]);
    const switchesFor = jest.fn().mockResolvedValue({ switches: {} });
    const controller = new FeatureSwitchesController({ switchesFor } as unknown as FeatureSwitchesService);
    await controller.mine({ tenantId: TENANT_A } as never);
    expect(switchesFor).toHaveBeenCalledWith(TENANT_A);
  });
});
