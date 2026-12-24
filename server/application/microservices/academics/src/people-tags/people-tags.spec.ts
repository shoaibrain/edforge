/**
 * #1948 — tags and saved groups: schemas, the rule check, who may see and
 * change what, and the bulk member write. Storage is mocked; the key shapes
 * asserted here are the ones claimed in the GSI inventory.
 */
import {
  createPeopleGroupSchema,
  peopleGroupRuleSchema,
  updatePeopleTagMembersSchema,
} from '@aibrains/shared-types';
import { PeopleTagsService, assignmentHolds } from './people-tags.service';
import { PeopleGroupsService, studentMatchesRule } from './people-groups.service';
import { PeopleViewerService, type PeopleViewer } from './people-viewer';

const SCHOOL = 'school-1';
const S1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const S2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const S3 = 'aaaaaaaa-0000-4000-8000-000000000003';
const TAG = 'bbbbbbbb-0000-4000-8000-000000000001';
const SECRET = 'bbbbbbbb-0000-4000-8000-000000000002';
const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'j', role: 'User', email: 'x' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

const student = (id: string, over: Record<string, unknown> = {}) => ({
  entityType: 'STUDENT', studentId: id, primarySchoolId: SCHOOL, firstName: id.slice(-1), lastName: 'L', status: 'active', currentGradeLevel: '8', ...over,
});
const tag = (id: string, over: Record<string, unknown> = {}) => ({
  entityType: 'PEOPLE_TAG', entityKey: `TAG#${SCHOOL}#${id}`, tagId: id, schoolId: SCHOOL, name: id === SECRET ? 'Welfare' : 'Boarder', sensitive: id === SECRET, status: 'active', memberCount: 0, version: 1, createdAt: 'c', createdBy: 'u', updatedAt: 'c',
  ...over,
});
const hold = (tagId: string, personId: string, over: Record<string, unknown> = {}) => ({
  entityType: 'PEOPLE_TAG_ASSIGN', tagId, personType: 'student', personId, createdAt: 'c', createdBy: 'u', ...over,
});

function viewerService(viewer: Partial<PeopleViewer> | Error): PeopleViewerService {
  return {
    viewer: viewer instanceof Error
      ? jest.fn().mockRejectedValue(viewer)
      : jest.fn().mockResolvedValue({ role: 'Principal', seesSensitive: true, ...viewer }),
  } as unknown as PeopleViewerService;
}

function ddbWith(opts: { tags?: any[]; holds?: Record<string, any[]>; students?: any[]; groups?: any[]; item?: any; sections?: Record<string, any[]>; contacts?: any[]; staff?: string[] }) {
  return {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('tbl'),
    putItem: jest.fn().mockResolvedValue(undefined),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => {
      if (opts.item && opts.item.entityKey === key) return opts.item;
      return (opts.tags ?? []).find((t) => t.entityKey === key) ?? null;
    }),
    query: jest.fn().mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({
      items: prefix.startsWith('TAG#') ? opts.tags ?? [] : prefix.startsWith('GROUP#') ? opts.groups ?? [] : [],
    })),
    queryGSI: jest.fn().mockImplementation(async (_c: unknown, _i: string, _pk: string, sk: string) => {
      if (sk === 'STUDENT#') return { items: opts.students ?? [] };
      if (sk.startsWith('TAG_ASSIGN#')) return { items: opts.holds?.[sk.split('#')[1]] ?? [] };
      if (sk.startsWith('SEC_ENROLL#')) return { items: opts.sections?.[sk.split('#')[1]] ?? [] };
      return { items: [] };
    }),
    batchGetItems: jest.fn().mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) => [
      ...(opts.students ?? []).filter((s) => keys.some((k) => k.entityKey === `STUDENT#${s.studentId}`)),
      ...(opts.contacts ?? []).filter((c) => keys.some((k) => k.entityKey === `CONTACT#${c.contactId}`)),
    ]),
  } as any;
}

