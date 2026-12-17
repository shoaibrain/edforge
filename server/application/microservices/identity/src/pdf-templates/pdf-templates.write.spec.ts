/**
 * #1858 B1 — a school saves its own template per document type, as
 * versions it can list and restore. Saves are optimistic on configVersion,
 * gated by acadSchoolPaper, audited, and validated so a template never
 * carries an image address.
 */
import { Test } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { savePdfTemplateRequestSchema, type SavePdfTemplateRequest } from '@aibrains/shared-types';
import { genericTemplateDefaults } from '@aibrains/pdf-renderer';
import { tenantFlagKey } from '@app/common-utils/academic-flags';
import { PdfTemplatesService } from './pdf-templates.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { EntityKeyBuilder, GlobalRole, RequestContext } from '../common/entities/base.entity';

const TENANT_ID = '21aea5da-511f-4dfa-a6f2-6971f63a719f';
const SCHOOL_ID = '3c28654f-c623-449b-8211-67c729784d37';
const ctx: RequestContext = { userId: 'u1', tenantId: TENANT_ID, email: 'a@b.c', globalRole: 'TenantAdmin' as GlobalRole, jwtToken: 'jwt' };
const school = { tenantId: TENANT_ID, entityKey: EntityKeyBuilder.school(SCHOOL_ID), schoolId: SCHOOL_ID, name: 'S' };
const tenant = { tenantId: TENANT_ID, entityKey: 'METADATA', archetype: 'PABSON' };
const config = {
  ...genericTemplateDefaults('TRANSFER_CERTIFICATE', 'PABSON'),
  labelLanguages: ['en', 'ne'],
  title: 'School Leaving Certificate',
  titleNe: 'विद्यालय छाड्ने प्रमाणपत्र',
  numbering: { prefix: 'SLC', includeYear: true, digits: 5 },
  signatories: ['principal', 'exam'],
  fields: { fatherName: true, motherName: false },
} as unknown as SavePdfTemplateRequest['templateConfig'];

