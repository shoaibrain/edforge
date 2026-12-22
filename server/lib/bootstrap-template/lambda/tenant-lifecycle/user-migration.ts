/**
 * #1785 — the user-migration trigger of a tenant's own pool (lazy pilot
 * migration). When a user who is not yet in the tenant's pool signs in, or
 * asks for a password reset, Cognito calls this function; it finds the user
 * in the shared BASIC pool and, only if that user belongs to the pool's
 * tenant, returns their attributes so Cognito creates them in the new pool.
 *
 * - Sign-in: the password is checked against the shared pool (USER_PASSWORD_AUTH
 *   on the shared app client); a correct password that leads to a
 *   new-password challenge counts as correct. The user is created CONFIRMED.
 *   A user whose sign-in needs a second factor is refused here: the new pool
 *   could not ask for it, so the password alone would get in. They move
 *   through "Forgot password", which proves they own the email.
 * - Forgot password: the user is created in RESET_REQUIRED and Cognito sends
 *   the reset code.
 * - `custom:edforgeUserId` carries the user's existing stable id (or their old
 *   `sub`), so every userId-keyed row stays theirs.
 * - The shared-pool user is never changed or deleted: rollback is withdrawing
 *   the tenant's pool from the registry.
 *
 * Any refusal is the same "user not found" Cognito shows for an unknown user,
 * so the trigger does not tell an attacker whether an email exists elsewhere.
 * TOTP secrets cannot be migrated: a migrated user with MFA sets it up again.
 */
import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
  DescribeUserPoolCommand,
  InitiateAuthCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { TENANT_POOL_TAG } from './tenant-pool';

export interface UserMigrationEvent {
  triggerSource: 'UserMigration_Authentication' | 'UserMigration_ForgotPassword' | string;
  userPoolId: string;
  userName: string;
  request: { password?: string; validationData?: Record<string, string>; clientMetadata?: Record<string, string> };
  response: {
    userAttributes?: Record<string, string>;
    finalUserStatus?: 'CONFIRMED' | 'RESET_REQUIRED';
    messageAction?: 'SUPPRESS' | 'RESEND';
    desiredDeliveryMediums?: string[];
    forceAliasCreation?: boolean;
    enableSMSMFA?: boolean;
  };
}

export interface Sender {
  send(command: unknown): Promise<any>;
}

export interface MigrationDeps {
  cognito: Sender;
  sharedUserPoolId: string;
  sharedAppClientId: string;
}

/** Attributes copied to the tenant's pool; everything else (sub, status, MFA) is the new pool's own. */
export const MIGRATED_ATTRIBUTES = ['email', 'custom:tenantId', 'custom:userRole', 'custom:tenantTier', 'custom:tenantName'] as const;

const NOT_FOUND = 'User does not exist.';
const tenantOfPool = new Map<string, string>();

function log(msg: string, ctx: Record<string, unknown>): void {
  console.log(JSON.stringify({ msg, ...ctx }));
}

async function poolTenant(deps: MigrationDeps, userPoolId: string): Promise<string | undefined> {
  if (!tenantOfPool.has(userPoolId)) {
    const pool = (await deps.cognito.send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }))).UserPool;
    const tenant = pool?.UserPoolTags?.[TENANT_POOL_TAG];
    if (!tenant) return undefined;
    tenantOfPool.set(userPoolId, tenant);
  }
  return tenantOfPool.get(userPoolId);
}

async function sharedUser(deps: MigrationDeps, userName: string): Promise<Record<string, string> | undefined> {
  try {
    const out = await deps.cognito.send(new AdminGetUserCommand({ UserPoolId: deps.sharedUserPoolId, Username: userName }));
    if (out.Enabled === false) return undefined;
    return Object.fromEntries((out.UserAttributes ?? []).map((a: { Name: string; Value?: string }) => [a.Name, a.Value ?? '']));
  } catch (err) {
    if ((err as { name?: string })?.name === 'UserNotFoundException') return undefined;
    throw err;
  }
}

