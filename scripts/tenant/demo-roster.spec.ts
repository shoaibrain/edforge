import { guardianRelationshipSchema } from '@aibrains/shared-types';
import { ageFor, COLUMNS, DEFAULT_GRADES, generateRoster, toCsv } from './demo-roster';

describe('demo roster (#1979)', () => {
  const rows = generateRoster();

  it('fills every section of every grade', () => {
    expect(rows).toHaveLength(DEFAULT_GRADES.length * 2 * 12);
    expect(new Set(rows.map((r) => `${r.gradeLevel}${r.section}`)).size).toBe(DEFAULT_GRADES.length * 2);
  });

  it('gives rows the student import accepts: names, a YYYY-MM-DD birth date, M or F, known relationships', () => {
    for (const r of rows) {
      expect(r.firstName && r.lastName).toBeTruthy();
      expect(r.birthDate).toMatch(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d)$/);
      expect(['M', 'F']).toContain(r.gender);
      expect(guardianRelationshipSchema.safeParse(r.guardianRelationship.toLowerCase()).success).toBe(true);
      expect(guardianRelationshipSchema.safeParse(r.guardian2Relationship.toLowerCase()).success).toBe(true);
    }
  });

  it('never repeats a child, which the import would hold as the same child', () => {
    expect(new Set(rows.map((r) => `${r.firstName} ${r.lastName}|${r.birthDate}`)).size).toBe(rows.length);
  });

  it('writes no phone number and only reserved example.com emails', () => {
    expect(COLUMNS.some((c) => /phone/i.test(c))).toBe(false);
    for (const r of rows) {
      expect(r.guardianEmail).toMatch(/@example\.com$/);
      expect(r.guardian2Email).toMatch(/@example\.com$/);
    }
  });

  it('is the same file on every run', () => {
    expect(toCsv(generateRoster())).toBe(toCsv(rows));
    expect(toCsv(rows).split('\n')[0]).toBe(COLUMNS.join(','));
  });

  it('ages a student by grade', () => {
    expect(ageFor('PG')).toBe(2);
    expect(ageFor('1')).toBe(6);
    expect(ageFor('10')).toBe(15);
    expect(() => ageFor('X')).toThrow();
  });
});
