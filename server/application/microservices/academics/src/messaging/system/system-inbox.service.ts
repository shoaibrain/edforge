import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { MarkSystemMessageReadDto, SystemInboxDto, SystemInboxQueryDto } from '@aibrains/shared-types';
import { DataScopeService } from '../../common/services/data-scope.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import type { RequestContext } from '../../common/entities';
import { SystemMessageError, SystemMessagesService } from './system-messages.service';

/**
 * #1798 — the caller's own in-app system messages. The inbox a request reads
 * is the one for the role it acts in at the school (`X-Role-Context`, else the
 * primary role): a parent reads `guardian:{userId}`, a student
 * `student:{studentId}`, staff `staff:{staffId}`. The party comes from the
 * verified token and the school's own role and link records, never from the
 * request, so nobody reads another person's inbox.
 */
@Injectable()
export class SystemInboxService {
  constructor(
    private readonly messages: SystemMessagesService,
    private readonly dataScope: DataScopeService,
    private readonly identity: IdentityClientService,
  ) {}

  /** The caller's party at the school, or undefined when they have none to read. Throws 403 when they hold no role there. */
  async party(schoolId: string, context: RequestContext): Promise<string | undefined> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.role === 'Parent') return `guardian:${context.userId}`;
    if (scope.role === 'Student') {
      const studentId = scope.studentIds?.[0];
      return studentId ? `student:${studentId}` : undefined;
    }
    const own = await this.identity.getOwnStaffId(context.userId, context);
    if (own.failed) throw new ServiceUnavailableException({ code: 'STAFF_LINK_UNAVAILABLE', message: 'Your staff record could not be read right now. Try again.' });
    return own.staffId ? `staff:${own.staffId}` : undefined;
  }

  async inbox(query: SystemInboxQueryDto, context: RequestContext): Promise<SystemInboxDto> {
    const party = await this.party(query.schoolId, context);
    if (!party) return { items: [] };
    try {
      return await this.messages.inbox(context.tenantId, party, query.schoolId, query.cursor);
    } catch (err) {
      if (err instanceof SystemMessageError) throw new BadRequestException({ code: err.code, message: err.message });
      throw err;
    }
  }

  /** Marks one message read. 404 when the caller has no such message. Idempotent. */
  async markRead(dto: MarkSystemMessageReadDto, context: RequestContext): Promise<{ read: true }> {
    const party = await this.party(dto.schoolId, context);
    if (!party || !(await this.messages.markRead(context.tenantId, party, dto.schoolId, dto.sendId, dto.deliveredAt))) {
      throw new NotFoundException({ code: 'SYSTEM_MESSAGE_NOT_FOUND', message: 'No such message in your inbox' });
    }
    return { read: true };
  }
}
