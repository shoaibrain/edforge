# One family model: household, people, children, payer (#1866)

Status: design, 2026-12-17. Lane G. Reviewer: R3 (verdict below when given).
Part of #1851 (1E). Builds on the guardian-as-Contact ADR (`docs/decisions/adr-guardian-contact.md`, #1477) and its as-built note (`docs/architecture/guardian-contact-status.md`).

## 1. Problem

The app shows four words for overlapping things: guardian, parent, contact and family.
An operator cannot tell whether editing a "guardian" on one child changes the "contact" on a sibling, or who the "family" bills.
Fee statements, the guardian portal and messaging all need one answer to "who are this child's people, and who pays".

## 2. What exists on main (read 2026-12-17, main `12f102f`)

| Thing | Row (academics table, PK = bare tenant UUID) | Scope | Built by |
|---|---|---|---|
| Guardian copy on the student | `Student.guardians[]`, each entry stamped with `contactId` | one child | original; `contactId` from #1625 |
| Person (Ed-Fi Contact) | `CONTACT#{contactId}`, GSI1 `TENANT#{tid}#CONTACT` by name | whole tenant | #1625 |
| Dedupe lookups | `CONTACT_PHONE#{digits}#{contactId}`, `CONTACT_EMAIL#{email}#{contactId}` | whole tenant | #1625 |
| Person-to-child facts (Ed-Fi StudentContactAssociation) | `STUDENT_CONTACT#{studentId}#{contactId}`, GSI2 `CONTACT#{contactId}` | one child, one person | #1625 |
| Household | `FAMILY#{familyId}` with `payerContactId`, `contactIds[]`, `primaryContact` snapshot | one school | FB-1.2, #1625 |
| Household membership | `FAMILY_MEMBER#{familyId}#{studentId}`, GSI2 bare `studentId` | one child | FB-1.2 |
| Portal login link | `GUARDIAN_LINK#{userId}#{studentId}`; `CONTACT.loginUserId` mirrors it | per child | CORE-5.B03, #1625 |
| Data-processing consent | `GUARDIAN_CONSENT#{studentId}#{schoolId}#{guardianId}#{type}` | per child, per school | #1976 (#2048) |
| SMS consent | `MESSAGE_CONSENT` keyed by `studentId` and `guardianId` | per child | absence texts |
| Finance payer read | finance reads `STUDENT#` then `CONTACT#` directly (`finance/src/common/services/direct-reads.ts`) | per child | #1625 |

The person record exists and is dual-written (`academics/src/students/contacts/contacts.service.ts`).
What is missing is one agreed meaning for each word, and the rules that hang off the household.

## 3. Decision: one vocabulary, four nouns

| Noun in the UI and API | Means | Stored as | Ed-Fi |
|---|---|---|---|
| **Family** | A household at one school: the children who live together and the adults responsible for them | `FAMILY#` + `FAMILY_MEMBER#` | none (EdForge extension; Ed-Fi has no household resource) |
| **Parent or guardian** (one person) | An adult known to the school | `CONTACT#` | `Contact` |
| **Relationship** | What that adult is to one child: mother, local guardian, emergency only, can pick up, restricted | `STUDENT_CONTACT#` | `StudentContactAssociation` |
| **Payer** | The adult the family's fees are billed to | `FAMILY.payerContactId` | none (finance extension) |

Rules:
1. "Contact" is an internal and Ed-Fi word. The UI says "parent or guardian" for the person and "family" for the household. "Emergency contact" stays as a relationship flag, not a separate list.
2. A person is edited once (on `CONTACT#`), and the change reaches every child through the existing dual write. Relationship facts are edited per child.
3. `Student.guardians[]` is a read projection kept for the shell, the people app and the portal. New code reads contacts and relationships; it never writes `guardians[]` except through the contacts service.

## 4. Decisions on the hard cases

Each is an agent call under plan rule 3, with the reason.

