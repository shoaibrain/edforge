/**
 * Public sign-up entry (POST /signup and /signup/resend). Internet-facing: it
 * writes only the request, its e-mail lock, its verify tokens and rate
 * counters, and reads those and the trial cap. The
 * transaction that takes the school lock and a trial slot is the verify
 * function's, which this one holds no right to.
 *
 * The AWS SDK clients load on first use: the Lambda runtime provides them,
 * and a spec of the handler needs none.
 */
import { createSignup, resendVerification, type SignupDeps, type SignupInput } from './signup-core';
import { failure, json, parseBody, type HttpResult } from './signup-http';
import { baseDeps } from './signup-runtime';

/** Throwaway-address providers; the list is intentionally short and shipped with the function. */
const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com', 'yopmail.com', 'trashmail.com', 'sharklasers.com']);

type ApiEvent = { routeKey?: string; body?: string | null; isBase64Encoded?: boolean; requestContext?: { http?: { sourceIp?: string } } };

export function buildApiHandler(deps: SignupDeps) {
  return async (event: ApiEvent): Promise<HttpResult> => {
    try {
      const b = parseBody(event);
      const ip = event.requestContext?.http?.sourceIp ?? 'unknown';
      if (event.routeKey === 'POST /signup/resend') {
        return json(202, await resendVerification({ email: String(b.email ?? ''), captchaToken: String(b.captchaToken ?? ''), ip }, deps));
      }
      const input: SignupInput = {
        schoolName: String(b.schoolName ?? ''),
        email: String(b.email ?? ''),
        country: b.country === undefined || b.country === null ? undefined : String(b.country),
        archetype: (b.archetype ?? undefined) as SignupInput['archetype'],
        emisSchoolCode: b.emisSchoolCode === undefined ? undefined : String(b.emisSchoolCode),
        captchaToken: String(b.captchaToken ?? ''),
        ip,
        acceptTerms: b.acceptTerms === true,
        termsVersion: b.termsVersion === undefined ? undefined : String(b.termsVersion),
        changeKey: typeof b.changeKey === 'string' ? b.changeKey.slice(0, 200) : undefined,
      };
      const { trialsFull, changeKey } = await createSignup(input, deps);
      // The request is saved and the mail sent either way; 503 tells the page no trial slot is free right now.
      if (trialsFull) return json(503, { error: 'AT_CAPACITY', message: 'We are at capacity right now; confirm your e-mail to keep your place', changeKey });
      return json(202, { accepted: true, changeKey });
    } catch (e) {
      return failure(e);
    }
  };
}

let captchaSecret: Promise<string> | undefined;

function loadCaptchaSecret(): Promise<string> {
  const pending = (async () => {
    const sm = await import('@aws-sdk/client-secrets-manager');
    const r = await new sm.SecretsManagerClient({}).send(new sm.GetSecretValueCommand({ SecretId: process.env.TURNSTILE_SECRET_ARN }));
    if (!r.SecretString) throw new Error('CAPTCHA secret is empty');
    return r.SecretString;
  })();
  captchaSecret = pending;
  pending.catch(() => {
    captchaSecret = undefined;
  });
  return pending;
}

async function verifyCaptcha(token: string, ip: string): Promise<boolean> {
  if (!token) return false;
  const secret = await (captchaSecret ?? loadCaptchaSecret());
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ secret, response: token, remoteip: ip }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`CAPTCHA service answered ${res.status}`);
  return ((await res.json()) as { success?: boolean }).success === true;
}

/**
 * The school name is what a stranger typed and it is mailed to whatever address they gave, so it goes into the header
 * as one short line with nothing a mail client would turn into a link or an address.
 */
export function verificationSubject(schoolName: string): string {
  const name = schoolName
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .replace(/[@/\\]+/g, ' ')
    .replace(/(?<=[\p{L}\p{N}-])[.\u3002](?=[\p{L}\p{N}])/gu, '. ')
    .replace(/ {2,}/g, ' ')
    .trim();
  const short = Array.from(name).slice(0, 80).join('').trim();
  return short ? `Confirm ${short}` : 'Confirm your EdForge sign-up';
}

async function sendVerification(email: string, signupId: string, token: string, schoolName: string): Promise<void> {
  const link = `${process.env.VERIFY_URL_BASE}?id=${encodeURIComponent(signupId)}&token=${encodeURIComponent(token)}`;
  const ses = await import('@aws-sdk/client-sesv2');
  await new ses.SESv2Client({}).send(new ses.SendEmailCommand({
    FromEmailAddress: process.env.SES_FROM,
    Destination: { ToAddresses: [email] },
    Content: { Simple: {
      Subject: { Data: verificationSubject(schoolName), Charset: 'UTF-8' },
      Body: { Text: { Data: `Confirm your e-mail to continue setting up your school on EdForge:\n\n${link}\n\nThe link works for 24 hours. If you did not sign up, ignore this message.` } },
    } },
  }));
}

export const handler = (event: ApiEvent) =>
  buildApiHandler({
    ...baseDeps(),
    verifyCaptcha,
    isDisposableDomain: (d) => DISPOSABLE.has(d),
    sendVerification,
    emitApproved: async () => { throw new Error('the public sign-up function never emits'); },
  })(event);
