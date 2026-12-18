# Market pack seams audit (#1863)

Status: audit and design, 2026-12-17. Lane G. Reviewer: R3.
Part of #1851 phase 3. Proving case: the GENERIC US microschool test tenant (#1799).
Rule from the issue: do not build ahead of a real second market. This audit says what already works through archetype data, what is hard-coded, and the smallest seam that closes each gap.

## 1. The seam that already exists

`GovernanceProfile` (`packages/shared-types/src/archetype/governance-profile.ts`, RFC 0001) is a view over the archetype tables, with a conformance spec that fails CI when an archetype lacks a complete profile.
It covers: regional settings, letter grades, promotion defaults, exam pattern, board exams, curriculum reference, compliance forms, bell presets, activation requirements, school-config defaults and required Ed-Fi descriptors.
Regional settings live only on the tenant's WorkspaceSettings (DR-003), seeded archetype-first.
The CI lint `scripts/lint/check-no-country-branch.sh` blocks `country === 'NPL'` branches in services.

**Decision:** the "market pack" is `GovernanceProfile` plus the four slots in section 4. No new loader, no new package, no runtime registry. A new market is a data PR to shared-types plus the conformance spec.

## 2. Audit by area (main `12f102f`, non-spec service code)

| Area | Status | Evidence | Gap for #1799 |
|---|---|---|---|
| Calendar | **Seam works.** BS conversions run only when `calendarSystem === 'bikram_sambat'` | `finance/src/invoices/invoices.service.ts`, `finance/src/dashboard/dashboard.service.ts`, `finance/src/common/services/pro-rate.service.ts` | none found in finance; identity academic-year and calendar-date services also convert, gated the same way (re-check in the #1799 run) |
| Week start | **Drift.** GENERIC regional default is `sunday` (`locale/tenant-locale-defaults.ts`) but the GENERIC archetype table says `weekStart: 'monday'` (`archetype/archetype-defaults.ts`) | both files | One source must win. Fix: the archetype table reads the regional default (GovernanceProfile already composes both); add a conformance check that they agree |
| Time zone | **Seam works** for the tenant. School rows seed time zone and locale from a country map with a New York fallback (`identity/src/common/entities/department.entity.ts` `COUNTRY_SCHOOL_REGION`) | | Country-keyed data is allowed; #1799 sets America/Chicago explicitly, which also tests the override |
| Currency | **Hard-coded fallbacks.** Fee structure factory defaults to `'NPR'` (`finance/src/common/entities/fee-structure.entity.ts`); fee-structure service falls back to `'NPR'` when workspace settings are missing (`fee-structures.service.ts`); invoice mapper casts currency to a fixed union (`invoice.mapper.ts`) | | Fallback must come from the tenant (`TenantSettingsService` already exists for this) and refuse when unknown rather than guess NPR |
| Language and formatting | **Partly.** Invoice locale is `ne-NP` when the first label language is `ne`, else `en-US` (`invoices.service.ts`) | | Use the workspace `defaultLocale` instead of a two-way switch |
| Grading | **Data seam works; shape too narrow.** GENERIC has A-F without +/-; no standards-based marks (Exceeds/Meets/Approaching/Beginning); one scale per archetype | `archetype-defaults.ts` GENERIC | Schools already own a grading policy (`academics/src/grades/grading-policy.service.ts`). Needed: per-grade-band scales and a non-numeric scale type. Exams are frozen during the pilot's exam window, so this is design only now |
| Pass mark and promotion | **Seam works** (GENERIC 60% / 90% attendance) | `archetype-defaults.ts` | Microschool has no pass mark: allow `passingThresholdPct` to be absent (promotion by teacher decision) |
| Attendance unit | **Seam works.** GENERIC default is `per_section_granular`; PABSON `daily_presence` | `archetype/attendance-policy-defaults.ts` | #1799 wants once a day: a school-level policy override (attendance thread owns the resolver) |
| Holidays | **PABSON only.** Seeds exist for `pabson-npl-2083/2084` | `locale/holiday-seeds/` | Lane F item D2: archetype-first fallback with an empty seed for GENERIC (no guessing US holidays) |
| Compliance reporting | **Seam works for monthly attendance** (`archetype/reporting-templates.ts` maps PABSON to IEMIS and GENERIC to a generic return). IEMIS routes in identity have no archetype check on the server | `identity/src/iemis/` | Hide IEMIS for non-PABSON in the UI and return 404 `IEMIS_NOT_FOR_ARCHETYPE` on the server (one guard) |
| Payments | **Nepal adapters only** (eSewa, Khalti) behind a registry interface | `finance/src/payment-gateways/adapters/gateway-adapter.interface.ts` | Parked by owner decision (schools bring their own merchant). The registry is the seam; nothing to build now |
| Third-party payer (US ESA) | **Not modelled.** An invoice has one payer (the family) | finance agreements | Real gap for the US case: #1799 plans about 38% of its test families as funded by a state school-choice account, a share taken from the 2026 microschooling report that #1799 links (The 74 / National Microschooling Center). Design later as an agreement "split payer"; out of scope until a US school is real |
| Privacy and notices | Notice and terms versions are Nepal-first whitelists (`GUARDIAN_CONSENT_NOTICE_VERSIONS`, sign-up `termsVersion`) | shared-types | Becomes the privacy slot in section 4 (see `privacy-compliance-pack.md`) |

## 3. What #1799 will catch, ranked

1. Currency fallbacks to NPR (finance; real money risk on a non-NPR tenant). **Fix first.**
2. Week-start drift for GENERIC.
3. IEMIS reachable on a GENERIC tenant.
4. Invoice locale switch.
5. Holiday seed fallback (Lane F already owns it).
6. Grading shape (design only during the exam window).

Items 1 to 4 are small bug PRs, labelled `generic-archetype`, for the owning lanes (finance items to Lane A, identity items to Lane D). Each carries a spec that runs the path with a GENERIC tenant.

## 4. The pack slots to add (only when a second market is real)

| Slot | Holds | Today |
|---|---|---|
| `money` | currency, minor units, rounding, tax label (VAT/none) | currency only, in regional settings |
| `payments` | allowed gateway adapters | adapter registry, Nepal only |
| `privacy` | notice and terms template versions, retention defaults, data-request contact | whitelists in shared-types; see privacy pack design |
| `holidays` | seed files by year | PABSON JSON seeds |

Each slot is a field on `GovernanceProfile` read from an archetype-keyed table, covered by the conformance spec. Adding one is a shared-types change plus a version bump by the contract lane.

## 5. Done test

The #1799 tenant runs on Floci (Lane H item 3) with the persona e2e suite, and every Nepal-only assumption it hits is either fixed or filed as a `generic-archetype` issue with this audit's row number.

## 6. Review

R3 verdict at 6ec8ac8: not safe to merge, one unsourced number. Fixed in this commit: the 38% figure now cites #1799 and the report it links.
