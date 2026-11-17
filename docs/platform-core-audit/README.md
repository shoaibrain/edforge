# Platform Core audit — Identity, People, Relationships & Access (2026-11-16)

Read-only audit of `main` (backend `7f5cbe0`, frontend `751f501`). Nothing was implemented, deployed or changed in AWS. Findings are **source-verified on `main`**. Whether each one is live depends on the deployed function versions; Readiness Plan task CORE-0.3 checks that.

| # | Document | Purpose |
|---|---|---|
| 1 | [EDFORGE_CORE_CURRENT_STATE.md](EDFORGE_CORE_CURRENT_STATE.md) | Version/environment baseline, runtime shape, traced workflows, what works |
| 2 | [EDFORGE_IAM_PEOPLE_AUDIT.md](EDFORGE_IAM_PEOPLE_AUDIT.md) | Findings (SEC/XM/LC/GP/UX/DATA), parent-portal root cause, policy decisions, open questions |
| 3 | [EDFORGE_IDENTITY_RELATIONSHIP_MODEL.md](EDFORGE_IDENTITY_RELATIONSHIP_MODEL.md) | How identities, roles, staff, guardians and students are modelled today; proposed target (§7) |
| 4 | [EDFORGE_OPERATOR_UX_ASSESSMENT.md](EDFORGE_OPERATOR_UX_ASSESSMENT.md) | Information architecture, persona journeys, UI-to-backend consistency |
| 5 | [EDFORGE_CORE_PRODUCTION_READINESS_PLAN.md](EDFORGE_CORE_PRODUCTION_READINESS_PLAN.md) | Epics, sprints, tickets, deployment sequencing (awaiting owner approval) |
| 6 | [CORE_IAM_TEST_MATRIX.md](CORE_IAM_TEST_MATRIX.md) | Role tables, lifecycle scenarios, reconciliation checks R1–R12, UI tests, gated runtime plan |
| 7 | [RUNTIME_VALIDATION_PLAN.md](RUNTIME_VALIDATION_PLAN.md) | Read-only runtime evidence plan against the test school (design, awaiting approval) |
| 8 | [UI_WALKTHROUGH_EVIDENCE.md](UI_WALKTHROUGH_EVIDENCE.md) | Live read-only walkthrough of the findings (TenantAdmin, Parent, Student, Teacher) |
| 10 | [CLOUD_AGENT_HANDOFF.md](CLOUD_AGENT_HANDOFF.md) | Brief for the cloud implementation agents: workflow, boundaries, gates, PR template, branch/issue map, current sprint state |
| 9 | [CORE_SPRINT_PLAN.md](CORE_SPRINT_PLAN.md) | Backend-first vertical-slice sprints S0–S13 with atomic tickets; supersedes the readiness plan's sprint order |
| — | [workstreams/](workstreams/) | Six detailed workstream reports (A identity/authz, B staff, C guardians/portal, D frontend IAM UX, E cross-module isolation, F data integrity), the evidence behind the documents above |

The screenshots and the parent-portal PDF mentioned in the brief were not available to this audit.
