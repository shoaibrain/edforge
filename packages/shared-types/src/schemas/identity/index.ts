/**
 * Identity Service Schemas
 * 
 * All schemas for the Identity microservice
 */

export * from './user.schema';
export * from './same-person.schema';
export * from './auth.schema';
export * from './security.schema';
export * from './tenant.schema';
export * from './school.schema';
// Sprint C.0.5 — per-school PDF-rendering metadata (logo S3 key, address lines,
// color palette, tax registration). Coexists with the flat School.logoUrl.
// See `docs/pilot-greenlight/c-epic-pdf-generation-design.md` §4.3.
export * from './school-branding.schema';
export * from './role.schema';
export * from './user-account.schema';
export * from './people-audit.schema';
export * from './user-timeline.schema';
export * from './session.schema';
export * from './academic-year.schema';
export * from './rollover-run.schema';
export * from './department.schema';
// Sprint E.1.1 — ReportingSnapshot for CEHRD IEMIS Flash I/II + future external authorities
export * from './reporting-snapshot.schema';

// Grade Level Constants (canonical source of truth)
export * from './grade-levels';

// Education Organization Domain (Ed-Fi aligned)
export * from './education-org-descriptors';
export * from './education-organization.schema';
export * from './state-education-agency.schema';
export * from './local-education-agency.schema';
export * from './education-service-center.schema';
export * from './education-org-network.schema';
export * from './education-org-hierarchy.schema';

// Staff Management (Ed-Fi aligned)
export * from './staff.schema';
export * from './staff-import.schema';
export * from './staff-assignment.schema';
export * from './staff-employment-history.schema';
export * from './staff-lifecycle.schema';
export * from './staff-access.schema';
export * from './credential.schema';
export * from './staff-training.schema';
export * from './leave.schema';
export * from './staff-attendance.schema';

// Calendar Management (Ed-Fi aligned)
export * from './bell-schedule.schema';
export * from './day-routine.schema';
export * from './calendar.schema';
export * from './calendar-date.schema';
export * from './academic-session.schema';
export * from './school-year.schema';
export * from './holiday-seed.schema';
export * from './calendar-block.schema';

// Master Schedule (Ed-Fi aligned)
export * from './class-period.schema';
export * from './location.schema';

// Country Configuration Registry
export * from '../../identity/country-config';

// Field Governance
export * from '../../identity/field-governance';
export * from './pdf-template.schema';