/** Whether the password alone signs the user in to the shared pool (a new-password challenge still proves it). */
async function passwordMatches(deps: MigrationDeps, userName: string, password: string): Promise<boolean> {
  try {
    const out = await deps.cognito.send(
      new InitiateAuthCommand({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: deps.sharedAppClientId, AuthParameters: { USERNAME: userName, PASSWORD: password } }),
    );
    return Boolean(out.AuthenticationResult) || out.ChallengeName === 'NEW_PASSWORD_REQUIRED';
  } catch (err) {
    const name = (err as { name?: string })?.name ?? '';
    if (name === 'NotAuthorizedException' || name === 'UserNotFoundException' || name === 'PasswordResetRequiredException' || name === 'UserNotConfirmedException') {
      return false;
    }
    throw err;
  }
}

export function migratedAttributes(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of MIGRATED_ATTRIBUTES) if (attrs[name]) out[name] = attrs[name];
  out.email_verified = 'true';
  out['custom:edforgeUserId'] = attrs['custom:edforgeUserId'] || attrs.sub;
  return out;
}

export async function migrateUser(event: UserMigrationEvent, deps: MigrationDeps): Promise<UserMigrationEvent> {
  const tenantId = await poolTenant(deps, event.userPoolId);
  const ctx = { triggerSource: event.triggerSource, userPoolId: event.userPoolId, tenantId };
  if (!tenantId || event.userPoolId === deps.sharedUserPoolId) {
    log('migration refused: not a tenant pool', ctx);
    throw new Error(NOT_FOUND);
  }
  const attrs = await sharedUser(deps, event.userName);
  if (!attrs || attrs['custom:tenantId'] !== tenantId || !attrs.sub) {
    log('migration refused: no such user of this tenant in the shared pool', ctx);
    throw new Error(NOT_FOUND);
  }

  if (event.triggerSource === 'UserMigration_Authentication') {
    if (!event.request.password || !(await passwordMatches(deps, event.userName, event.request.password))) {
      log('migration refused: wrong password', ctx);
      throw new Error(NOT_FOUND);
    }
    event.response.userAttributes = migratedAttributes(attrs);
    event.response.finalUserStatus = 'CONFIRMED';
    event.response.messageAction = 'SUPPRESS';
  } else if (event.triggerSource === 'UserMigration_ForgotPassword') {
    event.response.userAttributes = migratedAttributes(attrs);
    event.response.messageAction = 'SUPPRESS';
  } else {
    throw new Error(NOT_FOUND);
  }
  log('user migrated', ctx);
  return event;
}

const cognito = new CognitoIdentityProviderClient({});
const cloudFormation = new CloudFormationClient({});
let shared: Promise<{ userPoolId: string; appClientId: string }> | undefined;

/** The shared pool lives in the tenant stack, which depends on this one, so its ids are read from its outputs at run time. */
function sharedPool(): Promise<{ userPoolId: string; appClientId: string }> {
  shared ??= (async () => {
    const res = await cloudFormation.send(new DescribeStacksCommand({ StackName: process.env.TENANT_STACK_NAME ?? 'tenant-template-stack-basic' }));
    const outputs = Object.fromEntries((res.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
    if (!outputs.TenantUserpoolId || !outputs.UserPoolClientId) throw new Error('tenant stack has no TenantUserpoolId/UserPoolClientId output');
    return { userPoolId: outputs.TenantUserpoolId, appClientId: outputs.UserPoolClientId };
  })().catch((err) => {
    shared = undefined;
    throw err;
  });
  return shared;
}

export async function handler(event: UserMigrationEvent): Promise<UserMigrationEvent> {
  const pool = await sharedPool();
  return migrateUser(event, { cognito, sharedUserPoolId: pool.userPoolId, sharedAppClientId: pool.appClientId });
}
