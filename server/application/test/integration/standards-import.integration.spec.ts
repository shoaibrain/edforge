/**
 * ACAD-8.B03 (#1255.3): framework import over DynamoDB Local. 600 standards
 * (twelve write chunks, every page of the framework read back) import once;
 * the same file again changes nothing; an edited file updates and adds by
 * code without duplicating, and the framework counts its imports.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { ContentStandardsService } from '../../microservices/academics/src/standards/content-standards.service';
import { LearningStandardsService } from '../../microservices/academics/src/standards/learning-standards.service';
import { StandardsImportService } from '../../microservices/academics/src/standards/standards-import.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { AcademicAuditService } from '../../microservices/academics/src/common/services/academic-audit.service';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('standards import (DynamoDB Local, ACAD-8.B03)', () => {
  const table = uniqueTableName('standards-import');
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const env = { TABLE_NAME: process.env.TABLE_NAME, CORE_FLAGS_JSON: process.env.CORE_FLAGS_JSON };
  const ctx = { tenantId, userId: 'head-1', jwtToken: 'jwt', role: 'User' } as any;
  let frameworks: ContentStandardsService;
  let standards: LearningStandardsService;
  let svc: StandardsImportService;

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: 'on' } });
    for (const level of ['log', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const audit = new AcademicAuditService(ddb);
    frameworks = new ContentStandardsService(ddb, audit);
    standards = new LearningStandardsService(ddb, audit, frameworks);
    svc = new StandardsImportService(ddb, audit, frameworks, standards);
  }, 60_000);

  afterAll(async () => {
    await deleteCoreTable(raw, table);
    raw.destroy();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    jest.restoreAllMocks();
  });

  const file = (edit: (line: string, i: number) => string = (l) => l, extra = '') => {
    const lines = ['code,text,subject,grades,parentCode,category'];
    for (let band = 0; band < 10; band++) {
      lines.push(edit(`B${band},Competency ${band},Science,,,competency`, -1));
      for (let o = 0; o < 59; o++) lines.push(edit(`B${band}.${o},"Outcome ${band}.${o}, observed",Science,${(o % 10) + 1},B${band},outcome`, band * 59 + o));
    }
    return lines.join('\n') + extra;
  };

  it('imports 600 standards, re-imports idempotently, then updates and adds by code', async () => {
    const ncf = await frameworks.create(schoolId, { title: 'NCF', version: '2076' }, ctx);
    const first = await svc.import(schoolId, ncf.contentStandardId, { format: 'csv', csv: file() }, ctx);
    expect(first).toMatchObject({ rows: 600, created: 600, updated: 0, unchanged: 0, importVersion: 1, errors: [] });

    const again = await svc.import(schoolId, ncf.contentStandardId, { format: 'csv', csv: file() }, ctx);
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 600, importVersion: 2 });

    const edited = file((l, i) => (i === 5 ? l.replace('observed', 'revised') : l), '\nB9.59,New outcome,Science,10,B9,outcome');
    const third = await svc.import(schoolId, ncf.contentStandardId, { format: 'csv', csv: edited }, ctx);
    expect(third).toMatchObject({ rows: 601, created: 1, updated: 1, unchanged: 599, importVersion: 3 });

    const all = await standards.list({ schoolId, contentStandardId: ncf.contentStandardId }, ctx);
    expect(all.items).toHaveLength(601);
    expect(all.items.find((s) => s.learningStandardItemCode === 'B0.5')?.description).toBe('Outcome 0.5, revised');
    expect((await standards.list({ schoolId, parentLearningStandardId: all.items.find((s) => s.learningStandardItemCode === 'B9')!.learningStandardId }, ctx)).items).toHaveLength(60);
    expect((await frameworks.get(schoolId, ncf.contentStandardId, ctx)).lastImport).toMatchObject({ importVersion: 3, rows: 601, created: 1, updated: 1 });
  }, 60_000);
});
