/**
 * #1785 — a Cognito user pool of one tenant's own.
 *
 * The pool and its app client are copied from the shared BASIC pool that
 * `tenant-template-stack-basic` deploys (identity-provider.ts), so policy,
 * MFA, email, invitation text, custom attributes and client settings stay the
 * same as the stack's without a second definition to drift. The pool is then
 * published under the trusted-IdP path with its tenant, so the API authorizer
 * accepts it and pins its tokens to that tenant.
 *
 * Every step is find-or-create (pool by name, client by name, parameter by
 * name), so a retried onboarding converges on one pool.
 */
import {
  CreateUserPoolClientCommand,
  CreateUserPoolCommand,
  DeleteUserPoolCommand,
  DescribeUserPoolClientCommand,
  DescribeUserPoolCommand,
  GetUserPoolMfaConfigCommand,
  ListUserPoolClientsCommand,
  ListUserPoolsCommand,
  SetUserPoolMfaConfigCommand,
  type CreateUserPoolClientCommandInput,
  type CreateUserPoolCommandInput,
  type UserPoolClientType,
  type UserPoolType,
} from '@aws-sdk/client-cognito-identity-provider';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';

export const TENANT_POOL_NAME_PREFIX = 'edforge-tenant-';
export const TENANT_POOL_CLIENT_NAME = 'edforge-tenant-app';
export const TENANT_IDP_PATH = '/edforge/tenant-idp/';
export const TENANT_POOL_TAG = 'edforge:tenantId';

export interface Sender {
  send(command: unknown): Promise<any>;
}

export interface TenantPool {
  userPoolId: string;
  appClientId: string;
  /** Users are still moving in from the shared pool: the sign-in page must use USER_PASSWORD_AUTH so the migration trigger runs. */
  migrating?: true;
}

export function tenantPoolName(tenantId: string): string {
  return `${TENANT_POOL_NAME_PREFIX}${tenantId}`;
}

export const TENANT_POOL_PARAMETER_PREFIX = 'pool-';

/**
 * Under the authorizer's trusted path. The shared pool's parameter is named for
 * its stack (`tenant-template-stack-…`), so the `pool-` prefix keeps the
 * lifecycle roles' parameter grant off it.
 */
export function tenantPoolParameterName(tenantId: string): string {
  return `${TENANT_IDP_PATH}${TENANT_POOL_PARAMETER_PREFIX}${tenantId}`;
}

// The shared stack's tags would mislabel the tenant's pool for cost allocation; `aws:` keys cannot be set.
const UNCOPIED_TAGS = new Set(['TenantId', 'TenantName']);

function copiedTags(tags: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(tags ?? {}).filter(([k]) => !UNCOPIED_TAGS.has(k) && !k.startsWith('aws:')));
}

/** Whether the pool-per-tenant path is on (`POOL_PER_TENANT=true`); off keeps the shared pool. */
export function poolPerTenant(raw: string | undefined = process.env.POOL_PER_TENANT): boolean {
  return raw?.trim().toLowerCase() === 'true';
}

/**
 * The CreateUserPool input for a tenant, copied from the shared pool. MFA is
 * created OFF and copied afterwards with SetUserPoolMfaConfig, because the
 * TOTP setting is not part of CreateUserPool. Only custom attributes and
 * required standard attributes are sent: Cognito defines the other standard
 * ones itself.
 */
export interface TenantPoolOptions {
  /** Lazy pilot migration: the user-migration trigger that pulls the tenant's users from the shared pool. */
  userMigrationLambdaArn?: string;
  /** Publish the pool for the authorizer and the services (default true). The pilot migration publishes as its own step. */
  publish?: boolean;
}

export function createPoolInput(template: UserPoolType, tenantId: string, options: TenantPoolOptions = {}): CreateUserPoolCommandInput {
  const schema = (template.SchemaAttributes ?? [])
    .filter((a) => a.Name?.startsWith('custom:') || (a.Required && a.Name !== 'sub'))
    .map((a) => ({ ...a, Name: a.Name!.replace(/^custom:/, '') }));
  return {
    PoolName: tenantPoolName(tenantId),
    Policies: template.Policies,
    DeletionProtection: template.DeletionProtection,
    LambdaConfig: options.userMigrationLambdaArn ? { ...(template.LambdaConfig ?? {}), UserMigration: options.userMigrationLambdaArn } : template.LambdaConfig,
    AutoVerifiedAttributes: template.AutoVerifiedAttributes,
    AliasAttributes: template.AliasAttributes,
    UsernameAttributes: template.UsernameAttributes,
    VerificationMessageTemplate: template.VerificationMessageTemplate,
    EmailVerificationMessage: template.EmailVerificationMessage,
    EmailVerificationSubject: template.EmailVerificationSubject,
    SmsAuthenticationMessage: template.SmsAuthenticationMessage,
    MfaConfiguration: 'OFF',
    UserAttributeUpdateSettings: template.UserAttributeUpdateSettings,
    DeviceConfiguration: template.DeviceConfiguration,
    EmailConfiguration: template.EmailConfiguration,
    SmsConfiguration: template.SmsConfiguration,
    AdminCreateUserConfig: template.AdminCreateUserConfig,
    Schema: schema,
    UserPoolAddOns: template.UserPoolAddOns,
    UsernameConfiguration: template.UsernameConfiguration,
    AccountRecoverySetting: template.AccountRecoverySetting,
    UserPoolTags: { ...copiedTags(template.UserPoolTags), [TENANT_POOL_TAG]: tenantId },
  };
}

