# Read the full authorized population before counting or finalizing

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Section grades are filtered from one school-index page and bulk finalize reuses the result. Alerts return a top-20 slice and school-day coverage can stop at a page boundary (#1247, #1248, #1257).

## Decision

Use the narrowest tenant/school/year key, resolve DataScopeService, and share Core’s queryEveryPage and forEachQueryPage through common-utils. Continue on an empty filtered page with a continuation key. A page endpoint returns an opaque cursor bound to the filters and ordering. An aggregate drains its population and computes requested totals and distinct student counts at the correct grain.

## Consequences and verification

Expose an error or resumable operation if a budget is exhausted before a whole-school computation ends. Finalize must detect incomplete input and be safely retryable at write boundaries. Cover a match on page two, a student with two courses, and a scoped page without matches.

## Implementation tickets

ACAD-1.B01–B03, ACAD-1.B08–B11, ACAD-5.B01, ACAD-7.B09.
