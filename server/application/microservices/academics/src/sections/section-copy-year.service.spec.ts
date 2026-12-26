import { NotFoundException } from '@nestjs/common';
import { copyYearSchema, copyYearUndoSchema } from '@aibrains/shared-types';
import { COPY_BUDGET_MS, SectionCopyYearService } from './section-copy-year.service';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const OLD = '22222222-2222-4222-8222-222222222222';
const NEW = '33333333-3333-4333-8333-333333333333';
const COURSE = '44444444-4444-4444-8444-444444444444';
const TEACHER = '55555555-5555-4555-8555-555555555555';
const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const context = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as never;

type Row = Record<string, any>;

function setup(rows: Row[], opts: { failCreateFor?: string; clockStep?: number; mayDelete?: boolean } = {}) {
  const created: Row[] = [];
  const updates: Array<{ key: string; condition?: string }> = [];
  let n = 100;
  const sections = {
    listSections: jest.fn(async (_s: string, _c: unknown, _l: number, _cur: string | undefined, f: { academicYearId: string }) => ({
      items: rows.filter((r) => r.academicYearId === f.academicYearId && r.isActive !== false),
      hasMore: false,
    })),
    createSection: jest.fn(async (dto: Row, _ctx?: unknown, fixed?: { sectionId: string }) => {
      if (dto.sectionNumber === opts.failCreateFor) throw new NotFoundException({ code: 'TEACHER_NOT_FOUND', message: 'gone' });
      const sectionId = fixed?.sectionId ?? id(n++);
      if (rows.some((r) => r.sectionId === sectionId)) throw Object.assign(new Error('taken'), { name: 'ConditionalCheckFailedException' });
      const row = { ...dto, sectionId, version: 1, currentEnrollment: 0, isActive: true };
      rows.push(row);
      created.push(dto);
      return row;
    }),
  };
  const ddb = {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.find((r) => key.endsWith(`#${r.sectionId}`)) ?? null),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, _u: string, _v: unknown, condition?: string) => {
      updates.push({ key, condition });
      const r = rows.find((x) => key.endsWith(`#${x.sectionId}`));
      if (r) { r.isActive = false; r.version += 1; }
      return r;
    }),
  };
  const identity = { checkPermission: jest.fn(async () => ({ allowed: opts.mayDelete ?? true })) };
  const events = { publishSectionDeleted: jest.fn(async () => undefined) };
  const svc = new SectionCopyYearService(ddb as never, sections as never, identity as never, events as never);
  let t = 0;
  (svc as unknown as { now: () => number }).now = () => { const v = t; t += opts.clockStep ?? 0; return v; };
  return { svc, created, updates, sections, ddb, identity, events };
}

const src = (n: number, extra: Row = {}): Row => ({
  sectionId: id(n), schoolId: SCHOOL, academicYearId: OLD, courseId: COURSE, courseName: 'Class 5',
  gradeLevel: '5', sectionNumber: String.fromCharCode(64 + n), maxEnrollment: 40, status: 'active',
  primaryTeacherId: TEACHER, primaryTeacherName: 'Ram', roomId: 'r1', termId: 'old-term', meetings: [{ day: 'SUN' }],
  version: 4, currentEnrollment: 35, isActive: true, ...extra,
});