/** The app client input, copied from the shared pool's client. Never a client secret. */
export function createClientInput(template: UserPoolClientType, userPoolId: string): CreateUserPoolClientCommandInput {
  return {
    UserPoolId: userPoolId,
    ClientName: TENANT_POOL_CLIENT_NAME,
    GenerateSecret: false,
    RefreshTokenValidity: template.RefreshTokenValidity,
    AccessTokenValidity: template.AccessTokenValidity,
    IdTokenValidity: template.IdTokenValidity,
    TokenValidityUnits: template.TokenValidityUnits,
    ReadAttributes: template.ReadAttributes,
    WriteAttributes: template.WriteAttributes,
    ExplicitAuthFlows: template.ExplicitAuthFlows,
    SupportedIdentityProviders: template.SupportedIdentityProviders,
    CallbackURLs: template.CallbackURLs,
    LogoutURLs: template.LogoutURLs,
    DefaultRedirectURI: template.DefaultRedirectURI,
    AllowedOAuthFlows: template.AllowedOAuthFlows,
    AllowedOAuthScopes: template.AllowedOAuthScopes,
    AllowedOAuthFlowsUserPoolClient: template.AllowedOAuthFlowsUserPoolClient,
    PreventUserExistenceErrors: template.PreventUserExistenceErrors,
    EnableTokenRevocation: template.EnableTokenRevocation,
    EnablePropagateAdditionalUserContextData: template.EnablePropagateAdditionalUserContextData,
    AuthSessionValidity: template.AuthSessionValidity,
  };
}

function errorName(err: unknown): string {
  return (err as { name?: string })?.name ?? '';
}

async function readParameter(ssm: Sender, tenantId: string): Promise<(TenantPool & { tenantId?: string }) | undefined> {
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: tenantPoolParameterName(tenantId) }));
    const value = JSON.parse(res.Parameter?.Value ?? '{}');
    if (typeof value.userPoolId === 'string' && typeof value.appClientId === 'string') return value;
    throw new Error(`malformed parameter ${tenantPoolParameterName(tenantId)}`);
  } catch (err) {
    if (errorName(err) === 'ParameterNotFound') return undefined;
    throw err;
  }
}

export async function findPoolByName(cognito: Sender, name: string): Promise<string | undefined> {
  const found: string[] = [];
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUserPoolsCommand({ MaxResults: 60, NextToken: token }));
    for (const p of page.UserPools ?? []) if (p.Name === name && p.Id) found.push(p.Id);
    token = page.NextToken;
  } while (token);
  if (found.length > 1) throw new Error(`more than one user pool is named ${name}`);
  return found[0];
}

async function findClientByName(cognito: Sender, userPoolId: string): Promise<string | undefined> {
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUserPoolClientsCommand({ UserPoolId: userPoolId, MaxResults: 60, NextToken: token }));
    const hit = (page.UserPoolClients ?? []).find((c: { ClientName?: string }) => c.ClientName === TENANT_POOL_CLIENT_NAME);
    if (hit?.ClientId) return hit.ClientId;
    token = page.NextToken;
  } while (token);
  return undefined;
}

