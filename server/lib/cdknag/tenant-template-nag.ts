import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { NagSuppressions } from "cdk-nag";

/**
 * CDK Nag Suppressions for EdForge ECS Services
 *
 * IMPORTANT: This file was originally forked from the AWS SBT-AWS ECS SaaS
 * Reference Architecture which had 'orders', 'products', and 'users' services.
 * EdForge uses 'identity', 'academics', and 'finance' services.
 *
 * V1_DEFERRED: Finance service is deployed but functionally dormant in V1.
 * All three services need Nag suppressions to pass CDK synthesis.
 */
export interface TenantInfraNagProps {
  tenantId: string;
  tier: string;
}

export class TenantTemplateNag extends Construct {
  constructor(scope: Construct, id: string, props: TenantInfraNagProps) {
    super(scope, id);

    const nagPath = `/tenant-template-stack-${props.tenantId}`;

    // Cognito suppressions
    this.addCognitoSuppressions(props, nagPath);

    // Lambda suppressions for custom resources
    this.addLambdaSuppressions(props, nagPath);

    // Service suppressions
    this.addServiceSuppressions(props, nagPath);
  }

  private addCognitoSuppressions(props: TenantInfraNagProps, nagPath: string) {
    // Try multiple possible paths for Cognito UserPool
    const possiblePaths = [
      `${nagPath}/IdentityProvider/${props.tenantId}/Resource`,
      `${nagPath}/IdentityProvider/TenantUserPool/Resource`
    ];

    // Also try paths with overrideLogicalId (currently used paths)
    const overrideLogicalIdPaths = [
      `${nagPath}/IdentityProvider/${props.tier}UserPooL${props.tenantId}`,
      `${nagPath}/${props.tier}UserPooL${props.tenantId}`
    ];

    const allPaths = [...possiblePaths, ...overrideLogicalIdPaths];

    allPaths.forEach(path => {
      try {
        NagSuppressions.addResourceSuppressionsByPath(
          cdk.Stack.of(this),
          path,
          [
            {
              id: "AwsSolutions-COG1",
              reason:
                "SaaS reference architecture - Password policy is configured appropriately",
            },
            {
              id: "AwsSolutions-COG3",
              reason:
                "SaaS reference architecture - Advanced security features not required for demo",
            },
            {
              id: "AwsSolutions-COG2",
              reason:
                "SaaS reference architecture - MFA not required for demo purposes",
            },
          ]
        );
      } catch (error) {
        // Silently continue to next path
      }
    });
  }

  private addLambdaSuppressions(props: TenantInfraNagProps, nagPath: string) {
    try {
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [`${nagPath}/AWS679f53fac002430cb0da5b7982bd2287/ServiceRole/Resource`],
        [
          {
            id: "AwsSolutions-IAM4",
            reason:
              "SaaS reference architecture - AWS managed policies acceptable for demo",
            appliesTo: [
              "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
            ],
          },
        ]
      );
    } catch (error) {
      console.log(
        "Lambda ServiceRole resource not found, skipping suppression"
      );
    }

    try {
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [`${nagPath}/AWS679f53fac002430cb0da5b7982bd2287/Resource`],
        [
          {
            id: "AwsSolutions-L1",
            reason:
              "SaaS reference architecture - Lambda runtime acceptable for demo",
          },
        ]
      );
    } catch (error) {
      console.log("Lambda resource not found, skipping suppression");
    }
  }

  private addServiceSuppressions(props: TenantInfraNagProps, nagPath: string) {
    // EdForge services: identity, academics, finance
    try {
      // ECS Task Execution Role suppressions
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [
          `${nagPath}/identity-EcsServices/ecsTaskExecutionRole-${props.tenantId}/Resource`,
          `${nagPath}/academics-EcsServices/ecsTaskExecutionRole-${props.tenantId}/Resource`,
          `${nagPath}/finance-EcsServices/ecsTaskExecutionRole-${props.tenantId}/Resource`,
        ],
        [
          {
            id: "AwsSolutions-IAM4",
            reason:
              "EdForge ECS services - AWS managed policies acceptable for task execution",
            appliesTo: [
              "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
            ],
          },
        ]
      );
    } catch (error) {
      console.log(
        "Some ECS Task Execution Role resources not found, skipping suppressions"
      );
    }

    try {
      // ECS Task Definition suppressions
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [
          `${nagPath}/identity-EcsServices/identity-TaskDef/Resource`,
          `${nagPath}/academics-EcsServices/academics-TaskDef/Resource`,
          `${nagPath}/finance-EcsServices/finance-TaskDef/Resource`,
        ],
        [
          {
            id: "AwsSolutions-ECS2",
            reason:
              "EdForge ECS services - Environment variables used for service configuration",
          },
        ]
      );
    } catch (error) {
      console.log(
        "Some ECS Task Definition resources not found, skipping suppressions"
      );
    }

    try {
      // ECS Task Role suppressions
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [
          `${nagPath}/identity-ecsTaskRole/Resource`,
          `${nagPath}/academics-ecsTaskRole/Resource`,
          `${nagPath}/finance-ecsTaskRole/Resource`,
        ],
        [
          {
            id: "AwsSolutions-IAM4",
            reason:
              "EdForge ECS services - AWS managed policies acceptable for ECS tasks",
            appliesTo: [
              "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role",
            ],
          },
        ]
      );
    } catch (error) {
      console.log(
        "Some ECS Task Role resources not found, skipping suppressions"
      );
    }

    try {
      // ECS Task Role Default Policy suppressions (for wildcard permissions)
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [
          `${nagPath}/identity-ecsTaskRole/DefaultPolicy/Resource`,
          `${nagPath}/academics-ecsTaskRole/DefaultPolicy/Resource`,
          `${nagPath}/finance-ecsTaskRole/DefaultPolicy/Resource`,
        ],
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "EdForge ECS services - Wildcard permissions for STS AssumeRole/TagSession (ABAC)",
            appliesTo: ["Resource::*"],
          },
        ]
      );
    } catch (error) {
      console.log(
        "Some ECS Task Role Default Policy resources not found, skipping suppressions"
      );
    }

    try {
      // Additional Policy suppressions (for DynamoDB access and Cognito)
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [
          `${nagPath}/identityAdditionalPolicy/Resource`,
          `${nagPath}/academicsAdditionalPolicy/Resource`,
          `${nagPath}/financeAdditionalPolicy/Resource`,
        ],
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "EdForge ECS services - Wildcard permissions for SSM and EventBridge",
            appliesTo: ["Resource::*"],
          },
        ]
      );
    } catch (error) {
      console.log("Additional Policy resources not found, skipping suppression");
    }

    try {
      // Task Definition suppressions (direct path)
      NagSuppressions.addResourceSuppressionsByPath(
        cdk.Stack.of(this),
        [
          `${nagPath}/identity-TaskDef/Resource`,
          `${nagPath}/academics-TaskDef/Resource`,
          `${nagPath}/finance-TaskDef/Resource`,
        ],
        [
          {
            id: "AwsSolutions-ECS2",
            reason:
              "EdForge ECS services - Environment variables used for service configuration",
          },
        ]
      );
    } catch (error) {
      console.log(
        "Some Task Definition resources not found, skipping suppressions"
      );
    }

  }
}
