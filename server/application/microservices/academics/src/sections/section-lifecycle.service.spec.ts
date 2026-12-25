import type { RequestContext } from '../common/entities/base.entity';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { SectionLifecycleService } from './section-lifecycle.service';

const ctx = { userId: 'u1', tenantId: 't1', jwtToken: 'jwt', email: 'op@school.test' } as RequestContext;
const SECTION = 'SECTION#school-1#s1';
const section = (o: object = {}) => ({
  sectionId: 's1', entityKey: SECTION, schoolId: 'school-1', courseId: 'c1', academicYearId: 'y1', sectionNumber: 'A',
  primaryTeacherId: 't', maxEnrollment: 30, currentEnrollment: 3, isActive: true, version: 4, createdAt: 'x', updatedAt: 'x', ...o,
});
const target = (o: object = {}) => section({ sectionId: 's2', entityKey: 'SECTION#school-1#s2', currentEnrollment: 10, ...o });
const member = (studentId: string) => ({ studentId, sectionId: 's1', schoolId: 'school-1', isActive: true });

function setup(rows: Record<string, object | null>, roster = [member('a'), member('b'), member('c')]) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('tbl'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    queryGSI: jest.fn().mockResolvedValue({ items: roster, hasMore: false }),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const scope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isSectionInScope: jest.fn().mockReturnValue(true) };
  const enrollment = {
    moveStudent: jest.fn().mockResolvedValue({}),
    today: jest.fn().mockResolvedValue(new Date().toISOString().slice(0, 10)),
    endAssociationItems: jest.fn((_c, _s, _sec, studentId: string, end: { reason: string }) => [{ Update: { Key: { entityKey: `SEC_ENROLL#school-1#s1#${studentId}` }, reason: end.reason } }, { Update: 'counter' }]),
  };
  const service = new SectionLifecycleService(db as never, scope as never, new AcademicAuditService(db as never), enrollment as never);
  return { db, enrollment, service };
}