function build(opts: Parameters<typeof ddbWith>[0], viewer: Partial<PeopleViewer> | Error = {}) {
  const ddb = ddbWith(opts);
  const audit = { commit: jest.fn().mockResolvedValue('committed') } as any;
  const viewers = viewerService(viewer);
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL }),
    checkStudentInScope: jest.fn().mockResolvedValue(true),
  } as any;
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getSchoolStaff: jest.fn().mockResolvedValue({ items: (opts.staff ?? []).map((staffId) => ({ staffId })), hasMore: false }),
  } as any;
  const tags = new PeopleTagsService(ddb, audit, viewers, dataScope, identity);
  const groups = new PeopleGroupsService(ddb, audit, viewers, tags);
  return { ddb, audit, tags, groups, dataScope };
}

describe('schemas', () => {
  it('a rule needs a criterion besides statuses, and refuses unknown keys', () => {
    expect(peopleGroupRuleSchema.safeParse({ statuses: ['active'] }).success).toBe(false);
    expect(peopleGroupRuleSchema.safeParse({ gradeLevels: ['8'] }).success).toBe(true);
    expect(peopleGroupRuleSchema.safeParse({ gradeLevels: ['8'], country: 'NPL' }).success).toBe(false);
  });

  it('a static group takes memberIds and a rule group takes a rule, never both', () => {
    expect(createPeopleGroupSchema.safeParse({ kind: 'static', name: 'Bus 3', memberIds: [S1] }).success).toBe(true);
    expect(createPeopleGroupSchema.safeParse({ kind: 'rule', name: 'Boarders', rule: { tagsAll: [TAG] } }).success).toBe(true);
    expect(createPeopleGroupSchema.safeParse({ kind: 'static', name: 'x', rule: { tagsAll: [TAG] } }).success).toBe(false);
    expect(createPeopleGroupSchema.safeParse({ kind: 'rule', name: 'x', memberIds: [S1], rule: { tagsAll: [TAG] } }).success).toBe(false);
  });

  it('bulk members need someone to add or remove, and ordered dates', () => {
    expect(updatePeopleTagMembersSchema.safeParse({}).success).toBe(false);
    expect(updatePeopleTagMembersSchema.safeParse({ add: [S1], startDate: '2026-12-20', endDate: '2026-12-01' }).success).toBe(false);
    expect(updatePeopleTagMembersSchema.safeParse({ add: [S1], dryRun: true }).success).toBe(true);
  });
});

describe('rule check', () => {
  const holders = new Map([[TAG, new Set([S1])], [SECRET, new Set([S2])]]);

  it('every criterion must hold; within a list any value matches; active students by default', () => {
    const rule = { gradeLevels: ['8', '9'], tagsAll: [TAG] };
    expect(studentMatchesRule(student(S1) as any, rule, holders)).toBe(true);
    expect(studentMatchesRule(student(S2) as any, rule, holders)).toBe(false);
    expect(studentMatchesRule(student(S1, { currentGradeLevel: '10' }) as any, rule, holders)).toBe(false);
    expect(studentMatchesRule(student(S1, { status: 'withdrawn' }) as any, rule, holders)).toBe(false);
    expect(studentMatchesRule(student(S1, { status: 'withdrawn' }) as any, { ...rule, statuses: ['withdrawn'] }, holders)).toBe(true);
  });

  it('tagsNone excludes holders; residency defaults to day scholar; routes and classrooms match by id', () => {
    expect(studentMatchesRule(student(S2) as any, { tagsNone: [SECRET] }, holders)).toBe(false);
    expect(studentMatchesRule(student(S1) as any, { tagsNone: [SECRET] }, holders)).toBe(true);
    expect(studentMatchesRule(student(S1) as any, { residency: 'day_scholar' }, holders)).toBe(true);
    expect(studentMatchesRule(student(S1, { transportRouteId: 'bus-3' }) as any, { transportRouteIds: ['bus-3'] }, holders)).toBe(true);
    expect(studentMatchesRule(student(S1) as any, { transportRouteIds: ['bus-3'] }, holders)).toBe(false);
    expect(studentMatchesRule(student(S1) as any, { sectionIds: [S3] }, holders, new Set([S2]))).toBe(false);
  });

  it('a dated hold applies only between its dates', () => {
    expect(assignmentHolds({ startDate: '2026-12-01', endDate: '2026-12-31' }, '2026-12-16')).toBe(true);
    expect(assignmentHolds({ startDate: '2026-12-17' }, '2026-12-16')).toBe(false);
    expect(assignmentHolds({ endDate: '2026-12-15' }, '2026-12-16')).toBe(false);
  });
});

