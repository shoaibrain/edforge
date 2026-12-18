import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/entities';
import { buildExamSetupPreview, type PreviewCourse, type PreviewSection } from './exam-setup-preview';
import { presetsFor, resolveMarks } from './exam-setup-presets';
import { ExamSetupPreviewService } from './exam-setup-preview.service';
import { ExamSetupPreviewController } from './exam-setup-preview.controller';
import { examSetupPreviewSchema } from './exam-setup-preview.dto';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const YEAR = '22222222-2222-4222-8222-222222222222';
const OTHER_YEAR = '33333333-3333-4333-8333-333333333333';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const course = (n: number, grades: string[], extra: Partial<PreviewCourse> = {}): PreviewCourse => ({
  courseId: id(n), courseCode: `C${n}`, courseName: `Course ${n}`, gradeLevels: grades, isActive: true, ...extra,
});
const section = (n: number, courseN: number, extra: Partial<PreviewSection> = {}): PreviewSection => ({
  sectionId: id(100 + n), courseId: id(courseN), academicYearId: YEAR, currentEnrollment: 30, ...extra,
});
const marks = resolveMarks({ maxMarks: 100, components: [{ code: 'TH', label: 'Theory', fullMarks: 75 }, { code: 'PR', label: 'Practical', fullMarks: 25 }] }, 35);

describe('exam setup presets (#1865)', () => {
  it('gives PABSON a short unit test and 75 + 25 term papers, GENERIC single papers', () => {
    const pabson = presetsFor('PABSON');
    expect(pabson.find((p) => p.examType === 'unit_test')).toMatchObject({ maxMarks: 25 });
    expect(pabson.find((p) => p.examType === 'terminal')?.components?.map((c) => c.fullMarks)).toEqual([75, 25]);
    expect(presetsFor('GENERIC').every((p) => !p.components)).toBe(true);
    expect(presetsFor(undefined)).toBe(presetsFor('GENERIC'));
  });

  it('every preset splits exactly into its full marks', () => {
    for (const p of [...presetsFor('PABSON'), ...presetsFor('GENERIC')]) {
      if (p.components) expect(p.components.reduce((n, c) => n + c.fullMarks, 0)).toBe(p.maxMarks);
    }
  });

  it('resolves pass marks on the archetype line, per component, and keeps an explicit pass mark', () => {
    expect(marks).toEqual({
      maxMarks: 100,
      passingMarks: 35,
      components: [
        { code: 'TH', label: 'Theory', fullMarks: 75, passMarks: 27 },
        { code: 'PR', label: 'Practical', fullMarks: 25, passMarks: 9 },
      ],
    });
    expect(resolveMarks({ maxMarks: 50, passingMarks: 20 }, 35)).toEqual({ maxMarks: 50, passingMarks: 20 });
  });
});

describe('buildExamSetupPreview (#1865)', () => {
  const base = {
    examType: 'terminal',
    pattern: ['unit_test', 'terminal', 'final'],
    gradeLevels: ['5', '6'],
    enabledGrades: ['4', '5', '6'],
    academicYearId: YEAR,
    marks,
  };

  it('makes one paper per course taught in the grades, sat by that course\'s classes of the year', () => {
    const result = buildExamSetupPreview({
      ...base,
      courses: [course(1, ['5']), course(2, ['5', '6']), course(3, ['4'])],
      sections: [section(1, 1), section(2, 2, { gradeLevel: '5' }), section(3, 2, { gradeLevel: '6', currentEnrollment: 25 }),
        section(4, 2, { gradeLevel: '4' }), section(5, 1, { academicYearId: OTHER_YEAR }), section(6, 3)],
    });
    expect(result.papers.map((p) => [p.courseCode, p.gradeLevels, p.classCount, p.studentCount])).toEqual([
      ['C1', ['5'], 1, 30],
      ['C2', ['5', '6'], 2, 55],
    ]);
    expect(result.totals).toEqual({ papers: 2, grades: 2, classrooms: 3, markEntries: 85 });
    expect(result.byGrade).toEqual([{ grade: '5', paperCount: 2, classCount: 2 }, { grade: '6', paperCount: 1, classCount: 1 }]);
    expect(result.summary).toBe('This creates 2 papers for 2 grades, sat in 3 classrooms; marks out of 100 (Theory 75 + Practical 25), pass mark 35.');
    expect(result.warnings).toEqual([]);
  });

  it('leaves out archived and deleted courses, including a legacy string flag', () => {
    const result = buildExamSetupPreview({
      ...base,
      courses: [course(1, ['5'], { archived: true }), course(2, ['5'], { isActive: false }), course(3, ['5'], { isActive: 'false' }), course(4, ['5'], { isActive: 'true' })],
      sections: [section(1, 4)],
    });
    expect(result.papers.map((p) => p.courseCode)).toEqual(['C4']);
  });

  it('keeps only the chosen courses and names the ones that are not taught in these grades', () => {
    const result = buildExamSetupPreview({
      ...base,
      courses: [course(1, ['5']), course(2, ['6']), course(3, ['4'])],
      sections: [section(1, 1), section(2, 2)],
      courseIds: [id(2), id(3)],
    });
    expect(result.papers.map((p) => p.courseCode)).toEqual(['C2']);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'COURSE_NOT_IN_GRADES', meta: { courseIds: [id(3)] } }));
  });

  it('warns about an exam type outside the pattern, a grade the school does not run, an empty grade and a course with no class', () => {
    const result = buildExamSetupPreview({
      ...base,
      examType: 'pre_board',
      gradeLevels: ['5', '6', '9'],
      courses: [course(1, ['5'])],
      sections: [],
    });
    expect(result.examTypeAllowed).toBe(false);
    expect(result.warnings.map((w) => w.code)).toEqual(['EXAM_TYPE_NOT_IN_PATTERN', 'GRADE_NOT_ENABLED', 'COURSE_HAS_NO_CLASSES', 'GRADE_HAS_NO_COURSES']);
    expect(result.warnings.find((w) => w.code === 'GRADE_HAS_NO_COURSES')?.meta).toEqual({ gradeLevels: ['6'] });
    expect(result.summary).toBe('This creates 1 paper for 1 grade, sat in 0 classrooms; marks out of 100 (Theory 75 + Practical 25), pass mark 35.');
  });

  it('accepts any exam type when the archetype is unknown', () => {
    const result = buildExamSetupPreview({ ...base, pattern: null, examType: 'monthly_test', courses: [], sections: [] });
    expect(result.examTypeAllowed).toBe(true);
  });
});

