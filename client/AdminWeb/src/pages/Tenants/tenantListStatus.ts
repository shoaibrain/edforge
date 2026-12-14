export interface TenantStatusInput {
  sbtaws_active?: boolean;
  registrationStatus?: string;
  status?: string;
}

/** The chip a tenant card shows: an inactive tenant is DELETED (DEPROVISIONING while its offboarding is in flight), and an unknown status is never invented as COMPLETE. */
export const tenantStatusLabel = (t: TenantStatusInput): string => {
  const registration = (t.registrationStatus ?? t.status ?? "").trim().toLowerCase();
  if (t.sbtaws_active === false) {
    return registration === "deleting" || registration === "deprovisioning" ? "DEPROVISIONING" : "DELETED";
  }
  return registration ? registration.toUpperCase() : "UNKNOWN";
};

export const isTenantInactive = (t: Pick<TenantStatusInput, "sbtaws_active">): boolean => t.sbtaws_active === false;
