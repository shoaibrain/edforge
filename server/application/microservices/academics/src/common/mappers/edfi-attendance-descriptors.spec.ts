import { populateEdFiDescriptors } from './edfi-attendance-descriptors';

describe('Ed-Fi attendance category', () => {
  it('follows the status the teacher chose, never the reason', () => {
    expect(populateEdFiDescriptors('absent', 'medical').attendanceEventCategory).toBe('Unexcused Absence');
    expect(populateEdFiDescriptors('absent').attendanceEventCategory).toBe('Unexcused Absence');
    expect(populateEdFiDescriptors('excused', 'medical').attendanceEventCategory).toBe('Excused Absence');
    expect(populateEdFiDescriptors('excused').attendanceEventCategory).toBe('Excused Absence');
  });

  it('keeps the reason on an absence that is not excused', () => {
    expect(populateEdFiDescriptors('absent', 'medical').attendanceEventReason).toBe('medical');
    expect(populateEdFiDescriptors('absent').attendanceEventReason).toBe('Unexcused');
  });
});