describe('the preview body', () => {
  const body = { schoolId: SCHOOL, academicYearId: YEAR, examType: 'terminal', gradeLevels: ['5'] };

  it('needs components to sum to maxMarks, a pass mark within it and unique codes', () => {
    expect(examSetupPreviewSchema.safeParse({ ...body, maxMarks: 100, components: [{ code: 'TH', label: 'Theory', fullMarks: 70 }] }).success).toBe(false);
    expect(examSetupPreviewSchema.safeParse({ ...body, components: [{ code: 'TH', label: 'Theory', fullMarks: 100 }] }).success).toBe(false);
    expect(examSetupPreviewSchema.safeParse({ ...body, maxMarks: 50, passingMarks: 60 }).success).toBe(false);
    expect(examSetupPreviewSchema.safeParse({ ...body, maxMarks: 100, components: [{ code: 'th', label: 'A', fullMarks: 50 }, { code: 'TH', label: 'B', fullMarks: 50 }] }).success).toBe(false);
    expect(examSetupPreviewSchema.safeParse({ ...body, maxMarks: 100, components: [{ code: 'TH', label: 'Theory', fullMarks: 75 }, { code: 'PR', label: 'Practical', fullMarks: 25 }] }).success).toBe(true);
  });

  it('refuses unknown fields and an exam type outside the enum', () => {
    expect(examSetupPreviewSchema.safeParse({ ...body, tenantId: 'x' }).success).toBe(false);
    expect(examSetupPreviewSchema.safeParse({ ...body, examType: 'quiz' }).success).toBe(false);
  });
});

