import {
  applyPlan,
  assertTenant,
  BACKFILL_ACTOR,
  groupTransaction,
  loadTenant,
  parseArgs,
  summary,
} from './academics-edfi-contacts-backfill';
import { planContactsBackfill } from '../../server/application/microservices/academics/src/students/contacts/contact-backfill-plan';

const T = 't-1';
const NOW = '2026-12-08T00:00:00.000Z';
const guardian = (guardianId: string, over: Record<string, unknown> = {}) => ({
  guardianId, relationship: 'father', firstName: 'Ram', lastName: 'Sharma', phone: '9841000001',
  isPrimary: true, hasPortalAccess: false, canPickup: true, ...over,
});
const student = (studentId: string, guardians: unknown[], over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `STUDENT#${studentId}`, entityType: 'STUDENT', studentId, primarySchoolId: 'school-1', version: 1, guardians, ...over,
}) as never;
const family = (familyId: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `FAMILY#${familyId}`, entityType: 'FAMILY', familyId, schoolId: 'school-1',
  primaryContact: { name: 'Ram Sharma' }, isActive: true, version: 1, ...over,
}) as never;
const member = (familyId: string, studentId: string) => ({ familyId, studentId, entityType: 'FAMILY_MEMBER' }) as never;

const plan = (students: never[], families: never[] = [], members: never[] = []) =>
  planContactsBackfill({ students, families, members, existingContactIds: new Set(), newId: () => 'c-1' });

describe('academics Ed-Fi contacts backfill (#1625)', () => {
  it('reads students, families, members and live contacts of the tenant', async () => {
    const send = jest.fn(async (cmd: { input: { ExpressionAttributeValues: Record<string, string> } }) => {
      const p = cmd.input.ExpressionAttributeValues[':p'];
      if (p === 'CONTACT#') return { Items: [{ contactId: 'c-9', isActive: true }, { contactId: 'c-8', isActive: false }] };
      return { Items: [] };
    });
    const loaded = await loadTenant({ send } as never, { table: 'tbl', tenant: T });
    expect([...loaded.existingContactIds]).toEqual(['c-9']);
    expect(send.mock.calls.map((c) => c[0].input.ExpressionAttributeValues[':p']).sort()).toEqual(['CONTACT#', 'FAMILY#', 'FAMILY_MEMBER#', 'STUDENT#']);
    expect(send.mock.calls.every((c) => c[0].input.ExpressionAttributeValues[':tenant'] === T)).toBe(true);
  });

  it('a group transaction carries one audit row per school, with field names only', () => {
    const s1 = student('s1', [guardian('g1')]);
    const p = plan([s1], [family('f1')], [member('f1', 's1')]);
    const items = groupTransaction('tbl', T, p.groups[0], new Map([['s1', s1]]), new Map([['f1', family('f1')]]), new Date(NOW));
    const audit = items[items.length - 1].Put!.Item as Record<string, unknown>;
    expect(audit).toMatchObject({
      entityType: 'ACADEMIC_AUDIT', schoolId: 'school-1', action: 'CONTACT_BACKFILLED', changedBy: BACKFILL_ACTOR,
      target: { type: 'contact', id: 'c-1' }, after: { fields: ['contact', 'contactId', 'payerContactId'] },
      gsi1pk: `TENANT#${T}#SCHOOL#school-1`,
    });
    expect(JSON.stringify(audit)).not.toContain('9841000001');
    expect(JSON.stringify(audit)).not.toContain('Sharma');
  });

  it('apply re-reads the rows, writes each group once, and skips a group that changed meanwhile', async () => {
    const s1 = student('s1', [guardian('g1')]);
    const s2 = student('s2', [guardian('g2', { firstName: 'Hari', phone: '9800000002' })]);
    const p = planContactsBackfill({ students: [s1, s2], families: [], members: [], existingContactIds: new Set(), newId: (() => { let i = 0; return () => `c-${++i}`; })() });
    const send = jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      if (cmd.constructor.name === 'BatchGetCommand') {
        const keys = cmd.input.RequestItems.tbl.Keys as Array<{ entityKey: string }>;
        return { Responses: { tbl: keys.map((k) => (k.entityKey === 'STUDENT#s1' ? s1 : s2)) } };
      }
      if (cmd.input.TransactItems.some((i: any) => i.Update?.Key?.entityKey === 'STUDENT#s2')) {
        throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
      }
      return {};
    });
    await expect(applyPlan({ send } as never, 'tbl', T, p, new Date(NOW))).resolves.toEqual({ written: 1, skippedChanged: 1, skippedTooLarge: 0 });
    const boom = jest.fn().mockRejectedValue(new Error('AccessDenied'));
    await expect(applyPlan({ send: boom } as never, 'tbl', T, p)).rejects.toThrow('AccessDenied');
  });

  it('a row stamped since the plan is not written again', async () => {
    const p = plan([student('s1', [guardian('g1')])]);
    const send = jest.fn(async () => ({ Responses: { tbl: [student('s1', [guardian('g1', { contactId: 'c-1' })])] } }));
    await expect(applyPlan({ send } as never, 'tbl', T, p)).resolves.toEqual({ written: 0, skippedChanged: 1, skippedTooLarge: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the summary is counts only', () => {
    const line = summary(plan([student('s1', [guardian('g1', { email: 'ram@x.com' })])]), { written: 0, skippedChanged: 0, skippedTooLarge: 0 });
    expect(line).toContain('contacts-to-create=1');
    expect(line).not.toMatch(/ram|9841/i);
  });

  describe('guards', () => {
    it('dry run by default; --apply needs --confirm and excludes --dry-run', () => {
      expect(parseArgs(['--tenant', T, '--region', 'r'])).toMatchObject({ apply: false, production: false, table: 'edforge-academics-basic' });
      expect(parseArgs(['--tenant', T, '--region', 'r', '--school', 'sc'])).toMatchObject({ school: 'sc' });
      expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply'])).toThrow('--confirm');
      expect(() => parseArgs(['--tenant', T, '--region', 'r', '--apply', '--dry-run', '--confirm', 'A'])).toThrow('exclusive');
      expect(() => parseArgs(['--region', 'r'])).toThrow('--tenant');
    });

    it('no METADATA or no tenantTag is refused, even for a dry run', () => {
      expect(() => assertTenant(undefined, { apply: false, production: false })).toThrow('METADATA');
      expect(() => assertTenant({ name: 'A' }, { apply: false, production: false })).toThrow('tenantTag');
    });

    it('apply needs the exact tenant name, and a production tenant also needs --production', () => {
      const prod = { name: 'Live School', tenantTag: 'production' };
      expect(() => assertTenant(prod, { apply: true, confirm: 'live school', production: false })).toThrow('--confirm');
      expect(() => assertTenant(prod, { apply: true, confirm: 'Live School', production: false })).toThrow('--production');
      expect(() => assertTenant(prod, { apply: true, confirm: 'Live School', production: true })).not.toThrow();
    });
  });
});
