import * as lambda_python from '@aws-cdk/aws-lambda-python-alpha';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as path from 'path';
import * as logs from 'aws-cdk-lib/aws-logs';
import { TENANT_IDP_PARAMETER_PATH, type AuthorizerIssuerCheck } from '../utilities/tenant-idp-parameter';

interface ApiGatewayProps {
  lambdaEcsSaaSLayers: lambda.LayerVersion
  corsAllowedOrigins: string
  /** How the authorizer treats a token from an unexpected issuer or audience. Default `warn`. */
  issuerCheck?: AuthorizerIssuerCheck
}

export class ApiGateway extends Construct {
  public readonly tenantScopedAccessRole: cdk.aws_iam.Role;
  /**
   * Authorizer Lambda function exposed so downstream stacks (e.g.,
   * analytics-stack) can attach the same authorizer to additional methods
   * via `RequestAuthorizer.fromAuthorizerAttributes` or by referencing the
   * function ARN. Do NOT modify the authorizer code from a downstream stack
   * — it is shared by identity/academics/finance.
   */
  public readonly authorizerFunction!: lambda.IFunction;

  constructor(scope: Construct, id: string, props: ApiGatewayProps) {
    super(scope, id);

    const basicAuthorizerExecutionRole = new cdk.aws_iam.PolicyDocument({
      statements: [
        new cdk.aws_iam.PolicyStatement({
          actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
          resources: [
            `arn:aws:logs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:log-group:/aws/lambda/*:*`
          ]
        }),
        new cdk.aws_iam.PolicyStatement({
          actions: ['ssm:GetParametersByPath'],
          resources: [
            `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter${TENANT_IDP_PARAMETER_PATH.replace(/\/$/, '')}`,
            `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter${TENANT_IDP_PARAMETER_PATH}*`
          ]
        })
      ]
    });

    // R41.A.hotfix2 (2026-05-23) — DO NOT set an explicit `functionName`.
    // Keeping `functionName` unset preserves the existing logical-ID-derived
    // physical name so CFN updates the function in place without triggering
    // replacement or cross-stack export collisions.

    const authorizerFunction = new lambda_python.PythonFunction(this, 'AuthorizerFunction', {
      entry: path.join(__dirname, './Resources'),
      handler: 'lambda_handler',
      index: 'tenant_authorizer.py',
      runtime: lambda.Runtime.PYTHON_3_12,
      tracing: lambda.Tracing.ACTIVE,
      // Cold starts read the trusted IdP set from SSM.
      timeout: cdk.Duration.seconds(10),
      layers: [props.lambdaEcsSaaSLayers],
      logRetention: logs.RetentionDays.ONE_MONTH,
      role: new cdk.aws_iam.Role(this, 'AuthorizerFunctionRole', {
        assumedBy: new cdk.aws_iam.ServicePrincipal('lambda.amazonaws.com'),
        inlinePolicies: { BasicAuthorizerExecutionRole: basicAuthorizerExecutionRole }
      }),
      environment: {
        IDP_DETAILS: JSON.stringify({
          name: 'Cognito',
          trustedIdpParameterPath: TENANT_IDP_PARAMETER_PATH,
          issuerCheck: props.issuerCheck ?? 'warn'
        }),
        CORS_ALLOWED_ORIGINS: props.corsAllowedOrigins,
      }
    });
    if (!authorizerFunction.role?.roleArn) {
      throw new Error('AuthorizerFunction roleArn is undefined');
    }
    this.tenantScopedAccessRole = new cdk.aws_iam.Role(this, 'AuthorizerAccessRole', {
      assumedBy: new cdk.aws_iam.ArnPrincipal(authorizerFunction.role?.roleArn)
    });
    authorizerFunction.addEnvironment(
      'AUTHORIZER_ACCESS_ROLE',
      this.tenantScopedAccessRole.roleArn
    );
    (this as { -readonly [K in keyof this]: this[K] }).authorizerFunction =
      authorizerFunction;
  }
}
