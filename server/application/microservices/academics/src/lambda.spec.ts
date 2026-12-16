import * as fs from 'fs';
import * as path from 'path';
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';

/**
 * The academics Lambda entry boots the real module graph once on an Express
 * adapter. A Nest dependency-injection failure (for example an import cycle
 * that leaves a provider undefined) makes this suite fail at boot, which is
 * what the unit tests of single services cannot see.
 */
const EVENTS = path.resolve(__dirname, '../../../../../scripts/lambda-events');
const loadEvent = (name: string): APIGatewayProxyEvent =>
  JSON.parse(fs.readFileSync(path.join(EVENTS, name), 'utf8'));

const context = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: 'edforge-academics-basic-api',
  awsRequestId: '00000000-0000-4000-8000-000000000000',
  getRemainingTimeInMillis: () => 29_000,
} as unknown as Context;

const ENV: Record<string, string> = {
  EDFORGE_RUNTIME: 'lambda',
  AWS_REGION: 'ap-south-1',
  COGNITO_REGION: 'ap-south-1',
  COGNITO_USER_POOL_ID: 'ap-south-1_TESTPOOL',
  COGNITO_CLIENT_ID: 'testclientid',
  TABLE_NAME: 'edforge-academics-test',
  EVENT_BUS_NAME: 'test-bus',
  IAM_ROLE_ARN: 'arn:aws:iam::000000000000:role/test-abac',
  REQUEST_TAG_KEYS_MAPPING_ATTRIBUTES: '{"tenant":"custom:tenantId"}',
  IDP_DETAILS: '{"issuer":"https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TESTPOOL","audience":"testclientid"}',
  INTERNAL_API_KEY: 'test-internal-key',
  PDF_ASSETS_BUCKET: 'test-pdf-assets',
  REPORTS_STAGING_BUCKET: 'test-reports',
};

describe('academics Lambda entry boots', () => {
  const saved: Record<string, string | undefined> = {};
  let handler: (e: APIGatewayProxyEvent, c: Context) => Promise<APIGatewayProxyResult>;

  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    const mod = await import('./lambda');
    handler = mod.handler as unknown as typeof handler;
  }, 60_000);

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('serves GET /health/live from the Nest app', async () => {
    const res = await handler(loadEvent('health-live.json'), context);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(expect.objectContaining({ alive: true }));
  }, 60_000);
});
