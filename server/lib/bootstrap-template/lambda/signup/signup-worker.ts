/**
 * Not public. Applies the provisioner's answers, re-emits approved sign-ups that were
 * never taken, and lets the owner review GENERIC schools by direct invoke
 * (scripts/signup/review.ts): `list`, `approve` and `reject`, each decision with an audit row.
 */
import {
  applyProvisionRefusal, applyProvisionResult, approveSignup, listPendingApproval, rejectSignup, reemitStuck, type SignupDeps,
} from './signup-core';
import { baseDeps } from './signup-runtime';

export interface WorkerConfig {
  successDetailType: string;
  failureDetailType: string;
  refusedDetailType: string;
}

type WorkerEvent =
  | { action: 'list'; limit?: number }
  | { action: 'approve'; signupId: string; actor: string }
  | { action: 'reject'; signupId: string; actor: string; reason: string }
  | { 'detail-type': string; detail?: { signupId?: string; tenantId?: string; reason?: string } };

export function buildWorkerHandler(deps: SignupDeps, cfg: WorkerConfig) {
  return async (event: WorkerEvent): Promise<unknown> => {
    if ('action' in event) {
      if (event.action === 'list') return { pending: await listPendingApproval(deps, Number(event.limit) || 50) };
      if (event.action === 'approve') {
        await approveSignup(String(event.signupId), deps, event.actor);
        return { approved: event.signupId };
      }
      if (event.action === 'reject') {
        await rejectSignup(String(event.signupId), deps, event.actor, event.reason);
        return { rejected: event.signupId };
      }
      throw new Error('unknown action');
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
