import { createInstalmentPlanSchema, instalmentPlanSchema, reminderSuggestionSchema } from './instalment-plan.schema';
import { billingAccountResponseSchema } from './student-account.schema';

const STU = '11111111-1111-4111-8111-111111111111';
const parts = [{ dueDate: '2027-01-10', amount: 3000 }, { dueDate: '2027-02-10', amount: 3000 }];

describe('createInstalmentPlanSchema', () => {
  it('needs a student and 2 to 12 dated instalments', () => {
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: parts }).success).toBe(true);
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: [parts[0]] }).success).toBe(false);
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: Array(13).fill(parts[0]) }).success).toBe(false);
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: [{ dueDate: '10/01/2027', amount: 1 }, parts[1]] }).success).toBe(false);
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: [{ dueDate: parts[0].dueDate, amount: 0 }, parts[1]] }).success).toBe(false);
  });
});

describe('plan and reminder views', () => {
  it('parse what the service returns, and ride on a student account row', () => {
    const plan = { id: 'p', schoolId: 's', studentId: STU, state: 'broken', instalments: [{ seq: 1, dueDate: '2027-01-10', amount: 3000, state: 'late', owed: 3000 }], totalPaidAtPlan: 0, balanceAtPlan: 3000, remaining: 3000, createdAt: 'x', createdBy: 'u' };
    expect(instalmentPlanSchema.safeParse(plan).success).toBe(true);
    expect(reminderSuggestionSchema.safeParse({ kind: 'INSTALMENT_LATE', amount: 3000, dueDate: '2027-01-10' }).success).toBe(true);
    expect(reminderSuggestionSchema.safeParse({ kind: 'NOPE', amount: 1 }).success).toBe(false);
    const row = billingAccountResponseSchema.shape;
    expect(row.instalmentPlan).toBeDefined();
    expect(row.reminder).toBeDefined();
  });
});
