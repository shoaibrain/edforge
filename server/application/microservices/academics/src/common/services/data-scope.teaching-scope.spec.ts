import { academicFlagOn } from '@app/common-utils';
import { readCoverLinks } from '../../sections/cover-offer.entity';
import { DataScopeService } from './data-scope.service';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), academicFlagOn: jest.fn() }));
jest.mock('../../sections/cover-offer.entity', () => ({ ...jest.requireActual('../../sections/cover-offer.entity'), readCoverLinks: jest.fn() }));

/** The students a teacher's health alerts are read for. */
async function teaching(coverOn: boolean) {
  (academicFlagOn as jest.Mock).mockResolvedValue(coverOn);
  (readCoverLinks as jest.Mock).mockResolvedValue([{ sectionId: 'covered', staffId: 'staff-1' }]);
  const service = Object.create(DataScopeService.prototype);
  service.dynamoDBClient = { getClient: jest.fn().mockResolvedValue({}) };
  service.identityClient = { getTenantTimezone: jest.fn().mockResolvedValue('UTC') };
  service.resolveTeacherScope = jest.fn().mockResolvedValue({ type: 'section', schoolId: 'school', sectionIds: ['own'], studentIds: ['mine'], role: 'Teacher' });
  service.withCover = jest.fn(async (scope: any, _school: string, sectionId: string) => ({ ...scope, studentIds: [...scope.studentIds, `${sectionId}-student`] }));
  return (await service.resolveTeachingScope('staff-1', 'school', { tenantId: 't' })).studentIds;
}

describe('resolveTeachingScope', () => {
  it('adds the classrooms covered today', async () => {
    expect(await teaching(true)).toEqual(['mine', 'covered-student']);
  });

  it('adds nothing while cover offers are off', async () => {
    expect(await teaching(false)).toEqual(['mine']);
  });
});