describe('SectionCopyYearService', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRolloverSections: 'on' } }); });
  afterAll(() => { delete process.env.CORE_FLAGS_JSON; });

  it('is not found while the flag is off', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRolloverSections: 'off' } });
    const { svc, sections } = setup([src(1)]);
    await expect(svc.copyYear(copyYearSchema.parse({ schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW }), context))
      .rejects.toMatchObject({ response: { code: 'ROLLOVER_SECTIONS_OFF' } });
    expect(sections.listSections).not.toHaveBeenCalled();
  });

  it('dry run proposes each classroom with its teacher and writes nothing', async () => {
    const rows = [src(1), src(2), { ...src(1), sectionId: id(9), academicYearId: NEW, version: 1 }];
    const { svc, sections } = setup(rows);
    const out = await svc.copyYear(copyYearSchema.parse({ schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW }), context);
    expect(sections.createSection).not.toHaveBeenCalled();
    expect(out.proposal).toEqual([
      expect.objectContaining({ sourceSectionId: id(1), sectionNumber: 'A', action: 'exists', existingSectionId: id(9), teacherId: TEACHER, teacherName: 'Ram' }),
      expect.objectContaining({ sourceSectionId: id(2), sectionNumber: 'B', action: 'create', teacherId: TEACHER }),
    ]);
  });

  it('makes picked classrooms in the new year, keeping the teacher only when asked, never the term or timetable', async () => {
    const { svc, created } = setup([src(1), src(2)]);
    const out = await svc.copyYear(copyYearSchema.parse({
      schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, dryRun: false,
      sections: [{ sourceSectionId: id(1), keepTeacher: true }, { sourceSectionId: id(2) }],
    }), context);
    expect(out.created.map((c) => c.keptTeacher)).toEqual([true, false]);
    expect(created[0]).toMatchObject({ academicYearId: NEW, courseId: COURSE, sectionNumber: 'A', maxEnrollment: 40, roomId: 'r1', primaryTeacherId: TEACHER });
    expect(created[1].primaryTeacherId).toBeUndefined();
    for (const dto of created) {
      expect(dto).not.toHaveProperty('termId');
      expect(dto).not.toHaveProperty('meetings');
      expect(dto).not.toHaveProperty('currentEnrollment');
    }
  });

  it('a retry converges: classrooms already made come back as existing', async () => {
    const rows = [src(1)];
    const { svc, sections } = setup(rows);
    const body = copyYearSchema.parse({ schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, dryRun: false, sections: [{ sourceSectionId: id(1) }] });
    const first = await svc.copyYear(body, context);
    const second = await svc.copyYear(body, context);
    expect(first.created).toHaveLength(1);
    expect(second.created).toHaveLength(0);
    expect(second.existing).toEqual([{ sourceSectionId: id(1), sectionId: first.created[0].sectionId }]);
    expect(sections.createSection).toHaveBeenCalledTimes(1);
  });

  it('two copies at once make each classroom once and both succeed', async () => {
    const rows = [src(1), src(2)];
    const { svc } = setup(rows);
    const body = copyYearSchema.parse({
      schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, dryRun: false,
      sections: [{ sourceSectionId: id(1) }, { sourceSectionId: id(2) }],
    });
    const [a, b] = await Promise.all([svc.copyYear(body, context), svc.copyYear(body, context)]);
    expect(rows.filter((r) => r.academicYearId === NEW)).toHaveLength(2);
    expect([...a.failed, ...b.failed]).toEqual([]);
    expect([...a.created, ...b.created]).toHaveLength(2);
    expect([...a.existing, ...b.existing].map((e) => e.sectionId).sort())
      .toEqual([...a.created, ...b.created].map((c) => c.sectionId).sort());
  });

  it('a copy that was undone is made again under a new id, and the retired one is left as it was', async () => {
    const rows = [src(1)];
    const { svc } = setup(rows);
    const body = copyYearSchema.parse({ schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, dryRun: false, sections: [{ sourceSectionId: id(1) }] });
    const first = (await svc.copyYear(body, context)).created[0].sectionId;
    await svc.undo(copyYearUndoSchema.parse({ schoolId: SCHOOL, toYearId: NEW, sectionIds: [first] }), context);
    const again = await svc.copyYear(body, context);
    expect(again.created[0].sectionId).not.toBe(first);
    expect(rows.find((r) => r.sectionId === first)).toMatchObject({ isActive: false });
  });

  it('reports a classroom of another year and a failed create without stopping the rest', async () => {
    const { svc } = setup([src(1), src(2)], { failCreateFor: 'A' });
    const out = await svc.copyYear(copyYearSchema.parse({
      schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, dryRun: false,
      sections: [{ sourceSectionId: id(1) }, { sourceSectionId: id(7) }, { sourceSectionId: id(2) }],
    }), context);
    expect(out.failed).toEqual([
      { sourceSectionId: id(1), code: 'TEACHER_NOT_FOUND', message: 'gone' },
      expect.objectContaining({ sourceSectionId: id(7), code: 'SOURCE_SECTION_NOT_IN_YEAR' }),
    ]);
    expect(out.created).toHaveLength(1);
  });

  it('hands back the rest in remaining when the time budget runs out', async () => {
    const { svc } = setup([src(1), src(2), src(3)], { clockStep: COPY_BUDGET_MS / 2 + 1 });
    const out = await svc.copyYear(copyYearSchema.parse({
      schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, dryRun: false,
      sections: [1, 2, 3].map((n) => ({ sourceSectionId: id(n) })),
    }), context);
    expect(out.created.length + out.remaining.length).toBe(3);
    expect(out.remaining.length).toBeGreaterThan(0);
  });

  it('refuses a body that copies a year onto itself or commits without picks', () => {
    expect(copyYearSchema.safeParse({ schoolId: SCHOOL, fromYearId: OLD, toYearId: OLD }).success).toBe(false);
    expect(copyYearSchema.safeParse({ schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, dryRun: false }).success).toBe(false);
    expect(copyYearSchema.safeParse({ schoolId: SCHOOL, fromYearId: OLD, toYearId: NEW, extra: 1 }).success).toBe(false);
  });

  describe('undo', () => {
    it('retires unedited empty classrooms of the new year and refuses the rest', async () => {
      const rows = [
        { ...src(1), sectionId: id(11), academicYearId: NEW, version: 1, currentEnrollment: 0 },
        { ...src(2), sectionId: id(12), academicYearId: NEW, version: 1, currentEnrollment: 3 },
        { ...src(3), sectionId: id(13), academicYearId: NEW, version: 2, currentEnrollment: 0 },
        { ...src(4), sectionId: id(14), academicYearId: OLD, version: 1, currentEnrollment: 0 },
      ];
      const { svc, updates } = setup(rows);
      const out = await svc.undo(copyYearUndoSchema.parse({ schoolId: SCHOOL, toYearId: NEW, sectionIds: [id(11), id(12), id(13), id(14), id(15)] }), context);
      expect(out.retired).toEqual([id(11), id(15)]);
      expect(out.refused.map((r) => [r.sectionId, r.code])).toEqual([
        [id(12), 'SECTION_HAS_STUDENTS'], [id(13), 'SECTION_EDITED'], [id(14), 'SECTION_OTHER_YEAR'],
      ]);
      expect(updates).toHaveLength(1);
      expect(updates[0].condition).toContain('#v = :first');
    });

    it('needs scheduling:delete at the school, like DELETE /sections/:id, and writes nothing without it', async () => {
      const rows = [{ ...src(1), sectionId: id(11), academicYearId: NEW, version: 1, currentEnrollment: 0 }];
      const { svc, identity, ddb } = setup(rows, { mayDelete: false });
      await expect(svc.undo(copyYearUndoSchema.parse({ schoolId: SCHOOL, toYearId: NEW, sectionIds: [id(11)] }), { ...context as object, role: 'Principal' } as never))
        .rejects.toMatchObject({ status: 403 });
      expect(identity.checkPermission).toHaveBeenCalledWith('u1', 'scheduling', 'delete', SCHOOL, expect.anything());
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    it('a tenant admin needs no extra check, and each retired classroom publishes SectionDeleted', async () => {
      const rows = [{ ...src(1), sectionId: id(11), academicYearId: NEW, version: 1, currentEnrollment: 0 }];
      const { svc, identity, events } = setup(rows, { mayDelete: false });
      await svc.undo(copyYearUndoSchema.parse({ schoolId: SCHOOL, toYearId: NEW, sectionIds: [id(11)] }), { ...context as object, role: 'TenantAdmin' } as never);
      expect(identity.checkPermission).not.toHaveBeenCalled();
      expect(events.publishSectionDeleted).toHaveBeenCalledWith('t1', id(11), COURSE, SCHOOL);
    });

    it('a classroom changed between the read and the write is refused, not retired', async () => {
      const rows = [{ ...src(1), sectionId: id(11), academicYearId: NEW, version: 1, currentEnrollment: 0 }];
      const { svc, ddb } = setup(rows);
      ddb.updateItem.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
      const out = await svc.undo(copyYearUndoSchema.parse({ schoolId: SCHOOL, toYearId: NEW, sectionIds: [id(11)] }), context);
      expect(out).toEqual({ retired: [], refused: [expect.objectContaining({ sectionId: id(11), code: 'SECTION_CHANGED' })] });
    });
  });
});
