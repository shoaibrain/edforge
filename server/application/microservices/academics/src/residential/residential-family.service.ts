/**
 * The residence as the family sees it, behind `acadResidentialFamily` (and
 * `acadResidential`): the student and their guardians read the student's own
 * room, roommates' first names and own passes, and ask for a pass. A pass the
 * student asks for waits for a guardian before the school can approve it.
 * Staff use the residential routes instead; a restricted guardian gets nothing.
 */
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { FamilyLeaveAgreementDto, FamilyResidentialLeaveDto, FamilyResidentialPass, StudentRoomResponse } from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { userRecordBlocked } from '../common/record-access';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { guardianRecipients } from '../messaging/family-recipients';
import { ResidentialLeaveService } from './residential-leave.service';
import { ResidentialKeys, ResidentialService, type Client, type ResidenceRoomRow, type ResidenceRow, type ResidencyRow } from './residential.service';

type Caller = 'student' | 'guardian';
/** Passes the room page shows: every open one, then the latest closed ones. */
const RECENT_CLOSED = 3;
const OPEN = new Set(['requested', 'approved', 'out']);

@Injectable()
export class ResidentialFamilyService {
  private readonly logger = new Logger(ResidentialFamilyService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly residential: ResidentialService,
    private readonly leaves: ResidentialLeaveService,
    private readonly identity: IdentityClientService,
    @Optional() private readonly messages?: SystemMessagesService,
  ) {}

