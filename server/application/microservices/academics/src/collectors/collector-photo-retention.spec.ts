import { documentKey, newOutboxItem, thumbnailKey } from '@app/common-utils';
import { COLLECTOR_PHOTO_CHECK, CollectorPhotoRetention, photoCheckItem, type CollectorPhotoCheck } from './collector-photo-retention';

const TENANT = '11111111-0000-4000-8000-000000000001';
const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHILD = 'dddddddd-0000-4000-8000-000000000001';
const PHOTO = '99999999-0000-4000-8000-000000000001';
const OTHER_PHOTO = '99999999-0000-4000-8000-000000000002';
const COLLECTOR = 'eeeeeeee-0000-4000-8000-000000000001';

const keyOf = (ownerType: string, documentId: string) => documentKey({ tenantId: TENANT, schoolId: SCHOOL, ownerType, ownerId: CHILD, documentId, version: 1 });
const MINE = keyOf('collector', PHOTO);
const OTHERS = [keyOf('collector', OTHER_PHOTO), keyOf('student', PHOTO), keyOf('staff', PHOTO), `${MINE}-copy`];

const collector = (over: object = {}) => ({
  tenantId: TENANT, entityKey: `COLLECTOR#${SCHOOL}#${CHILD}#${COLLECTOR}`, collectorId: COLLECTOR, schoolId: SCHOOL, studentId: CHILD, kind: 'standing', isActive: true,
  photoVersion: PHOTO, photoKey: MINE, updatedAt: '2026-10-01T00:00:00.000Z', ...over,
});
const child = (over: object = {}) => ({ studentId: CHILD, status: 'active', primarySchoolId: SCHOOL, ...over });

/** A versioned bucket: the original has the upload and the scanner's rewrite, beside other people's files. */
function bucket() {
  const versions = [MINE, MINE, thumbnailKey(MINE)!, ...OTHERS].map((Key, i) => ({ Key, VersionId: `v${i}` }));
  const send = jest.fn(async (command: any) => {
    const { input } = command;
    if (command.constructor.name === 'ListObjectVersionsCommand') return { Versions: versions.filter((v) => v.Key.startsWith(input.Prefix)), IsTruncated: false };
    const i = versions.findIndex((v) => v.Key === input.Key && v.VersionId === input.VersionId);
    if (i >= 0) versions.splice(i, 1);
    return {};
  });
  return { send, keys: () => versions.map((v) => v.Key) };
}

function setup(opts: { rows?: object[]; student?: object | null } = {}) {
  process.env.DOCUMENTS_BUCKET = 'docs';
  const s3 = bucket();
  const puts: any[] = [];
  const ddb: any = {
    getSystemClient: () => ({}),
    getTableName: () => 't',
    getItem: jest.fn(async () => (opts.student === undefined ? child() : opts.student)),
    query: jest.fn(async () => ({ items: opts.rows ?? [] })),
    putItem: jest.fn(async (_c: unknown, item: unknown) => { puts.push(item); }),
  };
  const audit: any = { commit: jest.fn(async () => 'committed') };
  const run = (payload: Partial<CollectorPhotoCheck> = {}, now = '2027-01-05T00:00:00.000Z') =>
    new CollectorPhotoRetention(ddb, audit, s3 as never, () => new Date(now))
      .handle(newOutboxItem(TENANT, COLLECTOR_PHOTO_CHECK, { schoolId: SCHOOL, studentId: CHILD, photoUploadId: PHOTO, ...payload }));
  return { run, s3, ddb, audit, puts };
}

