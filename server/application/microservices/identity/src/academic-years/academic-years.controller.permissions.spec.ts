/**
 * W1C-1.5 (#1541): the calendar reads require `calendar:view`, which every
 * school role holds, and the calendar writes stay on `scheduling:*`.
 */
import { AcademicYearsController } from './academic-years.controller';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';

const required = (method: keyof AcademicYearsController) =>
  Reflect.getMetadata(PERMISSION_KEY, AcademicYearsController.prototype[method]);

describe('AcademicYearsController permissions (#1541)', () => {
  it.each([
    'listAcademicYears',
    'getCurrentAcademicYear',
    'getAcademicYear',
    'listGradingPeriods',
    'listHolidays',
  ] as const)('%s requires calendar:view', (method) => {
    expect(required(method)).toMatchObject({ resource: 'calendar', action: 'view', schoolIdParam: 'schoolId' });
  });

  it.each([
    'createAcademicYear',
    'setCurrentAcademicYear',
    'updateAcademicYearStatus',
    'rolloverAcademicYear',
    'updateAcademicYear',
    'createGradingPeriod',
    'updateGradingPeriod',
    'createHoliday',
    'deleteHoliday',
    'deleteGradingPeriod',
  ] as const)('%s still requires a scheduling write', (method) => {
    expect(required(method)).toMatchObject({ resource: 'scheduling' });
    expect(required(method).action).not.toBe('view');
  });

  it('deleteGradingPeriod requires scheduling:delete, like the holiday delete', () => {
    expect(required('deleteGradingPeriod')).toMatchObject({ resource: 'scheduling', action: 'delete', schoolIdParam: 'schoolId' });
  });
});
