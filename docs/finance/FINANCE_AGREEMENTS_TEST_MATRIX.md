# Family Financial Agreements — test matrix

**Layers:**
- **I** = integration on DynamoDB Local (`server/application/test/integration/finance-agreements-billing.integration.spec.ts`,
  new; real services, HTTP edges stubbed with `finance-stubs.ts`, `assertBooks()` after every money step).
- **U** = unit.
- **C** = controller / authz.
- **FE** = vitest + MSW.
- **E2E** = Playwright, mocked.

**Arithmetic:** in paisa (`money.ts`, `paisa()` from `finance-books.ts`). A mocked unit test alone does
**not** establish billing correctness: every pricing row needs an **I** case.

**Fixture:**
- school S, students A1, A2, C;
- tuition annual 18,000 (`tuition`) and transport monthly 900 (`transport`);
- agreement G: fixed_total 20,000 (A1 12,000 / A2 8,000), covering tuition, 2026-09-01..2027-06-30.
  The repro used this fixture.

**Status column:**
- **today**: passes on `main`;
- **fails**: becomes `it.failing` until its ticket lands;
- **new**: not yet written.

| # | Scenario | Initial state → action | Expected financial effect / persisted rows | API / UI | Invariants | Layer | Status | Ticket |
|---|---|---|---|---|---|---|---|---|
| T01 | Draft agreement | G draft → generate tuition A1 | Catalog 18,000; no agreement fields | Preview: no agreement line | books | I | today | — |
| T02 | Activation posts nothing | G draft → activate | Row `active`, locks, pointers; **no BILLING_ACCOUNT, no LEDGER rows** | 200, v2 | books unchanged | I | today (S1) | — |
| T03 | Fixed-total, two students | G active → tuition + transport for A1, A2 | 1,290,000 and 890,000; header and line `agreementId`, `agreementVersion`, `agreementChainId`; term-lock rows | Invoice detail "via agreement … v2" | Σ agreement lines = 2,000,000; books | I | today (S1) | — |
| T04 | Uncovered fee keeps standard rules | as T03 | Transport line = catalog incl. tax and sibling rule | — | — | I | today | — |
| T05 | Second invoice of the term, mixed | T03 → Mangsir tuition + transport A1 | Transport 90,000 only; tuition dropped with notice `ALREADY_PRICED_BY_AGREEMENT` | Preview shows the note | Σ agreement A1 = 1,200,000 | I + U | **fails** (S2) | FIN-AG.5 |
| T06 | per_student, other covered type later (#753) | per_student tuition + exam; bill tuition → bill exam | Exam line at the agreed amount | — | Σ lines ≤ Σ terms | I + U | **fails** (U `it.failing` exists) | FIN-AG.5 |
| T07 | Bulk = single | 3 students, one covered, bulk with the same fees | Same lines and totals as T03/T05 per student; nobody skipped for uncovered fees | Bulk preview totals = generated totals | books per student | I | **fails** (bulk skip) | FIN-AG.5 |
| T08 | Enrollment webhook | Covered student enrols with auto-apply tuition | Agreement-priced, auto-issued | — | books | I | new (U exists) | FIN-AG.18 |
| T09 | Retry / idempotency | Same generate twice with `Idempotency-Key`; and 6 concurrent creates | One invoice; one term lock | Second call replays | books | I | new | FIN-AG.18 |
| T10 | Override after priced | T03 → A2 tuition with `overrideAgreement` | 409 `AGREEMENT_ALREADY_PRICED`; nothing written | Dialog explains; no override button | A2 balance unchanged | I + C + FE | **fails** (S2b) | FIN-AG.6 |
| T11 | Override before priced | G active, A1 not yet billed → override | Catalog price; durable bypass audit row; duplicate guards still run | Provenance `overrides[]` | books | I | new | FIN-AG.6 |
| T12 | Standard draft before activation | Draft catalog tuition A1 → activate G | Activation 409 lists the **draft**; issuing that draft → 409 `AGREEMENT_COVERS_DRAFT` | Conflict dialog lists drafts | — | I | **fails** (S6) | FIN-AG.7 |
| T13 | Cancel after billing | T03 → cancel G → catalog tuition A1, same year | 409 `FEE_PRICED_BY_AGREEMENT` (AG-D3) | — | A1 balance unchanged | I | **fails** (S4) | FIN-AG.8 |
| T14 | Cancel before billing | G active → cancel → bill tuition | Catalog; locks freed | — | books | I | today | — |
| T15 | Cancel with paid invoice | T03 + payment on A1 → cancel G | A1's invoice and payment unchanged | Detail shows "billed under a cancelled agreement" | books; `INVOICE_IDENTITY` | I | new | FIN-AG.18 |
| T16 | Version: non-financial edit | T03 → title edit | Same id; `termsVersion` unchanged; invoice `agreementTermsVersion` still matches | Provenance shows the **pinned** title | — | I | **fails** (S3) | FIN-AG.9 |
| T17 | Version: financial edit | T03 → allocation change | New id, `termsVersion + 1`, `approvedBy` = editor; old row superseded; A1 not re-billed (409 or drop) | Versions shows both with a diff | Σ ≤ chain's first priced terms | I | partly today (S3) | FIN-AG.9 |
| T18 | Mid-period start | Agreement from 2026-12-01; invoice issued 2026-11-20 for period "Poush" | Rule AG-D1/D8: priced by the issue date (today) → catalog. Documented | Preview explains "agreement starts …" | — | I | new | FIN-AG.17 |
| T19 | Expired agreement | effectiveTo yesterday | Catalog; list shows `expired`; a new activation reclaims the lock | — | — | I | today (unit) | — |
| T20 | Overlap | Second agreement for A1 | Draft: advisory 409; activate: `AGREEMENT_OVERLAP` | — | — | I | today | — |
| T21 | Student transferred | A1 now at another school | Generate refuses `STUDENT_NOT_IN_SCHOOL`; agreement never prices at the new school | — | — | I | new | FIN-AG.18 |
| T22 | Cross-school agreement | Create for a student of another school | 400 `AGREEMENT_STUDENT_NOT_ENROLLED` | — | — | C | today (unit) | — |
| T23 | Parent / payer access | Parent token → any agreement route | 403 | — | — | C (authz-coverage) | today | — |
| T24 | Finance staff without `billing:manage` (VP, Cashier) | GET agreements | 403; student summary per AG-D7 | Account card hidden / redacted | — | C + FE | new | FIN-AG.10 |
| T25 | Concurrent activate and cancel | Activate ‖ cancel same version | One wins; the other 409 `CONCURRENT_UPDATE`; locks consistent | — | locks ↔ status | I | new | FIN-AG.18 |
| T26 | BS date typed as AD | Create with 2083-07-23..2083-12-30 | 400 `AGREEMENT_DATE_OUT_OF_RANGE` | Wizard uses the BS picker in BS tenants | — | U + I + FE | **fails** (S5) | FIN-AG.1/AG.2 |
| T27 | Date rendering out of range | `formatDateDual('2083-07-23')` | AD shown + "date outside supported range"; never `BS 2000/01/01` | — | — | FE | **fails** | FIN-AG.13 |
| T28 | Summary counts | Active ×2 (3 students, 1 shared), cancelled ×1 (2 students) | "Students covered" = 3 (active now, distinct), labelled | Matches dashboard `studentsCovered` | — | FE + U | **fails** (counts 5) | FIN-AG.14 |
| T29 | Agreement detail | G with A1, A2 | Names, numbers, grade, links to accounts; "unresolved" for unknown ids; related invoices; billed / not billed | — | Σ billed = Σ agreement lines | FE + C | new | FIN-AG.15/16 |
| T30 | Student account | A1 covered by G | Agreement card: title, status, covered types, allocation 12,000, billed 12,000, not yet billed 0; **balance unaffected** | — | balance = books | FE + C | new | FIN-AG.10/11 |
| T31 | Invoice detail traceability | T03 invoice | Agreement link + "Terms v1 (approved by … on …)"; provenance resolves the pinned version even after renames | — | — | FE + I | new | FIN-AG.9 |
| T32 | Statement and receipt | T03 + payment | Statement lines = posted invoices; receipt lists the invoice; no agreement totals shown as postings | — | statement closing = books | I | today (rehearsal pattern) | FIN-AG.18 |
| T33 | Flag off | `BILLING_AGREEMENTS_ENABLED=false` | Catalog pricing; issued agreement invoices stay payable | Routes 404 | books | U | today | — |
| T34 | Data report | Rows with AG-01 dates, never-priced active agreements, catalog lines under active coverage | Listed, read-only, tag-gated | — | — | I | new | FIN-AG.3 |

Negative and concurrency coverage: T09, T10, T12, T13, T20, T22–T26.
The FIN-2.24 `it.failing` (`invoices.service.agreement.spec.ts`) flips to `it` with FIN-AG.5.