describe('ExamSetupPreviewService (#1865)', () => {
  const context: RequestContext = { userId: 'u-1', tenantId: 'tenant-1', jwtToken: 'jwt' } as RequestContext;
  const flagsOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadExamSetupPreview: 'on' } }); };
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  const build = (rows: { courses?: unknown[]; sections?: unknown[] } = {}, archetype: string | null = 'PABSON') => {
    const db = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockImplementation(async (_c: unknown, _i: string, _pk: string, sk: string) =>
        ({ items: (sk === 'COURSE#' ? rows.courses : rows.sections) ?? [], hasMore: false })),
      putItem: jest.fn(),
      updateItem: jest.fn(),
    };
    const identity = {
      getSchool: jest.fn().mockResolvedValue({ schoolId: SCHOOL, enabledGradeLevels: ['5', '6'] }),
      getAcademicYear: jest.fn().mockResolvedValue({ yearId: YEAR }),
    };
    const service = new ExamSetupPreviewService(db as any, identity as any);
    (service as any).metadataReader = { getArchetype: jest.fn().mockResolvedValue(archetype ?? undefined) };
    return { service, db, identity };
  };
  const dto = { schoolId: SCHOOL, academicYearId: YEAR, examType: 'terminal' as const, gradeLevels: ['5'] };

  it('is 404 EXAM_SETUP_PREVIEW_DISABLED while the flag is off, before any read', async () => {
    const { service, db, identity } = build();
    await expect(service.preview(dto, context)).rejects.toMatchObject({ response: { code: 'EXAM_SETUP_PREVIEW_DISABLED' } });
    await expect(service.presets(SCHOOL, context)).rejects.toBeInstanceOf(NotFoundException);
    expect(identity.getSchool).not.toHaveBeenCalled();
    expect(db.getClient).not.toHaveBeenCalled();
  });

  it('turns on for one tenant only', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { 'acadExamSetupPreview@tenant:tenant-2': 'on' } });
    const { service } = build();
    await expect(service.preview(dto, context)).rejects.toMatchObject({ response: { code: 'EXAM_SETUP_PREVIEW_DISABLED' } });
  });

  it('previews from the tenant\'s own school rows with the archetype preset and writes nothing', async () => {
    flagsOn();
    const { service, db } = build({
      courses: [course(1, ['5'])],
      sections: [{ ...section(1, 1), isActive: true, status: 'active' }, { ...section(2, 1), isActive: true, status: 'closed' }, { ...section(3, 1), isActive: 'true' }],
    });
    const result = await service.preview(dto, context);
    expect(result.presetId).toBe('pabson-terminal');
    expect(result.marks).toMatchObject({ maxMarks: 100, passingMarks: 35 });
    expect(result.totals).toMatchObject({ papers: 1, classrooms: 2 });
    for (const call of db.queryGSI.mock.calls) expect(call[2]).toBe(`TENANT#tenant-1#SCHOOL#${SCHOOL}`);
    expect(db.queryGSI.mock.calls.find((c) => c[3] === 'SECTION#')?.[6]).toEqual({ ':entityType': 'SECTION', ':yearId': YEAR });
    expect(db.putItem).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('uses explicit marks over the preset', async () => {
    flagsOn();
    const { service } = build();
    const result = await service.preview({ ...dto, maxMarks: 50, passingMarks: 20 }, context);
    expect(result.presetId).toBeNull();
    expect(result.marks).toEqual({ maxMarks: 50, passingMarks: 20 });
  });

  it('refuses an unknown preset, a school the caller cannot read and a year of another school', async () => {
    flagsOn();
    const a = build();
    await expect(a.service.preview({ ...dto, presetId: 'generic-final' }, context)).rejects.toMatchObject({ response: { code: 'EXAM_SETUP_PRESET_NOT_FOUND' } });
    const b = build();
    b.identity.getSchool.mockRejectedValue({ status: 404 });
    await expect(b.service.preview(dto, context)).rejects.toMatchObject({ response: { code: 'SCHOOL_NOT_FOUND' } });
    expect(b.db.getClient).not.toHaveBeenCalled();
    const c = build();
    c.identity.getAcademicYear.mockResolvedValue(null);
    await expect(c.service.preview({ ...dto, academicYearId: OTHER_YEAR }, context)).rejects.toMatchObject({ response: { code: 'ACADEMIC_YEAR_NOT_FOUND' } });
    expect(c.identity.getAcademicYear).toHaveBeenCalledWith(SCHOOL, OTHER_YEAR, context);
    expect(c.db.getClient).not.toHaveBeenCalled();
  });

  it('lists only the presets the archetype\'s exam pattern allows, with pass marks', async () => {
    flagsOn();
    const { service } = build({}, 'GENERIC');
    const result = await service.presets(SCHOOL, context);
    expect(result.archetype).toBe('GENERIC');
    expect(result.presets.map((p) => p.examType)).toEqual(['unit_test', 'terminal', 'final']);
    expect(result.presets.every((p) => typeof p.passingMarks === 'number')).toBe(true);
  });

  it('degrades to every exam type and the national pass line without an archetype', async () => {
    flagsOn();
    const { service } = build({}, null);
    const result = await service.preview({ ...dto, examType: 'monthly_test' }, context);
    expect(result.examTypeAllowed).toBe(true);
    expect(result.marks).toEqual({ maxMarks: 100, passingMarks: 35 });
  });
});

describe('ExamSetupPreviewController guards (#1865)', () => {
  it('runs JWT and permission guards on every route: exams:view for presets, exams:create for the preview', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ExamSetupPreviewController)).toEqual([JwtAuthGuard, PermissionGuard]);
    const proto = ExamSetupPreviewController.prototype;
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.presets)).toEqual({ resource: 'exams', action: 'view' });
    expect(Reflect.getMetadata(PERMISSION_KEY, proto.preview)).toEqual({ resource: 'exams', action: 'create' });
  });
});
