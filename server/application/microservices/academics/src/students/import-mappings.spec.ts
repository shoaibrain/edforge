/**
 * ACAD-6.B08 (#1263.3) — saved column mappings: the body, the source slug,
 * the save and the role table. Storage is proven over DynamoDB Local
 * (import-mappings.integration.spec.ts).
 */
import { saveImportMappingSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { unknownFields } from '../common/dto/strict-body';
import { ImportMappingsController } from './import-mappings.controller';
import { ImportMappingsService } from './import-mappings';

const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User' } as any;

describe('saveImportMappingSchema', () => {
  it('maps import fields to header names; an unknown field is reported', () => {
    expect(saveImportMappingSchema.safeParse({ label: 'Old SIS', columns: { fullName: 'Student Name', dateOfBirth: 'DOB (AD)' } }).success).toBe(true);
    expect(unknownFields(saveImportMappingSchema, { columns: { fullName: 'Name', house: 'House' } })).toEqual(['columns.house']);
  });
});

describe('ImportMappingsService.save', () => {
  function build(existing?: unknown) {
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(existing), putItem: jest.fn().mockResolvedValue(undefined) };
    return { svc: new ImportMappingsService(ddb), ddb };
  }
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

  it('a bad source slug or no column is refused', async () => {
    expect(await code(build().svc.save(SCHOOL, 'Old SIS', { columns: { fullName: 'Name' } }, ctx))).toBe('IMPORT_MAPPING_SOURCE_INVALID');
    expect(await code(build().svc.save(SCHOOL, 'old-sis', { columns: {} }, ctx))).toBe('IMPORT_MAPPING_EMPTY');
  });

  it('a save replaces the source\'s mapping and keeps when it was first made', async () => {
    const { svc, ddb } = build({ createdAt: '2026-01-01', createdBy: 'office-0', version: 3 });
    const res = await svc.save(SCHOOL, 'old-sis', { columns: { fullName: 'Student Name' } }, ctx);
    expect(res).toMatchObject({ source: 'old-sis', columns: { fullName: 'Student Name' }, updatedBy: 'office-1' });
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ entityKey: `IMPORT_MAPPING#${SCHOOL}#old-sis`, createdBy: 'office-0', version: 4 });
  });
});

describe('import-mappings role table', () => {
  it('both routes need students:create, the import permission', async () => {
    const allowed = (out: Record<string, unknown>) => PERSONAS.filter((p) => out[p] === 'allow').sort();
    const h = () => createAccessHarness({ service: 'academics' });
    const get = await roleTable(h(), { controller: ImportMappingsController, handler: ImportMappingsController.prototype.list, params: { schoolId: SCHOOL } }, async () => undefined);
    const put = await roleTable(h(), { controller: ImportMappingsController, handler: ImportMappingsController.prototype.save, params: { schoolId: SCHOOL, source: 'old-sis' }, body: { columns: { fullName: 'Name' } } }, async () => undefined);
    expect(allowed(get)).toEqual(allowed(put));
    expect(allowed(put)).toEqual(['Principal', 'TenantAdmin']);
  });
});