  async room(schoolId: string, studentId: string, context: RequestContext): Promise<StudentRoomResponse> {
    const { client } = await this.family(schoolId, studentId, context);
    const [residency, rows] = await Promise.all([
      this.stay(client, schoolId, studentId, context),
      this.leaves.ofStudent(client, schoolId, studentId, context),
    ]);
    let closed = 0;
    const passes = rows.filter((r) => OPEN.has(r.status) || closed++ < RECENT_CLOSED).map(pass);
    if (!residency) return { room: null, passes };
    const [residence, room, holds] = await Promise.all([
      this.dynamoDb.getItem<ResidenceRow>(client, context.tenantId, ResidentialKeys.residence(schoolId, residency.residenceId)),
      this.dynamoDb.getItem<ResidenceRoomRow>(client, context.tenantId, ResidentialKeys.room(schoolId, residency.residenceId, residency.roomId)),
      this.residential.all<{ roomId: string; bed: string; studentId: string }>(client, ResidentialKeys.bedHoldPrefix(schoolId, residency.residenceId), context),
    ]);
    if (!residence || !room) return { room: null, passes };
    const others = holds.filter((h) => h.roomId === residency.roomId && h.studentId !== studentId);
    const students = others.length
      ? await this.dynamoDb.batchGetItems<Student>(client, others.map((h) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(h.studentId) })))
      : [];
    const firstNames = new Map(students.map((s) => [s.studentId, s.firstName]));
    return {
      room: {
        residenceName: residence.name, roomName: room.name, bed: residency.bed,
        roommates: others
          .flatMap((h) => (firstNames.has(h.studentId) ? [{ firstName: firstNames.get(h.studentId)!, bed: h.bed }] : []))
          .sort((a, b) => a.bed.localeCompare(b.bed, undefined, { numeric: true })),
      },
      passes,
    };
  }

  async ask(schoolId: string, studentId: string, dto: FamilyResidentialLeaveDto, context: RequestContext): Promise<FamilyResidentialPass> {
    const { client, caller } = await this.familyWrite(schoolId, studentId, context);
    if (Date.parse(dto.expectedReturn) <= Date.now()) {
      throw new ConflictException({ code: 'RESIDENTIAL_LEAVE_PAST', message: 'The return is already past' });
    }
    const made = await this.leaves.place(client, schoolId, { ...dto, studentId }, context, caller === 'guardian' ? 'agreed' : 'waiting');
    if (made.familyAgreement === 'waiting') await this.tellGuardians(client, schoolId, studentId, made.leaveId, context);
    return pass(made);
  }

  async agree(schoolId: string, studentId: string, leaveId: string, dto: FamilyLeaveAgreementDto, context: RequestContext): Promise<FamilyResidentialPass> {
    const { client, caller } = await this.familyWrite(schoolId, studentId, context);
    if (caller !== 'guardian') {
      throw new ForbiddenException({ code: 'RESIDENTIAL_GUARDIAN_ONLY', message: 'Only a guardian agrees to a pass' });
    }
    return pass(await this.leaves.answerAsFamily(client, schoolId, studentId, leaveId, dto.decision, context));
  }

  async withdraw(schoolId: string, studentId: string, leaveId: string, context: RequestContext): Promise<FamilyResidentialPass> {
    const { client, caller } = await this.familyWrite(schoolId, studentId, context);
    return pass(await this.leaves.withdrawAsFamily(client, schoolId, studentId, leaveId, caller, context));
  }

  /** The guardians who may answer. Nothing about the child or the pass is in the words; the pass stands if this fails. */
  private async tellGuardians(client: Client, schoolId: string, studentId: string, leaveId: string, context: RequestContext): Promise<void> {
    try {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      if (!student || !this.messages) return;
      const barred = new Set((student.guardians ?? []).filter((g) => g.contactRestricted || userRecordBlocked(student, g.userId!)).map((g) => `guardian:${g.userId}`));
      const recipients = guardianRecipients(student).filter((r) => !barred.has(r));
      if (!recipients.length) return;
      await this.messages.send({ tenantId: context.tenantId }, {
        schoolId, source: 'residential.pass_waiting', dedupeKey: leaveId, category: 'general', recipients, studentId,
        title: 'A pass is waiting for your answer', body: 'A residence pass has been asked for. Agree or decline it before the leaving time.',
        link: `/home?residence=${studentId}`, channels: ['in_app', 'push'],
      });
    } catch (err) {
      this.logger.error({ action: 'residential.pass_waiting.failed', leaveId, error: (err as Error).name });
    }
  }

  /** These routes ask for a read permission, so the guard does not refuse an archived school for them. */
  private async familyWrite(schoolId: string, studentId: string, context: RequestContext): Promise<{ client: Client; caller: Caller }> {
    const who = await this.family(schoolId, studentId, context);
    const result = await this.identity.checkPermission(context.userId, 'students', 'edit', schoolId, context);
    if (result.reason === 'SCHOOL_ARCHIVED') {
      throw new ConflictException({ code: 'SCHOOL_ARCHIVED', message: 'This school is archived and read-only. A TenantAdmin can unarchive it.' });
    }
    return who;
  }

  private async family(schoolId: string, studentId: string, context: RequestContext): Promise<{ client: Client; caller: Caller }> {
    const off = !(await academicFlagOn('acadResidential', context.tenantId)) ? 'acadResidential'
      : !(await academicFlagOn('acadResidentialFamily', context.tenantId)) ? 'acadResidentialFamily' : null;
    if (off) {
      throw new ConflictException({ code: 'RESIDENTIAL_FAMILY_DISABLED', message: 'The family view of the residence is not turned on for this tenant', meta: { flag: off } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const caller = scope.type === 'student' ? (scope.role === 'Parent' ? 'guardian' : scope.role === 'Student' ? 'student' : null) : null;
    const refused = new ForbiddenException({ code: 'RESIDENTIAL_FAMILY_ONLY', message: 'Only the student and their guardians see this' });
    if (!caller || !scope.studentIds?.includes(studentId)) throw refused;
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    if (caller === 'guardian') {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      if (!student || userRecordBlocked(student, context.userId) || student.guardians?.some((g) => g.userId === context.userId && g.contactRestricted)) throw refused;
    }
    return { client, caller };
  }

  private async stay(client: Client, schoolId: string, studentId: string, context: RequestContext): Promise<ResidencyRow | null> {
    const stay = await this.dynamoDb.getItem<{ residencyId: string; schoolId: string }>(client, context.tenantId, ResidentialKeys.studentStay(studentId));
    if (stay?.schoolId !== schoolId) return null;
    const residency = await this.dynamoDb.getItem<ResidencyRow>(client, context.tenantId, ResidentialKeys.residency(schoolId, stay.residencyId));
    return residency?.status === 'active' ? residency : null;
  }
}

const pass = (r: FamilyResidentialPass): FamilyResidentialPass => ({
  leaveId: r.leaveId, status: r.status, reason: r.reason, expectedOut: r.expectedOut, expectedReturn: r.expectedReturn,
  ...(r.familyAgreement && { familyAgreement: r.familyAgreement }),
  ...(r.destination && { destination: r.destination }),
});
