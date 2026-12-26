import { UnprocessableEntityException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { ContactGuardian } from '@app/common-utils';
import type { AcademicsContactMarksReaderService } from '../common/services/academics-contact-marks-reader.service';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';

export const contactRestricted = () =>
  new UnprocessableEntityException({ code: 'CONTACT_RESTRICTED', message: 'This person is marked "no contact", so no login is given' });

export async function tenantSchoolIds(ddb: DynamoDBClientService, client: DynamoDBDocumentClient, tenantId: string): Promise<string[]> {
  const ids: string[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.query<{ schoolId: string }>(
      client, tenantId, 'SCHOOL#', 'entityType = :entityType', { ':entityType': 'SCHOOL' }, undefined, undefined, startKey,
    );
    ids.push(...page.items.map((s) => s.schoolId));
    startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
  } while (startKey);
  return ids;
}

/** Asked before identity mails a login: throws when it belongs to a person marked "no contact". */
export async function assertContactable(
  marks: AcademicsContactMarksReaderService,
  ddb: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  login: ContactGuardian & { userId: string },
): Promise<void> {
  const { block } = await marks.contactBlock(tenantId, await tenantSchoolIds(ddb, client, tenantId), undefined, login);
  if (block.login(login.userId)) throw contactRestricted();
}
