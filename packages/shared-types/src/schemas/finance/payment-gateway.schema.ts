/**
 * Payment Gateway Configuration Schemas
 *
 * Public-facing gateway config is safe to send to browser.
 * Credentials are NEVER included in public responses.
 */

import { z } from 'zod';
import { paymentGatewayEnum } from './common';
import { uuidSchema } from '../common';

// ============================================================================
// PUBLIC CONFIG (safe for browser)
// ============================================================================

export const paymentGatewayPublicConfigSchema = z.object({
  id: uuidSchema,
  schoolId: uuidSchema,
  gateway: paymentGatewayEnum,
  isEnabled: z.boolean(),
  isTestMode: z.boolean(),
  displayName: z.string(),
  displayOrder: z.number().int().min(0),
});

export type PaymentGatewayPublicConfig = z.infer<typeof paymentGatewayPublicConfigSchema>;

// ============================================================================
// ADMIN CONFIG (credentials masked as `****` in API responses)
// ============================================================================

export const paymentGatewayConfigSchema = paymentGatewayPublicConfigSchema.extend({
  credentials: z.record(z.string()),
});

export type PaymentGatewayConfig = z.infer<typeof paymentGatewayConfigSchema>;

// ============================================================================
// SAVE CONFIG (admin writes)
// ============================================================================

export const saveGatewayConfigSchema = z.object({
  isEnabled: z.boolean(),
  isTestMode: z.boolean(),
  displayName: z.string().min(1).max(100).optional(),
  displayOrder: z.number().int().min(0).optional(),
  credentials: z.record(z.string()),
});

export type SaveGatewayConfigDto = z.infer<typeof saveGatewayConfigSchema>;

// ============================================================================
// COUNTER METHODS (#2358) — which offline ways of paying the counter takes
// ============================================================================

export const COUNTER_METHODS = ['cash', 'cheque', 'bank_transfer'] as const;
export const counterMethodEnum = z.enum(COUNTER_METHODS);
export type CounterMethod = z.infer<typeof counterMethodEnum>;

export const counterMethodSwitchesSchema = z.object({
  cash: z.boolean(),
  cheque: z.boolean(),
  bank_transfer: z.boolean(),
}).strict();
export type CounterMethodSwitches = z.infer<typeof counterMethodSwitchesSchema>;

export const saveCounterMethodsSchema = z.object({
  methods: counterMethodSwitchesSchema,
  /** The version last read; a stale one is a 409. */
  version: z.number().int().min(1).optional(),
}).strict();
export type SaveCounterMethodsDto = z.infer<typeof saveCounterMethodsSchema>;

/** With the `finCounterMethods` switch off, or nothing saved, every method is on. */
export const counterMethodsResponseSchema = z.object({
  schoolId: z.string(),
  switchOn: z.boolean(),
  saved: z.boolean(),
  methods: counterMethodSwitchesSchema,
  updatedAt: z.string().optional(),
  version: z.number().int().optional(),
});
export type CounterMethodsResponse = z.infer<typeof counterMethodsResponseSchema>;
