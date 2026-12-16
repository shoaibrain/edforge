/**
 * Not public. Applies the provisioner's answers, re-emits approved sign-ups that were
 * never taken, and lets the owner approve a GENERIC school:
 *   aws lambda invoke --function-name edforge-signup-worker --payload '{"action":"approve","signupId":"..."}'
 */
import {
  applyProvisionRefusal, applyProvisionResult, approveSignup, reemitStuck, type SignupDeps,
} from './signup-core';
import { baseDeps } from './signup-runtime';

export interface WorkerConfig {
  successDetailType: string;
  failureDetailType: string;
  refusedDetailType: string;
}

type WorkerEvent =
  | { action: 'approve'; signupId: string }
  | { 'detail-type': string; detail?: { signupId?: string; tenantId?: string; reason?: string } };

export function buildWorkerHandler(deps: SignupDeps, cfg: WorkerConfig) {
  return async (event: WorkerEvent): Promise<unknown> => {
    if ('action' in event) {
      if (event.action !== 'approve') throw new Error('unknown action');
      await approveSignup(String(event.signupId), deps);
      return { approved: event.signupId };
    }
    const type = event['detail-type'];
    if (type === 'Scheduled Event') return { reemitted: await reemitStuck(deps) };
    const detail = event.detail ?? {};
    // Answers for tenants that did not come from a sign-up carry no signupId and are not ours.
    if (!detail.signupId) return { ignored: true };
    if (type === cfg.successDetailType) {
      await applyProvisionResult({ signupId: detail.signupId, tenantId: detail.tenantId, success: true }, deps);
    } else if (type === cfg.failureDetailType) {
      await applyProvisionResult({ signupId: detail.signupId, success: false }, deps);
    } else if (type === cfg.refusedDetailType) {
      await applyProvisionRefusal({ signupId: detail.signupId, reason: detail.reason ?? 'refused' }, deps);
    } else {
      return { ignored: true };
    }
    return { applied: type };
  };
}

export const handler = (event: WorkerEvent) =>
  buildWorkerHandler(
    { ...baseDeps(), verifyCaptcha: async () => false, isDisposableDomain: () => false, sendVerification: async () => { throw new Error('the worker never sends mail'); } },
    {
      successDetailType: process.env.SUCCESS_DETAIL_TYPE as string,
      failureDetailType: process.env.FAILURE_DETAIL_TYPE as string,
      refusedDetailType: 'SignupProvisionRefused',
    },
  )(event);