/** The tenant's own pool and client, created from the shared pool if missing, and published for the authorizer. */
export async function ensureTenantPool(
  cognito: Sender,
  ssm: Sender,
  tenantId: string,
  template: TenantPool,
  options: TenantPoolOptions = {},
): Promise<TenantPool & { created: boolean }> {
  const published = await readParameter(ssm, tenantId);
  if (published) {
    if (published.tenantId !== tenantId) throw new Error(`parameter ${tenantPoolParameterName(tenantId)} names another tenant`);
    return { userPoolId: published.userPoolId, appClientId: published.appClientId, created: false };
  }

  let created = false;
  let userPoolId = await findPoolByName(cognito, tenantPoolName(tenantId));
  if (!userPoolId) {
    const pool = (await cognito.send(new DescribeUserPoolCommand({ UserPoolId: template.userPoolId }))).UserPool as UserPoolType;
    const res = await cognito.send(new CreateUserPoolCommand(createPoolInput(pool, tenantId, options)));
    userPoolId = res.UserPool?.Id as string;
    if (!userPoolId) throw new Error('CreateUserPool returned no id');
    created = true;
  }
  const mfa = await cognito.send(new GetUserPoolMfaConfigCommand({ UserPoolId: template.userPoolId }));
  await cognito.send(
    new SetUserPoolMfaConfigCommand({
      UserPoolId: userPoolId,
      MfaConfiguration: mfa.MfaConfiguration,
      SoftwareTokenMfaConfiguration: mfa.SoftwareTokenMfaConfiguration,
      ...(mfa.SmsMfaConfiguration && { SmsMfaConfiguration: mfa.SmsMfaConfiguration }),
      ...(mfa.EmailMfaConfiguration && { EmailMfaConfiguration: mfa.EmailMfaConfiguration }),
    }),
  );

  let appClientId = await findClientByName(cognito, userPoolId);
  if (!appClientId) {
    const client = (await cognito.send(new DescribeUserPoolClientCommand({ UserPoolId: template.userPoolId, ClientId: template.appClientId })))
      .UserPoolClient as UserPoolClientType;
    const res = await cognito.send(new CreateUserPoolClientCommand(createClientInput(client, userPoolId)));
    appClientId = res.UserPoolClient?.ClientId as string;
    if (!appClientId) throw new Error('CreateUserPoolClient returned no id');
  }

  if (options.publish !== false) await publishTenantPool(ssm, tenantId, { userPoolId, appClientId });
  return { userPoolId, appClientId, created };
}

/** Puts the tenant's pool under the trusted-IdP path: from here the authorizer and the services accept its tokens. */
export async function publishTenantPool(ssm: Sender, tenantId: string, pool: TenantPool): Promise<void> {
  await ssm.send(
    new PutParameterCommand({
      Name: tenantPoolParameterName(tenantId),
      Type: 'String',
      Overwrite: true,
      Value: JSON.stringify({ userPoolId: pool.userPoolId, appClientId: pool.appClientId, tenantId, ...(pool.migrating && { migrating: true }) }),
      Description: `User pool and app client of tenant ${tenantId}; the tenant API authorizer pins its tokens to that tenant`,
    }),
  );
}

/** The tenant's own pool, if it has one. */
export async function tenantPoolOf(ssm: Sender, tenantId: string): Promise<TenantPool | undefined> {
  const published = await readParameter(ssm, tenantId);
  if (!published || published.tenantId !== tenantId) return undefined;
  return { userPoolId: published.userPoolId, appClientId: published.appClientId, ...(published.migrating === true && { migrating: true as const }) };
}

/**
 * The tenant's pool when it is no longer published: a deprovision that
 * withdrew the parameter and then failed to delete the pool finds it again by
 * name on retry. `removeTenantPool` still checks its tag before deleting.
 */
export async function unpublishedTenantPool(cognito: Sender, tenantId: string): Promise<TenantPool | undefined> {
  const userPoolId = await findPoolByName(cognito, tenantPoolName(tenantId));
  return userPoolId ? { userPoolId, appClientId: '' } : undefined;
}

export type PoolRemoval = 'deleted' | 'protected';

/**
 * Withdraws the pool from the trusted set, then deletes it. A pool with
 * deletion protection on is left in place (and stays untrusted): turning
 * protection off is an operator step.
 */
export async function removeTenantPool(cognito: Sender, ssm: Sender, tenantId: string, pool: TenantPool): Promise<PoolRemoval> {
  try {
    await ssm.send(new DeleteParameterCommand({ Name: tenantPoolParameterName(tenantId) }));
  } catch (err) {
    if (errorName(err) !== 'ParameterNotFound') throw err;
  }
  const described = await cognito.send(new DescribeUserPoolCommand({ UserPoolId: pool.userPoolId })).catch((err: unknown) => {
    if (errorName(err) === 'ResourceNotFoundException') return undefined;
    throw err;
  });
  if (!described) return 'deleted';
  if (described.UserPool?.UserPoolTags?.[TENANT_POOL_TAG] !== tenantId) {
    throw new Error(`pool ${pool.userPoolId} is not tagged for tenant ${tenantId}`);
  }
  if (described.UserPool?.DeletionProtection === 'ACTIVE') return 'protected';
  await cognito.send(new DeleteUserPoolCommand({ UserPoolId: pool.userPoolId }));
  return 'deleted';
}
