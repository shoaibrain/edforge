import { matchKeys, samePersonCandidates, type ExistingRecord } from './same-person';

const staff = (over: Partial<ExistingRecord> = {}): ExistingRecord => ({
  kind: 'staff', id: 's1', firstName: 'Sam', lastName: 'Lee', email: 'sam@school.test', phone: '+977 980-123-4567', birthDate: '1990-02-03', staffCode: 'T-1', ...over,
});
const login = (over: Partial<ExistingRecord> = {}): ExistingRecord => ({ kind: 'login', id: 'u1', firstName: 'Ann', lastName: 'Rai', email: 'ann@school.test', ...over });
const reasons = (subject: Parameters<typeof samePersonCandidates>[0], records: ExistingRecord[]) =>
  samePersonCandidates(subject, records).map((c) => [c.id, c.matchedOn]);

describe('samePersonCandidates', () => {
  it('matches on email whatever the case and space around it', () => {
    expect(reasons({ email: ' Sam@School.TEST ' }, [staff()])).toEqual([['s1', ['email']]]);
  });

  it('matches a phone with and without its country code, and ignores a fragment', () => {
    expect(reasons({ phone: '9801234567' }, [staff()])).toEqual([['s1', ['phone']]]);
    expect(reasons({ phone: '4567' }, [staff({ phone: '4567' })])).toEqual([]);
  });

  it('matches a name only together with the birth date', () => {
    expect(reasons({ firstName: 'sam', lastName: '  LEE', birthDate: '1990-02-03' }, [staff()])).toEqual([['s1', ['name_birth_date']]]);
    expect(reasons({ firstName: 'Sam', lastName: 'Lee' }, [staff()])).toEqual([]);
    expect(reasons({ firstName: 'Sam', lastName: 'Lee', birthDate: '1991-02-03' }, [staff()])).toEqual([]);
  });

  it('matches names written in another script or composed differently', () => {
    const subject = { firstName: 'Jose\u0301', lastName: 'थापा', birthDate: '1990-02-03' };
    expect(reasons(subject, [staff({ firstName: 'Jos\u00e9', lastName: 'थापा' })])).toEqual([['s1', ['name_birth_date']]]);
  });

  it('matches on staff code, and includes archived records', () => {
    expect(samePersonCandidates({ staffCode: 't-1' }, [staff({ archived: true })])).toMatchObject([{ id: 's1', archived: true, matchedOn: ['staff_code'] }]);
  });

  it('never matches two empty values', () => {
    expect(reasons({}, [staff({ email: undefined, phone: undefined, birthDate: undefined, staffCode: undefined }), login()])).toEqual([]);
  });

  it('always offers a login with no name and no staff record', () => {
    expect(reasons({ firstName: 'Sam', lastName: 'Lee' }, [login({ id: 'admin', firstName: '', lastName: undefined })])).toEqual([['admin', ['unnamed_login']]]);
    expect(reasons({}, [login({ firstName: '', lastName: '', linkedId: 's9' })])).toEqual([]);
  });

  it('asks once for a login and the staff record that holds it', () => {
    const records = [staff({ linkedId: 'u1', phone: undefined }), login({ linkedId: 's1', phone: '9801234567' })];
    expect(reasons({ email: 'sam@school.test', phone: '9801234567' }, records)).toEqual([['s1', ['email', 'phone']]]);
  });
});

describe('matchKeys', () => {
  it('gives two spellings of one value the same key', () => {
    expect(matchKeys({ email: 'A@B.test', phone: '+977 9801234567' })).toEqual(matchKeys({ email: 'a@b.test', phone: '9801234567' }));
    expect(matchKeys({ firstName: 'Sam' })).toEqual([]);
  });
});
