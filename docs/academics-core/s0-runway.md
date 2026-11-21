# ACAD-S0 delivery runway

| Repository | S0 branch | Starting commit |
|---|---|---|
| Backend | `sprint/acad-s0-runway-decisions-discovery` | `f5b722c1ca333e3a52664f9c277e786d582c0097` from `core/s13/13.B11-iam-docs` |
| Tenant frontend | `sprint/acad-s0-runway-decisions-discovery` | `c07bdfeaa403d932848d9f7dcec8cd4647023c8f` from frontend `main` |

The kickoff on #1268 records the planned Core S13 tip and the 310 commits beyond backend main. The deploy ledger on #926 (comment 6998569260) records Core S10 at `0bd606ed` as deployed at kickoff. The S13 tip is a source baseline for design and triage.

Platform Core reserves shared-types 0.98 through 0.105. Academics starts at 0.106.0. A package change updates all consumer pins and the lockfile in the same PR. Publication belongs to the owner.

The first Academics deployment follows Core S13 and waits for any ongoing Core deployment. The coordination record on #926 (comment 7019629189) establishes one deployment at a time. The request for confirmation and the actual deployed SHA is in comment 7020772952. The coordinator verifies the deployed ref and any necessary rebase before release.

**S1 is on hold for owner review of the triage.** After approval, re-read the deployment ledger, verify the latest base and create the S1 sprint branch independently. The existing course-pages branch and #1164/#1180 belong to S2. The owner retains merge and publish authority. S8 and S9 require separate phase-two approval.
