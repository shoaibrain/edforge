# Runbook: repair agreements saved with BS dates in the AD field (FIN-AG.4)

**Finding:** AG-01 (spike #893). The agreement wizard had a plain AD date input. Dates typed in Bikram
Sambat (for example 2083-07-23) were stored as AD year 2083. These agreements show "Active" but no invoice
falls inside their window, so covered fees are billed at the fee-structure price.

**Who runs it:** the owner, signed in as **TenantAdmin** (AG-D6), in the school's web UI. No agent writes
and no script writes. Nothing is migrated in place: each bad agreement is cancelled and recreated, so the
original rows stay as evidence.

**When:** after Sprint AG Wave 1 is live (#898 + shoaibrain/edforge-saas-frontend#501). Wave 1 adds the BS
date picker and the date rules, so the recreated agreements cannot repeat the mistake. Until this runbook is
done, the school does not generate invoices for the covered students.

## Pilot state at 2026-11-15 (read-only check, sanitised)

| Agreement | Status | Stored dates (BS read as AD) | Correct AD dates | Live invoices for covered students |
|---|---|---|---|---|
| A1 | cancelled | 2083-07-23 → 2083-12-30 | — | — (leave as is) |
| A2 | active | 2083-07-23 → 2083-12-30 | 2026-11-08 → 2027-04-14 | 1 invoice, 3 covered lines at catalog, NPR 29,100 (agreement total NPR 30,000) |
| A3 | active | 2083-01-15 → 2083-12-30 | 2026-04-28 → 2027-04-14 | none |
| A4 | active | 2083-01-01 → 2083-12-30 | 2026-04-14 → 2027-04-14 | none |
| A5 | active | 2083-01-15 → 2083-12-30 | 2026-04-28 → 2027-04-14 | none |
| A6 | active | 2083-01-15 → 2083-12-30 | 2026-04-28 → 2027-04-14 | none |
| A7 | active | 2083-01-15 → 2083-12-30 | 2026-04-28 → 2027-04-14 | none |

The conversion uses `bsToGregorian` from `@aibrains/shared-types` (BS 2083-01-01 = AD 2026-04-14,
BS 2083-07-23 = AD 2026-11-08, BS 2083-12-30 = AD 2027-04-14).

**Confirm with the school before step 2:** that the BS dates they typed are the dates they meant. A4 covers
exam and lab only, from Baisakh 1.

## Steps

1. **Snapshot (read-only).**
   ```
   npx ts-node --compiler-options '{"module":"commonjs"}' scripts/operations/finance-agreements-report.ts \
     --table edforge-finance-basic --region <region> --tenant <tenant> --school <school> --show-ids \
     > "${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/agreements-before.txt"
   ```
   Expect `AGREEMENT_DATE_OUT_OF_RANGE` = 6 and `CATALOG_LINE_UNDER_AGREEMENT` = 1 (A2). Keep the file out of
   the repo.

2. **Settle A2's catalog invoice first.** Recreating A2 before this would bill the agreement on top of the
   catalog lines. The school decides:
   - **Unpaid:** cancel the invoice. The agreement invoice is generated after step 4.
   - **Paid or partly paid:** keep it. Record a charge adjustment for the difference between the catalog
     lines (NPR 29,100) and the student's agreed amount for those fee types; TenantAdmin approves it.
     Then exclude those fee types from the recreated agreement's first invoice, or agree with the school
     that the existing invoice stands for this term.

   Record the decision and the reason in the go-live checklist row "AG-01–AG-06".

3. **Cancel A2–A7,** with the reason "dates entered in BS — recreated (FIN-AG.4)". Cancelling frees each
   student's activation lock and does not touch any issued invoice.

4. **Recreate each agreement** with the same payer, students, allocations, covered fee types and total. Enter
   the dates with the BS picker; the field shows the AD date beside it, which must match the table above.
   Activate as TenantAdmin. If the wizard warns about the date, read the warning; it must not appear for
   these dates.

5. **Verify (read-only).**
   - Re-run the report into `agreements-after.txt`. Expect `AGREEMENT_DATE_OUT_OF_RANGE` = 0 and
     `AGREEMENT_LOCK_ORPHANED` = 0. `AGREEMENT_NEVER_PRICED` = 6 is expected until invoices are generated.
     `CATALOG_LINE_UNDER_AGREEMENT` is 0, or is A2's invoice kept with its adjustment signed off.
   - In the UI, each agreement list row shows correct AD and BS dates (no BS 2000/01/01).
   - The dashboard shows 6 active agreements in effect.
   - For one covered student, the invoice preview shows the agreement-priced line in place of the covered
     catalog fees. Preview only; don't issue.
   - Run `reconcile()` for the school. It must report 0.

6. **Resume billing** for the covered students. Bill covered and uncovered fees on separate invoices until
   Wave 2 (FIN-AG.5) is live.

## Rollback

Cancel the recreated agreement. The original cancelled rows remain as evidence. Issued invoices are never
changed by any step of this runbook.
