export type PhotoSubjectKind = 'users' | 'staff';

export interface PhotoSubject {
  kind: PhotoSubjectKind;
  id: string;
}

export interface PhotoFields {
  photoKey?: string;
  photoVersion?: string;
}

/** `/users/{id}/photo?v=…` — what a response DTO carries for a record with a photo. */
export function photoUrlOf(subject: PhotoSubject, photoVersion: string): string {
  return `/${subject.kind}/${encodeURIComponent(subject.id)}/photo?v=${encodeURIComponent(photoVersion)}`;
}

export function photoFieldsOf(subject: PhotoSubject, record: PhotoFields): { photoVersion?: string; photoUrl?: string } {
  if (!record.photoKey || !record.photoVersion) return {};
  return { photoVersion: record.photoVersion, photoUrl: photoUrlOf(subject, record.photoVersion) };
}
