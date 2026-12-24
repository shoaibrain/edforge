import type { InstalmentPlanEntity } from '../common/entities/instalment-plan.entity';
import { planStatus } from './instalment-plan';
import type { InstalmentPlanView } from '@aibrains/shared-types';

/** A student's plan rows (any order) as views, newest first. Only the newest uncancelled plan is live; older ones are superseded. */
export function plansOf(rows: readonly InstalmentPlanEntity[], totalPaid: number, today: string): InstalmentPlanView[] {
  const sorted = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const cancelledAt = new Map(sorted.filter((r) => r.kind === 'plan_cancelled' && r.planId).map((r) => [r.planId!, r.createdAt]));
  const agreed = new Map(sorted.filter((r) => r.kind === 'plan_agreed' && r.planId).map((r) => [r.planId!, r]));
  const plans = sorted.filter((r) => r.kind === 'plan' && r.instalments?.length);
  const waiting = (p: InstalmentPlanEntity) => p.needsAgreement === true && !agreed.has(p.rowId);
  const live = [...plans].reverse().find((p) => !cancelledAt.has(p.rowId) && !waiting(p));
  return plans
    .map((p): InstalmentPlanView => {
      const base = {
        id: p.rowId,
        schoolId: p.schoolId,
        studentId: p.studentId,
        totalPaidAtPlan: p.totalPaidAtPlan ?? 0,
        balanceAtPlan: p.balanceAtPlan ?? 0,
        ...(p.note ? { note: p.note } : {}),
        createdAt: p.createdAt,
        createdBy: p.createdBy,
        ...(agreed.has(p.rowId)
          ? { agreedAt: agreed.get(p.rowId)!.createdAt, agreedBy: agreed.get(p.rowId)!.createdBy, agreedVia: agreed.get(p.rowId)!.agreedVia }
          : {}),
      };
      const plain = p.instalments!.map((i, k) => ({ seq: k + 1, dueDate: i.dueDate, amount: i.amount }));
      if (cancelledAt.has(p.rowId)) return { ...base, state: 'cancelled', instalments: plain, cancelledAt: cancelledAt.get(p.rowId)! };
      if (waiting(p)) return { ...base, state: 'awaiting_family', instalments: plain };
      if (p !== live) return { ...base, state: 'superseded', instalments: plain };
      const s = planStatus(p.instalments!, p.totalPaidAtPlan ?? 0, totalPaid, today);
      return { ...base, state: s.state, instalments: s.instalments, remaining: s.remaining };
    })
    .reverse();
}
