import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { Guardian, Student } from '../common/entities/student.entity';
import { contactBlockOf, type ContactBlock } from '@app/common-utils';

export type { ContactBlock };

/** The tenant's one "no contact" answer (`contactBlockOf`), built from every student record. */
export async function loadContactBlock(
  ddb: Pick<DynamoDBClientService, 'query' | 'getSystemClient'>,
  tenantId: string,
): Promise<ContactBlock> {
  const guardians: Guardian[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.query<Student & { entityType?: string }>(
      ddb.getSystemClient(), tenantId, 'STUDENT#', 'entityType = :entityType', { ':entityType': 'STUDENT' }, undefined, undefined, startKey, true,
    );
    for (const s of page.items) guardians.push(...(s.guardians ?? []));
    startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
  } while (startKey);

  return contactBlockOf(guardians);
}
