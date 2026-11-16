# Core IAM — Live UI Walkthrough Plan (test school, read-only)

**Status:** ready to run once the owner's Mac is attached and the owner has signed in to the test account in the Claude desktop app's built-in browser. The owner drives the sign-in; Claude drives navigation and records network traffic.

## Rules
- **Look, never change.** Claude opens pages, tabs, drawers and forms, but never submits a form or clicks Save / Create / Invite / Grant / Assign / Suspend / Delete / Terminate / Change role / Revoke / Resend / Terminate sessions. If a screen's data loads only via a mutating action, it is skipped and recorded as such.
- **Read-only network.** If a captured request is anything other than GET (for example the shell's session registration on login), it was made by the app on its own and is recorded as such. Claude never triggers one deliberately.
- **Never cancel or alter the owner's own session.** Claude never signs out and never changes the account.
- **No personal data in the transcript.** Claude records route templates, methods, status codes, timing, request parameter names and response *shapes* (keys, types, array lengths). Names, emails and phone numbers are reduced to presence/absence. Raw notes stay in the session scratchpad.
- **Persona swaps are done by the owner.** If other test personas are available (Parent, Teacher, Principal, Student), the owner signs them in when Claude reaches that phase.
- **Stop conditions:** unexpected writes, error toasts on a page that should only read, or anything that looks like pilot-school data.

## Sequence (TenantAdmin persona first)
| # | Area | URL (route → component) | What to capture |
|---|---|---|---|
| W0 | Sign-in and shell bootstrap | `/home` | Requests at load: `/users/me`, `/users/me/permissions` (expected unused), session registration, school list; which role and assignments the shell derives; the `edforge-auth` cookie (flags only) |
| W1 | School switcher | header | Schools offered; request on switch; what changes in `activeSchoolId` |
| W2 | Settings overview → Workspace | `/settings`, `/settings/workspace` | Tenant settings shape; archetype/locale fields |
| W3 | Organization → School detail tabs (incl. Audit Log) | `/settings/organization/schools/$id?tab=…` | School shape; audit log entries (which entity types appear: are people entities present?) |
| W4 | Security Policies → Roles & Permissions | `/settings/security-policies?tab=roles` | Confirm no API call (static matrix); compare displayed grants with backend defaults |
| W5 | Security Policies → User Assignments | `…?tab=assignments` | `GET /users?limit=100` shape (status, globalRole, lastLoginAt, staffId); pagination; Assign User modal open only (schools/roles offered) |
| W6 | User Accounts (direct URL) | `/settings/access` | Users list shape; stats; row actions offered (not clicked); status labels |
| W7 | Self security | `/settings/security` | Security summary, sessions, MFA state shape |
| W8 | People overview | `/people` | Staff list call(s); how the KPIs are computed vs response |
| W9 | Staff Directory | `/people/staff` | `GET /staff` params and page size; employment status vs System Access per row; "need attention" signals; filters available |
| W10 | Staff profile, every tab | `/people/staff/$id` (Overview, Profile, Assignments, Credentials, Trainings, History, Leave, Security) | Each tab's calls and shapes; `userId` presence; employment history for terminated staff; security summary for linked users |
| W11 | Staff wizard (open, step through, no submit) | `/people/staff/new` | Fields collected; "create login" option; which endpoint it would call (from code; not submitted) |
| W12 | Academics → Students list | `/academics/students` | List params, page size, status values (pending/active), guardian slimming |
| W13 | Student profile, every tab (incl. Family) | `/academics/students/$id?tab=…` | `GET /academics/students/:id` guardian shape (email, hasPortalAccess, no userId); family group call; timeline/sections/grades/attendance calls |
| W14 | Enrollment → Registration wizard (open, no submit) | `/academics/students/enrollment?tab=registration` | Guardian "Portal access" checkbox and student email field; endpoint it would call |
| W15 | Sections / Teachers | `/academics/sections`, `/academics/teachers` | Teacher↔section shape; the academics "active teachers" count vs staff directory |
| W16 | Finance touch points for identity (read-only) | `/finance` student account, family view | How finance resolves students/guardians (`linked=true` usage) |
| W17 | Parent persona (if provided) | `/parent-portal` | Exact children request and response; empty-state behaviour; `/users/me` assignments |
| W18 | Student persona (if provided) | `/student-portal` | Self lookup; any family/sibling data |
| W19 | Teacher / Principal persona (if provided) | People, Students, Settings | Which actions are shown vs which calls succeed (reads only); 403 handling |

## Output
`UI_WALKTHROUGH_EVIDENCE.md` (sanitized):
- for each screen, the requests (method, route template, params, status, timing) and the response shapes;
- the UI-vs-API consistency observations;
- confirmations or refutations of the audit findings (UX-, LC-, GP-, SEC-);
- the gaps that need personas or a database read.