describe('who may see tags', () => {
  it('a sensitive tag is left out of the list, and its members answer 404, for roles that cannot see it', async () => {
    const { tags } = build({ tags: [tag(TAG), tag(SECRET)] }, { role: 'Teacher', seesSensitive: false });
    expect((await tags.listTags(SCHOOL, {}, ctx)).items.map((t) => t.tagId)).toEqual([TAG]);
    expect(await code(tags.listTagMembers(SCHOOL, SECRET, ctx))).toBe('PEOPLE_TAG_NOT_FOUND');
  });

  it('a teacher sees only the tag holders in their own classrooms', async () => {
    const { tags } = build({ tags: [tag(TAG)], holds: { [TAG]: [hold(TAG, S1), hold(TAG, S2)] } }, { role: 'Teacher', seesSensitive: false, studentIds: new Set([S1]) });
    expect((await tags.listTagMembers(SCHOOL, TAG, ctx)).items.map((m) => m.personId)).toEqual([S1]);
  });

  it('a parent or student is refused before any read', async () => {
    const refused = Object.assign(new Error('forbidden'), { response: { code: 'PEOPLE_TAGS_READ_FORBIDDEN' } });
    const { tags, ddb } = build({ tags: [tag(TAG)] }, refused);
    expect(await code(tags.listTags(SCHOOL, {}, ctx))).toBe('PEOPLE_TAGS_READ_FORBIDDEN');
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('archived tags are hidden unless asked for', async () => {
    const { tags } = build({ tags: [tag(TAG, { status: 'archived' })] });
    expect((await tags.listTags(SCHOOL, {}, ctx)).total).toBe(0);
    expect((await tags.listTags(SCHOOL, { includeArchived: true }, ctx)).total).toBe(1);
  });
});

describe('tag definitions', () => {
  it('creates with an audit row, refuses a duplicate name in any case, and refuses a sensitive tag from office staff', async () => {
    const { tags, audit } = build({ tags: [tag(TAG)] });
    const made = await tags.createTag(SCHOOL, { name: 'Bus 3', color: '#00aa00' }, ctx);
    const put = audit.commit.mock.calls[0][2][0].Put;
    expect(put.Item).toMatchObject({ entityKey: `TAG#${SCHOOL}#${made.tagId}`, entityType: 'PEOPLE_TAG', memberCount: 0, sensitive: false });
    expect(put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'people_tag.create', schoolId: SCHOOL });
    expect(await code(tags.createTag(SCHOOL, { name: ' boarder ' }, ctx))).toBe('PEOPLE_TAG_NAME_TAKEN');
    const office = build({ tags: [] }, { role: 'Staff', seesSensitive: false });
    expect(await code(office.tags.createTag(SCHOOL, { name: 'Welfare', sensitive: true }, ctx))).toBe('PEOPLE_TAG_SENSITIVE_FORBIDDEN');
  });

  it('an update is version-checked and writes only changed fields', async () => {
    const { tags, audit } = build({ tags: [tag(TAG)] });
    expect(await code(tags.updateTag(SCHOOL, TAG, { expectedVersion: 4 }, ctx))).toBe('PEOPLE_TAG_VERSION_CONFLICT');
    await tags.updateTag(SCHOOL, TAG, { status: 'archived', color: null }, ctx);
    const upd = audit.commit.mock.calls[0][2][0].Update;
    expect(upd.UpdateExpression).toBe('SET updatedAt = :now, updatedBy = :by, version = version + :one, #status = :status');
    expect(upd.ConditionExpression).toBe('#version = :v');
  });
});

describe('bulk tag members', () => {
  const students = [student(S1), student(S2), student(S3, { primarySchoolId: 'other' })];

  it('a dry run counts without writing', async () => {
    const { tags, audit } = build({ tags: [tag(TAG)], students, holds: { [TAG]: [hold(TAG, S2)] } });
    const r = await tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', add: [S1, S2, S3], dryRun: true }, ctx);
    expect(r).toEqual({ dryRun: true, added: 1, removed: 0, unchanged: 1, notTagged: 0, notFound: [S3] });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('adds missing holds and removes existing ones in one audited transaction, with the counter moved by the difference', async () => {
    const { tags, audit } = build({ tags: [tag(TAG)], students, holds: { [TAG]: [hold(TAG, S2)] } });
    const r = await tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', add: [S1], remove: [S2, S3] }, ctx);
    expect(r).toMatchObject({ added: 1, removed: 1, notTagged: 1 });
    const items = audit.commit.mock.calls[0][2];
    expect(items[0].Put.Item).toMatchObject({
      entityKey: `TAG_ASSIGN#${SCHOOL}#student#${S1}#${TAG}`,
      gsi1pk: `TENANT#t1#SCHOOL#${SCHOOL}`,
      gsi1sk: `TAG_ASSIGN#${TAG}#${S1}`,
    });
    expect(items[1].Delete.Key.entityKey).toBe(`TAG_ASSIGN#${SCHOOL}#student#${S2}#${TAG}`);
    expect(items[2].Update.ExpressionAttributeValues[':delta']).toBe(0);
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'people_tag.members', after: { added: [S1], removed: [S2] } });
  });

  it('nothing to change writes nothing; an archived tag takes no new people; a concurrent change is a 409', async () => {
    const quiet = build({ tags: [tag(TAG)], students, holds: { [TAG]: [hold(TAG, S1)] } });
    await quiet.tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', add: [S1] }, ctx);
    expect(quiet.audit.commit).not.toHaveBeenCalled();
    const archived = build({ tags: [tag(TAG, { status: 'archived' })], students });
    expect(await code(archived.tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', add: [S1] }, ctx))).toBe('PEOPLE_TAG_ARCHIVED');
    const race = build({ tags: [tag(TAG)], students });
    race.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(race.tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', add: [S1] }, ctx))).toBe('PEOPLE_TAG_MEMBERS_CHANGED');
  });

  it('splits large changes into transactions under the 100-item limit', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const { tags, audit } = build({ tags: [tag(TAG)], students: many.map((id) => student(id)) });
    await tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', add: many }, ctx);
    expect(audit.commit).toHaveBeenCalledTimes(3);
    for (const call of audit.commit.mock.calls) expect(call[2].length + call[3].length).toBeLessThanOrEqual(100);
  });
});

describe('groups', () => {
  const students = [student(S1), student(S2), student(S3, { currentGradeLevel: '9' })];
  const ruleGroup = (rule: Record<string, unknown>) => ({
    entityType: 'PEOPLE_GROUP', entityKey: `GROUP#${SCHOOL}#g1`, groupId: 'g1', schoolId: SCHOOL, name: 'G', kind: 'rule', rule, isActive: true, version: 1, createdAt: 'c', createdBy: 'u', updatedAt: 'c',
  });

  it('resolves a rule on read: grade 8 boarders, only on the days the tag holds', async () => {
    const { groups } = build({
      tags: [tag(TAG)],
      students,
      holds: { [TAG]: [hold(TAG, S1), hold(TAG, S2, { endDate: '2026-12-01' }), hold(TAG, S3)] },
      item: ruleGroup({ gradeLevels: ['8'], tagsAll: [TAG] }),
    });
    const r = await groups.groupMembers(SCHOOL, 'g1', { asOf: '2026-12-16' }, ctx);
    expect(r.items.map((m) => m.studentId)).toEqual([S1]);
    expect(r.asOf).toBe('2026-12-16');
  });

  it('never returns students outside the caller scope, and a group on a sensitive tag is hidden', async () => {
    const opts = { tags: [tag(TAG), tag(SECRET)], students, holds: { [TAG]: [hold(TAG, S1), hold(TAG, S2)] } };
    const teacher = build({ ...opts, item: ruleGroup({ tagsAny: [TAG] }) }, { role: 'Teacher', seesSensitive: false, studentIds: new Set([S2]) });
    expect(await teacher.groups.resolveGroupStudentIds(SCHOOL, 'g1', ctx, '2026-12-16')).toEqual([S2]);
    const hidden = build({ ...opts, item: ruleGroup({ tagsNone: [SECRET] }) }, { role: 'Teacher', seesSensitive: false });
    expect(await code(hidden.groups.groupMembers(SCHOOL, 'g1', {}, ctx))).toBe('PEOPLE_GROUP_NOT_FOUND');
    hidden.ddb.query.mockImplementation(async (_c: unknown, _t: string, p: string) => ({ items: p.startsWith('GROUP#') ? [ruleGroup({ tagsNone: [SECRET] })] : [tag(TAG), tag(SECRET)] }));
    expect((await hidden.groups.listGroups(SCHOOL, ctx)).total).toBe(0);
  });

  it('a static group lists only its picked students still at the school', async () => {
    const { groups } = build({
      students: [student(S1), student(S2, { mergedIntoStudentId: S1 })],
      item: { ...ruleGroup({}), kind: 'static', rule: undefined, memberIds: [S1, S2, S3] },
    });
    expect((await groups.groupMembers(SCHOOL, 'g1', { asOf: '2026-12-16' }, ctx)).items.map((m) => m.studentId)).toEqual([S1]);
  });

  it('create refuses unknown tags and students from another school; preview returns a count and a sample', async () => {
    const { groups, audit } = build({ tags: [tag(TAG)], students, holds: { [TAG]: [hold(TAG, S1)] } });
    expect(await code(groups.createGroup(SCHOOL, { kind: 'rule', name: 'x', rule: { tagsAll: [SECRET.replace('2', '9')] } } as any, ctx))).toBe('PEOPLE_TAG_NOT_FOUND');
    const other = build({ students: [student(S1, { primarySchoolId: 'other' })] });
    expect(await code(other.groups.createGroup(SCHOOL, { kind: 'static', name: 'x', memberIds: [S1] } as any, ctx))).toBe('PEOPLE_GROUP_MEMBER_NOT_FOUND');
    const made = await groups.createGroup(SCHOOL, { kind: 'rule', name: 'Boarders', rule: { tagsAll: [TAG] } } as any, ctx);
    expect(audit.commit.mock.calls[0][2][0].Put.Item).toMatchObject({ entityKey: `GROUP#${SCHOOL}#${made.groupId}`, kind: 'rule', isActive: true });
    const preview = await groups.previewRule(SCHOOL, { rule: { gradeLevels: ['8'] }, asOf: '2026-12-16' }, ctx);
    expect(preview.total).toBe(2);
  });

  it('delete is a soft delete conditioned on the version', async () => {
    const { groups, audit } = build({ item: ruleGroup({ gradeLevels: ['8'] }) });
    await groups.deleteGroup(SCHOOL, 'g1', ctx);
    const upd = audit.commit.mock.calls[0][2][0].Update;
    expect(upd.UpdateExpression).toContain('isActive = :false');
    expect(upd.ConditionExpression).toBe('#version = :v AND #isActive = :true');
  });
});

describe('PeopleViewerService', () => {
  const svc = (scope: Record<string, unknown>) => new PeopleViewerService({ resolveScope: jest.fn().mockResolvedValue(scope) } as any);

  it('maps role and scope: leaders see all and sensitive tags, teachers their students, parents nothing, teachers cannot manage', async () => {
    expect(await svc({ type: 'school', role: 'Principal' }).viewer(SCHOOL, ctx, 'manage')).toEqual({ role: 'Principal', seesSensitive: true, studentIds: undefined });
    const t = await svc({ type: 'section', role: 'Teacher', studentIds: [S1] }).viewer(SCHOOL, ctx, 'read');
    expect(t.seesSensitive).toBe(false);
    expect([...t.studentIds!]).toEqual([S1]);
    expect(await code(svc({ type: 'section', role: 'Teacher', studentIds: [] }).viewer(SCHOOL, ctx, 'manage'))).toBe('PEOPLE_TAGS_MANAGE_FORBIDDEN');
    expect(await code(svc({ type: 'student', role: 'Parent', studentIds: [S1] }).viewer(SCHOOL, ctx, 'read'))).toBe('PEOPLE_TAGS_READ_FORBIDDEN');
  });

  it('#2395: a review account reads as a principal but never sees sensitive tags; an unreadable lock hides them too', async () => {
    const scope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', role: 'Principal' }) } as any;
    const withLock = (locked: jest.Mock) => Object.assign(new PeopleViewerService(scope), { isReviewLocked: locked });
    const locked = jest.fn().mockResolvedValue(true);
    expect(await withLock(locked).viewer(SCHOOL, ctx, 'read')).toEqual({ role: 'Principal', seesSensitive: false, studentIds: undefined });
    expect(locked).toHaveBeenCalledWith('j');
    expect((await withLock(jest.fn().mockResolvedValue(false)).viewer(SCHOOL, ctx, 'read')).seesSensitive).toBe(true);
  });
});


describe('guardian and staff tags', () => {
  const G1 = 'cccccccc-0000-4000-8000-000000000001';
  const G2 = 'cccccccc-0000-4000-8000-000000000002';
  const T1 = 'dddddddd-0000-4000-8000-000000000001';
  const T2 = 'dddddddd-0000-4000-8000-000000000002';

  it('tags an active guardian contact and a staff member at the school; others are not found', async () => {
    const { tags, audit } = build({
      tags: [tag(TAG)],
      contacts: [{ entityType: 'CONTACT', contactId: G1, isActive: true }, { entityType: 'CONTACT', contactId: G2, isActive: false }],
      staff: [T1],
    });
    const g = await tags.updateTagMembers(SCHOOL, TAG, { personType: 'guardian', add: [G1, G2] }, ctx);
    expect(g).toMatchObject({ added: 1, notFound: [G2] });
    expect(audit.commit.mock.calls[0][2][0].Put.Item.entityKey).toBe(`TAG_ASSIGN#${SCHOOL}#guardian#${G1}#${TAG}`);
    const t = await tags.updateTagMembers(SCHOOL, TAG, { personType: 'staff', add: [T1, T2], dryRun: true }, ctx);
    expect(t).toMatchObject({ added: 1, notFound: [T2] });
  });

  it('a teacher sees only student holders, and cannot read a guardian\'s or staff member\'s tags', async () => {
    const opts = { tags: [tag(TAG)], holds: { [TAG]: [hold(TAG, S1), hold(TAG, G1, { personType: 'guardian' }), hold(TAG, T1, { personType: 'staff' })] }, contacts: [{ entityType: 'CONTACT', contactId: G1, isActive: true }] };
    const teacher = build(opts, { role: 'Teacher', seesSensitive: false, studentIds: new Set([S1]) });
    expect((await teacher.tags.listTagMembers(SCHOOL, TAG, ctx)).items.map((m) => m.personId)).toEqual([S1]);
    expect(await code(teacher.tags.personTags(SCHOOL, 'guardian', G1, ctx))).toBe('PERSON_NOT_FOUND');
    const office = build(opts);
    expect((await office.tags.listTagMembers(SCHOOL, TAG, ctx)).total).toBe(3);
    office.ddb.query.mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({
      items: prefix === `TAG_ASSIGN#${SCHOOL}#guardian#${G1}#` ? [hold(TAG, G1, { personType: 'guardian' })] : [],
    }));
    office.ddb.batchGetItems.mockImplementation(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      keys[0].entityKey.startsWith('CONTACT#') ? [{ entityType: 'CONTACT', contactId: G1, isActive: true }] : [tag(TAG)]);
    expect((await office.tags.personTags(SCHOOL, 'guardian', G1, ctx)).items.map((t) => t.tagId)).toEqual([TAG]);
  });
});

describe('review follow-ups on #2051', () => {
  const teacher = { role: 'Teacher', seesSensitive: false, studentIds: new Set([S1]) };

  it('a static group shows a teacher only the member ids in their scope', async () => {
    const { groups } = build({ item: { entityType: 'PEOPLE_GROUP', entityKey: `GROUP#${SCHOOL}#g1`, groupId: 'g1', schoolId: SCHOOL, name: 'Bus', kind: 'static', memberIds: [S1, S2], isActive: true, version: 1 } }, teacher);
    expect((await groups.getGroup(SCHOOL, 'g1', ctx)).memberIds).toEqual([S1]);
  });

  it('a manager with a limited scope cannot untag a student outside it', async () => {
    const { tags, audit } = build({ tags: [tag(TAG)], students: [student(S1), student(S2)], holds: { [TAG]: [hold(TAG, S1), hold(TAG, S2)] } }, { role: 'Staff', seesSensitive: false, studentIds: new Set([S1]) });
    const r = await tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', remove: [S1, S2] }, ctx);
    expect(r).toMatchObject({ removed: 1, notTagged: 1 });
    expect(audit.commit.mock.calls[0][2][0].Delete.Key.entityKey).toBe(`TAG_ASSIGN#${SCHOOL}#student#${S1}#${TAG}`);
  });

  it('a hold that starts in the future is not shown as a current tag', async () => {
    const { tags, ddb } = build({ tags: [tag(TAG)] });
    ddb.query.mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({
      items: prefix.startsWith('TAG_ASSIGN#') ? [hold(TAG, S1, { startDate: '2999-01-01' })] : [],
    }));
    ddb.batchGetItems.mockResolvedValue([tag(TAG)]);
    expect((await tags.studentTags(SCHOOL, S1, ctx)).items).toEqual([]);
  });

  it('a soft-deleted student cannot be tagged', async () => {
    const { tags } = build({ tags: [tag(TAG)], students: [student(S1, { status: 'inactive' })] });
    const r = await tags.updateTagMembers(SCHOOL, TAG, { personType: 'student', add: [S1], dryRun: true }, ctx);
    expect(r.notFound).toEqual([S1]);
  });
});

describe('tag name claims', () => {
  it('a create writes the name claim in the same transaction, and a lost race is a name-taken 409', async () => {
    const { tags, audit } = build({ tags: [] });
    await tags.createTag(SCHOOL, { name: ' Boarder ' } as any, ctx);
    const claim = audit.commit.mock.calls[0][2][1].Put;
    expect(claim.Item).toMatchObject({ entityKey: `TAG_NAME#${SCHOOL}#boarder`, entityType: 'PEOPLE_TAG_NAME' });
    expect(claim.ConditionExpression).toBe('attribute_not_exists(entityKey)');

    audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(tags.createTag(SCHOOL, { name: 'Boarder' } as any, ctx))).toBe('PEOPLE_TAG_NAME_TAKEN');
  });

  it('a rename moves the claim; a rename that only changes case keeps it', async () => {
    const { tags, audit } = build({ tags: [tag(TAG)] });
    await tags.updateTag(SCHOOL, TAG, { name: 'Hostel' } as any, ctx);
    const tx = audit.commit.mock.calls[0][2];
    expect(tx[1].Delete.Key.entityKey).toBe(`TAG_NAME#${SCHOOL}#boarder`);
    expect(tx[2].Put.Item.entityKey).toBe(`TAG_NAME#${SCHOOL}#hostel`);
    audit.commit.mockClear();
    await tags.updateTag(SCHOOL, TAG, { name: 'BOARDER' } as any, ctx);
    expect(audit.commit.mock.calls[0][2]).toHaveLength(1);
  });

  it('a cancelled rename is name-taken when another tag holds the new name, else a version conflict', async () => {
    const { tags, audit, ddb } = build({ tags: [tag(TAG)] });
    audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    const getItem = ddb.getItem.getMockImplementation();
    ddb.getItem.mockImplementation(async (c: unknown, t: string, key: string) => (key.startsWith('TAG_NAME#') ? { tagId: 'other' } : getItem(c, t, key)));
    expect(await code(tags.updateTag(SCHOOL, TAG, { name: 'Hostel' } as any, ctx))).toBe('PEOPLE_TAG_NAME_TAKEN');
    ddb.getItem.mockImplementation(getItem);
    expect(await code(tags.updateTag(SCHOOL, TAG, { name: 'Hostel' } as any, ctx))).toBe('PEOPLE_TAG_VERSION_CONFLICT');
  });
});

