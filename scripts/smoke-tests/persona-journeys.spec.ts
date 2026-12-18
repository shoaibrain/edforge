import { gradeDigest, guardiansWithout, hasGuardian, invoiceDigest } from './persona-journeys';

const email = 'success+edf-agent-g1-parent@simulator.amazonses.com';

describe('persona-journeys helpers', () => {
  it('drops the persona guardian and the server-owned fields, keeping the rest whole', () => {
    const kept = guardiansWithout(
      [
        { guardianId: 'g1', email: email.toUpperCase(), userId: 'u1', hasPortalAccess: true },
        { guardianId: 'g2', email: 'other@example.test', phone: '9800000000', userId: 'u2', hasPortalAccess: true },
      ],
      email,
    );
    expect(kept).toEqual([{ guardianId: 'g2', email: 'other@example.test', phone: '9800000000' }]);
  });

  it('counts a guardian as linked only with portal access and the same user', () => {
    expect(hasGuardian({ studentId: 's', guardians: [{ email, hasPortalAccess: true, userId: 'u1' }] }, email, 'u1')).toBe(true);
    expect(hasGuardian({ studentId: 's', guardians: [{ email, hasPortalAccess: false }] }, email, 'u1')).toBe(false);
    expect(hasGuardian({ studentId: 's', guardians: [{ email, hasPortalAccess: true, userId: 'u2' }] }, email, 'u1')).toBe(false);
  });

  it('compares grades by what was entered, in any order', () => {
    const a = gradeDigest({ grades: [{ gradeId: '1', score: 80 }, { gradeId: '2', score: 70 }] });
    const b = gradeDigest({ grades: [{ gradeId: '2', score: 70 }, { gradeId: '1', score: 80 }] });
    const c = gradeDigest({ grades: [{ gradeId: '1', score: 81 }, { gradeId: '2', score: 70 }] });
    expect(a).toEqual(b);
    expect(a.digest).not.toBe(c.digest);
  });

  it('sums the open balance of invoices and digests them in any order', () => {
    const a = invoiceDigest({ items: [{ id: 'i1', status: 'issued', balanceDue: 1500 }, { id: 'i2', status: 'paid', balanceDue: 0 }] });
    const b = invoiceDigest({ items: [{ id: 'i2', status: 'paid', balanceDue: 0 }, { id: 'i1', status: 'issued', balanceDue: 1500 }] });
    expect(a).toEqual(b);
    expect(a.due).toBe(1500);
    expect(a.count).toBe(2);
  });
});