describe('collector photo retention (30 days)', () => {
  const removed = collector({ isActive: false, updatedAt: '2026-12-01T00:00:00.000Z' });

  it('30 days after removal, deletes every version of the file and its thumbnail, clears the record and audits it', async () => {
    const { run, s3, audit } = setup({ rows: [removed] });
    await run();
    expect(s3.keys()).toEqual(OTHERS);
    const [, ctx, items, events] = audit.commit.mock.calls[0];
    expect(ctx).toMatchObject({ tenantId: TENANT, userId: 'system' });
    expect(items[0].Update).toMatchObject({ Key: { tenantId: TENANT, entityKey: removed.entityKey }, UpdateExpression: 'REMOVE photoKey, photoVersion' });
    expect(events[0]).toMatchObject({ action: 'STUDENT_COLLECTOR_PHOTO_DELETED', target: { id: COLLECTOR } });
  });

  it('keeps everything before 30 days, while the collector may still come, and checks again', async () => {
    for (const rows of [[collector({ isActive: false, updatedAt: '2026-12-20T00:00:00.000Z' })], [collector()], [collector({ kind: 'dated', validOn: ['2027-01-09'] })]]) {
      const { run, s3, puts } = setup({ rows });
      await run();
      expect(s3.send).not.toHaveBeenCalled();
      expect(puts).toHaveLength(1);
      expect(puts[0]).toMatchObject({ kind: COLLECTOR_PHOTO_CHECK, status: 'pending', payload: { photoUploadId: PHOTO } });
      expect(Date.parse(puts[0].nextAttemptAt)).toBeGreaterThan(Date.parse('2027-01-05T00:00:00.000Z'));
      expect(Date.parse(puts[0].nextAttemptAt)).toBeLessThanOrEqual(Date.parse('2027-01-12T00:00:00.000Z'));
    }
  });

  it('counts from the last named day, the day the student left, or when the row was found gone', async () => {
    const cases = [
      setup({ rows: [collector({ kind: 'dated', validOn: ['2026-12-01'] })] }),
      setup({ rows: [collector()], student: child({ status: 'withdrawn', withdrawalDate: '2026-12-01' }) }),
      setup({ rows: [collector()], student: child({ primarySchoolId: 'another', withdrawalDate: '2026-12-01' }) }),
    ];
    for (const c of cases) { await c.run(); expect(c.s3.keys()).toEqual(OTHERS); }
    const expired = setup({ rows: [] });
    await expired.run({ lastValidOn: '2026-12-01' });
    expect(expired.s3.keys()).toEqual(OTHERS);
    const unknown = setup({ student: null, rows: [collector()] });
    await unknown.run();
    expect(unknown.s3.send).not.toHaveBeenCalled();
    expect(unknown.puts[0].payload.leftSince).toBe('2027-01-05T00:00:00.000Z');
  });

  it('a staged photo nobody used goes 30 days after it is first found unused', async () => {
    const first = setup();
    await first.run();
    expect(first.puts[0].payload.goneSince).toBe('2027-01-05T00:00:00.000Z');
    const later = setup();
    await later.run({ goneSince: '2027-01-05T00:00:00.000Z' }, '2027-02-04T00:00:00.000Z');
    expect(later.s3.keys()).toEqual(OTHERS);
    expect(later.puts).toHaveLength(0);
  });

  it('cannot reach any other file: the key is built from ids, and a bad id is refused', async () => {
    for (const bad of [{ photoUploadId: `../student/${PHOTO}` }, { studentId: 'x/y' }, { schoolId: '' }]) {
      const { run, s3 } = setup({ rows: [removed] });
      await run(bad);
      expect(s3.send).not.toHaveBeenCalled();
    }
    const { run, s3 } = setup({ rows: [{ ...removed, photoKey: OTHERS[1] }] });
    await run();
    expect(s3.keys()).toEqual(OTHERS);
  });

  it('a check that runs earlier on the day the photo is due schedules another, not itself', async () => {
    const current = photoCheckItem(TENANT, { schoolId: SCHOOL, studentId: CHILD, photoUploadId: PHOTO }, new Date('2027-01-05T10:00:00.000Z'));
    const { ddb, audit, s3, puts } = setup({ rows: [collector({ isActive: false, updatedAt: '2026-12-06T15:00:00.000Z' })] });
    await new CollectorPhotoRetention(ddb, audit, s3 as never, () => new Date('2027-01-05T10:00:00.000Z')).handle(current);
    expect(puts).toHaveLength(1);
    expect(puts[0].nextAttemptAt).toBe('2027-01-05T15:00:00.000Z');
    expect(puts[0].entityKey).not.toBe(current.entityKey);
  });

  it('a failed delete is tried again, and never drops the schedule', async () => {
    const { run, s3, puts, audit } = setup({ rows: [removed] });
    s3.send.mockRejectedValue(new Error('denied'));
    await run();
    expect(audit.commit).not.toHaveBeenCalled();
    expect(puts).toHaveLength(1);
  });
});
