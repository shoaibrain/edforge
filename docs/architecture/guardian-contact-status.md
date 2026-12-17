# Guardian as an Ed-Fi Contact: as-built status and amendment (#1477)

Status: amendment to `docs/decisions/adr-guardian-contact.md` (proposed 2026-11-20), written 2026-12-17 by Lane G for the owner's DR-005 approval. Reviewer: R3.

DR-005 says deeper Ed-Fi alignment, including guardians as Contacts, needs a written ADR approved by the CEO.
The ADR was written, and #1625 then built its first phases without a recorded DR-005 approval.
This note records what was built, where it differs from the ADR, and what is left, so the owner approves one accurate picture.

## 1. Phase status on main `12f102f`

| ADR phase | Status | Evidence |
|---|---|---|
| 1. Schema: Contact and StudentContactAssociation, keys, lookups | **Built, with a change** (section 2) | `academics/src/common/entities/contact.entity.ts`; shared-types `contact.schema.ts` |
| 2. Back-fill, dry run first, idempotent, audited | **Script built**; production runs not verified here | `scripts/operations/academics-edfi-contacts-backfill.ts`, plan in `students/contacts/contact-backfill-plan.ts` |
| 3. Dual write | **Built** | `students/contacts/contacts.service.ts` writes Contact, association, lookups and the `guardians[]` projection in one transaction |
| Write API | **Built on existing routes** | `GET/POST /academics/schools/{schoolId}/contacts`, `GET/PATCH .../contacts/{contactUniqueId}` |
| Families reference contacts | **Built** | `FAMILY.payerContactId`, `contactIds[]`; `primaryContact` re-synced on Contact edits |
| Finance reads the contact | **Built** | `finance/src/common/services/direct-reads.ts` reads `CONTACT#` for the payer |
| 4. Switch reads (directory, family search, duplicate check, pickup lists) | **Partly**: the directory keys on `contactId` when present (`students/guardian-directory.ts` `guardianKey`), else falls back to email/phone hash | |
| Portal login per person | **Partly**: `CONTACT.loginUserId` mirrors the link (`contact-login.ts`); the data scope still reads `GUARDIAN_LINK#{userId}#{studentId}` | `common/services/data-scope.service.ts` |
| Restriction per person | **Not done**: `contactRestricted` is per association (correct per the ADR) but no cross-child warning yet | |
| Message consent per person | **Not done**: SMS consent and #1976 guardian consent are keyed by `studentId` + `guardianId` | `messaging/absence-texts.service.ts`, #2048 |
| 5. Retire `guardians[]` as a source; retire `GUARDIAN_LINK` | **Not done** | |
| 6. Ed-Fi read API and conformance tests | **Not done** | |

## 2. Where the build differs from the ADR

| ADR said | Built | Assessment |
|---|---|---|
| A new contact GSI in `ecs-dynamodb.ts` | No new GSI: GSI1 `TENANT#{tid}#CONTACT` for name listing, GSI2 `CONTACT#{contactId}` for "children of this person" | Better: no table change, no Tier 2 schema deploy. GSI2 rows carry the tenant only in the item, so reads filter on `tenantId` (same residual as other academics GSI2 rows). |
| Ed-Fi field names (`lastSurname`, `telephones[]`, `relationDescriptor`) in storage | EdForge names (`lastName`, `phone`, `relationship`) | Acceptable: Ed-Fi conformance is a read-boundary concern under DR-005. The mapping is in `docs/architecture/family-household-model.md` section 5. |
| Hash matches are candidates confirmed through a merge route | Back-fill merges only on a shared `contactUniqueId` or same-family siblings with the same relationship and name; shared phone or email is reported, never merged | Safer than the ADR (household landlines). Keep. |
| `acadSharedContacts` stays off | The flag now defaults on unless set to `off` (`libs/common-utils/src/academic-flags.ts`) | Needs the owner's acknowledgement: it is a behaviour change on live tenants that went out with #1625. |

## 3. Decisions taken in this amendment

1. **Data-processing consent stays per child per school** (#1976 key unchanged). Messaging consent becomes per person: `MESSAGE_CONSENT#{contactId}#{channel}#{phoneHash}`, read with fallback to the old rows until a back-fill has run.
2. **A student merge must carry relationship rows.** Today the merge sweep reads the bare-`studentId` GSI2 partition and the document prefix, so `STUDENT_CONTACT#`, consent and `GUARDIAN_LINK#` rows of the duplicate are left behind. Handled in `docs/architecture/student-reentry-and-merge-leftovers.md`.
3. **Portal scope switch waits for pool-per-tenant (#1785).** Real guardian logins arrive with it; switching the scope earlier has nobody to test against.
4. **Ed-Fi reads live under `/academics/ed-fi/...`** so they fall under the academics catch-all after #2202 and cost no gateway node.

## 4. Remaining work, in order (each one PR, flag off, plan section 6 gates)

1. Cross-child restriction warning (read only; no data change).
2. `livesWith` on the association (family design section 6).
3. Person-level message consent with fallback read, then a dry-run back-fill script (owner runs production).
4. Student merge carries `STUDENT_CONTACT#`, consents and links (merge design).
5. Portal data scope from associations, behind `acadContactPortalScope`, after #1785.
6. Ed-Fi reads and conformance tests against `packages/edfi-ts-models` Contact and StudentContactAssociation.
7. Retire `GUARDIAN_LINK` and make `guardians[]` projection-only, after a full release with phase 5 on and no drift reported by a parity script.

## 5. Owner decision requested (DR-005)

Approve the guardian-contact ADR as amended by this note: the as-built storage (sections 1 and 2), the decisions in section 3 and the order in section 4.
Until approved, no lane starts items 5 to 7. Items 1 to 4 finish what #1625 shipped and add no GSI and no table, but two of them change stored data: item 2 adds a field (`livesWith`) to `STUDENT_CONTACT#` rows, and item 3 adds a new key family (`MESSAGE_CONSENT#{contactId}#{channel}#{phoneHash}`) with a dry-run back-fill. Item 1 is read-only; item 4 moves existing row types to the surviving student and adds no new key.

## 6. Review

R3 verdict at 1778591: not safe to merge, one factual fix (section 5 said items 1 to 4 change no storage model). Fixed in the next commit.
