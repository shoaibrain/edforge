/**
 * Sends a new invite to a tenant admin who never signed in.
 *
 *   npx tsx scripts/tenant/resend-admin-invite.ts --tenant <tenantId> --email <email> --by <your name> [--reason <text>] [--execute]
 *
 * Cognito generates a new temporary password and mails it, so the earlier one
 * stops working, and the invite's validity starts again. Only an enabled
 * TenantAdmin of the named tenant who has not yet set a password qualifies.
 * The request is written to the tenant's people audit before the mail is sent,
 * so nothing goes out unrecorded. Dry-run by default.
 */
import { randomUUID } from 'node:crypto';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { AdminCreateUserCommand, AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

export interface Args {
  tenantId: string;
  email: string;
  by: string;
  reason?: string;
  execute: boolean;
}

export function parseArgs(argv: string[]): Args {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const tenantId = value('--tenant') ?? '';
  const email = (value('--email') ?? '').trim().toLowerCase();
  const by = value('--by') ?? '';
  if (!tenantId || !email || !by) {
    throw new Error('usage: resend-admin-invite.ts --tenant <tenantId> --email <email> --by <your name> [--reason <text>] [--execute]');
  }
  return { tenantId, email, by, reason: value('--reason'), execute: argv.includes('--execute') };
}

export interface FoundUser {
  UserStatus?: string;
  Enabled?: boolean;
  UserAttributes?: Array<{ Name?: string; Value?: string }>;
}

const attribute = (user: FoundUser, name: string) => user.UserAttributes?.find((a) => a.Name === name)?.Value;

/** Why this account may not be sent a new invite, or null. */
export function refusal(user: FoundUser, tenantId: string): string | null {
  if (attribute(user, 'custom:tenantId') !== tenantId) return 'this email does not belong to that tenant';
  if (attribute(user, 'custom:userRole') !== 'TenantAdmin') return 'not a tenant admin; their own admin can resend it in the app';
  if (user.Enabled === false) return 'the account is disabled';
  if (user.UserStatus !== 'FORCE_CHANGE_PASSWORD') return 'the account has already set a password; use "Forgot password"';
  return null;
}

export function auditRow(args: Args, userId: string, now: string, auditId: string): Record<string, unknown> {
  return {
    tenantId: args.tenantId,
    entityKey: `AUDIT#PEOPLE#${now}#${auditId}`,
    entityType: 'PEOPLE_AUDIT',
    auditId,
    occurredAt: now,
    createdAt: now,
    action: 'ADMIN_INVITE_REISSUED',
    actor: { userId: `operator:${args.by}`, kind: 'system' },
    target: { type: 'USER', id: userId },
    subject: { userId },
    ...(args.reason ? { reason: args.reason } : {}),
  };
}

export interface Deps {
  getUser(username: string): Promise<FoundUser>;
  writeAudit(row: Record<string, unknown>): Promise<void>;
  resend(username: string): Promise<void>;
}

export async function resendInvite(args: Args, deps: Deps): Promise<'would-send' | 'sent'> {
  const user = await deps.getUser(args.email);
  const why = refusal(user, args.tenantId);
  if (why) throw new Error(`refused: ${why}`);
  if (!args.execute) return 'would-send';
  await deps.writeAudit(auditRow(args, attribute(user, 'sub') ?? args.email, new Date().toISOString(), randomUUID()));
  await deps.resend(args.email);
  return 'sent';
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const region = process.env.AWS_REGION ?? 'ap-south-1';
  const stack = await new CloudFormationClient({ region }).send(new DescribeStacksCommand({ StackName: 'tenant-template-stack-basic' }));
  const userPoolId = stack.Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'TenantUserpoolId')?.OutputValue;
  if (!userPoolId) throw new Error('tenant-template-stack-basic has no TenantUserpoolId output');
  const cognito = new CognitoIdentityProviderClient({ region });
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } });

  const outcome = await resendInvite(args, {
    getUser: (Username) => cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username })),
    writeAudit: async (Item) => {
      await ddb.send(new PutCommand({ TableName: 'edforge-identity-basic', Item }));
    },
    resend: async (Username) => {
      await cognito.send(new AdminCreateUserCommand({ UserPoolId: userPoolId, Username, MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'] }));
    },
  });
  console.log(outcome === 'sent' ? 'new invite sent; the earlier temporary password no longer works' : 'dry run — the account qualifies; add --execute to send');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
