/**
 * Lambda entry for the sign-up provisioner (see signup-provisioner.ts for the
 * guarantees). Real dependencies only; the decisions live in the core.
 *
 * The machine client secret is read from the Cognito app client itself on first
 * use and is never logged or copied elsewhere, so a rotated secret is picked up
 * with no stored copy to go stale. The token asks for the one tenant-write
 * scope, so a leaked token cannot reach the user routes.
 */
import type { EventBridgeEvent } from 'aws-lambda';
import { randomUUID } from 'node:crypto';
import { ConditionalCheckFailedException, DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { PermanentFailure } from './sbt-lifecycle';
import {
  SIGNUP_REFUSED_DETAIL_TYPE,
  SIGNUP_SOURCE,
  provisionVerifiedSignup,
  type CreateTenantBody,
  type CreateTenantResult,
  type SignupDeps,
  type SignupRow,
} from './signup-provisioner';

const PLATFORM_TABLE_NAME = process.env.PLATFORM_TABLE_NAME ?? '';
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME ?? '';
const CONTROL_PLANE_API_URL = process.env.CONTROL_PLANE_API_URL ?? '';
const TOKEN_ENDPOINT = process.env.TOKEN_ENDPOINT ?? '';
const MACHINE_CLIENT_ID = process.env.MACHINE_CLIENT_ID ?? '';
const MACHINE_CLIENT_SCOPE = process.env.MACHINE_CLIENT_SCOPE ?? '';
const MACHINE_USER_POOL_ID = process.env.MACHINE_USER_POOL_ID ?? '';
const ALERT_TOPIC_ARN = process.env.PROVISIONING_ALERT_TOPIC_ARN ?? '';

const ddb = new DynamoDBClient({});
const eventBridge = new EventBridgeClient({});
const cognito = new CognitoIdentityProviderClient({});
const sns = new SNSClient({});

let clientSecret: Promise<string> | undefined;
let token: { value: string; expiresAt: number } | undefined;

function machineClientSecret(): Promise<string> {
  clientSecret ??= cognito
    .send(new DescribeUserPoolClientCommand({ UserPoolId: MACHINE_USER_POOL_ID, ClientId: MACHINE_CLIENT_ID }))
    .then((r) => {
      const secret = r.UserPoolClient?.ClientSecret;
      if (!secret) throw new Error('machine client has no secret');
      return secret;
    })
    .catch((e) => {
      clientSecret = undefined;
      throw e;
    });
  return clientSecret;
}

/**
 * True when the token endpoint refused the client secret, so a rotated secret is read
 * again on the next attempt. Cognito answers a wrong secret with 400 `invalid_client`;
 * 401 is the OAuth spec's answer for the same failure.
 */
export function rejectsClientSecret(status: number, body: string): boolean {
  return status === 401 || (status === 400 && body.includes('invalid_client'));
}

async function accessToken(): Promise<string> {
  if (token && token.expiresAt > Date.now() + 60_000) return token.value;
  const basic = Buffer.from(`${MACHINE_CLIENT_ID}:${await machineClientSecret()}`).toString('base64');
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: MACHINE_CLIENT_SCOPE }).toString(),
  });
  if (!res.ok) {
    if (rejectsClientSecret(res.status, await res.text().catch(() => ''))) clientSecret = undefined;
    throw new Error(`token endpoint answered ${res.status}`);
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error('token endpoint returned no access_token');
  token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 300) * 1000 };
  return token.value;
}

