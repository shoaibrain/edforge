/**
 * One new customer, from registration to the first bill, through the real
 * control-plane and tenant APIs of the local emulator. Run via first-day.sh,
 * which pins every AWS client to the emulator.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const FLOCI = process.env.FLOCI_URL ?? 'http://localhost:4566';
const PASSWORD = 'Floci-Local-1!';
if (process.env.AWS_ACCESS_KEY_ID !== '000000000000') throw new Error('run this through first-day.sh: it only talks to the emulator');

const aws = (...args: string[]) => execFileSync('aws', ['--endpoint-url', FLOCI, ...args, '--output', 'text'], { encoding: 'utf8' }).trim();
const script = (file: string, ...args: string[]) => execFileSync('npx', ['tsx', file, ...args], { encoding: 'utf8' });

let step = 0;
const done = (what: string) => console.log(`${++step}. ${what}`);
function check(ok: unknown, what: string, detail?: unknown): asserts ok {
  if (!ok) throw new Error(`FAILED: ${what}${detail === undefined ? '' : `\n${JSON.stringify(detail)}`}`);
}

type Body = Record<string, any>;
async function call(url: string, token: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Body = {};
  try {
    json = JSON.parse(text) as Body;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json };
}

async function until<T>(what: string, attempt: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 90; i++) {
    const found = await Promise.resolve()
      .then(attempt)
      .catch(() => undefined);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`FAILED: timed out waiting for ${what}`);
}

async function main(): Promise<void> {
  const run = Date.now().toString().slice(-8);
  const email = `admin-first-${run}@example.com`;

  const cpApi = aws('apigatewayv2', 'get-apis', '--query', "Items[?Name=='controlPlaneAPI'].ApiId");
  const cpPool = aws('cognito-idp', 'list-user-pools', '--max-results', '20', '--query', "UserPools[?starts_with(Name,'controlplane')].Id");
  const cpClient = aws('cognito-idp', 'list-user-pool-clients', '--user-pool-id', cpPool, '--query', "UserPoolClients[?contains(ClientName,'UserClient')].ClientId");
  aws('cognito-idp', 'admin-set-user-password', '--user-pool-id', cpPool, '--username', 'admin', '--password', PASSWORD, '--permanent');
  const operator = aws('cognito-idp', 'initiate-auth', '--client-id', cpClient, '--auth-flow', 'USER_PASSWORD_AUTH', '--auth-parameters', `USERNAME=admin,PASSWORD=${PASSWORD}`, '--query', 'AuthenticationResult.AccessToken');

  // curl, because fetch does not let the Host header be set.
  const registration = execFileSync(
    'curl',
    [
      '-s', '-o', '/dev/null', '-w', '%{http_code}', '-X', 'POST', `${FLOCI}/tenant-registrations`,
      '-H', `Host: ${cpApi}.execute-api.localhost.floci.io`, '-H', `Authorization: Bearer ${operator}`, '-H', 'content-type: application/json',
      '-d',
      JSON.stringify({
        tenantId: randomUUID(),
        tenantData: { tenantName: `First Day ${run}`, email, tier: 'BASIC', country: 'NPL', archetype: 'PABSON', tenantTag: 'internal-dev', prices: [], useFederation: 'false', useEc2: 'false', useRProxy: 'true' },
        tenantRegistrationData: { registrationStatus: 'In progress' },
      }),
    ],
    { encoding: 'utf8' },
  );
  check(registration.startsWith('2'), 'register the customer', registration);
  done('customer registered by the operator');

  const pool = aws('cognito-idp', 'list-user-pools', '--max-results', '20', '--query', "UserPools[?starts_with(Name,'tenant-template')].Id");
  const client = aws('cognito-idp', 'list-user-pool-clients', '--user-pool-id', pool, '--query', 'UserPoolClients[0].ClientId');
  // SBT assigns the tenant id, so it is read from the account it created.
  const tenantId = await until('the admin account', () =>
    aws('cognito-idp', 'admin-get-user', '--user-pool-id', pool, '--username', email, '--query', "UserAttributes[?Name=='custom:tenantId'].Value") || undefined,
  );
  const settingsRow = await until('the saved tenant record', () => {
    const row = aws('dynamodb', 'get-item', '--table-name', 'edforge-identity-basic', '--key', JSON.stringify({ tenantId: { S: tenantId }, entityKey: { S: 'SETTINGS#WORKSPACE' } }), '--query', 'Item.regional.M.defaultCurrency.S');
    return row && row !== 'None' ? row : undefined;
  });
  check(settingsRow === 'NPR', 'the settings saved for a Nepal school are Nepal settings', settingsRow);
  done('admin account and tenant settings created (currency NPR)');

  script('scripts/tenant/reprovision.ts', '--tenant', tenantId, '--execute');
  done('setup run a second time, as after a failure');

  const resent = script('scripts/tenant/resend-admin-invite.ts', '--tenant', tenantId, '--email', email, '--by', 'first-day', '--execute');
  check(resent.includes('new invite sent'), 'resend the invite', resent);
  done('invite sent again by an operator, with an audit row');

  aws('cognito-idp', 'admin-set-user-password', '--user-pool-id', pool, '--username', email, '--password', PASSWORD, '--permanent');
  const admin = aws('cognito-idp', 'initiate-auth', '--client-id', client, '--auth-flow', 'USER_PASSWORD_AUTH', '--auth-parameters', `USERNAME=${email},PASSWORD=${PASSWORD}`, '--query', 'AuthenticationResult.IdToken');
  done('admin signed in');

  const api = `${FLOCI}/restapis/${aws('apigateway', 'get-rest-apis', '--query', 'items[0].id')}/local/_user_request_`;

  const school = await call(`${api}/schools`, admin, 'POST', { schoolCode: 'FD01', name: `First Day School ${run}`, emisSchoolCode: `6${run}`.slice(0, 9), schoolType: 'k12', gradeRange: { start: '1', end: '10' } });
  check(school.status === 201, 'create the first school', school);
  const schoolId = school.body.schoolId as string;
  done('first school created');

  const now = new Date();
  const startYear = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const yearName = `${startYear}-${startYear + 1}`;
  const year = await call(`${api}/schools/${schoolId}/academic-years`, admin, 'POST', { name: yearName, startDate: `${startYear}-04-14`, endDate: `${startYear + 1}-04-13`, setAsCurrent: true });
  check(year.status === 201, 'create the academic year', year);
  const yearId = (year.body.academicYearId ?? year.body.yearId ?? year.body.id) as string;
  check(yearId, 'the academic year has an id', year.body);
  done(`academic year ${yearName} created`);

  const active = await call(`${api}/schools/${schoolId}/academic-years/${yearId}/status`, admin, 'PUT', { status: 'active' });
  check(active.status === 200, 'make the academic year active', active);
  done('academic year made active');

  const today = now.toISOString().slice(0, 10);
  const student = await call(`${api}/academics/students`, admin, 'POST', {
    firstName: 'Asha',
    lastName: 'Rai',
    dateOfBirth: `${startYear - 8}-05-02`,
    gender: 'female',
    schoolId,
    currentGradeLevel: '3',
    emisStudentId: `00${run}${run}`.slice(0, 16).padEnd(16, '1'),
    guardians: [{ firstName: 'Mina', lastName: 'Rai', relationship: 'mother', phone: '9800000000', isPrimary: true }],
  });
  check(student.status === 201, 'create the student', student);
  const studentId = (student.body.studentId ?? student.body.id) as string;
  done('student created');

  const enrollment = await call(`${api}/academics/enrollments`, admin, 'POST', { studentId, schoolId, academicYearId: yearId, gradeLevel: '3', enrollmentDate: today });
  check(enrollment.status === 201, 'enroll the student', enrollment);
  done('student enrolled');

  const finance = `${api}/finance/schools/${schoolId}`;
  const fee = await call(`${finance}/fee-structures`, admin, 'POST', { name: 'Tuition', academicYear: yearName, academicYearId: yearId, feeType: 'tuition', amount: 2500, frequency: 'one_time', gradeLevels: ['3'], effectiveFrom: today });
  check(fee.status === 201, 'create the fee', fee);
  done('fee created');

  const invoice = await call(`${finance}/invoices`, admin, 'POST', { studentId, feeStructureIds: [fee.body.id], academicYear: yearName, billingPeriod: 'First term', dueDate: `${startYear + 1}-04-01` }, { 'idempotency-key': randomUUID() });
  check(invoice.status === 201, 'create the first bill', invoice);
  const issued = await call(`${finance}/invoices/${invoice.body.id}/issue`, admin, 'POST');
  check(issued.status < 300 && issued.body.status === 'issued', 'issue the first bill', issued);
  check(issued.body.grandTotal === 2500 && issued.body.currency === 'NPR', 'the bill is 2500 NPR', issued.body);
  done('first bill issued: NPR 2500');
  console.log('FIRST DAY PASSED (emulator only)');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
