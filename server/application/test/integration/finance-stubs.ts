/**
 * Shared stubs for the finance integration suites.
 *
 * The suites run the real services against DynamoDB Local; only the edges are
 * stubbed. Keeping one identity stub means a service that starts calling a new
 * identity method breaks one file, not every suite (two suites failed 19/19
 * when `getTenantTimezone` was added). The list below is every identity method
 * the finance services call; add to it when that changes.
 */

export const STUB_TIME_ZONE = 'Asia/Kathmandu';

// The finance switches come from an SSM parameter, an edge like the others.
// Give the suites a readable, empty set: money paths refuse when it cannot be read.
process.env.CORE_FLAGS_JSON ??= '{}';

export function financeIdentityStub(overrides: Record<string, unknown> = {}): any {
  return {
    getTenantTimezone: jest.fn().mockResolvedValue(STUB_TIME_ZONE),
    getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
    getWorkspaceSettings: jest
      .fn()
      .mockResolvedValue({ regional: { defaultCurrency: 'NPR', defaultTimezone: STUB_TIME_ZONE } }),
    getStudentInfo: jest.fn().mockResolvedValue(null),
    getUserDisplayName: jest.fn().mockResolvedValue('Operator One'),
    getSchoolName: jest.fn().mockResolvedValue(null),
    getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map()),
    getStudentGradesBySchool: jest.fn().mockResolvedValue(new Map()),
    getStudentIdsByGrade: jest.fn().mockResolvedValue([]),
    getLinkedStudentIds: jest.fn().mockResolvedValue([]),
    getAcademicYears: jest.fn().mockResolvedValue([]),
    getEnrollmentTypesForYear: jest.fn().mockResolvedValue(new Map()),
    getStudentEnrollmentType: jest.fn().mockResolvedValue(null),
    getCurrentTemplate: jest.fn().mockResolvedValue({ templateConfig: {}, source: 'default' }),
    getSchoolRoles: jest.fn().mockResolvedValue([]),
    ...overrides,
  };
}

/** Post-commit domain events are not what these suites test: every publish resolves. */
export function financeEventsStub(): any {
  return new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
}

export function financeAuditStub(): any {
  return { emit: jest.fn().mockResolvedValue(undefined) };
}
