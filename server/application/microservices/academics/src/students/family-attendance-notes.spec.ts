import { describe, expect, it, jest } from '@jest/globals';
import { listAttendance } from '../attendance/attendance-list';
import { AttendanceService } from '../attendance/attendance.service';
import { forPortalReader, studentEntityToDto } from '../common/mappers/student.mapper';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECTION = 'bbbbbbbb-0000-4000-8000-000000000001';
const DAY = '2026-12-01';
const ctx = { tenantId: 't', userId: 'user-me', role: 'StandardUser', jwtToken: 'jwt' } as never;
const row = { attendanceId: 'a1', studentId: 'me', schoolId: SCHOOL, sectionId: SECTION, date: DAY, status: 'absent', note: 'STAFF NOTE', reason: 'REASON', excuseReason: 'REASON' };

const ddb = {
  getClient: async () => ({}),
  queryGSI: jest.fn(async () => ({ items: [row], hasMore: false })),
  queryGSI2: jest.fn(async () => ({ items: [row] })),
  queryGSI2Range: jest.fn(async () => [row]),
  query: jest.fn(async () => ({ items: [row] })),
  getItem: async () => ({ primarySchoolId: SCHOOL }),
};
const scopeOf = (type: 'student' | 'school') => ({
  resolveScope: async () => ({ type, schoolId: SCHOOL, studentIds: ['me'] }),
  checkStudentInScope: async () => true,
  isStudentInScope: () => true,
  isSectionInScope: () => true,
  filterByStudentScope: (_s: unknown, items: unknown[]) => items,
});

async function reads(type: 'student' | 'school') {
  const quiet = { debug() {}, warn() {}, log() {}, error() {} };
  const school = Object.create(AttendanceService.prototype);
  Object.assign(school, { dynamoDBClient: ddb, dataScopeService: scopeOf(type), logger: quiet });
  const section = Object.create(SectionAttendanceService.prototype);
  Object.assign(section, { dynamoDBClient: ddb, dataScopeService: scopeOf(type), logger: quiet });
  return [
    await school.getStudentAttendance('me', DAY, DAY, ctx, SCHOOL),
    await school.getStudentAttendance('me', undefined, undefined, ctx, SCHOOL),
    (await listAttendance({ dynamoDBClient: ddb, dataScope: scopeOf(type) } as never, { schoolId: SCHOOL, date: DAY }, ctx)).items,
    (await section.getSectionAttendanceByDate(SECTION, SCHOOL, DAY, ctx)).items,
    await section.getStudentSectionAttendance('me', ctx, undefined, DAY, DAY, SCHOOL),
    (await section.getSectionAttendanceRange({ sectionId: SECTION, schoolId: SCHOOL, from: DAY, to: DAY }, ctx)).dates.flatMap((d: { items: unknown[] }) => d.items),
  ];
}

describe('staff attendance notes', () => {
  it('are left out of every attendance read by a parent or student, the reason kept', async () => {
    for (const items of await reads('student')) {
      expect(items).toHaveLength(1);
      expect(JSON.stringify(items)).not.toContain('STAFF NOTE');
      expect(JSON.stringify(items)).toContain('REASON');
    }
  });

  it('stay for staff', async () => {
    for (const items of await reads('school')) expect(JSON.stringify(items)).toContain('STAFF NOTE');
  });
});

describe("a restricted adult's emergency-contact entry", () => {
  const entity = {
    studentId: 'me', firstName: 'Me', lastName: 'Test',
    guardians: [{ guardianId: 'g1', firstName: 'Ray', lastName: 'Lee', phone: '980-1234567', contactRestricted: true }],
    emergencyContacts: [
      { name: 'Someone', relationship: 'x', phone: '+977 980 123 4567' },
      { name: 'Lee Ray', relationship: 'x', phone: '555-0000' },
      { name: 'Kept', relationship: 'x', phone: '980-7654321' },
    ],
  } as never;

  it('is dropped however the number or name is written', () => {
    const out = forPortalReader(studentEntityToDto(entity), entity, 'someone-else');
    expect(out.emergencyContacts?.map((c: { name: string }) => c.name)).toEqual(['Kept']);
  });
});
