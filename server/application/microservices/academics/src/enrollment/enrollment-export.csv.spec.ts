/**
 * #1549 (W1C-1.15): the enrollment export writes formula-leading text as
 * text, so a spreadsheet does not run it.
 */
import { EnrollmentService } from './enrollment.service';

describe('EnrollmentService.exportEnrollments formula guard (#1549)', () => {
  it('prefixes formula-leading cells and keeps the rest as they are', async () => {
    const items = [{
      entityType: 'ENROLLMENT', studentId: 's1', studentName: '=HYPERLINK("http://x.test","x")', gradeLevel: '5',
      enrollmentDate: '2026-04-14', status: 'enrolled', notes: '@SUM(A1), see office', fullTimeEquivalency: 1,
    }];
    const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items, hasMore: false }) };
    const service = new EnrollmentService(ddb as never, {} as never, {} as never, {} as never, {} as never);
    const csv = await service.exportEnrollments('school-1', 'year-1', { tenantId: 't', jwtToken: 'j' } as never);
    const line = csv.split('\n')[1];
    expect(line).toContain(`,"'=HYPERLINK(""http://x.test"",""x"")",`);
    expect(line).toContain(`"'@SUM(A1), see office"`);
    expect(line.startsWith('s1,')).toBe(true);
    expect(line).toContain(',1,');
  });
});
