import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface TenantWebStackProps extends cdk.StackProps {
  /** Host name of the tenant API gateway (no scheme, no path). Plain string on purpose: no cross-stack import. */
  readonly apiDomain: string;
  readonly apiStage: string;
  /** Directory holding the avatar function (index.mjs exporting handler for a function URL event). Unset: /avatar/* is not served. */
  readonly avatarCodeDir?: string;
  /** Domain names for the site and the certificate (ACM, us-east-1). Both or neither. */
  readonly domainNames?: string[];
  readonly certificateArn?: string;
  /** Suffix such as ".preview.example.org"; hosts "pr-<n><suffix>" serve previews/pr-<n>/. Unset: no previews. */
  readonly previewDomainSuffix?: string;
}

const HERE = __dirname;

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https://*.amazonaws.com https://*.amazoncognito.com",
  "img-src 'self' data: blob: https://*.amazonaws.com",
  "object-src 'none'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "frame-src 'self' blob:",
  "frame-ancestors 'self'",
].join('; ');

export function viewerRequestSource(previewDomainSuffix?: string): string {
  const body = fs.readFileSync(path.join(HERE, 'viewer-request.cjs'), 'utf8');
  const importLine = "import cf from 'cloudfront';\n";
  return body.replace(importLine, `${importLine}const PREVIEW_DOMAIN_SUFFIX = ${JSON.stringify(previewDomainSuffix ?? '')};\n`);
}

export function stripApiPrefixSource(): string {
  return fs.readFileSync(path.join(HERE, 'strip-api-prefix.cjs'), 'utf8');
}

/**
 * Tenant web app hosting (#1945): private S3 bucket behind CloudFront. Objects
 * live under releases/<sha>/ and previews/pr-<n>/; the active release is one
 * KeyValueStore value, so deploy and rollback are a sync plus a value change.
 * Created by the app only when CDK_PARAM_TENANT_WEB_ENABLED is true.
 */
export class TenantWebStack extends cdk.Stack {
  readonly distribution: cloudfront.Distribution;
  readonly bucket: s3.Bucket;
  readonly keyValueStore: cloudfront.KeyValueStore;

  constructor(scope: Construct, id: string, props: TenantWebStackProps) {
    super(scope, id, props);

    if ((props.domainNames?.length ?? 0) > 0 !== (props.certificateArn !== undefined)) {
      throw new Error('domainNames and certificateArn go together: set both or neither');
    }
    if (/[/:]/.test(props.apiDomain)) {
      throw new Error('apiDomain is a host name only, without scheme or path');
    }

    this.bucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        { id: 'expire-previews', prefix: 'previews/', expiration: cdk.Duration.days(14), abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) },
        { id: 'abort-uploads', abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) },
      ],
    });

    this.keyValueStore = new cloudfront.KeyValueStore(this, 'ActiveRelease', {
      comment: 'active=<release sha> selects releases/<sha>/ for the tenant web app',
    });

    const viewerRequest = new cloudfront.Function(this, 'ViewerRequest', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(viewerRequestSource(props.previewDomainSuffix)),
      keyValueStore: this.keyValueStore,
      comment: 'release and preview path rewrite, SPA fallback',
    });
    const stripApi = new cloudfront.Function(this, 'StripApiPrefix', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(stripApiPrefixSource()),
      comment: 'drops the /api prefix before the gateway',
    });

    const headers = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: CONTENT_SECURITY_POLICY, override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN, override: true },
        contentTypeOptions: { override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
        strictTransportSecurity: { accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: true, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [{ header: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()', override: true }],
      },
    });

    const apiOrigin = new origins.HttpOrigin(props.apiDomain, {
      originPath: `/${props.apiStage}`,
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
    });

    const additionalBehaviors: Record<string, cloudfront.BehaviorOptions> = {
      '/api/*': {
        origin: apiOrigin,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        functionAssociations: [{ function: stripApi, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
    };

    if (props.avatarCodeDir) {
      const avatar = new lambda.Function(this, 'AvatarFunction', {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'index.handler',
        code: lambda.Code.fromAsset(props.avatarCodeDir),
        memorySize: 256,
        timeout: cdk.Duration.seconds(10),
        logRetention: logs.RetentionDays.ONE_MONTH,
      });
      const avatarUrl = avatar.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });
      additionalBehaviors['/avatar/*'] = {
        origin: origins.FunctionUrlOrigin.withOriginAccessControl(avatarUrl),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: new cloudfront.CachePolicy(this, 'AvatarCache', {
          minTtl: cdk.Duration.days(365),
          defaultTtl: cdk.Duration.days(365),
          maxTtl: cdk.Duration.days(365),
          queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
          enableAcceptEncodingGzip: true,
          enableAcceptEncodingBrotli: true,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      };
    }

    const certificate = props.certificateArn
      ? acm.Certificate.fromCertificateArn(this, 'Certificate', props.certificateArn)
      : undefined;

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'EdForge tenant web app',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: headers,
        functionAssociations: [{ function: viewerRequest, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors,
      domainNames: props.domainNames,
      certificate,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
    });

    new cdk.CfnOutput(this, 'SiteBucketName', { value: this.bucket.bucketName });
    new cdk.CfnOutput(this, 'ActiveReleaseStoreArn', { value: this.keyValueStore.keyValueStoreArn });
    new cdk.CfnOutput(this, 'DistributionDomain', { value: this.distribution.distributionDomainName });
  }
}
