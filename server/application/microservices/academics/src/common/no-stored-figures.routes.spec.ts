/**
 * Attendance and enrolment figures change the moment someone saves. A browser
 * told to keep them (`max-age`) answers the web app's refetch from its own
 * copy, so the screen shows the figure from before the save.
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import request = require('supertest');
import { AttendanceController } from '../attendance/attendance.controller';
import { DashboardController } from '../dashboard/dashboard.controller';
import { EnrollmentController } from '../enrollment/enrollment.controller';
import { PermissionGuard } from './guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from './guards/academic-aggregates-staff-only.guard';

const anyService = () => new Proxy({}, {
  get: (_t, prop) => (typeof prop !== 'string' || prop === 'then' || prop.startsWith('on') ? undefined : async () => ({})),
});

describe('figures a save changes are never stored by the browser', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const allow = { canActivate: () => true };
    const module = await Test.createTestingModule({ controllers: [AttendanceController, DashboardController, EnrollmentController] })
      .useMocker(anyService)
      .overrideGuard(JwtAuthGuard).useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = { userId: 'u1', tenantId: 't1' };
          return true;
        },
      })
      .overrideGuard(PermissionGuard).useValue(allow)
      .overrideGuard(AcademicAggregatesStaffOnlyGuard).useValue(allow)
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  it.each([
    '/academics/attendance/summary?schoolId=s1&date=2026-12-20',
    '/academics/attendance/summary?schoolId=s1&view=backlog',
    '/academics/attendance/trend?schoolId=s1&startDate=2026-12-01&endDate=2026-12-20',
    '/academics/schools/s1/years/y1/enrollments/summary',
    '/academics/dashboard/overview?schoolId=s1&academicYearId=y1&date=2026-12-20',
  ])('%s', async (url) => {
    const res = await request(app.getHttpServer()).get(url).expect(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
});
