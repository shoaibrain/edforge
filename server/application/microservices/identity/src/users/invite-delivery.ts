import { AdminCreateUserCommand, type CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { testSinkActive, testSinkRow } from '@app/common-utils';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';

export type InviteTemplate = 'invite' | 'invite-resend' | 'login-reissue';

/**
 * Every Cognito invitation identity sends. On a test tenant with
 * `acadTestSinkEmail` on (#2398) the invitation is written to the test sink and
 * Cognito sends nothing; everywhere else it is Cognito's RESEND, unchanged.
 */
export async function deliverInvite(
  deps: { ddb: Pick<DynamoDBClientService, 'getItem' | 'putItem'>; cognito: Pick<CognitoIdentityProviderClient, 'send'>; userPoolId: string },
  client: DynamoDBDocumentClient,
  tenantId: string,
  invite: { username: string; template: InviteTemplate; ref?: string; temporaryPassword?: string },
): Promise<'sent' | 'sunk'> {
  const readTag = async () => (await deps.ddb.getItem<{ tenantTag?: string }>(client, tenantId, EntityKeyBuilder.tenantMetadata()))?.tenantTag;
  if (await testSinkActive('acadTestSinkEmail', tenantId, readTag)) {
    await deps.ddb.putItem(client, testSinkRow(tenantId, { channel: 'email', to: invite.username, template: invite.template, ...(invite.ref ? { ref: invite.ref } : {}) }));
    return 'sunk';
  }
  await deps.cognito.send(new AdminCreateUserCommand({
    UserPoolId: deps.userPoolId,
    Username: invite.username,
    MessageAction: 'RESEND',
    DesiredDeliveryMediums: ['EMAIL'],
    ...(invite.temporaryPassword ? { TemporaryPassword: invite.temporaryPassword } : {}),
  }));
  return 'sent';
}
