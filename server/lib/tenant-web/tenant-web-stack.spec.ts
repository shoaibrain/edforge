import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CONTENT_SECURITY_POLICY, TenantWebStack, TenantWebStackProps, stripApiPrefixSource, viewerRequestSource } from './tenant-web-stack';

const BASE: TenantWebStackProps = { apiDomain: 'abc123.execute-api.ap-south-1.amazonaws.com', apiStage: 'prod' };

function synth(props: Partial<TenantWebStackProps> = {}) {
  const app = new cdk.App();
  const stack = new TenantWebStack(app, 'T', { ...BASE, ...props, env: { account: '111111111111', region: 'ap-south-1' } });
  return Template.fromStack(stack);
}

type Handler = (event: unknown) => Promise<any> | any;

function loadViewer(active: string | undefined, previewSuffix?: string): Handler {
  const source = viewerRequestSource(previewSuffix)
    .replace("import cf from 'cloudfront';", 'const cf = { kvs: () => ({ get: async () => { if (ACTIVE === undefined) throw new Error("no key"); return ACTIVE; } }) };');
  return new Function('ACTIVE', `${source}\nreturn handler;`)(active) as Handler;
}

const event = (uri: string, host = 'app.example.org') => ({ request: { uri, headers: { host: { value: host } } } });

describe('TenantWebStack (#1945)', () => {
  it('keeps the bucket private, encrypted, TLS only and retained', () => {
    const t = synth();
    t.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      BucketEncryption: Match.anyValue(),
    });
    t.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    expect(JSON.stringify(t.findResources('AWS::S3::BucketPolicy'))).toContain('aws:SecureTransport');
  });

  it('expires previews after 14 days', () => {
    synth().hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ Prefix: 'previews/', ExpirationInDays: 14, Status: 'Enabled' })]) },
    });
  });

  it('serves the SPA from the bucket and sends /api to the gateway stage', () => {
    const t = synth();
    const [dist] = Object.values(t.findResources('AWS::CloudFront::Distribution')) as any[];
    const cfg = dist.Properties.DistributionConfig;
    expect(cfg.PriceClass).toBe('PriceClass_200');
    expect(cfg.CustomErrorResponses).toBeUndefined();
    expect(cfg.CacheBehaviors.map((b: any) => b.PathPattern)).toEqual(['/api/*']);
    const api = cfg.Origins.find((o: any) => o.CustomOriginConfig);
    expect(api.DomainName).toBe(BASE.apiDomain);
    expect(api.OriginPath).toBe('/prod');
    expect(api.CustomOriginConfig.OriginProtocolPolicy).toBe('https-only');
    expect(cfg.CacheBehaviors[0].AllowedMethods).toEqual(expect.arrayContaining(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']));
  });

  it('sets the security headers the Vercel config had, plus HSTS', () => {
    const t = synth();
    t.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: { ContentSecurityPolicy: CONTENT_SECURITY_POLICY, Override: true },
          FrameOptions: { FrameOption: 'SAMEORIGIN', Override: true },
          ContentTypeOptions: { Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'strict-origin-when-cross-origin', Override: true },
          StrictTransportSecurity: Match.objectLike({ Override: true }),
        }),
        CustomHeadersConfig: { Items: [{ Header: 'Permissions-Policy', Value: 'camera=(), microphone=(), geolocation=()', Override: true }] },
      }),
    });
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self'");
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-eval');
  });

  it('adds an /avatar/* behaviour with a signed function URL only when the code directory is given', () => {
    expect(Object.keys(synth().findResources('AWS::Lambda::Url'))).toHaveLength(0);
    const t = synth({ avatarCodeDir: __dirname + '/testdata/avatar' });
    t.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'AWS_IAM' });
    const [dist] = Object.values(t.findResources('AWS::CloudFront::Distribution')) as any[];
    expect(dist.Properties.DistributionConfig.CacheBehaviors.map((b: any) => b.PathPattern).sort()).toEqual(['/api/*', '/avatar/*']);
  });

  it('refuses a domain without a certificate and an API domain with a scheme', () => {
    expect(() => synth({ domainNames: ['app.example.org'] })).toThrow(/go together/);
    expect(() => synth({ apiDomain: 'https://x.example.org' })).toThrow(/host name only/);
  });

  it('creates no CloudWatch alarm, keeps outputs unexported and tags nothing paid', () => {
    const t = synth();
    expect(Object.keys(t.findResources('AWS::CloudWatch::Alarm'))).toHaveLength(0);
    for (const out of Object.values(t.toJSON().Outputs ?? {}) as any[]) expect(out.Export).toBeUndefined();
    expect(Object.keys(t.findResources('AWS::WAFv2::WebACL'))).toHaveLength(0);
  });
});

describe('viewer request function', () => {
  it('maps a deep link and the root to the active release index.html', async () => {
    const handler = loadViewer('0123abc');
    expect((await handler(event('/students/list'))).uri).toBe('/releases/0123abc/index.html');
    expect((await handler(event('/'))).uri).toBe('/releases/0123abc/index.html');
  });

  it('maps files to the active release, keeping their path', async () => {
    const handler = loadViewer('0123abc');
    expect((await handler(event('/static/js/main.4f2a.js'))).uri).toBe('/releases/0123abc/static/js/main.4f2a.js');
    expect((await handler(event('/sw.js'))).uri).toBe('/releases/0123abc/sw.js');
  });

  it('answers 503 when no active release is set or it is not a sha', async () => {
    expect((await loadViewer(undefined)(event('/'))).statusCode).toBe(503);
    expect((await loadViewer('../previews/pr-1')(event('/'))).statusCode).toBe(503);
    expect((await loadViewer('')(event('/'))).statusCode).toBe(503);
  });

  it('refuses path traversal and doubled slashes', async () => {
    const handler = loadViewer('0123abc');
    expect((await handler(event('/static/../releases/other/index.html'))).statusCode).toBe(400);
    expect((await handler(event('//x.js'))).statusCode).toBe(400);
  });

  it('serves previews only for pr-<n> hosts on the preview domain', async () => {
    const handler = loadViewer('0123abc', '.preview.example.org');
    expect((await handler(event('/', 'pr-42.preview.example.org'))).uri).toBe('/previews/pr-42/index.html');
    expect((await handler(event('/app.js', 'pr-42.preview.example.org'))).uri).toBe('/previews/pr-42/app.js');
    expect((await handler(event('/', 'pr-42.evil.example.org'))).uri).toBe('/releases/0123abc/index.html');
    expect((await handler(event('/', 'pr-x.preview.example.org'))).uri).toBe('/releases/0123abc/index.html');
  });

  it('never serves previews when no preview domain is configured', async () => {
    const handler = loadViewer('0123abc');
    expect((await handler(event('/', 'pr-42.preview.example.org'))).uri).toBe('/releases/0123abc/index.html');
  });
});

describe('strip /api function', () => {
  const run = new Function(`${stripApiPrefixSource()}\nreturn handler;`)() as Handler;
  it.each([
    ['/api/academics/students', '/academics/students'],
    ['/api', '/'],
    ['/apiary/x', '/apiary/x'],
  ])('%s -> %s', (uri, expected) => {
    expect(run({ request: { uri } }).uri).toBe(expected);
  });
});