| Case | Decision | Reason |
|---|---|---|
| Children of one household at two schools of the same tenant | Two families (one per school), the same people | Finance books, agreements and statements are per school; a cross-school family would break school-scoped access and the school-as-controller rule (#1976). The family page shows "also has children at <school>" from the shared contacts, read-only. |
| Separated parents, two homes | One family per child stays (FB-1.4 invariant). The other parent is a person with a relationship to the child and `livesWith: false` | The single-family invariant protects billing. Ed-Fi carries `livesWith` on the association, which is the honest place for it. Split billing, if ever needed, is an agreement feature, not a second family. |
| Who may see the family | The child's school staff with student read; a parent sees only families where they are a person with portal access to at least one child | Guardian scope is own child only (plan section 6). A parent never sees another adult's contact details on a shared family unless they are both on the same child's relationship list. |
| Payer leaves (relationship ended) | Family keeps `payerContactId`; finance shows "payer no longer linked" and asks the school to choose another | Never silently move a bill to someone else. |
| Restricted person (custody) | Restriction is on the relationship, per child; adding that person to a sibling warns the staff member | Already the ADR's rule; repeated here because families make the sibling case common. |
| Communication preferences | Channel preferences and SMS/WhatsApp consent belong to the person (`contactId` + channel + number), not the child. Data-processing consent stays per child per school | A parent of three should not be asked three times to accept texts; data-processing consent is a legal fact about one child's record at one controller (school). |
| Portal access | One login per person (`CONTACT.loginUserId`); the data scope is "children where this person has a live relationship with `hasPortalAccess`" | Removes per-child `GUARDIAN_LINK` rows (phase 6 of the ADR). Until then the link rows stay authoritative. |

## 5. Ed-Fi mapping

| Ed-Fi `Contact` field | EdForge `CONTACT#` today | Gap |
|---|---|---|
| `contactUniqueId` | `contactUniqueId` | none |
| `firstName`, `middleName`, `lastSurname` | `firstName`, `middleName`, `lastName` | rename on the Ed-Fi read only |
| `addresses[]` | `address` (one) | one address is enough for V1; the Ed-Fi read wraps it in an array |
| `telephones[]` with type and priority | `phone`, `phoneType`, `alternatePhone` | Ed-Fi read emits up to two entries, order of priority 1 and 2 |
| `electronicMails[]` | `email` | one, flagged primary |
| `sexDescriptor`, `languages[]`, `highestCompletedLevelOfEducationDescriptor` | not stored | optional in Ed-Fi; add only when a report needs them |
| occupation, employer | `occupation`, `employer` | EdForge extension |

| Ed-Fi `StudentContactAssociation` field | EdForge `STUDENT_CONTACT#` today | Gap |
|---|---|---|
| `relationDescriptor` | `relationship` (EdForge list incl. `local_guardian`, `elder_sibling`) | a mapping table to Ed-Fi `RelationDescriptor` values on the Ed-Fi read |
| `primaryContactStatus` | `isPrimary` | none |
| `legalGuardian` | `isLegalGuardian` | none |
| `emergencyContactStatus` | `isEmergencyContact` | none |
| `livesWith` | not stored | add (section 4) |
| `contactPriority` | not stored | derive from order on the student until a screen needs it |
| `contactRestrictions` | `contactRestricted` (boolean) | Ed-Fi is free text; emit "restricted" when true |
| beginDate/endDate (EdForge extension) | `beginDate`, `endDate` | none |

## 6. Follow-up work, for the owning lanes

None of this is built by Lane G. Each item is one PR behind a flag that is off, with the plan section 6 gates.

1. **Association fields:** add `livesWith` to `STUDENT_CONTACT#` and the guardian schema; dual write. No new key, no GSI. (Academics students owner.)
2. **Family read shows the people:** already returned as `guardians` on family detail (#1625). The frontend unifies the Contacts and Families screens on one "Family" page. Ask on #2200.
3. **Person-level message consent:** new rows `MESSAGE_CONSENT#{contactId}#{channel}#{phoneHash}`, read with a fallback to the old per-child rows; a dry-run back-fill. Coordinate with messaging M4.
4. **Guardian consent stays per child per school** (#1976 key unchanged). The family page lists each child's consent state.
5. **Student merge moves relationship rows:** the merge sweep does not move `STUDENT_CONTACT#` rows today (see `docs/architecture/student-reentry-and-merge-leftovers.md`).
6. **Portal scope from relationships:** ADR phase 6, after pool-per-tenant (#1785) when real guardian logins exist.
7. **Ed-Fi reads:** `/ed-fi/contacts` and `/ed-fi/studentContactAssociations` with the mapping above (ADR phase 9). Under a catch-all prefix after #2202 they cost no gateway node only if they live under an existing prefix; choose `academics/ed-fi/...`.

## 7. What does not change

- No new GSI, no new table, no new paid service.
- No data migration is required by this design. The #1625 back-fill script (`scripts/operations/academics-edfi-contacts-backfill.ts`, dry run by default) covers older rows; whether it has run on each tenant is not verified here, and running it on production is an owner step.
- Finance keeps reading the payer through `direct-reads.ts`; no new cross-service grant.

## 8. Review

R3 verdict: safe to merge at 2da261b (facts checked against main 12f102f). This line is the only change since that verdict.
