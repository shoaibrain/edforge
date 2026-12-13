import { createHmac, createHash } from 'crypto';
import { hmacSha256, sha256, toHex, utf8 } from './hmac';
import { FAKE_PHONE_PREFIX, Pseudonymizer } from './pseudonymize';

const KEY = 'k'.repeat(40);

describe('hmac', () => {
  it.each(['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'नेपाल'.repeat(30)])('matches node crypto for %#', (m) => {
    expect(toHex(sha256(utf8(m)))).toBe(createHash('sha256').update(m).digest('hex'));
    expect(toHex(hmacSha256(utf8(KEY), utf8(m)))).toBe(createHmac('sha256', KEY).update(m).digest('hex'));
    expect(toHex(hmacSha256(utf8('z'.repeat(100)), utf8(m)))).toBe(createHmac('sha256', 'z'.repeat(100)).update(m).digest('hex'));
  });
});

const student = {
  studentId: '3f2b1c4d-1111-4a2b-8c3d-0123456789ab',
  firstName: 'Sitaram',
  middleName: 'Bahadur',
  lastName: 'Khanal',
  fullName: 'Sitaram Bahadur Khanal',
  birthDate: '2015-06-17',
  gender: 'Female',
  gradeLevel: '5',
  status: 'active',
  emisStudentId: 'NP-2083-004512',
  phone: '+977-9841234567',
  email: 'family.khanal@gmail.com',
  notes: 'Allergic to peanuts, father works abroad',
  photoUrl: 'https://cdn/x.jpg',
  hobbies: 'football',
  enrollmentDate: '2083-01-05',
  guardians: [{ guardianId: '3f2b1c4d-2222-4a2b-8c3d-0123456789ab', name: 'Hemraj Khanal', relationship: 'Father', telephones: [{ telephoneNumber: '9851000001', telephoneNumberType: 'Mobile' }] }],
  addresses: [{ streetNumberName: 'Kalimati Marg 4', municipality: 'Kathmandu Metropolitan', wardNumber: '13', district: 'Kathmandu', province: 'Bagmati' }],
  balance: 12500,
};

describe('Pseudonymizer', () => {
  it('rejects a short key', () => {
    expect(() => new Pseudonymizer('short')).toThrow(/32/);
  });

  it('keeps structure and replaces every personal field', () => {
    const p = new Pseudonymizer(KEY);
    const out = p.transform('person', student) as typeof student & Record<string, unknown>;
    expect(out).toMatchObject({ gender: 'Female', gradeLevel: '5', status: 'active', enrollmentDate: '2083-01-05', balance: 12500 });
    expect(out.firstName).not.toBe('Sitaram');
    expect(out.lastName).not.toBe('Khanal');
    expect(out.fullName).toBe(`${out.firstName} ${out.middleName} ${out.lastName}`);
    expect(out.guardians[0].name.split(' ')[1]).toBe(out.lastName);
    expect(out.studentId).not.toBe(student.studentId);
    expect(out.studentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.birthDate.slice(0, 7)).toBe('2015-06');
    expect(out.emisStudentId).toMatch(/^[A-Z]{2}-\d{4}-\d{6}$/);
    expect(out.emisStudentId).not.toBe(student.emisStudentId);
    expect(out.phone.startsWith(FAKE_PHONE_PREFIX)).toBe(true);
    expect(out.guardians[0].telephones[0]).toMatchObject({ telephoneNumberType: 'Mobile' });
    expect(out.email).toMatch(/@example\.com$/);
    expect(out.addresses[0]).toMatchObject({ district: 'Kathmandu', province: 'Bagmati' });
    expect(out.addresses[0].streetNumberName).toMatch(/^Mirror Tole/);
    expect(out).not.toHaveProperty('notes');
    expect(out).not.toHaveProperty('photoUrl');
    expect(out).not.toHaveProperty('hobbies');
    expect(p.getReport().droppedKeys).toMatchObject({ notes: 1, photoUrl: 1, hobbies: 1 });
    expect(p.leakCheck(out)).toEqual([]);
    expect(JSON.stringify(out)).not.toMatch(/Sitaram|Khanal|9841234567|gmail|Kalimati|peanuts/);
  });

  it('is deterministic for one key and different across keys', () => {
    const a = new Pseudonymizer(KEY).transform('person', student);
    const b = new Pseudonymizer(KEY).transform('person', student);
    const c = new Pseudonymizer('q'.repeat(40)).transform('person', student);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it('keeps structure strings but still replaces named people in them', () => {
    const p = new Pseudonymizer(KEY);
    const out = p.transform('structure', { name: '5A', room: 'Room 12', teacherName: 'Gita Sharma', capacity: 40 }) as Record<string, unknown>;
    expect(out).toMatchObject({ name: '5A', room: 'Room 12', capacity: 40 });
    expect(out.teacherName).not.toBe('Gita Sharma');
  });

  it('flags a real value that slipped through, and phone shapes outside the fake block', () => {
    const p = new Pseudonymizer(KEY);
    p.transform('person', student);
    const hits = p.leakCheck({ x: { y: 'Sitaram Bahadur Khanal' }, z: 'call 9841234567', ok: `${FAKE_PHONE_PREFIX}123456` });
    expect(hits).toEqual([{ path: 'x.y', rule: 'real-value' }, { path: 'z', rule: 'phone-shape' }]);
  });
});
