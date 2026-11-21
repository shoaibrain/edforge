# Resolve reporting windows and instructional days from the school calendar

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

The monthly export uses recorded days as its denominator. One Gregorian month overlaps two BS months, and a missed roll call currently shortens the reported school month (#1247.3, #1250).

## Decision

Resolve the school’s academic year, timezone, calendar, exceptions, holidays and enrollment dates in one service. Convert PABSON’s BS month boundaries with shared-types bsToGregorian/gregorianToBs. Use the start of the next month as an exclusive end. Consult the school’s actual week and calendar overrides. Intersect each student’s membership interval with instructional dates. Keep “instructional,” “expected to register” and “recorded” as distinct facts.

## Consequences and verification

Serve daily status and monthly exports from the same interval computation. Test a BS/AD boundary, mid-month entry, holiday override, missing classroom roll call and a school using Gregorian months. Calendar queries must cover all pages. POL-A5 governs which sections are expected.

## Implementation tickets

ACAD-7.B01–B04, ACAD-7.B07/B08, ACAD-1.B10.
