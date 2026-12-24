import { describe, expect, it, jest } from '@jest/globals';
import 'reflect-metadata';
import { ClassworkService } from '../classwork/classwork.service';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { DataScopeService } from '../common/services/data-scope.service';
import { CoursesController } from '../courses/courses.controller';
import { EnrollmentController } from '../enrollment/enrollment.controller';

const SCHOOL = 'school-1';
const ctx = { tenantId: 't', userId: 'user-me', email: 'me@example.test', role: 'StandardUser', jwtToken: 'jwt', username: 'user-me' } as never;

describe('school-wide figures', () => {
  it.each([
    ['enrollment summary', EnrollmentController.prototype.getEnrollmentSummary],
    ['course impact', CoursesController.prototype.getCourseImpact],
  ])('%s is for school staff', (_name, handler) => {
    expect(Reflect.getMetadata('__guards__', handler)).toContain(AcademicAggregatesStaffOnlyGuard);
  });
});

describe('classwork list', () => {
  const me = { studentId: 'me', entityType: 'STUDENT', primarySchoolId: SCHOOL, portalUserId: 'user-me' };
  const items = ['published', 'draft', 'scheduled'].map((status, i) => ({ itemId: status, status, sortOrder: i, title: status }));

  const titles = async (role: string) => {
    const ddb = {
      getClient: jest.fn(async () => ({})),
      query: jest.fn(async () => ({ items: [], hasMore: false })),
      queryGSI: jest.fn(async () => ({ items: [me], hasMore: false })),
      getItem: jest.fn(async () => ({ isActive: true, schoolId: SCHOOL })),
    };
    const service = Object.create(ClassworkService.prototype);
    Object.assign(service, {
      dynamoDb: ddb,
      dataScope: new DataScopeService({ getUserRole: jest.fn(async () => ({ role })) } as never, ddb as never),
      logger: { debug() {}, warn() {}, log() {} },
      getClient: async () => ({}),
      queryItems: async () => items,
      queryTopics: async () => [],
    });
    const out = await service.getSectionClasswork('sec-1', SCHOOL, ctx);
    return (out.items as Array<{ title: string }>).map((i) => i.title);
  };

  it('shows a student published work only', async () => {
    await expect(titles('Student')).resolves.toEqual(['published']);
  });

  it('shows staff drafts and scheduled work', async () => {
    await expect(titles('Principal')).resolves.toEqual(['published', 'draft', 'scheduled']);
  });
});
