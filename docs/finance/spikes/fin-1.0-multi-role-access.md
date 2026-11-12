# FIN-1.0 — How multi-role users pass the finance checks

**Question (audit U-6):** a user can hold several roles at one school (P0.14 multi-role). Which finance
checks does such a user pass today, and what must `FinanceStaffGuard` (FIN-1.1) read?

**Method:** executed tests, not a reading. `microservices/finance/src/__tests__/multi-role-access.spec.ts`
assigns roles through identity's real `RolesService.assignRole`, and finance reaches them through its real
`IdentityClientService` and `PermissionGuard` (`test/finance-access-harness.ts` routes the HTTP calls
in-process). Routes exercised: invoice preview (has the in-controller staff check), discount-rule create
(has none), the school-wide student-account list.

## What the code does

1. **Identity stores one row per user and school.** `roles[]` holds every role; `role` holds the most
   senior one (`ROLE_SENIORITY`: Principal 100 … Staff 40, Student 20, Parent 10).
2. **Permissions are the union of `roles[]`** (`roles.service.ts` `checkPermission`). An allow in any
   role grants the permission.
3. **The role lookup returns only `role`**, the primary. `GET /users/:id/roles/:schoolId` maps the row
   without `roles[]`, and finance's `getUserRole` keeps only `role`. The lookup also returns an inactive or
   expired assignment unchanged; only `checkPermission` checks those.
4. **The finance staff check is a denylist on the primary role.** `assertStaff` (invoices controller)
   refuses only when that one role is Parent or Student. Most finance routes have no staff check at all.

## Results (all executed)

| User at the school | Invoice preview | Discount-rule create | School-wide account list |
|---|---|---|---|
| Parent only | 403 (staff check) | **allowed** | **allowed** |
| Teacher + Parent | **allowed** | **allowed** | **allowed** |
| Teacher only | 403 (no billing permission) | 403 | 403 |
| Staff only | 403 (no `billing:create`) | 403 | **allowed** |
| Accountant | allowed | allowed | allowed |

- **Teacher + Parent passes everything.** Parent contributes `billing:create` and `billing:view` to the
  union; the staff check sees only the primary role, Teacher, and lets it through.
- Because Parent is the least senior role, it is **never** the primary role of a user who holds any other
  role, so the denylist never fires for a multi-role parent.
- A Parent-only user is stopped only where `assertStaff` exists (invoice create/preview/bulk). Discount
  rules, fee structures, credit notes and refunds accept their `billing:create` writes (S-02); every
  `billing:view` list is open to them (S-03).

## Consequences for FIN-1.1

- `FinanceStaffGuard` must decide on **all** roles at the URL school, not the primary one: allow when
  `roles[]` contains an allowlisted role (Principal, VicePrincipal, Accountant; TenantAdmin globally).
  Teacher + Parent is then refused, Accountant + Parent allowed.
- It must refuse an inactive or expired assignment itself, since the role lookup does not.
- Identity's role response gains `roles[]` (`roles ?? [role]` for legacy rows). Until a deploy carries it,
  finance falls back to `[role]`, which is never wider than today.
