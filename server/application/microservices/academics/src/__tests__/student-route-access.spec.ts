/**
 * Every academics and finance route states who may use it.
 *
 * A route passes when it carries @RequirePermission with PermissionGuard, or one
 * of the guards in ROLE_GUARDS. A route whose rule is decided inside its
 * service is listed in DECIDED_IN_SERVICE with that rule. A new route that does
 * neither fails here: give it a permission, or add it with its rule.
 *
 * This checks that a rule is stated, not that the rule is right; the role-table
 * specs beside each service do that.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';

const SERVICES = ['academics', 'finance'];
const ROLE_GUARDS = ['AcademicAggregatesStaffOnlyGuard', 'AcademicAuditAccessGuard', 'InternalApiKeyGuard'];

const FAMILY = 'linked guardian of the student';
const MEMBER = 'caller\'s role at the school and membership of the conversation';
const OWN = 'caller\'s own rows';
const DOCUMENTS = 'school role and document type';
const DECIDED_IN_SERVICE: Record<string, string> = {
  'academics GET academics/flags/my': 'feature switches, no student data',
  'academics GET academics/health-room/presence': 'school role, and a teacher\'s own classroom',
  'academics GET academics/health-room/family': FAMILY,
  'academics POST academics/health-room/visits/:visitId/acknowledge': FAMILY,
  'academics GET academics/health-room/family/medicine': FAMILY,
  'academics POST academics/health-room/family/medicine': FAMILY,
  'academics POST academics/health-room/family/medicine/:orderId/end': FAMILY,
  'academics GET academics/incidents/family': FAMILY,
  'academics POST academics/incidents/:incidentId/acknowledge': FAMILY,
  'academics GET public-inquiries/:token': 'public admission form, opened by its token',
  'academics POST public-inquiries/:token': 'public admission form, opened by its token',
  'academics GET messages/conversations': MEMBER,
  'academics GET messages/conversations/recipients': MEMBER,
  'academics GET messages/conversations/supervised': 'school leaders',
  'academics GET messages/conversations/supervised/:conversationId/messages': 'school leaders',
  'academics POST messages/conversations': MEMBER,
  'academics POST messages/conversations/draft-attachments': MEMBER,
  'academics GET messages/conversations/draft-attachments/:attachmentId': MEMBER,
  'academics GET messages/conversations/:conversationId/messages': MEMBER,
  'academics POST messages/conversations/:conversationId/messages': MEMBER,
  'academics POST messages/conversations/:conversationId/attachments': MEMBER,
  'academics GET messages/conversations/:conversationId/attachments/:attachmentId': MEMBER,
  'academics GET messages/conversations/:conversationId/attachments/:attachmentId/thumbnail': MEMBER,
  'academics POST messages/conversations/:conversationId/mute': MEMBER,
  'academics POST messages/conversations/:conversationId/leave': MEMBER,
  'academics POST messages/conversations/:conversationId/read': MEMBER,
  'academics POST messages/conversations/:conversationId/assign': MEMBER,
  'academics POST messages/conversations/:conversationId/close': MEMBER,
  'academics POST messages/fee-reminders': 'principal, accountant or admin',
  'academics GET messages/preferences': OWN,
  'academics PUT messages/preferences': OWN,
  'academics GET messages/push/key': 'public push key, no student data',
  'academics POST messages/push/subscriptions': OWN,
  'academics POST messages/push/unsubscribe': OWN,
  'academics GET messages/system/inbox': OWN,
  'academics POST messages/system/read': OWN,
  'academics GET academics/staff/:staffId/documents': DOCUMENTS,
  'academics GET academics/school-documents/expiring': DOCUMENTS,
  'academics GET academics/school-documents': DOCUMENTS,
  'academics GET academics/schools/:schoolId/search': 'school staff only',
  'finance GET finance/flags/my': 'feature switches, no student data',
  'finance GET finance/jobs/:jobId': 'billing permission at the job\'s school',
  'finance GET finance/payments/verify/:sessionId': 'access to every student on the payment',
};

const controllers = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? controllers(join(dir, e.name)) : e.name.endsWith('.controller.ts') ? [join(dir, e.name)] : []);

function decorators(node: ts.HasDecorators): { name: string; args: string[] }[] {
  return (ts.getDecorators(node) ?? []).map(({ expression }) =>
    ts.isCallExpression(expression)
      ? { name: expression.expression.getText(), args: expression.arguments.map((a) => a.getText()) }
      : { name: expression.getText(), args: [] });
}

const text = (literal = '') => literal.replace(/^['"`]|['"`]$/g, '');

function routes(service: string): { key: string; stated: boolean }[] {
  const found: { key: string; stated: boolean }[] = [];
  for (const file of controllers(join(__dirname, '../../..', service, 'src'))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (!ts.isClassDeclaration(node)) return ts.forEachChild(node, visit);
      const onClass = decorators(node);
      const controller = onClass.find((d) => d.name === 'Controller');
      if (!controller) return;
      for (const member of node.members.filter(ts.isMethodDeclaration)) {
        const own = decorators(member);
        const route = own.find((d) => ['Get', 'Post', 'Put', 'Patch', 'Delete'].includes(d.name));
        if (!route) continue;
        const all = [...onClass, ...own];
        const guards = all.filter((d) => d.name === 'UseGuards').flatMap((d) => d.args);
        const permission = all.some((d) => /^Require\w*Permission/.test(d.name)) && guards.includes('PermissionGuard');
        const path = [text(controller.args[0]), text(route.args[0])].join('/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
        found.push({ key: `${service} ${route.name.toUpperCase()} ${path}`, stated: permission || guards.some((g) => ROLE_GUARDS.includes(g)) });
      }
    };
    visit(source);
  }
  return found;
}

describe('route access rules', () => {
  const all = SERVICES.flatMap(routes);

  it('finds the routes', () => {
    for (const service of SERVICES) expect(all.filter((r) => r.key.startsWith(service)).length).toBeGreaterThan(50);
  });

  it('every route states a rule', () => {
    expect(all.filter((r) => !r.stated && !(r.key in DECIDED_IN_SERVICE)).map((r) => r.key)).toEqual([]);
  });

  it('the list holds no route that is gone or now states its rule', () => {
    const unstated = new Set(all.filter((r) => !r.stated).map((r) => r.key));
    expect(Object.keys(DECIDED_IN_SERVICE).filter((key) => !unstated.has(key))).toEqual([]);
  });
});
