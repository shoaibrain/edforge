/** A department's subjects and the school's staff email domain. */
import { updateDepartmentSchema, updateSchoolConfigSchema } from '@aibrains/shared-types';
import { SchoolsService } from './schools.service';

const mapper = SchoolsService.prototype as unknown as {
  toDepartmentResponse(d: Record<string, unknown>): Record<string, unknown>;
  toConfigResponse(c: Record<string, unknown>): Record<string, unknown>;
};

describe('department subjects and staff email domain', () => {
  it('answers them when recorded and leaves them out when empty', () => {
    expect(mapper.toDepartmentResponse({ academicSubjects: ['mathematics'] })).toMatchObject({ academicSubjects: ['mathematics'] });
    expect(mapper.toDepartmentResponse({ academicSubjects: [] })).not.toHaveProperty('academicSubjects');
    expect(mapper.toConfigResponse({ staffEmailDomain: 'school.example' })).toMatchObject({ staffEmailDomain: 'school.example' });
    expect(mapper.toConfigResponse({ staffEmailDomain: '' })).not.toHaveProperty('staffEmailDomain');
  });

  it('takes a known subject and a bare domain, or an empty one to clear it', () => {
    expect(updateDepartmentSchema.safeParse({ academicSubjects: ['mathematics'] }).success).toBe(true);
    expect(updateDepartmentSchema.safeParse({ academicSubjects: ['Maths'] }).success).toBe(false);
    for (const ok of ['school.example', 'mail.school.edu.example', '']) {
      expect(updateSchoolConfigSchema.safeParse({ staffEmailDomain: ok }).success).toBe(true);
    }
    for (const bad of ['@school.example', 'school', 'a b.example', 'https://school.example']) {
      expect(updateSchoolConfigSchema.safeParse({ staffEmailDomain: bad }).success).toBe(false);
    }
  });
});

describe('department subjects and staff email domain are stored', () => {
  const ctx = { tenantId: 'tenant-1', userId: 'admin-1', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

  function build(stored: Record<string, unknown> = {}) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(stored),
      query: jest.fn().mockResolvedValue({ items: [] }),
      putItem: jest.fn(),
      updateItem: jest.fn(async (..._args: unknown[]) => stored),
    };
    const service = Object.assign(Object.create(SchoolsService.prototype), {
      dynamoDBClient: ddb,
      auditedWrite: { emit: jest.fn() },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }) as SchoolsService;
    return { service, ddb };
  }
  const written = (ddb: ReturnType<typeof build>['ddb']) => ddb.updateItem.mock.calls[0].slice(3, 5) as [string, Record<string, unknown>];

  it('a new department keeps its subjects', async () => {
    const { service, ddb } = build();
    await service.createDepartment('school-1', { name: 'Maths', code: 'MAT', academicSubjects: ['mathematics'] } as never, ctx);
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ academicSubjects: ['mathematics'] });
  });

  it('a department update writes the subjects', async () => {
    const { service, ddb } = build();
    await service.updateDepartment('school-1', 'dept-1', { academicSubjects: ['science'] } as never, ctx);
    const [expression, values] = written(ddb);
    expect(expression).toContain('academicSubjects = :academicSubjects');
    expect(values[':academicSubjects']).toEqual(['science']);
  });

  it('a school configuration update writes the staff email domain', async () => {
    const { service, ddb } = build();
    await service.updateConfiguration('school-1', { staffEmailDomain: 'school.example' }, ctx);
    const [expression, values] = written(ddb);
    expect(expression).toContain('#staffEmailDomain = :staffEmailDomain');
    expect(values[':staffEmailDomain']).toBe('school.example');
  });
});
