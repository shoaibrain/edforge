/**
 * ACAD-8.B01 (#1255.1) — ContentStandard: the body, the flag gate, the
 * stable id and the role table. Storage and the audit row are proven over
 * DynamoDB Local (content-standards.integration.spec.ts).
 */
import { createContentStandardSchema, updateContentStandardSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { unknownFields } from '../common/dto/strict-body';
import { ContentStandardsController } from './content-standards.controller';
import { ContentStandardsService } from './content-standards.service';
import { standardId } from './standards-common';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const flags = (mode: string) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStandards: mode } }); };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

describe('ContentStandard bodies', () => {
  it('a framework needs a title and a version; dates in order; title and version cannot be patched', () => {
    expect(createContentStandardSchema.safeParse({ title: 'National Curriculum Framework', version: '2076', publisher: 'CDC', publicationYear: 2076 }).success).toBe(true);
    expect(createContentStandardSchema.safeParse({ title: 'NCF' }).success).toBe(false);
    expect(createContentStandardSchema.safeParse({ title: 'NCF', version: '1', beginDate: '2024-04-01', endDate: '2023-04-01' }).success).toBe(false);
    expect(unknownFields(updateContentStandardSchema, { title: 'x', publisher: 'CDC' })).toEqual(['title']);
  });

  it('the id is the same for the same school, title and version, whatever the spacing or case', () => {
    expect(standardId(SCHOOL, 'National  Curriculum Framework', '2076')).toBe(standardId(SCHOOL, 'national curriculum framework ', '2076'));
    expect(standardId(SCHOOL, 'NCF', '2076')).not.toBe(standardId(SCHOOL, 'NCF', '2081'));
  });
});

describe('ContentStandardsService', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  function build(existing?: unknown) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(existing ?? null),
      getTableName: () => 'table',
    };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new ContentStandardsService(ddb, audit), audit };
  }

  it('writes are refused while acadStandards is off', async () => {
    flags('off');
    expect(await code(build().svc.create(SCHOOL, { title: 'NCF', version: '2076' }, ctx))).toBe('STANDARDS_DISABLED');
    expect(await code(build().svc.update(SCHOOL, 'id', { publisher: 'CDC' }, ctx))).toBe('STANDARDS_DISABLED');
  });

  it('create is one conditional put plus its audit row; a repeat is CONTENT_STANDARD_EXISTS', async () => {
    flags('on');
    const { svc, audit } = build();
    const res = await svc.create(SCHOOL, { title: 'NCF', version: '2076', publisher: 'CDC' }, ctx);
    expect(res).toMatchObject({ contentStandardId: standardId(SCHOOL, 'NCF', '2076'), title: 'NCF', version: '2076', publisher: 'CDC' });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(events[0]).toMatchObject({ schoolId: SCHOOL, action: 'CONTENT_STANDARD_CREATED', target: { type: 'ContentStandard' } });
    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(svc.create(SCHOOL, { title: 'NCF', version: '2076' }, ctx))).toBe('CONTENT_STANDARD_EXISTS');
  });

  it('update sets and clears fields against the version read and audits only the changed fields', async () => {
    flags('enforce');
    const row = { entityKey: 'k', contentStandardId: 'cs', schoolId: SCHOOL, title: 'NCF', frameworkVersion: '2076', publisher: 'CDC', beginDate: '2023-04-14', version: 2, createdAt: 'a', updatedAt: 'a', updatedBy: 'x' };
    const { svc, audit } = build(row);
    const res = await svc.update(SCHOOL, 'cs', { publisher: null, endDate: '2030-04-13' }, ctx);
    expect(res).toMatchObject({ endDate: '2030-04-13', beginDate: '2023-04-14' });
    expect(res.publisher).toBeUndefined();
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Update.ExpressionAttributeValues[':v']).toBe(2);
    expect(items[0].Update.UpdateExpression).toContain('REMOVE #f_publisher');
    expect(events[0]).toMatchObject({ before: { endDate: null, publisher: 'CDC' }, after: { endDate: '2030-04-13', publisher: null } });
    expect(await code(svc.update(SCHOOL, 'cs', { endDate: '2020-01-01' }, ctx))).toBe('CONTENT_STANDARD_DATES_INVALID');
  });

  it('an unknown id is CONTENT_STANDARD_NOT_FOUND', async () => {
    expect(await code(build().svc.get(SCHOOL, 'nope', ctx))).toBe('CONTENT_STANDARD_NOT_FOUND');
  });
});

describe('content-standards role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const route = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) => ({ controller: ContentStandardsController, handler, query: { schoolId: SCHOOL }, ...extra });
  const run = (handler: (...args: never[]) => unknown, extra?: Record<string, unknown>) => roleTable(createAccessHarness({ service: 'academics' }), route(handler, extra), async () => undefined);

  it('reads need courses:view, create courses:create, PATCH courses:edit (the Standards tab gates on courses)', async () => {
    expect(allowed(await run(ContentStandardsController.prototype.list))).toEqual(['Parent', 'Principal', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
    expect(allowed(await run(ContentStandardsController.prototype.get, { params: { contentStandardId: 'cs' } }))).toEqual(['Parent', 'Principal', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
    expect(allowed(await run(ContentStandardsController.prototype.create, { body: { title: 'NCF', version: '2076' } }))).toEqual(['Principal', 'TenantAdmin']);
    expect(allowed(await run(ContentStandardsController.prototype.update, { params: { contentStandardId: 'cs' }, body: {} }))).toEqual(['Principal', 'TenantAdmin']);
  });
});
