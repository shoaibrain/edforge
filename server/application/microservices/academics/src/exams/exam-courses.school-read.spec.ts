import { describe, expect, it, jest } from '@jest/globals';
import { NotFoundException } from '@nestjs/common';
import { ExamCoursesService } from './exam-courses.service';
import { RequestContext } from '../common/entities/base.entity';

const A = 'school-a';
const B = 'school-b';
const EXAM_B = 'exam-b';

const teacher: RequestContext = { userId: 'u', tenantId: 't', email: 'x@example.com', role: 'Teacher', jwtToken: 'j' };
const admin: RequestContext = { ...teacher, role: 'TenantAdmin' };

const paperB = { examCourseId: 'p1', examId: EXAM_B, schoolId: B, courseId: 'c1', maxMarks: 100, passingMarks: 40, isActive: true };

function make() {
  const dyn = {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key.startsWith('EXAM#')) return key.includes(B) ? { examId: EXAM_B, schoolId: B, status: 'scheduled' } : null;
      if (key.startsWith('EXAM_COURSE#') || key.includes('p1')) return paperB;
      return null;
    }),
    queryGSI: jest.fn(async () => ({ items: [paperB], hasMore: false })),
  } as any;
  return new ExamCoursesService(dyn, {} as any, { check: async () => undefined } as never);
}

describe('exam papers are read at the checked school', () => {
  it('another school\'s exam papers read as missing', async () => {
    await expect(make().listExamCourses(EXAM_B, teacher, A)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('another school\'s single paper reads as missing', async () => {
    await expect(make().getExamCourse(EXAM_B, 'p1', teacher, A)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a caller who is not a tenant admin must name a school', async () => {
    await expect(make().listExamCourses(EXAM_B, teacher)).rejects.toBeInstanceOf(NotFoundException);
    await expect(make().getExamCourse(EXAM_B, 'p1', teacher)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('the exam\'s own school still reads its papers', async () => {
    const list = await make().listExamCourses(EXAM_B, teacher, B);
    expect(list.items.map(p => p.examCourseId)).toEqual(['p1']);
    await expect(make().getExamCourse(EXAM_B, 'p1', teacher, B)).resolves.toMatchObject({ examCourseId: 'p1' });
  });

  it('a tenant admin without a school reads as before', async () => {
    expect((await make().listExamCourses(EXAM_B, admin)).items).toHaveLength(1);
    await expect(make().getExamCourse(EXAM_B, 'p1', admin)).resolves.toMatchObject({ examCourseId: 'p1' });
  });
});
