import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import type { GuardianFormRemindResultDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { RequestContext } from '../common/entities/base.entity';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { remindNotRecently } from '../messaging/system/recent-reminders';
import { guardianRecipients } from '../messaging/family-recipients';
import { GuardianFormsService } from './guardian-forms.service';

const REMIND_BODY = 'Reminder: please answer this form.';

/**
 * #2421 — "remind who has not answered": one system message (in-app and push,
 * push under each person's switch and quiet hours) to the guardians the
 * family-message rule allows (signed in, no contact restriction) of every
 * student the open form is still waiting on. A guardian already reminded about
 * this form today is skipped. Off (404) until `acadFormRemind`.
 */
@Injectable()
export class GuardianFormRemindService {
  private readonly logger = new Logger(GuardianFormRemindService.name);

  constructor(
    private readonly forms: GuardianFormsService,
    private readonly dynamoDb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly systemMessages: SystemMessagesService,
  ) {}

  async remind(schoolId: string, formId: string, context: RequestContext, now: Date = new Date()): Promise<GuardianFormRemindResultDto> {
    if (!(await academicFlagOn('acadFormRemind', context.tenantId))) {
      throw new NotFoundException({ code: 'FORM_REMIND_DISABLED', message: 'Form reminders are not turned on for this school' });
    }
    const { form, today, students } = await this.forms.unanswered(schoolId, formId, context);
    const guardians = new Set<string>();
    let unreachable = 0;
    for (const s of students) {
      const logins = guardianRecipients(s, schoolId);
      if (logins.length === 0) unreachable++;
      logins.forEach((p) => guardians.add(p));
    }
    const r = await remindNotRecently({ dynamoDb: this.dynamoDb, systemMessages: this.systemMessages }, {
      tenantId: context.tenantId, userId: context.userId, kind: 'form', refId: formId, schoolId, date: today,
      source: 'forms.reminder', category: 'reminder', title: form.title, pushTitle: 'A form is waiting', body: REMIND_BODY, link: `/forms/${formId}`,
      groups: [{ tag: 'g', parties: [...guardians], channels: ['in_app', 'push'] }],
    }, now);
    const result: GuardianFormRemindResultDto = {
      status: r.status, date: today, missingTotal: students.length, sent: r.sent, skipped: r.skipped, unreachable,
    };
    if (r.sent > 0) {
      await this.audit.commit(this.dynamoDb.getSystemClient(), context, [], [{
        schoolId, action: 'FORM_REMINDED', target: { type: 'guardian_form', id: formId }, after: { date: today, sent: r.sent, skipped: r.skipped },
      }]);
      this.logger.log({ action: 'forms.reminded', formId, sent: r.sent, skipped: r.skipped });
    }
    return result;
  }
}
