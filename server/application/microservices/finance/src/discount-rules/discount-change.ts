import type { UpdateDiscountRuleDto } from '@aibrains/shared-types';
import type { DiscountRuleEntity } from '../common/entities/discount-rule.entity';

/**
 * #2357 — does this edit give families more off? Lowering the value, lowering
 * or setting a cap, dropping fee types, switching the rule off and renaming
 * or reordering it do not. Anything else may (a higher value, a new type, a
 * removed or higher cap, more fee types, a new condition, switching it back
 * on), so it needs the principal.
 */
export function discountChangeRaises(rule: Pick<DiscountRuleEntity, 'type' | 'value' | 'maxDiscountAmount' | 'applicableFeeTypes' | 'condition' | 'isActive'>, change: UpdateDiscountRuleDto): boolean {
  if (change.type !== undefined && change.type !== rule.type) return true;
  if (change.value !== undefined && change.value > rule.value) return true;
  if (change.maxDiscountAmount !== undefined) {
    if (change.maxDiscountAmount === null) {
      if (rule.maxDiscountAmount !== undefined) return true;
    } else if (rule.maxDiscountAmount !== undefined && change.maxDiscountAmount > rule.maxDiscountAmount) {
      return true;
    }
  }
  if (change.applicableFeeTypes && change.applicableFeeTypes.some((t) => !rule.applicableFeeTypes.includes(t))) return true;
  if (change.condition && JSON.stringify(change.condition) !== JSON.stringify(rule.condition)) return true;
  if (change.isActive === true && !rule.isActive) return true;
  return false;
}
