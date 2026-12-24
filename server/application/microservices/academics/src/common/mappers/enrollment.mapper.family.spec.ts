import { withoutStaffNotes } from './enrollment.mapper';

describe('withoutStaffNotes', () => {
  it('drops both free-text staff fields a family must not read, and keeps the rest', () => {
    expect(withoutStaffNotes({ enrollmentId: 'e1', notes: 'staff only', transferReason: 'staff only', status: 'enrolled' }))
      .toEqual({ enrollmentId: 'e1', status: 'enrolled' });
  });
});
