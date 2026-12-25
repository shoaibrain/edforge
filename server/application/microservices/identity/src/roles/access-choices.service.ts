import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { academicFlagOn, CHOICES, defaultChoice, type Question, type SchoolAnswers } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { PeopleAuditService } from '../common/services/people-audit.service';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { accessChoicesKey } from './school-answers';

export interface AccessChoicesRow {
  tenantId: string;
  entityKey: string;
  entityType: 'ACCESS_CHOICES';
  schoolId: string;
  answers: SchoolAnswers;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

export interface AccessChoicesResponse {
  schoolId: string;
  version: number;
  updatedAt?: string;
  updatedBy?: string;
  questions: Array<{
    question: Question;
    choices: string[];
    /** What applies with no answer, with the finance money approvals switch off and on. */
    default: string;
    defaultWithMoneyApprovals: string;
    answer: string | null;
  }>;
}

/** Only the questions a service already enforces; an answer nothing reads must not be offered. */
const QUESTIONS: readonly Question[] = ['staffSignIns', 'results', 'notices'];

/** Each school's answers to "who can do what". A TenantAdmin changes them; the school's principal reads them. */
@Injectable()
export class AccessChoicesService {
  private readonly peopleAudit: PeopleAuditService;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly scope: StaffReadScopeService,
  ) {
    this.peopleAudit = new PeopleAuditService(dynamoDBClient);
  }

  async get(schoolId: string, context: RequestContext): Promise<AccessChoicesResponse> {
    await this.assertOn(context);
    if (context.globalRole !== 'TenantAdmin' && !(await this.scope.principalSchools(context)).has(schoolId)) {
      throw new ForbiddenException({ code: 'ACCESS_CHOICES_FORBIDDEN', message: 'Only an organization admin or the principal can see this' });
    }
    return this.view(schoolId, await this.row(schoolId, context));
  }

  /** `changes` sets the named questions only; null goes back to the default. */
  async change(schoolId: string, version: number, changes: Record<string, string | null>, context: RequestContext): Promise<AccessChoicesResponse> {
    await this.assertOn(context);
    if (context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException({ code: 'ACCESS_CHOICES_ADMIN_ONLY', message: 'Only an organization admin changes who can do what' });
    }
    for (const [question, choice] of Object.entries(changes)) {
      const known = (QUESTIONS as readonly string[]).includes(question);
      if (!known || (choice !== null && !Object.prototype.hasOwnProperty.call(CHOICES[question as Question], choice))) {
        throw new BadRequestException({ code: 'ACCESS_CHOICE_UNKNOWN', message: `Unknown question or choice: ${question}` });
      }
    }

    const current = await this.row(schoolId, context);
    if ((current?.version ?? 0) !== version) throw this.changed();
    const answers: Record<string, string> = { ...current?.answers };
    for (const [question, choice] of Object.entries(changes)) {
      if (choice === null) delete answers[question];
      else answers[question] = choice;
    }
    const next: AccessChoicesRow = {
      tenantId: context.tenantId,
      entityKey: accessChoicesKey(schoolId),
      entityType: 'ACCESS_CHOICES',
      schoolId,
      answers,
      version: version + 1,
      updatedAt: new Date().toISOString(),
      updatedBy: context.userId,
    };
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    try {
      await this.dynamoDBClient.transactWrite(client, [{ Put: {
        TableName: this.dynamoDBClient.getTableName(),
        Item: next,
        ...(version === 0
          ? { ConditionExpression: 'attribute_not_exists(entityKey)' }
          : { ConditionExpression: '#version = :version', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': version } }),
      } }]);
    } catch (err) {
      if ((err as { name?: string }).name === 'TransactionCanceledException') throw this.changed();
      throw err;
    }
    await this.peopleAudit.record(context, {
      action: 'ACCESS_CHOICES_CHANGED',
      target: { type: 'EDUCATION_ORGANIZATION', id: schoolId },
      subject: { schoolId },
      before: { answers: current?.answers ?? {} },
      after: { answers },
    });
    return this.view(schoolId, next);
  }

  private changed(): ConflictException {
    return new ConflictException({ code: 'ACCESS_CHOICES_CHANGED', message: 'Someone else changed this. Load it again.' });
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadSchoolAccessChoices', context.tenantId))) {
      throw new NotFoundException({ code: 'ACCESS_CHOICES_DISABLED', message: 'This is not turned on for this school' });
    }
  }

  private async row(schoolId: string, context: RequestContext): Promise<AccessChoicesRow | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = await this.dynamoDBClient.getItem(client, context.tenantId, EntityKeyBuilder.school(schoolId));
    if (!school) throw new NotFoundException('School not found');
    return this.dynamoDBClient.getItem<AccessChoicesRow>(client, context.tenantId, accessChoicesKey(schoolId), true);
  }

  private view(schoolId: string, row: AccessChoicesRow | null): AccessChoicesResponse {
    return {
      schoolId,
      version: row?.version ?? 0,
      ...(row && { updatedAt: row.updatedAt, updatedBy: row.updatedBy }),
      questions: QUESTIONS.map((question) => ({
        question,
        choices: Object.keys(CHOICES[question]),
        default: defaultChoice(question, { moneyApprovals: false }),
        defaultWithMoneyApprovals: defaultChoice(question, { moneyApprovals: true }),
        answer: row?.answers[question] ?? null,
      })),
    };
  }
}