describe('legacy tag name claims', () => {
  it('a create first writes the missing claims of existing tags, conditioned', async () => {
    const { tags, ddb, audit } = build({ tags: [tag(TAG), tag(SECRET)] });
    ddb.batchGetItems.mockResolvedValue([{ entityKey: `TAG_NAME#${SCHOOL}#welfare` }]);
    await tags.createTag(SCHOOL, { name: 'Hostel' } as any, ctx);
    expect(ddb.putItem).toHaveBeenCalledTimes(1);
    const [, item, condition] = ddb.putItem.mock.calls[0];
    expect(item).toMatchObject({ entityKey: `TAG_NAME#${SCHOOL}#boarder`, entityType: 'PEOPLE_TAG_NAME', tagId: TAG });
    expect(condition).toBe('attribute_not_exists(entityKey)');
    expect(audit.commit).toHaveBeenCalled();
  });

  it('a claim another request wrote first is ignored; other errors fail the create', async () => {
    const { tags, ddb } = build({ tags: [tag(TAG)] });
    ddb.batchGetItems.mockResolvedValue([]);
    ddb.putItem.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    expect(await code(tags.createTag(SCHOOL, { name: 'Hostel' } as any, ctx))).toBe('ok');
    ddb.putItem.mockRejectedValueOnce(new Error('boom'));
    expect(await code(tags.createTag(SCHOOL, { name: 'Day' } as any, ctx))).toBe('boom');
  });

  it('a rename backfills the other tags\' claims, not its own', async () => {
    const OTHER = 'bbbbbbbb-0000-4000-8000-000000000009';
    const { tags, ddb } = build({ tags: [tag(TAG), tag(OTHER, { name: 'Day' })] });
    ddb.batchGetItems.mockResolvedValue([]);
    await tags.updateTag(SCHOOL, TAG, { name: 'Hostel' } as any, ctx);
    expect(ddb.putItem.mock.calls.map((c: any[]) => c[1].entityKey)).toEqual([`TAG_NAME#${SCHOOL}#day`]);
  });
});
