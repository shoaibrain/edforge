# Platform Core IAM policy decisions — v1 (CORE-0.B10)

**Status:** ACCEPTED. The owner accepted the recommended option (A) for POL-01 to POL-13 on 2026-11-19, during the Platform Core production deploy. Every decision below is live in production as described; the notes say where a part is still to be set.

**Sources.**
- Questions and recommended defaults: `docs/platform-core-audit/EDFORGE_IAM_PEOPLE_AUDIT.md` (POL table).
- Live evidence: `UI_WALKTHROUGH_EVIDENCE.md`.

**How to decide.**
1. Tick one option (or write your own under "Owner choice").
2. Add your name and the date on the sign-off line.
3. Tickets that depend on a decision link back to its section here.

---

## POL-01 · One account per person per tenant?
**Context.** The BASIC tier shares one Cognito pool, with the email as username, so a person can belong to only one tenant. Today the 409 message on a duplicate reveals that the email exists in another tenant.
**Blocks:** S8 (8.B11). **Informs:** S1 (1.B09, SEC-04).
- [x] **A (recommended):** document one-tenant-per-person for V1; mask the 409 to a generic `EMAIL_IN_USE`; plan per-tenant usernames later.
- [ ] B: support multi-tenant people now (per-tenant usernames or pools).

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-02 · What ending employment does
**Context.** Today, terminating staff removes school roles only; the login, sessions and TenantAdmin rights stay (LC-01, confirmed live: 4 terminated staff are still active, and one is a TenantAdmin).
**Blocks:** S6 (6.B01, 6.B04).
- [x] **A (recommended):**
  - remove staff-derived grants on the effective date;
  - disable the login only if no other active grant (for example Parent) remains;
  - always end sessions;
  - TenantAdmin demotion is mandatory;
  - `suspended` = disable the login, keep grants; `on_leave` = no access change.
- [ ] B: always disable the login on termination, even if the person is also a Parent.
- [ ] C: other (describe).

Future-dated `effectiveDate` honoured (scheduled): [x] yes (recommended) [ ] no

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-03 · Who may read staff HR data
**Context.** Any staff-type role at any school reads birth date, phone, addresses, employment history and leave (SEC-13, confirmed live for a Teacher).
**Blocks:** S2 (2.B05).
- [x] **A (recommended):** full record for self, TenantAdmin, and Principal/VicePrincipal at the staff member's schools. A directory projection (name, role, school, work email) for other staff. Nothing for Parent and Student.
- [ ] B: TenantAdmin and self only.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-04 · Sibling and family visibility
**Context.** Family groups and sibling lists are readable by any role holding `students:view` (SEC-05, confirmed live for a Teacher with no sections).
**Blocks:** S2 (scope). **Delivered in:** 1.B03 (interim), 11.B04, 11.F05.
- [x] **A (recommended):**
  - guardians: their own linked children's family only;
  - students: none in V1;
  - teachers: guardians of students in their sections only;
  - school leadership and office staff: school-wide.
- [ ] B: staff only; no family view for guardians or students.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-05 · Access after withdrawal, graduation or transfer
**Context.** Today nothing is revoked when a student leaves, and nothing moves on transfer (LC-13, LC-14). Historical reads at the old school are undefined (XM-04).
**Blocks:** S11 (11.B01, 11.B03). **Informs:** S2 (2.B01, historical scope).
- [x] **A (recommended):** guardians keep read-only access to the historical record for 90 days, then it ends. On transfer, access moves to the new school; the old school keeps a historical projection only.
- [ ] B: access ends immediately on withdrawal or transfer.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-06 · Student (minor) logins
**Context.** Entering a student email at registration silently creates a login and sends an invite (GP-10).
**Blocks:** S11 (11.B06).
- [x] **A (recommended):** student logins only through an explicit "Create student login" action. Optional age threshold: none.
- [ ] B: keep creating a login automatically when an email is entered.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-07 · Delete vs archive (staff and users)
**Context.** "Delete" dialogs promise permanent deletion; the backend soft-terminates and keeps every role (LC-02, UX-03).
**Blocks:** S6 (6.B08, 6.F02).
- [x] **A (recommended):** "Archive" only (soft, reversible, requires ended employment); no hard delete from the product.
- [ ] B: allow hard delete for TenantAdmin with a confirmation and an audit row.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-08 · May Principals grant portal access or create accounts?
**Context.** The UI shows "Grant Portal Access" to Principals, but account creation is TenantAdmin-only. A Principal-registered guardian's portal provisioning fails silently, which is the likely origin of GP-01.
**Blocks:** S5 (5.B13). **Informs:** S5 (5.B11 repair-link), S8 (8.B04 resend).
- [x] **A (recommended):** yes, for parent and student accounts at the Principal's own school, through a school-scoped endpoint, with an audit row.
- [ ] B: TenantAdmin only; hide the action for everyone else.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-09 · MFA, token lifetime and revocation SLA
**Context.** Suspending or disabling a user does not end their access while their token is valid (SEC-10). MFA and in-app change-password do not work (SEC-11).
**Blocks:** S9 (9.B03, 9.B05).
- [x] **A (recommended):**
  - TOTP required for TenantAdmin, after a grace date to be set by the owner;
  - ID-token lifetime 15 minutes;
  - revocation SLA of 15 minutes across all services (identity within 30 s).
- [ ] B: MFA optional for everyone; keep the current token lifetime.

Owner choice / notes: A. MFA (TOTP) is available to every user (`OPTIONAL` in the pool). The TenantAdmin grace date is not set yet, so TOTP is not yet required; setting it is a separate owner decision. Revocation is live in identity, academics and finance (permanent since S10): a revoked session is refused within 30 seconds, which meets the SLA. The tenant sign-in client still issues 60-minute ID tokens; shortening them to 15 minutes is a follow-up.

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-10 · Admin-chosen temporary passwords and admin-asserted email verification
**Context.** Admins can set temporary passwords and mark emails verified (LC-09).
**Blocks:** S8 (8.B04).
- [x] **A (recommended):** disallow admin-chosen passwords; keep Cognito-generated invites; no admin-asserted `email_verified`.
- [ ] B: keep both.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-11 · Multi-role model
**Context.** One role row per (user, school) is overwritten when a second role arrives, so granting parent access demotes staff, and termination removes parent access (LC-05).
**Blocks:** S3 (3.B04, overrides), S4 (4.B01).
- [x] **A (recommended):** grant sources on the existing row (`grants[]` with `source: admin | staff | guardian | student`); `roles[]` derived from the active grants; no new table.
- [ ] B: separate rows per role.

Permission overrides may be written by: [x] TenantAdmin only (recommended) [ ] Principal, limited to their own effective permissions

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-12 · Co-guardian PII and custody / no-contact restrictions
**Context.** Every guardian on a student sees the other guardians' contact details; there is no restriction flag (GP-08).
**Blocks:** S5 (display only), S11 (11.B07).
- [x] **A (recommended):** add a `contactRestricted` flag per guardian, which hides that guardian's contact details from other guardians and from portal views.
- [ ] B: no restriction support in V1.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19

## POL-13 · Teachers seeing medical, disability and notes fields
**Context.** The student list returns medical information, disabilities and notes to every role that can list students.
**Blocks:** S2 (2.B03).
- [x] **A (recommended):** remove those fields from list responses for Teachers; show them on the profile only with an explicit permission (for example `students:medical`).
- [ ] B: keep the current behaviour.

Owner choice / notes:

Sign-off: owner (recommended option accepted) Date: 2026-11-19
