/** POST /signup/verify { signupId, token }: the e-mail confirmation. A POST so a mail scanner opening the link cannot consume it. */
import { verifyEmail, type SignupDeps } from './signup-core';
import { failure, json, parseBody, type HttpResult } from './signup-http';
import { baseDeps } from './signup-runtime';

export function buildVerifyHandler(deps: SignupDeps) {
  return async (event: { body?: string | null; isBase64Encoded?: boolean }): Promise<HttpResult> => {
    try {
      const b = parseBody(event);
      const result = await verifyEmail(String(b.signupId ?? ''), String(b.token ?? ''), deps);
      return json(200, { status: result.status, schoolName: result.schoolName });
    } catch (e) {
      return failure(e);
    }
  };
}

export const handler = (event: { body?: string | null; isBase64Encoded?: boolean }) =>
  buildVerifyHandler({
    ...baseDeps(),
    verifyCaptcha: async () => true,
    isDisposableDomain: () => false,
    sendVerification: async () => { throw new Error('the verify function never sends mail'); },
  })(event);
