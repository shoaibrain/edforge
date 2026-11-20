# ADR: Guardian as a first-class Ed-Fi Contact

**Status:** proposed, 2026-11-20. The owner asked for it; Platform Core review is on #926.

## Context

Guardians matter as much as students and staff in EdForge. They are used for:
- admission;
- pickup authorization;
- custody restrictions;
- fee billing through families;
- the guardian portal;
- future messaging.

Today a guardian is **not** an entity. Each person is a copy inside every child's student row:
- **Storage.** Guardians live in `Student.guardians[]` in the academics table (`common/entities/student.entity.ts`).
- **Duplication.** One parent of three children is three independent copies. Editing one child's guardian leaves the other copies stale.
- **Identity is guessed.** "Same person" is inferred on every read from an email or phone hash (`students/guardian-directory.ts`). It drifts as the copies diverge.
- **Facts about the person are stored per child.** Custody restriction (`contactRestricted`), message consent, portal link status and portal intent are all per student. A restriction set for one child does not protect the same person's other children.
- **Portal login is linked per student.** The link is `GUARDIAN_LINK#{userId}#{studentId}`, with an email-match fallback.
- **Families hold another copy.** The family `primaryContact` is a typed copy, not a reference.
- **ACAD-6.B02 (#1414, flag `acadSharedContacts`, off)** links copies under a shared `contactUniqueId`, but it still has no person record.

The Ed-Fi Data Standard (v5+, `packages/edfi-ts-models`) models this as two resources:
- **Contact** (formerly Parent) is the person.
- **StudentContactAssociation** holds the relationship facts that belong to the pair.

EdForge aims for Ed-Fi certification, so its storage and API should follow this split.

## Decision

### 1. Contact: one record per person per tenant
- **Key:** `CONTACT#{contactId}`. A contact spans schools within the tenant. It holds:
  - `contactUniqueId`;
  - names (`firstName`, `middleName`, `lastSurname`, preferred names);
  - `sexDescriptor`;
  - `addresses[]`;
  - `telephones[]`: `telephoneNumber`, `telephoneNumberTypeDescriptor`, `orderOfPriority`, `doNotPublishIndicator`;
  - `electronicMails[]`: address, type, `primaryEmailAddressIndicator`;
  - `languages[]`;
  - `highestCompletedLevelOfEducationDescriptor`, occupation and employer (EdForge extension);
  - `version`.
- **Portal login.** `loginId` and `personReference` correspond to the portal login. EdForge stores the login `userId` on the contact: one login per person, not per child.
- **Dedupe lookups.** Sparse lookup rows `CONTACT_PHONE#{normalizedDigits}#{contactId}` and `CONTACT_EMAIL#{normalized}#{contactId}`. The ACAD-5.B05 duplicate rule and family search become key reads instead of roster scans. Phone normalisation reuses ACAD-5.B02.

### 2. StudentContactAssociation: the facts about one child and one person
- **Key:** `STUDENT_CONTACT#{studentId}#{contactId}`, plus a GSI on `contactId` that lists a person's students.
- **Ed-Fi fields:**
  - `relationDescriptor`, mapped from the EdForge relationship list, including ACAD-6.B01 `local_guardian` and `elder_sibling`;
  - `primaryContactStatus`;
  - `livesWith`;
  - `emergencyContactStatus`;
  - `contactPriority`;
  - `legalGuardian`;
  - `contactRestrictions`.
- **EdForge extensions:** `canPickup`, `portalAccess`, `beginDate`/`endDate` (ended associations are kept as history), `version`.
- **Emergency contacts.** `Student.emergencyContacts[]` becomes associations with `emergencyContactStatus: true`, so every contact lives in one place.

### 3. Rules that hang off the person
- **Custody restrictions** are recorded on each association (Ed-Fi `contactRestrictions`). Staff are warned when a restricted person is linked to another child.
- **Message consent** (when messaging returns from the roadmap) is keyed `MESSAGE_CONSENT#{contactId}#{channel}#{telephoneHash}`, so it is per person and per number.
- **Portal access.** The login maps to the contact. The data scope reads the person's active associations, replacing per-student `GUARDIAN_LINK` rows.

### 4. Families
- Ed-Fi has no household resource, so the family stays an EdForge extension.
- A family references `contactId`s (a payer or primary contact) and its students, instead of a typed `primaryContact`.
- Family billing reads the contact.

### 5. API
- **Writes:**
  - `POST/PATCH /academics/contacts`;
  - `POST/PATCH/DELETE /academics/students/:id/contacts/:contactId` (the association);
  - a merge route for duplicate people, following the audited ACAD-5.B06 pattern.
- **Reads:** `GET` student responses keep `guardians[]` as a read projection composed from the associations. The shell, the people MFE and the portal keep working unchanged.
- **Ed-Fi conformance:** an Ed-Fi-shaped read (`/ed-fi/contacts`, `/ed-fi/studentContactAssociations`) is added in a later phase.
- **Audit:** every write goes through `AcademicAuditService.commit` (ADR-07).
- **Personal data:** logs and audit rows record only the names of changed fields, never the values.

## Migration (each phase behind a flag, off → warn → enforce)

1. **Schema.** shared-types Contact and StudentContactAssociation schemas, entities, keys and the GSI. The GSI goes into `server/lib/tenant-template/ecs-dynamodb.ts` and ships with `tenant-template-stack-basic` first.
2. **Back-fill (operator-run, dry run first, idempotent, audited).**
   - Create one contact per distinct person found in `guardians[]`.
   - Use 6.B02 `contactUniqueId` links as certain matches. Directory hash matches are only **candidates**, which a school leader confirms through the merge route.
   - Create associations from each embedded entry.
   - Store `contactId` back on the embedded entry.
3. **Dual write.** Student guardian edits write the contact and association, and keep the embedded copy in sync.
4. **Switch reads.** The directory, family search, duplicate check, portal data scope and pickup lists read contacts and associations.
5. **Remove the embedded source.** `guardians[]` becomes a projection only, and the `GUARDIAN_LINK` rows are retired.
6. **Ed-Fi API and conformance tests.**

## Ownership

Platform Core owns the guardian portal, login linking and contact restriction (CORE-5, CORE-11), so this is a joint epic:
- **Academics:** the entities, back-fill, dual write and read projection.
- **Platform Core:** login → contact linking, the portal data scope and the identity role-grant source (`source: 'guardian'`).

## Consequences

- **Benefits:**
  - One record per person, so an edit reaches every child.
  - Restriction and consent attach to the right person.
  - Dedupe and search use indexes instead of scans.
  - Storage matches Ed-Fi, which supports certification.
- **Cost:** a data migration over live tenants, with a dual-write period.
- **Unchanged API:** read compatibility keeps the current UI working throughout.
- **ACAD-6.B02 shared contacts** is a stepping stone. Its links seed phase 2, and its flag stays off.
