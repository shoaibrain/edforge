
export interface PresenceBandDto {
  band: 'today' | 'week' | 'older' | 'never';
  lastSeenAt?: string;
  coarse?: true;
}

export interface StudentPresenceDto {
  student?: PresenceBandDto;
  guardians: Array<PresenceBandDto & { guardianId: string }>;
}

export interface PresenceItem {
  userId: string;
  band: 'today' | 'week' | 'older' | 'never';
  lastSeenAt?: string;
  coarse?: boolean;
}

export interface StudentPresenceSource {
  guardians?: Array<{ guardianId: string; userId?: string; contactRestricted?: boolean }>;
  portalUserId?: string;
}

export function presenceUserIds(student: StudentPresenceSource): string[] {
  const ids = new Set<string>();
  for (const guardian of student.guardians ?? []) {
    if (guardian.userId && !guardian.contactRestricted) {
      ids.add(guardian.userId);
    }
  }
  if (student.portalUserId) {
    ids.add(student.portalUserId);
  }
  return Array.from(ids);
}

function toBandDto(item: PresenceItem): PresenceBandDto {
  const dto: PresenceBandDto = { band: item.band };
  if (item.lastSeenAt !== undefined) {
    dto.lastSeenAt = item.lastSeenAt;
  }
  if (item.coarse === true) {
    dto.coarse = true;
  }
  return dto;
}

export function buildStudentPresence(
  student: StudentPresenceSource,
  items: PresenceItem[],
): StudentPresenceDto {
  const byUserId = new Map<string, PresenceItem>();
  for (const item of items) {
    byUserId.set(item.userId, item);
  }

  const guardians: Array<PresenceBandDto & { guardianId: string }> = [];
  for (const guardian of student.guardians ?? []) {
    if (!guardian.userId || guardian.contactRestricted) {
      continue;
    }
    const item = byUserId.get(guardian.userId);
    if (!item) {
      continue;
    }
    guardians.push({ guardianId: guardian.guardianId, ...toBandDto(item) });
  }

  const result: StudentPresenceDto = { guardians };

  if (student.portalUserId) {
    const item = byUserId.get(student.portalUserId);
    if (item) {
      result.student = toBandDto(item);
    }
  }

  return result;
}
