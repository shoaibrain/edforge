import type { SchoolRole } from '@aibrains/shared-types';

/**
 * Who can do what, per school. One order decides every time:
 * fixed safety rules, then the school's answer, then the default (today's behaviour).
 * Pure on purpose: no I/O, so every role and choice can be tested.
 */
export type Question =
  | 'staffSignIns'
  | 'parentSignIns'
  | 'refunds'
  | 'discounts'
  | 'fees'
  | 'results'
  | 'notices';

/** `office` is the admin_staff job; `Staff` is every school Staff role (office, library, IT, support, contract). */
type Group = SchoolRole | 'office';

export const CHOICES = {
  staffSignIns: { adminsOnly: [], principal: ['Principal'] },
  parentSignIns: { adminsOnly: [], principal: ['Principal'], office: ['Principal', 'office'] },
  refunds: { adminsOnly: [], principal: ['Principal'], accountant: ['Principal', 'Accountant'] },
  discounts: { adminsOnly: [], principal: ['Principal'], vicePrincipal: ['Principal', 'VicePrincipal'] },
  fees: { adminsOnly: [], accountant: ['Principal', 'Accountant'], office: ['Principal', 'Accountant', 'office'] },
  results: { adminsOnly: [], principal: ['Principal'], vicePrincipal: ['Principal', 'VicePrincipal'] },
  notices: { adminsOnly: [], vicePrincipal: ['Principal', 'VicePrincipal'], staff: ['Principal', 'VicePrincipal', 'Staff'] },
} as const satisfies Record<Question, Record<string, readonly Group[]>>;

export type Choice<Q extends Question> = keyof (typeof CHOICES)[Q] & string;

/** A school's stored answers. A missing question means the default. */
export type SchoolAnswers = Partial<Record<Question, string>>;

export interface Facts {
  /** The school's money approvals switch, which already changes who approves a refund. */
  moneyApprovals: boolean;
}

export function defaultChoice<Q extends Question>(question: Q, facts: Facts): Choice<Q> {
  const defaults: { [K in Question]: Choice<K> } = {
    staffSignIns: 'adminsOnly',
    parentSignIns: 'adminsOnly',
    refunds: facts.moneyApprovals ? 'principal' : 'accountant',
    discounts: 'principal',
    fees: 'accountant',
    results: 'vicePrincipal',
    notices: 'staff',
  };
  return defaults[question] as Choice<Q>;
}

export interface Person {
  isTenantAdmin: boolean;
  /** Every role the person holds at this school. */
  roles: readonly SchoolRole[];
  /** The job on the person's staff record, if any. */
  staffJob?: string;
  /** A view-only review account. */
  readOnly?: boolean;
  /** This person's own allow or deny override for this action. */
  override?: 'allow' | 'deny';
}

export interface Context extends Facts {
  /** Money requests: the person who asked is the person deciding. */
  ownRequest?: boolean;
  /** Sign-ins: the seniority of the role being given, and of the person giving it. */
  givingSeniority?: number;
  ownSeniority?: number;
}

export type Reason =
  | 'viewOnly'
  | 'admin'
  | 'notStaff'
  | 'ownRequest'
  | 'roleNotBelowYours'
  | 'personalDeny'
  | 'personalAllow'
  | 'schoolAnswer'
  | 'default';

export interface Decision {
  allowed: boolean;
  reason: Reason;
  /** The choice that applied, when the school's answer or the default decided. */
  choice?: string;
}

const FAMILY_ROLES: readonly SchoolRole[] = ['Student', 'Parent'];
const SIGN_INS: readonly Question[] = ['staffSignIns', 'parentSignIns'];
const OWN_REQUEST_BARRED: readonly Question[] = ['refunds', 'discounts'];

export function decide(question: Question, person: Person, answers: SchoolAnswers, context: Context): Decision {
  if (person.readOnly) return { allowed: false, reason: 'viewOnly' };
  if (person.isTenantAdmin) return { allowed: true, reason: 'admin' };
  const staffRoles = person.roles.filter((role) => !FAMILY_ROLES.includes(role));
  if (staffRoles.length === 0) return { allowed: false, reason: 'notStaff' };
  if (context.ownRequest && OWN_REQUEST_BARRED.includes(question)) return { allowed: false, reason: 'ownRequest' };
  if (SIGN_INS.includes(question)) {
    const { givingSeniority, ownSeniority } = context;
    if (givingSeniority === undefined || ownSeniority === undefined || givingSeniority >= ownSeniority) {
      return { allowed: false, reason: 'roleNotBelowYours' };
    }
  }
  if (person.override === 'deny') return { allowed: false, reason: 'personalDeny' };
  if (person.override === 'allow') return { allowed: true, reason: 'personalAllow' };

  const choices: Record<string, readonly Group[]> = CHOICES[question];
  const answer = answers[question];
  // A stored answer nobody can read narrows to admins: it must never fall back to a wider default.
  const choice = answer ?? defaultChoice(question, context);
  const groups = Object.prototype.hasOwnProperty.call(choices, choice) ? choices[choice] : [];
  const allowed = groups.some((group) =>
    group === 'office' ? staffRoles.includes('Staff') && person.staffJob === 'admin_staff' : staffRoles.includes(group),
  );
  return { allowed, reason: answer === undefined ? 'default' : 'schoolAnswer', choice };
}
