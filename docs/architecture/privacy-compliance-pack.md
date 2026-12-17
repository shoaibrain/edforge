# Privacy and compliance pack (#1861)

Status: design, 2026-12-17. Lane G. Reviewer: R3.
Part of #1851 phase 2. Done when a school can answer "what do you hold on my child" and delete it in one sitting.

**This is not legal advice and makes no compliance claim.** Before EdForge tells any school it complies with a law, a lawyer reads the primary text (for Nepal, the Individual Privacy Act 2075 and its regulations) against this design. That read is an owner step (plan section 7, item 9). Until then every school-facing text says what EdForge does, never that it "complies".

## 1. Roles

The school is the controller of its pupils' and staff data; EdForge is its processor (`docs/operations/data-retention.md`).
Each school in a tenant is its own controller, which is why consent rows carry `schoolId` (#1976).
EdForge acts on a school's written request only, and the owner approves every production write that removes data.

## 2. What is built (main `12f102f` and open PRs)

| Piece | State | Where |
|---|---|---|
| Guardian consent records (data processing, cross-border hosting), append-only events, notice version whitelist | Merged (#2048); deploy state not verified here | `academics` `GUARDIAN_CONSENT#`, shared-types `guardian-consent.schema.ts` |
| Terms acceptance at sign-up, IP stored as a /24 or /48 prefix only | Merged (#2035) | `CONSENT#terms#{version}` |
| Whole-school export and offboarding with a retention window and deletion receipt | Merged (#2052, #2073); follow-up #2086 open | `scripts/tenant/offboarding.ts`, `docs/operations/tenant-offboarding.md` |
| School self-export (TenantAdmin, once per 24 h, 10-minute link) | Merged (#2073) | `POST /data-exports`, `GET /data-exports/latest` |
| One-student export with an erase plan (read-only script) | Merged (#2186) | `scripts/operations/student-data-export.ts`, `docs/operations/student-data-request.md` |
| Retention table (current vs target) | Proposal | `docs/operations/data-retention.md` |
| Student document retention sweep, report-only; legal hold | Open (#2074, #2088) | `analytics-stack` function |
| Data incident runbook | Proposal | `docs/operations/incident-data-breach.md` |

The gap to "one sitting": the per-student export and erase run as operator scripts, there is no school-level retention setting, and the school has no notice or agreement text to hand to parents.

## 3. Design

### 3.1 Privacy settings per tenant (identity, Lane D)

One row `PRIVACY#SETTINGS` in the tenant's identity partition, TenantAdmin only, audited:

| Field | Default | Bound |
|---|---|---|
| `deletedRowDays` | 90 | 30 to 90: a school may shorten, never extend past the platform target |
| `leaverContactYears` | 3 | 1 to 3 |
| `documentRecycleDays` | 30 | 30 to 90 (sweep minimum is 30) |
| `dataRequestContact` | the tenant admin's school email | free text, max 200 |
| `noticeVersion` | latest whitelisted version | from the whitelist only |

Sweeps read these with the platform target as the ceiling. Finance retention (7 years, D-12) is not a school setting.
Flag `acadPrivacySettings`, off.

### 3.2 Templates (docs, versioned)

Files under `docs/legal-templates/` (new, owned by Lane G), each with a version id that must match the shared-types whitelist:

1. **Privacy notice to parents** (school's voice): what the school records, why, who sees it, how long, the cross-border hosting fact, how to ask for a copy or removal. English and Nepali.
2. **Data processing terms** (EdForge to school): processor duties, sub-processors (AWS region named by the owner, email/SMS providers in use), breach notice to the school, deletion on exit.
3. **Consent wording** for `data_processing` and `cross_border_hosting`, matching `2026-12-v1`.
4. **School breach notice** to parents, used only on the owner's yes (runbook rule).

Each file opens with "Draft. Not legal advice. Needs a lawyer's read before use." The frontend links the notice from the guardian consent screen by version.

### 3.3 Subject request in the app: "what do you hold on my child"

Turns the #2186 script into a school self-service flow. Flag `acadStudentDataRequest`, off.

1. `POST /academics/students/{studentId}/data-requests` with `{ kind: 'copy' | 'erase', reason }`. TenantAdmin or Principal of the student's school. Writes `DATA_REQUEST#{studentId}#{requestId}`, audited. No new gateway node after #2202 (academics catch-all).
2. A `copy` request runs as a background job on the existing jobs queue: the same row selection as `student-data-export.ts` (student partition rows, linked contacts). The job holds no user token, and no token is ever stored on the request row. Finance builds its own part: the request handler publishes a `student.data-request` event on the existing academics-to-finance event path, finance writes its rows for that student under the same request prefix, and the job assembles the bundle once both parts are present (or marks finance "not included" after a bounded wait). No new cross-service IAM. Output: one JSON and a readable PDF summary (pdf-renderer) under `tenants/<id>/data-requests/<requestId>/`, tagged for 7-day expiry like other generated files. Download link 10 minutes, audit row per download, never logged.
3. The PDF answers the question in plain words: record sections, counts, dates, who can see each section, what is kept and why.
4. An `erase` request first produces the erase plan (`REDACT`, `KEEP_FINANCE`, `KEEP_SHARED`) and shows it to the requester.
5. **Erase execution** needs a second school leader (TenantAdmin) to confirm the plan within 7 days, a completed copy request for the same student, and no legal hold on any document. It then applies `REDACT` (names, contact details, free text cleared; ids, dates and amounts kept), unlinks `KEEP_SHARED` guardians, keeps finance rows, removes the student's document objects through the documents sweep path, and writes a receipt row. Production erase stays behind a per-tenant flag the owner sets (DR-042), so the first real erase is an owner decision.
6. Guardian portal logins of a removed relationship are disabled through the existing guardian-unlinked consumer; Cognito user deletion follows when no child remains.

### 3.4 Retention sweeps (Lane E operations, Lane B documents)

The data-retention targets become two report-only sweeps (deleted rows past `deletedRowDays`; leaver contact details past `leaverContactYears`), each with a report on Scoggins before any delete mode. Delete mode is an owner decision per sweep, like #1850.

### 3.5 Coverage rule

Every new key prefix and S3 prefix is covered by the deprovisioner, the export bundle, the retention sweep **and the student data request selector** in the same PR (plan rule 15 plus one). A spec lists student-keyed builders without a selector entry, the same registry idea as the merge design (`student-reentry-and-merge-leftovers.md`).

## 4. Order of work

1. Templates (docs only, Lane G) and the lawyer-read checklist for the owner.
2. Privacy settings row and read (Lane D).
3. Copy request job and PDF summary (academics students owner; pdf-renderer after #2187).
4. Report-only retention sweeps (Lane E).
5. Erase execution (academics students owner), last, after the copy flow has run on Scoggins.

## 5. Questions for the lawyer (owner step)

1. Does the Individual Privacy Act 2075 treat the school as the data controller and EdForge as processor, and what must the processor contract say?
2. Is consent the right basis for routine school records, or is it another basis with notice only? (The consent records exist either way.)
3. Is hosting outside Nepal allowed with consent, and is the `cross_border_hosting` wording enough?
4. Is there a breach notice deadline to the school, the regulator or parents?
5. Are the retention periods (finance 7 years, leaver contacts 3 years, audit 2 years) consistent with the Act and with education record rules?
6. What must a response to a parent's access request contain, and in what time?

## 6. Review

R3 verdict at 7610532: not safe to merge, one design fix (the queued job read finance with the caller's token) and one nit (deploy state). Both fixed in this commit: finance builds its own part from an event; deploy state says not verified.
