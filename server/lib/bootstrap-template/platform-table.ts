import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { isProdAccount } from '../utilities/account-guards';

export const PLATFORM_TABLE_NAME = 'edforge-platform-basic';

/**
 * Platform-owned state: sign-up requests, abuse locks and counters, plan
 * entitlements, the usage meter. Tenant-readable rows use the bare tenant id
 * as `pk`; every other row uses a prefix no tenant id can have, so the
 * LeadingKeys condition below keeps them out of tenant reach.
 * See docs/architecture/signup-billing-storage.md.
 */
export class PlatformTable extends Construct {
  public readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    this.table = new dynamodb.Table(this, 'Table', {
      tableName: PLATFORM_TABLE_NAME,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      deletionProtection: isProdAccount(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: 'ttl',
    });

    this.table.addGlobalSecondaryIndex({
      indexName: 'GSI1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
  }
}

/**
 * What a tenant-scoped service role may do on the platform table: read its own
 * partition, nothing else. Same condition as the service-table ABAC statement;
 * no `index/*`, so platform rows and the sweep index stay out of reach.
 */
export function platformTenantReadStatement(tableArn: string): iam.PolicyStatement {
  return new iam.PolicyStatement({
    effect: iam.Effect.ALLOW,
    actions: ['dynamodb:GetItem', 'dynamodb:Query'],
    resources: [tableArn],
    conditions: {
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/tenant}'] },
    },
  });
}