async function controlPlane(path: string, init: { method: string; body?: string }): Promise<Response> {
  const res = await fetch(`${CONTROL_PLANE_API_URL.replace(/\/$/, '')}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
  });
  if (res.status === 401 || res.status === 403) token = undefined;
  return res;
}

const signupKey = (signupId: string) => ({ pk: { S: `SIGNUP#${signupId}` }, sk: { S: 'REQUEST' } });

const str = (v: { S?: string } | undefined): string | undefined => v?.S;

export const deps: SignupDeps = {
  async getSignup(signupId: string): Promise<SignupRow | undefined> {
    const res = await ddb.send(
      new GetItemCommand({
        TableName: PLATFORM_TABLE_NAME,
        Key: signupKey(signupId),
        ConsistentRead: true,
      }),
    );
    if (!res.Item) return undefined;
    return {
      status: str(res.Item.status),
      verifiedAt: str(res.Item.verifiedAt),
      approvedAt: str(res.Item.approvedAt),
      schoolName: str(res.Item.schoolName),
      contactEmail: str(res.Item.contactEmail),
      country: str(res.Item.country),
      archetype: str(res.Item.archetype),
    };
  },

  async findTenantForSignup(signupId: string): Promise<string | undefined> {
    let next: string | undefined;
    do {
      const qs = new URLSearchParams({ limit: '100', ...(next ? { next_token: next } : {}) });
      const res = await controlPlane(`/tenants?${qs}`, { method: 'GET' });
      if (!res.ok) throw new Error(`GET /tenants answered ${res.status}`);
      const page = (await res.json()) as { data?: Array<{ tenantId?: string; signupId?: string }>; next_token?: string };
      const hit = page.data?.find((t) => t.signupId === signupId && t.tenantId);
      if (hit) return hit.tenantId;
      next = page.next_token || undefined;
    } while (next);
    return undefined;
  },

  newClaim: () => randomUUID(),

  async claimProvision(signupId, claim, nowMs, leaseMs): Promise<boolean> {
    try {
      await ddb.send(
        new UpdateItemCommand({
          TableName: PLATFORM_TABLE_NAME,
          Key: signupKey(signupId),
          UpdateExpression: 'SET provisionClaim = :claim, provisionClaimedAt = :now',
          ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(provisionClaimedAt) OR provisionClaimedAt < :stale)',
          ExpressionAttributeValues: {
            ':claim': { S: claim },
            ':now': { N: String(nowMs) },
            ':stale': { N: String(nowMs - leaseMs) },
          },
        }),
      );
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  },

  async releaseProvision(signupId, claim): Promise<void> {
    try {
      await ddb.send(
        new UpdateItemCommand({
          TableName: PLATFORM_TABLE_NAME,
          Key: signupKey(signupId),
          UpdateExpression: 'REMOVE provisionClaim, provisionClaimedAt',
          ConditionExpression: 'provisionClaim = :claim',
          ExpressionAttributeValues: { ':claim': { S: claim } },
        }),
      );
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
    }
  },

  async createTenant(body: CreateTenantBody): Promise<CreateTenantResult> {
    const res = await controlPlane('/tenant-registrations', {
      method: 'POST',
      body: JSON.stringify({ tenantData: body, tenantRegistrationData: { registrationStatus: 'In progress' } }),
    });
    if (res.ok) return { status: 'created' };
    // A 4xx other than auth or throttling means the request itself is wrong; a retry sends the same request.
    if (res.status >= 400 && res.status < 500 && ![401, 403, 429].includes(res.status)) {
      const code = await res.json().then((b: { code?: unknown; errorCode?: unknown }) => String(b.errorCode ?? b.code ?? '')).catch(() => '');
      throw new PermanentFailure(`control plane refused the tenant (${res.status}${/^[A-Za-z0-9_.-]{1,60}$/.test(code) ? ` ${code}` : ''})`);
    }
    throw new Error(`POST /tenant-registrations answered ${res.status}`);
  },

  async emitRefusal(detail): Promise<void> {
    const res = await eventBridge.send(
      new PutEventsCommand({
        Entries: [{ EventBusName: EVENT_BUS_NAME, Source: SIGNUP_SOURCE, DetailType: SIGNUP_REFUSED_DETAIL_TYPE, Detail: JSON.stringify(detail) }],
      }),
    );
    if ((res.FailedEntryCount ?? 0) > 0) throw new Error('PutEvents failed for SignupProvisionRefused');
  },

  async alertOperator(subject, body): Promise<void> {
    if (!ALERT_TOPIC_ARN) return;
    await sns.send(new PublishCommand({ TopicArn: ALERT_TOPIC_ARN, Subject: subject.slice(0, 100), Message: JSON.stringify(body, null, 2) }));
  },

  testSignupEmails: (process.env.TEST_SIGNUP_EMAILS ?? '').split(',').map((e) => e.trim()).filter(Boolean),
};

export async function handler(event: EventBridgeEvent<string, { signupId?: string }>): Promise<void> {
  const outcome = await provisionVerifiedSignup(deps, event.detail ?? {});
  console.log(JSON.stringify({ level: 'info', msg: 'sign-up provisioning', signupId: event.detail?.signupId, outcome }));
}
