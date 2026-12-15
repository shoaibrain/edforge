
import { NotFoundException } from '@nestjs/common';
import { StudentsService } from './students.service';
import { buildStudentPresence } from './student-presence';

const ctx = {
  tenantId: 'tenant-a',
  userId: 'user-1',
  jwtToken: 'jwt',
  email: 'a@b.c',
  role: 'TenantUser',
};

const baseStudent = {
  tenantId: 'tenant-a',
  entityKey: 'STUDENT#s-1',
  entityType: 'STUDENT',
  studentId: 's-1',
  firstName: 'Priya',
  lastName: 'Adhikari',
  primarySchoolId: 'school-y',
  currentGradeLevel: '6',
  status: 'active',
};

function makeService(
  overrides: {
    student?: any;
    scope?: any;
    inScope?: boolean;
    getPresence?: jest.Mock;
  } = {},
) {
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(overrides.student ?? baseStudent),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const identityClient = {
    getPresence: overrides.getPresence ?? jest.fn().mockResolvedValue([]),
  };
  const dataScopeService = {
    resolveScope: jest.fn().mockResolvedValue(overrides.scope ?? { type: 'section' }),
    isStudentInScope: jest.fn().mockReturnValue(overrides.inScope ?? true),
  };
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const svc = new (StudentsService as any)(
    dynamoDBClient,
    {},
    identityClient,
    {},
    dataScopeService,
    {},
    {},
    { emit: jest.fn() },
    {},
  );
  (svc as any).logger = logger;
  return { svc: svc as StudentsService, dynamoDBClient, identityClient, dataScopeService, logger };
}

describe('StudentsService.getStudentPresence', () => {
  const studentWithGuardians = {
    ...baseStudent,
    guardians: [
      { guardianId: 'g1', userId: 'u-g1' },
      { guardianId: 'g2', userId: 'u-g2', contactRestricted: true },
      { guardianId: 'g3' },
    ],
    portalUserId: 'u-s',
  };

  it('maps presence back to guardianIds and never leaks user ids', async () => {
    const getPresence = jest.fn().mockResolvedValue([
      { userId: 'u-g1', band: 'today', coarse: true },
      { userId: 'u-s', band: 'week', coarse: true },
    ]);
    const { svc } = makeService({ student: studentWithGuardians, getPresence });

    const result = await svc.getStudentPresence('s-1', ctx as any, 'school-y');

    expect(getPresence).toHaveBeenCalledWith(['u-g1', 'u-s'], ctx);
    expect(result).toEqual({
      guardians: [{ guardianId: 'g1', band: 'today', coarse: true }],
      student: { band: 'week', coarse: true },
    });
    const json = JSON.stringify(result);
    expect(json).not.toContain('u-g1');
    expect(json).not.toContain('u-s');
  });

  it('returns no guardians for a portal reader (scope.type student) without calling identity', async () => {
    const getPresence = jest.fn();
    const { svc } = makeService({
      student: studentWithGuardians,
      scope: { type: 'student' },
      getPresence,
    });

    await expect(svc.getStudentPresence('s-1', ctx as any, 'school-y')).resolves.toEqual({
      guardians: [],
    });
    expect(getPresence).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when the student is out of scope', async () => {
    const { svc } = makeService({ student: studentWithGuardians, inScope: false });
    await expect(svc.getStudentPresence('s-1', ctx as any, 'school-y')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it("throws NotFoundException for another school's student before resolving scope", async () => {
    const { svc, dataScopeService } = makeService({ student: studentWithGuardians });
    await expect(svc.getStudentPresence('s-1', ctx as any, 'school-x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(dataScopeService.resolveScope).not.toHaveBeenCalled();
  });

  it('returns no guardians when identity fails', async () => {
    const getPresence = jest.fn().mockRejectedValue(new Error('identity down'));
    const { svc, logger } = makeService({ student: studentWithGuardians, getPresence });

    await expect(svc.getStudentPresence('s-1', ctx as any, 'school-y')).resolves.toEqual({
      guardians: [],
    });
    expect(logger.warn).toHaveBeenCalled();
    expect(String(logger.warn.mock.calls[0][0])).not.toContain('u-g1');
  });

  it('returns no guardians without calling identity when no accounts are linked', async () => {
    const getPresence = jest.fn();
    const { svc } = makeService({
      student: { ...baseStudent, guardians: [{ guardianId: 'g3' }] },
      getPresence,
    });

    await expect(svc.getStudentPresence('s-1', ctx as any, 'school-y')).resolves.toEqual({
      guardians: [],
    });
    expect(getPresence).not.toHaveBeenCalled();
  });
});

describe('buildStudentPresence', () => {
  it('omits lastSeenAt when absent and coarse when not true', () => {
    const result = buildStudentPresence(
      { guardians: [{ guardianId: 'g1', userId: 'u-g1' }] },
      [{ userId: 'u-g1', band: 'older' }],
    );
    expect(result).toEqual({ guardians: [{ guardianId: 'g1', band: 'older' }] });
    expect('lastSeenAt' in result.guardians[0]).toBe(false);
    expect('coarse' in result.guardians[0]).toBe(false);
  });
});