describe('PdfTemplatesService — saving templates (#1858 B1)', () => {
  let service: PdfTemplatesService;
  let db: { getClient: jest.Mock; getItem: jest.Mock; transactWrite: jest.Mock; query: jest.Mock; getTableName: jest.Mock };
  let audit: { emit: jest.Mock };
  const rows = new Map<string, Record<string, unknown>>();

  beforeEach(async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [tenantFlagKey('acadSchoolPaper', TENANT_ID)]: 'on' } });
    rows.clear();
    rows.set(EntityKeyBuilder.school(SCHOOL_ID), school);
    rows.set('METADATA', tenant);
    db = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn((_c, _t, key: string) => Promise.resolve(rows.get(key) ?? null)),
      transactWrite: jest.fn((_c, items: Array<{ Put: { Item: { entityKey: string } } }>) => {
        for (const i of items) rows.set(i.Put.Item.entityKey, i.Put.Item);
        return Promise.resolve();
      }),
      query: jest.fn(),
      getTableName: jest.fn().mockReturnValue('edforge-identity-basic'),
    };
    audit = { emit: jest.fn() };
    const mod = await Test.createTestingModule({
      providers: [
        PdfTemplatesService,
        { provide: DynamoDBClientService, useValue: db },
        { provide: AuditedWriteService, useValue: audit },
      ],
    }).compile();
    service = mod.get(PdfTemplatesService);
  });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('serves generic defaults for a document type with no descriptor, with its numbering prefix', async () => {
    const res = await service.getCurrentTemplate(SCHOOL_ID, 'CHARACTER_CERTIFICATE', ctx);
    expect(res.source).toBe('default');
    expect(res.templateConfig).toMatchObject({
      numbering: { prefix: 'CC', includeYear: true, digits: 4 },
      signatories: ['principal'],
      showSeal: true,
      dateFormat: 'dual',
    });
  });

  it('saves the first version: CURRENT only if absent, plus an immutable VERSION row, and audits it', async () => {
    const res = await service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0, note: 'Board format' }, ctx);
    expect(res).toMatchObject({ source: 'persisted', configVersion: 1 });
    const [, items] = db.transactWrite.mock.calls[0];
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[1].Put.Item.entityKey).toBe(`SCHOOL#${SCHOOL_ID}#PDF_TEMPLATE#TRANSFER_CERTIFICATE#VERSION#000001`);
    expect(items[1].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(items[1].Put.Item).toMatchObject({ entityType: 'PDF_TEMPLATE_VERSION', note: 'Board format', templateConfig: config });
    expect(audit.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({
      targetEntity: 'PDF_TEMPLATE', targetEntityId: `${SCHOOL_ID}#TRANSFER_CERTIFICATE`, action: 'create', reason: 'Board format',
    }));
    const current = await service.getCurrentTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', ctx);
    expect(current).toMatchObject({ source: 'persisted', configVersion: 1, templateConfig: config });
  });

  it('saves the next version on the version read, keeping the lineage id', async () => {
    const first = await service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0 }, ctx);
    const second = await service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: { ...config, showSeal: false }, expectedConfigVersion: 1 }, ctx);
    expect(second.configVersion).toBe(2);
    expect(second.templateId).toBe(first.templateId);
    const [, items] = db.transactWrite.mock.calls[1];
    expect(items[0].Put).toMatchObject({ ConditionExpression: '#configVersion = :expected', ExpressionAttributeValues: { ':expected': 1 } });
    expect(audit.emit).toHaveBeenLastCalledWith(ctx, expect.objectContaining({ action: 'version_change' }));
  });

  it('refuses a stale save with 409 and the current version, before writing', async () => {
    await service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0 }, ctx);
    await expect(service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0 }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'PDF_TEMPLATE_VERSION_CONFLICT', currentConfigVersion: 1 } });
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('turns a lost race into the same 409', async () => {
    db.transactWrite.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    await expect(service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0 }, ctx))
      .rejects.toThrow(ConflictException);
    expect(audit.emit).not.toHaveBeenCalled();
  });

  it('refuses while acadSchoolPaper is off, an unknown school and an unknown type', async () => {
    delete process.env.CORE_FLAGS_JSON;
    await expect(service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0 }, ctx))
      .rejects.toThrow(ForbiddenException);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [tenantFlagKey('acadSchoolPaper', TENANT_ID)]: 'on' } });
    await expect(service.saveTemplate('other-school', 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0 }, ctx))
      .rejects.toThrow(NotFoundException);
    await expect(service.saveTemplate(SCHOOL_ID, 'LOVE_LETTER', { templateConfig: config, expectedConfigVersion: 0 }, ctx))
      .rejects.toThrow(BadRequestException);
    expect(db.transactWrite).not.toHaveBeenCalled();
  });

  it('lists versions newest first from the version prefix', async () => {
    db.query.mockResolvedValue({ items: [
      { configVersion: 2, templateConfig: { a: 1 }, createdAt: 't2', createdBy: 'u1', restoredFrom: 1, note: 'Restored version 1' },
      { configVersion: 1, templateConfig: { a: 0 }, createdAt: 't1', createdBy: 'u1' },
    ] });
    const res = await service.listVersions(SCHOOL_ID, 'ADMIT_CARD', ctx);
    expect(db.query).toHaveBeenCalledWith({}, TENANT_ID, `SCHOOL#${SCHOOL_ID}#PDF_TEMPLATE#ADMIT_CARD#VERSION#`, undefined, undefined, undefined, 50, undefined, false);
    expect(res.versions.map((v) => v.configVersion)).toEqual([2, 1]);
    expect(res.versions[0]).toEqual({ configVersion: 2, templateConfig: { a: 1 }, note: 'Restored version 1', restoredFrom: 1, savedAt: 't2', savedBy: 'u1' });
  });

  it('restores an earlier version as a new version that records where it came from', async () => {
    await service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: config, expectedConfigVersion: 0 }, ctx);
    await service.saveTemplate(SCHOOL_ID, 'TRANSFER_CERTIFICATE', { templateConfig: { ...config, showSeal: false }, expectedConfigVersion: 1 }, ctx);
    const res = await service.restoreVersion(SCHOOL_ID, 'TRANSFER_CERTIFICATE', 1, { expectedConfigVersion: 2 }, ctx);
    expect(res).toMatchObject({ configVersion: 3, templateConfig: config });
    expect(rows.get(EntityKeyBuilder.pdfTemplateVersion(SCHOOL_ID, 'TRANSFER_CERTIFICATE', 3))).toMatchObject({ restoredFrom: 1, note: 'Restored version 1' });
    await expect(service.restoreVersion(SCHOOL_ID, 'TRANSFER_CERTIFICATE', 9, { expectedConfigVersion: 3 }, ctx)).rejects.toThrow(NotFoundException);
    await expect(service.restoreVersion(SCHOOL_ID, 'TRANSFER_CERTIFICATE', 0, { expectedConfigVersion: 3 }, ctx)).rejects.toThrow(BadRequestException);
  });
});

describe('savePdfTemplateRequestSchema', () => {
  const ok = (templateConfig: unknown) => savePdfTemplateRequestSchema.safeParse({ templateConfig, expectedConfigVersion: 0 }).success;

  it('accepts a full template with the school paper options and a document type\'s own options', () => {
    expect(ok(config)).toBe(true);
    expect(ok({ ...config, lineItemColumns: { description: true, amount: true }, totalsSection: { showSubtotal: false } })).toBe(true);
  });

  it('refuses an image address in branding overrides, a bad prefix, too many signatories, repeated languages', () => {
    expect(ok({ ...config, brandingOverrides: { logoSrc: 'https://evil.example/x.png' } })).toBe(false);
    expect(ok({ ...config, brandingOverrides: { primaryColor: '#112233' } })).toBe(true);
    expect(ok({ ...config, numbering: { prefix: 'tc-', includeYear: true, digits: 4 } })).toBe(false);
    expect(ok({ ...config, numbering: { prefix: 'TC', includeYear: true, digits: 9 } })).toBe(false);
    expect(ok({ ...config, signatories: ['a', 'b', 'c', 'd', 'e'] })).toBe(false);
    expect(ok({ ...config, labelLanguages: ['en', 'en'] })).toBe(false);
    expect(ok({ ...config, labelLanguages: [] })).toBe(false);
  });

  it('caps nesting and size', () => {
    expect(ok({ ...config, extra: { a: { b: { c: true } } } })).toBe(true);
    expect(ok({ ...config, extra: { a: { b: { c: { d: true } } } } })).toBe(false);
    const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'x'.repeat(290)]));
    expect(ok({ ...config, ...big, more: big })).toBe(false);
  });
});
