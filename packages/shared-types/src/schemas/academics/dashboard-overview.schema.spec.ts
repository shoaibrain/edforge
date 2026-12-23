import { dashboardOverviewFamilyCountSchema } from './dashboard-overview.schema';

describe('dashboardOverviewFamilyCountSchema', () => {
  it('accepts a count, zero, or no count', () => {
    expect(dashboardOverviewFamilyCountSchema.parse({ familyCount: 2 }).familyCount).toBe(2);
    expect(dashboardOverviewFamilyCountSchema.safeParse({ familyCount: 0 }).success).toBe(true);
    expect(dashboardOverviewFamilyCountSchema.safeParse({}).success).toBe(true);
  });

  it('rejects a negative, fractional or null count', () => {
    for (const familyCount of [-1, 1.5, null]) {
      expect(dashboardOverviewFamilyCountSchema.safeParse({ familyCount }).success).toBe(false);
    }
  });
});