describe('close a classroom (ACAD-3.B06)', () => {
  it('marks it closed with its audit row, moves the listed students, then ends the rest in one audited batch', async () => {
    const { db, enrollment, service } = setup({ [SECTION]: section(), 'SECTION#school-1#s2': target() });
    const out = await service.close('s1', 'school-1', {
      reason: 'merged', endDate: '2026-11-10', note: 'Merged into B', moves: [{ studentIds: ['a'], toSectionId: 's2' }], endRemaining: true,
    }, ctx);
    expect(out).toMatchObject({ moved: 1, ended: 2 });

    const [closeTx, endTx] = db.transactWrite.mock.calls.map((c) => c[1]);
    expect(closeTx[0].Update).toMatchObject({
      ConditionExpression: 'isActive = :true AND (attribute_not_exists(#status) OR #status <> :closed)',
      ExpressionAttributeValues: expect.objectContaining({ ':endDate': '2026-11-10', ':reason': 'merged' }),
    });
    expect(closeTx[1].Put.Item).toMatchObject({ action: 'SECTION_CLOSED', after: { status: 'closed', endDate: '2026-11-10', closeReason: 'merged' }, reason: 'Merged into B' });
    expect(enrollment.moveStudent).toHaveBeenCalledWith('s1', 'school-1', 'a', { toSectionId: 's2', reason: 'Merged into B', effectiveDate: '2026-11-10' }, ctx, { fromClosingSection: true });
    expect(endTx).toHaveLength(2 + 1 + 2);
    expect(endTx[2].Update).toMatchObject({ ConditionExpression: 'currentEnrollment >= :dec', ExpressionAttributeValues: { ':dec': 2 } });
    expect(endTx.slice(3).map((i: { Put: { Item: { action: string; reason: string } } }) => [i.Put.Item.action, i.Put.Item.reason]))
      .toEqual([['SECTION_STUDENT_DROPPED', 'section_closed'], ['SECTION_STUDENT_DROPPED', 'section_closed']]);
  });

  it('with no last day, closes on the school day', async () => {
    const { db, enrollment, service } = setup({ [SECTION]: section() });
    enrollment.today.mockResolvedValue('2026-01-02');
    await service.close('s1', 'school-1', { reason: 'end_of_year', endRemaining: true }, ctx);
    expect(db.transactWrite.mock.calls[0][1][0].Update.ExpressionAttributeValues[':endDate']).toBe('2026-01-02');
  });

  it('ends at most 40 students per transaction', async () => {
    const roster = Array.from({ length: 85 }, (_, i) => member(`s${i}`));
    const { db, service } = setup({ [SECTION]: section({ currentEnrollment: 85 }) }, roster);
    await service.close('s1', 'school-1', { reason: 'end_of_year', endRemaining: true }, ctx);
    expect(db.transactWrite.mock.calls.slice(1).map((c) => c[1].length)).toEqual([81, 81, 11]);
  });

  it('refuses before any write: students left with endRemaining false, a target of another course or full, a student listed twice or not here', async () => {
    const closeWith = async (rows: Record<string, object | null>, dto: object) => {
      const { db, service } = setup(rows);
      await expect(service.close('s1', 'school-1', { reason: 'merged', endRemaining: true, ...dto } as never, ctx)).rejects.toMatchObject({ response: expect.any(Object) });
      expect(db.transactWrite).not.toHaveBeenCalled();
      return service.close('s1', 'school-1', { reason: 'merged', endRemaining: true, ...dto } as never, ctx).catch((e) => e.response.code);
    };
    const rows = { [SECTION]: section(), 'SECTION#school-1#s2': target() };
    expect(await closeWith(rows, { endRemaining: false })).toBe('SECTION_CLOSE_STUDENTS_REMAIN');
    expect(await closeWith({ ...rows, 'SECTION#school-1#s2': target({ courseId: 'c9' }) }, { moves: [{ studentIds: ['a'], toSectionId: 's2' }] })).toBe('SECTION_MOVE_DIFFERENT_COURSE');
    expect(await closeWith({ ...rows, 'SECTION#school-1#s2': target({ currentEnrollment: 30 }) }, { moves: [{ studentIds: ['a'], toSectionId: 's2' }] })).toBe('SECTION_AT_CAPACITY');
    expect(await closeWith(rows, { moves: [{ studentIds: ['a'], toSectionId: 's2' }, { studentIds: ['a'], toSectionId: 's2' }] })).toBe('SECTION_CLOSE_STUDENT_LISTED_TWICE');
    expect(await closeWith(rows, { moves: [{ studentIds: ['zz'], toSectionId: 's2' }] })).toBe('SECTION_STUDENT_NOT_ENROLLED');
  });

  it('a second close of a closed classroom keeps its first close and only finishes what is left', async () => {
    const closed = section({ status: 'closed', endDate: '2026-11-10', closeReason: 'merged' });
    const { db, enrollment, service } = setup({ [SECTION]: closed, 'SECTION#school-1#s2': target(), 'SEC_ENROLL#school-1#s2#a': { isActive: true } }, [member('c')]);
    const out = await service.close('s1', 'school-1', { reason: 'other', endDate: '2026-11-15', moves: [{ studentIds: ['a'], toSectionId: 's2' }], endRemaining: true }, ctx);
    expect(out).toMatchObject({ moved: 0, ended: 1 });
    expect(enrollment.moveStudent).not.toHaveBeenCalled();
    expect(db.transactWrite).toHaveBeenCalledTimes(1);
    expect(enrollment.endAssociationItems.mock.calls[0][4]).toMatchObject({ endDate: '2026-11-10' });
  });
});

describe('reopen a classroom (ACAD-3.B06)', () => {
  it('reopens a closed classroom with its audit row and clears the close fields', async () => {
    const { db, service } = setup({ [SECTION]: section({ status: 'closed', endDate: '2026-11-10', closeReason: 'merged' }) });
    await service.reopen('s1', 'school-1', { note: 'Closed by mistake' }, ctx);
    const tx = db.transactWrite.mock.calls[0][1];
    expect(tx[0].Update).toMatchObject({ ConditionExpression: '#status = :closed' });
    expect(tx[0].Update.UpdateExpression).toContain('REMOVE closedAt, closedBy, endDate, closeReason');
    expect(tx[1].Put.Item).toMatchObject({ action: 'SECTION_REOPENED', before: { status: 'closed', endDate: '2026-11-10' }, after: { status: 'open' }, reason: 'Closed by mistake' });
  });

  it('refuses to reopen an open classroom', async () => {
    const { service } = setup({ [SECTION]: section() });
    await expect(service.reopen('s1', 'school-1', {}, ctx)).rejects.toMatchObject({ response: { code: 'SECTION_NOT_CLOSED' } });
  });
});
