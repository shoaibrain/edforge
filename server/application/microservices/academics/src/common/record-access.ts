import type { Guardian } from './entities/student.entity';

/**
 * One adult who may not see this child's record. Kept on the student, not on
 * the guardian entry, so removing, re-adding, merging or importing the adult
 * cannot lose it.
 */
export interface RecordAccessBlock {
  guardianId: string;
  userId?: string;
  contactId?: string;
  email?: string;
}

type AdultRef = Partial<Pick<Guardian, 'guardianId' | 'userId' | 'contactId' | 'email'>>;
type Blockable = { recordAccessBlocks?: readonly RecordAccessBlock[] };

export function recordAccessRef(g: AdultRef & { guardianId: string }): RecordAccessBlock {
  const email = g.email?.trim().toLowerCase();
  return { guardianId: g.guardianId, ...(g.userId && { userId: g.userId }), ...(g.contactId && { contactId: g.contactId }), ...(email && { email }) };
}

export function blockMatches(block: RecordAccessBlock, g: AdultRef): boolean {
  return (!!g.guardianId && block.guardianId === g.guardianId)
    || (!!g.userId && block.userId === g.userId)
    || (!!g.contactId && block.contactId === g.contactId)
    || (!!block.email && block.email === g.email?.trim().toLowerCase());
}

export function guardianRecordBlocked(student: Blockable | null | undefined, g: AdultRef): boolean {
  return !!student?.recordAccessBlocks?.some((b) => blockMatches(b, g));
}

/** Whether this login may not read the child, through any guardian entry that is theirs. */
export function userRecordBlocked(student: (Blockable & { guardians?: ReadonlyArray<AdultRef> }) | null | undefined, userId: string): boolean {
  if (!student?.recordAccessBlocks?.length) return false;
  return student.recordAccessBlocks.some((b) => b.userId === userId)
    || !!student.guardians?.some((g) => g.userId === userId && guardianRecordBlocked(student, g));
}

/** The guardians who may read and be told about this child. Every family read and family send starts from this list. */
export function readingGuardians<G extends AdultRef>(student: (Blockable & { guardians?: ReadonlyArray<G> }) | null | undefined): G[] {
  const all = student?.guardians ?? [];
  if (!student?.recordAccessBlocks?.length) return [...all];
  return all.filter((g) => !guardianRecordBlocked(student, g) && !(g.userId && userRecordBlocked(student, g.userId)));
}

/** Any guardian entry, closed ones too: only for refusing staff an act on their own child, never to grant a read. */
export function namesAsGuardian(student: { guardians?: ReadonlyArray<AdultRef> } | null | undefined, userId: string): boolean {
  return !!student?.guardians?.some((g) => g.userId === userId);
}
