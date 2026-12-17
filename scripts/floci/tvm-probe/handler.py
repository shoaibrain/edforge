"""Floci-only probe for tvm-negative.sh. Runs as a service's own Lambda role,
takes the service's ABAC role with a tenant session tag, the way the token
vending machine does, and reports which DynamoDB calls IAM allows."""
import boto3
from botocore.exceptions import ClientError


def _call(fn):
    try:
        fn()
        return "allowed"
    except ClientError as e:
        return e.response["Error"]["Code"]


def handler(event, _ctx):
    creds = boto3.client("sts").assume_role(
        RoleArn=event["abacRoleArn"], RoleSessionName="tvm-negative",
        Tags=[{"Key": "tenant", "Value": event["tenant"]}])["Credentials"]
    ddb = boto3.client("dynamodb", aws_access_key_id=creds["AccessKeyId"],
                       aws_secret_access_key=creds["SecretAccessKey"],
                       aws_session_token=creds["SessionToken"])
    table = event["table"]

    def key(tid):
        return {"tenantId": {"S": tid}, "entityKey": {"S": "METADATA"}}

    def query(tid):
        return ddb.query(TableName=table, KeyConditionExpression="tenantId = :t",
                         ExpressionAttributeValues={":t": {"S": tid}}, Limit=1)

    own, other = event["tenant"], event["other"]
    return {
        "ownGet": _call(lambda: ddb.get_item(TableName=table, Key=key(own))),
        "ownQuery": _call(lambda: query(own)),
        "otherGet": _call(lambda: ddb.get_item(TableName=table, Key=key(other))),
        "otherQuery": _call(lambda: query(other)),
        "otherPut": _call(lambda: ddb.put_item(
            TableName=table, Item={**key(other), "probe": {"S": "tvm-negative"}},
            ConditionExpression="attribute_not_exists(tenantId)")),
        "otherDelete": _call(lambda: ddb.delete_item(TableName=table, Key=key(other))),
    }
