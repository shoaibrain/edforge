# Family Financial Agreements — UX review

**Scope:** the agreements list, detail and create wizard; the Student Account; the invoice detail; the
generate flow. Frontend `main` `b88d53e9` (edforge-saas-frontend#497 changes only the list search). Routes
were traced URL → `apps/finance/src/router.tsx` → component. **No UI was changed; the proposals below are
specifications, not implemented behaviour.**

## 1. What the operator sees today

| Screen (route → component) | Agreement information | Problems |
|---|---|---|
| `/finance/agreements` → `routes/billing/agreements/index.tsx` | KPI band (Agreements, Active, Draft, Students covered); table of title + UUID badge, type, students count, effective period (AD + BS), fee types, status | Effective dates show `(BS: 2000/01/01)` whenever the stored AD date is outside 1943–2034 [shot-3]. "Students covered" counts students on loaded rows of **any** status, so the pilot's 12 includes the cancelled agreement's 2 students. KPIs follow the loaded pages (`+` suffix). Superseded versions appear as separate rows, with no preset for them. The search (with #497) matches student names only, not payer or title |
| `/finance/agreements/$agreementId` → `$agreementId.tsx` | Title, status, version, effective dates, payer name and phone, type, frequency, covered types, student count, terms with allocation rows, status history, versions | Students are **truncated UUIDs**, with no name, number, grade or link [shot-2]. No related invoices, billed / not-yet-billed, or applicability today. The status history shows the transition but not the actor. "Version 2" means "activated once", which reads as "amended once". No amend action (no PATCH caller); amendments are API-only |
| `/finance/agreements/create` → `AgreementCreateWizard` → `Step2Terms.tsx` | Native `<input type="date">` for effective from and to | A Gregorian picker in a Bikram Sambat tenant, with no BS input, no AD/BS echo while typing and no plausibility warning. **This is the root of AG-01.** The Review step echoes `(BS: 2000/01/01)` but nothing flags it |
| `/finance/accounts/$studentId` → `StudentAccountPage` (`AccountHeader`, `AccountSummaryBand`, `AccountOwedCard`, `AccountInvoices`, `AccountLedger`, `AccountAside`) | **None** | The pilot's complaint (a). No way to go from the account to the agreement |
| `/finance/invoices/$invoiceId` → `InvoiceProvenanceCard` | "via agreement {title} v{n}" per line; bypass overrides | Shows the **current** title against the pinned version. No link to the agreement. `v{n}` is the concurrency counter (AG-07) |
| `/finance/invoices/generate` (One student) → `OneStudent.tsx` | Per-fee "covered by agreement" badge; agreement replacement line in the preview; 409 dialog with an override | The dialog's primary path for an already-priced term is **"Override & generate"**, which double-bills (AG-03) |

## 2. The eleven accountant journeys

| # | Journey | Today | Gap → ticket |
|---|---|---|---|
| 1 | Find an agreement by payer, student or title | Student name (server, #892/#497) | Payer and title search → FIN-AG.15 |
| 2 | See every covered student | UUID badges | Resolved names → FIN-AG.15/16 |
| 3 | Go to a student's account | No | Row link → FIN-AG.16 |
| 4 | Student account → agreement | No | Agreement card → FIN-AG.10/11 |
| 5 | Covered fee types | Yes | — |
| 6 | Which version priced an invoice | "v{n}" only | Terms version + link → FIN-AG.9 |
| 7 | Preview agreement billing | Yes (One student, bulk preview) | Explain "already priced" drops → FIN-AG.5 |
| 8 | Invoices generated under the agreement | API filter `billingSource=agreement` only | Related invoices panel (`agreementChainId` filter) → FIN-AG.15/16 |
| 9 | Billed / paid / outstanding / not yet billed | No | Detail and account card → FIN-AG.10/16 |
| 10 | Amendments and approvals | Versions list, history without actors | Actor names, terms diff → FIN-AG.9/12/16 |
| 11 | Expired, cancelled, conflicting | Status chip; lazy expiry | Out-of-range date warning → FIN-AG.13; never-priced flag → FIN-AG.3 |

## 3. Proposed information architecture (spec, not built)

### 3.1 Agreement detail

Follow the Invoice Detail layout: header + summary band + main cards + aside.

- **Header:**
  - title, status chip, "Terms v{termsVersion}";
  - effective period in the tenant calendar, with the AD date beside it;
  - actions by status: Activate, Cancel, Amend. Amend opens the wizard pre-filled and creates a new version.
- **Summary band** (`StatBand`, as on Student Account): Agreed total · Billed under this agreement · Paid ·
  Outstanding · Not yet billed. All of these are derived from invoices; none of them is a posting.
- **Students card:** one row per covered student, with these columns:
  - name and student number (resolved server-side; unknown ids shown as "Unresolved student" with the id,
    never a made-up name);
  - grade;
  - allocation or lines;
  - billed / not yet billed;
  - "Open account" link to `/finance/accounts/$studentId`.
- **Coverage card:** covered fee types; the rule "other fees bill from the fee structure"; billing basis
  "billed once per term".
- **Related invoices card:** `InvoiceList` compact, filtered by chain, with status chips and links.
- **Aside:**
  - payer (name, `tel:` link) and family link if any;
  - approval: who activated, and when;
  - versions with a terms diff (amount, students, dates, fee types);
  - status history with actor names.
- **States:**
  - loading skeleton, as on account detail;
  - 403 copy "Needs billing manage permission";
  - a date-range warning banner when a date is outside the supported range.

### 3.2 Student Account: agreement card

Place it in `AccountAside` under the owed card. One card per agreement that is applicable or ended this year:
- title (a link), status, covered fee types, this student's allocation;
- **billed so far / not yet billed**, with the caption "An agreement does not change the balance until an
  invoice is issued";
- links to the agreement and to the invoices under it.

Redacted per AG-D7. Empty state: nothing rendered. The figures come from FIN-AG.10's endpoint, not from the
client.

### 3.3 Create / amend wizard dates

- In a `bikram_sambat` tenant, use `@edforge/date-utils` `BSDateInput` (it already exists) as the primary
  input. Show the AD date beside it.
- Send AD ISO. Show a live "Term: N days" figure.
- Block a term outside the AG-D8 window, with the reason.

### 3.4 List

- KPI "Students covered" = distinct students on agreements **active today**. Label it "Students on active
  agreements". Take the figure from the server (dashboard definition).
- Hide superseded rows behind a "Show history" toggle.
- Show "—" plus a warning icon instead of `BS 2000/01/01`.

### 3.5 Override dialog

- When the term is already priced, show "This agreement already billed this term on INV-…", with "Open
  invoice" as the only primary action and no override.
- Override remains only for unpriced terms, with consequence copy.

Every proposal follows the design-system components already used on Student Account and Invoice Detail
(`StatBand`, `TanstackDataTable`, `FinanceStatusChip`, `PageHeader`, `UuidBadge` for secondary ids only). It
must pass the FE gates plus one mocked Playwright spec per journey.
