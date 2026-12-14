import { tenantStatusLabel, isTenantInactive } from "./tenantListStatus";

describe("tenantStatusLabel", () => {
  it("shows the registration status of an active tenant", () => {
    expect(tenantStatusLabel({ sbtaws_active: true, registrationStatus: "Created" })).toBe("CREATED");
  });
  it("shows DELETED for an inactive tenant, with or without a registration status", () => {
    expect(tenantStatusLabel({ sbtaws_active: false, registrationStatus: "Deleted" })).toBe("DELETED");
    expect(tenantStatusLabel({ sbtaws_active: false })).toBe("DELETED");
  });
  it("shows DEPROVISIONING while the offboarding is in flight", () => {
    expect(tenantStatusLabel({ sbtaws_active: false, registrationStatus: "Deprovisioning" })).toBe("DEPROVISIONING");
  });
  it("never invents COMPLETE: an active tenant with no status is UNKNOWN", () => {
    expect(tenantStatusLabel({ sbtaws_active: true })).toBe("UNKNOWN");
    expect(tenantStatusLabel({})).toBe("UNKNOWN");
  });
  it("treats only an explicit false as inactive", () => {
    expect(isTenantInactive({ sbtaws_active: false })).toBe(true);
    expect(isTenantInactive({})).toBe(false);
  });
});
