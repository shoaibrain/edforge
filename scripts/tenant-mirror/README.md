# Tenant mirror

Copies the pilot school's set-up into the test tenant (`dev-pabson-primary`) with
every personal field pseudonymized. Plan and status: issue #1725.

This folder holds the **read and pseudonymize** steps only. The write step comes
after the owner approves the plan.

## Guarantees

- **Read-only on the source.** `ReadClient` sends GET only and throws on any other
  method; the browser entry's fetch wrapper refuses too.
- **Tenant check first.** The browser entry reads the tenant record and stops,
  having read nothing else, unless its name is the expected source tenant.
- **No raw personal data leaves the tab.** Records are pseudonymized in memory.
  `leakCheck` scans the output for every real name, phone, email, ID, address and
  birth date seen during the run, plus any phone-shaped number outside the fake
  `9700…` block; one hit and no bundle is written.
- **Deterministic.** HMAC-SHA256 with one random key per browser profile
  (`localStorage.edforgeMirrorKey`, generated on first run, never displayed). The
  same person maps to the same fake name on every run; siblings keep a shared
  surname.
- **Default-deny for people.** In student, staff, guardian, attendance and finance
  records a string survives only if its key is allowlisted as categorical (status,
  grade, gender, currency, ...) or is a date. Everything else is dropped and only the
  key name is counted in `report.droppedKeys`.

## What happens to each field

| Field | Result |
|---|---|
| Names (first, middle, last, full, guardian, teacher, payer) | Token-wise fake Nepali names |
| Phone | `9700` + 6 keyed digits |
| Email | `mirror.<hash>@example.com` |
| Student / staff / IEMIS / registration IDs | Same format, keyed characters |
| Birth date | Year and month kept, day keyed |
| Street, ward, municipality, postal code | `Mirror Tole N`, keyed ward; district and province kept |
| Every UUID | Keyed UUID, so links between records still hold |
| Photos, documents, notes, medical, free text | Dropped |
| Amounts, counts, dates, statuses, grades, calendar, bells | Kept |

## Run

```bash
npm run mirror:build        # writes /tmp/edforge-mirror-export.js (MIRROR_OUT to change)
```

In a tab on edforge.app signed in to the **source** tenant, load the bundle, then:

```js
// Key names and counts only, one page per endpoint:
await edforgeMirror.run({ apiBaseUrl, expectedTenantName, mode: 'probe' })
// Full pseudonymized export, downloaded as edforge-mirror-<date>.json:
await edforgeMirror.run({ apiBaseUrl, expectedTenantName, mode: 'export', mirrorSchoolName: 'Saraswati Mirror School' })
```

Fix any endpoint the probe shows as non-200 in `EXPORT_PLAN` (export.ts) before a
full export. Tests: `npx jest --config scripts/jest.config.js scripts/tenant-mirror`.
