import * as cdk from 'aws-cdk-lib';
import { type Construct } from 'constructs';
import { type Table } from 'aws-cdk-lib/aws-dynamodb';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import { addTemplateTag } from '../utilities/helper-functions';
import { CoreAppPlaneNag } from '../cdknag/core-app-plane-nag';
import type * as sbt from '@cdklabs/sbt-aws';
import { PROVISIONING_ALERT_TOPIC_NAME } from './tenant-lifecycle-lambdas';

interface CoreAppPlaneStackProps extends cdk.StackProps {
  eventManager: sbt.IEventManager
  eventBusName: string // SBT Event Bus Name for microservices
  regApiGatewayUrl: string
  auth: sbt.CognitoAuth // Add auth information
  clientAppUrl: string // client application URL for email templates
  accessLogsBucket: cdk.aws_s3.Bucket
  tenantMappingTable: Table
  /**
   * Email subscribed to the provisioning-failure alert topic. Wired in CDK so
   * the topic always delivers notifications from the tenant lifecycle Lambdas.
   */
  operatorAlertEmail: string
}

export class CoreAppPlaneStack extends cdk.Stack {

  constructor (scope: Construct, id: string, props: CoreAppPlaneStackProps) {
    super(scope, id, props);
    addTemplateTag(this, 'CoreAppPlaneStack');

    // The provisioning/deprovisioning lifecycle Lambdas in controlplane-stack
    // publish refusals and failures to this topic by name.
    const provisioningAlertTopic = new sns.Topic(this, 'ProvisioningAlertTopic', {
      topicName: PROVISIONING_ALERT_TOPIC_NAME,
      displayName: 'EdForge Provisioning Failure Alerts',
    });

    provisioningAlertTopic.addSubscription(
      new snsSubs.EmailSubscription(props.operatorAlertEmail),
    );

    // Enforce SSL for SNS publishers (AwsSolutions-SNS3 compliance)
    provisioningAlertTopic.addToResourcePolicy(new PolicyStatement({
      sid: 'EnforceSSL',
      effect: Effect.DENY,
      principals: [new cdk.aws_iam.AnyPrincipal()],
      actions: ['sns:Publish'],
      resources: [provisioningAlertTopic.topicArn],
      conditions: {
        Bool: {
          'aws:SecureTransport': 'false',
        },
      },
    }));

    // Note: clientAppUrl is exported by shared-infra-stack (source of truth)
    // We don't export it here to avoid export name conflicts
    // This output is for local reference only
    new cdk.CfnOutput(this, 'clientAppUrl', {
      value: props.clientAppUrl,
      description: 'clientAppUrl application URL for tenant onboarding emails (local reference only, exported by shared-infra-stack)'
    });

    // CDK Nag check (controlled by environment variable)
    if (process.env.CDK_NAG_ENABLED === 'true') {
      new CoreAppPlaneNag(this, 'CoreAppPlaneNag');
    }
  }
}
