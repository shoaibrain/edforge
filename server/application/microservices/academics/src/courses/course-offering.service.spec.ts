import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';

const mockFlag = jest.fn<any>();
jest.mock('@app/common-utils', () => ({
  ...(jest.requireActual('@app/common-utils') as object),
  academicFlag: (...args: unknown[]) => mockFlag(...args),
}));

import { CourseOfferingService } from './course-offering.service';

const context = { userId: 'u1', tenantId: 't1', jwtToken: 'jwt' } as any;
const dto = { schoolId: 'school-1', courseId: 'math', academicSessionId: 'session-1' } as any;

function setup() {
  const db = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    getItem: jest.fn<any>().mockResolvedValue({ courseId: 'math', courseCode: 'MATH', courseName: 'Maths', isActive: true }),
    queryGSI: jest.fn<any>().mockResolvedValue({ items: [], hasMore: false }),
    putItem: jest.fn<any>().mockResolvedValue(undefined),
  };
  const identity = { getAcademicSession: jest.fn<any>() };
  return { service: new CourseOfferingService(db as any, identity as any), db, identity };
}

describe('create course offering: the academic session must exist (#2443)', () => {
  beforeEach(() => {
    mockFlag.mockReset();
    mockFlag.mockResolvedValue('off');
  });

  it('refuses a session identity does not know with 404 ACADEMIC_SESSION_NOT_FOUND and saves nothing', async () => {
    const h = setup();
    h.identity.getAcademicSession.mockResolvedValue(null);

    const error = await h.service.createCourseOffering(dto, context).catch((e) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.getResponse()).toMatchObject({ code: 'ACADEMIC_SESSION_NOT_FOUND' });
    expect(h.db.putItem).not.toHaveBeenCalled();
  });

  it('passes an identity failure through instead of reporting "not found", and saves nothing', async () => {
    const h = setup();
    const outage = new ServiceUnavailableException('Identity service is unreachable. Please try again later.');
    h.identity.getAcademicSession.mockRejectedValue(outage);

    await expect(h.service.createCourseOffering(dto, context)).rejects.toBe(outage);
    expect(h.db.putItem).not.toHaveBeenCalled();
  });

  it('creates the offering in a session that exists, looked up under the request school and tenant', async () => {
    const h = setup();
    h.identity.getAcademicSession.mockResolvedValue({ academicSessionId: 'session-1', sessionName: 'Session One' });

    const created = await h.service.createCourseOffering(dto, context);

    expect(created).toMatchObject({ courseId: 'math', academicSessionId: 'session-1', sessionName: 'Session One' });
    expect(h.identity.getAcademicSession).toHaveBeenCalledWith(
      'school-1',
      'session-1',
      expect.objectContaining({ tenantId: 't1', jwtToken: 'jwt' }),
    );
    expect(h.db.putItem).toHaveBeenCalledTimes(1);
  });
});
