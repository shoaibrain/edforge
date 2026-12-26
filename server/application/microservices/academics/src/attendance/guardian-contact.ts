/**
 * #1628 R4B-3: the guardian to call about a student — the primary guardian
 * (else the first one) not marked "no contact" on this child or a sibling (`contactBlockOf`), with the name and
 * phone of their Contact when linked (#1625), else of the guardian row.
 * Phones and names are never logged.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { GuardianContactDto } from '@aibrains/shared-types';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import type { ContactEntity } from '../common/entities/contact.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { loadContactBlock, type ContactBlock } from '../messaging/contact-block';

type Reader = Pick<DynamoDBClientService, 'batchGetItems' | 'query' | 'getSystemClient'>;

export function guardianToCall(student: Pick<Student, 'guardians'> | undefined, block?: Pick<ContactBlock, 'person'>): Guardian | undefined {
  const usable = (student?.guardians ?? []).filter((g) => !g.contactRestricted && !block?.person(g));
  return usable.find((g) => g.isPrimary) ?? usable[0];
}

export async function guardianContacts(
  ddb: Reader,
  client: DynamoDBDocumentClient,
  tenantId: string,
  studentIds: string[],
): Promise<Map<string, GuardianContactDto | null>> {
  const ids = [...new Set(studentIds)];
  const out = new Map<string, GuardianContactDto | null>();
  if (ids.length === 0) return out;
  const students = await ddb.batchGetItems<Student>(client, ids.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.student(id) })));
  const byStudent = new Map(students.map((s) => [s.studentId, s]));
  const block = await loadContactBlock(ddb, tenantId);
  const chosen = new Map(ids.map((id) => [id, guardianToCall(byStudent.get(id), block)]));
  const contactIds = [...new Set([...chosen.values()].map((g) => g?.contactId).filter((c): c is string => !!c))];
  const contacts = contactIds.length
    ? await ddb.batchGetItems<ContactEntity>(client, contactIds.map((id) => ({ tenantId, entityKey: EntityKeyBuilder.contact(id) })))
    : [];
  const contactById = new Map(contacts.filter((c) => c.isActive !== false).map((c) => [c.contactId, c]));
  for (const id of ids) {
    const g = chosen.get(id);
    if (!g) {
      out.set(id, null);
      continue;
    }
    const contact = g.contactId ? contactById.get(g.contactId) : undefined;
    const person = contact ?? g;
    const name = `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim();
    out.set(id, {
      name: name || null,
      ...(g.relationship ? { relationship: g.relationship } : {}),
      phone: person.phone || null,
      source: contact ? 'contact' : 'guardian',
    });
  }
  return out;
}
