/**
 * ACAD-8.B03 (#1255.3) — framework import: the CSV reader, the body, the
 * plan (created / updated / unchanged, parents by code, duplicates, cycles),
 * the dry run while off, and the role table. A re-import over DynamoDB Local
 * is in standards-import.integration.spec.ts.
 */
import { learningStandardImportSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { csvRows } from './csv-rows';
import { StandardsImportController } from './standards-import.controller';
import { StandardsImportService } from './standards-import.service';
import { learningStandardId } from './learning-standards.service';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const CS = 'aaaaaaaa-0000-4000-8000-00000000000c';
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

function build(existing: any[] = []) {
  const ddb: any = { getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'table' };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const contentStandards: any = { load: jest.fn().mockResolvedValue({ contentStandardId: CS, entityKey: 'cs-key', version: 3, lastImport: { importVersion: 2 } }) };
  const learningStandards: any = { all: jest.fn().mockResolvedValue(existing) };
  return { svc: new StandardsImportService(ddb, audit, contentStandards, learningStandards), audit };
}

describe('csvRows', () => {
  it('reads quoted commas, doubled quotes and line breaks; skips blank lines; an open quote is null', () => {
    expect(csvRows('﻿code,text\r\nSCI.1,"Plants, animals"\n\nSCI.2,"Says ""hello""\nand more"\n')).toEqual([
      ['code', 'text'], ['SCI.1', 'Plants, animals'], ['SCI.2', 'Says "hello"\nand more'],
    ]);
    expect(csvRows('code,text\nX,"open')).toBeNull();
  });
});

describe('learningStandardImportSchema', () => {
  it('json takes standards[], csv takes csv', () => {
    expect(learningStandardImportSchema.safeParse({ format: 'json', standards: [{ learningStandardItemCode: 'A', description: 'a' }] }).success).toBe(true);
    expect(learningStandardImportSchema.safeParse({ format: 'csv', csv: 'code,text\nA,a' }).success).toBe(true);
    expect(learningStandardImportSchema.safeParse({ format: 'json', csv: 'x' }).success).toBe(false);
  });
});

describe('StandardsImportService', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  const existingRow = (c: string, extra: Record<string, unknown> = {}) => ({ learningStandardId: learningStandardId(CS, c), contentStandardId: CS, learningStandardItemCode: c, description: c, gradeLevels: [], version: 4, createdAt: 'a', createdBy: 'x', ...extra });

  it('plans created, updated and unchanged by code; parents by code; leftovers counted, not removed', async () => {
    const { svc, audit } = build([existingRow('SCI'), existingRow('SCI.4.1', { description: 'old', parentLearningStandardId: learningStandardId(CS, 'SCI') }), existingRow('SCI.9')]);
    const csv = 'code,text,grades,parentCode,category\nSCI,SCI,,,\nSCI.4.1,Names the parts of a plant,4;5,SCI,Outcome\nSCI.4.2,Sorts living things,4,SCI,outcome\n';
    const res = await svc.import(SCHOOL, CS, { format: 'csv', csv }, ctx);
    expect(res).toMatchObject({ rows: 3, created: 1, updated: 1, unchanged: 1, notInFile: 1, importVersion: 3, errors: [] });
    expect(res.items.map((i) => [i.learningStandardItemCode, i.outcome])).toEqual([['SCI', 'unchanged'], ['SCI.4.1', 'updated'], ['SCI.4.2', 'created']]);
    const [first, last] = audit.commit.mock.calls;
    expect(first[2].map((i: any) => i.Put.ConditionExpression)).toEqual(['#version = :v', 'attribute_not_exists(entityKey)']);
    expect(first[2][0].Put.Item).toMatchObject({ gradeLevels: ['4', '5'], learningStandardCategory: 'outcome', version: 5 });
    expect(first[3][0]).toMatchObject({ action: 'LEARNING_STANDARDS_IMPORTED', after: { created: ['SCI.4.2'], updated: ['SCI.4.1'] } });
    expect(last[2][0].Update.ExpressionAttributeValues).toMatchObject({ ':v': 3, ':li': { importVersion: 3, rows: 3, created: 1 } });
  });

  it('a file with a repeated code, an unknown parent or a cycle writes nothing', async () => {
    const { svc, audit } = build();
    const bad = await svc.import(SCHOOL, CS, { format: 'json', dryRun: true, standards: [
      { learningStandardItemCode: 'A', description: 'a', parentLearningStandardItemCode: 'B' },
      { learningStandardItemCode: 'B', description: 'b', parentLearningStandardItemCode: 'A' },
      { learningStandardItemCode: 'a', description: 'again' },
      { learningStandardItemCode: 'C', description: 'c', parentLearningStandardItemCode: 'Z' },
    ] }, ctx);
    expect(bad.errors.map((e) => [e.row, e.code])).toEqual([[3, 'duplicate_code'], [1, 'parent_cycle'], [2, 'parent_cycle'], [4, 'parent_not_found']]);
    expect(await code(svc.import(SCHOOL, CS, { format: 'json', standards: [{ learningStandardItemCode: 'C', description: 'c', parentLearningStandardItemCode: 'Z' }] }, ctx))).toBe('LEARNING_STANDARD_IMPORT_INVALID');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('a CSV without the code and description columns, or a bad row, is reported', async () => {
    const { svc } = build();
    expect((await svc.import(SCHOOL, CS, { format: 'csv', dryRun: true, csv: 'name\nx' }, ctx)).errors[0].code).toBe('csv_unreadable');
    expect((await svc.import(SCHOOL, CS, { format: 'csv', dryRun: true, csv: 'code,text,category\nA,a,band' }, ctx)).errors[0]).toMatchObject({ row: 1, code: 'invalid_row', field: 'learningStandardCategory' });
  });

  it('a dry run is allowed while acadStandards is off; applying is not', async () => {
    process.env.CORE_FLAGS_JSON = '{}';
    const { svc, audit } = build();
    const dto = { format: 'json' as const, standards: [{ learningStandardItemCode: 'A', description: 'a' }] };
    expect((await svc.import(SCHOOL, CS, { ...dto, dryRun: true }, ctx)).created).toBe(1);
    expect(await code(svc.import(SCHOOL, CS, dto, ctx))).toBe('STANDARDS_DISABLED');
    expect(audit.commit).not.toHaveBeenCalled();
  });
});

describe('standards import role table', () => {
  it('needs courses:create', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), { controller: StandardsImportController, handler: StandardsImportController.prototype.import, params: { contentStandardId: CS }, query: { schoolId: SCHOOL }, body: {} }, async () => undefined);
    expect(Object.keys(out).filter((p) => out[p] === 'allow').sort()).toEqual(['Principal', 'TenantAdmin']);
  });
});
