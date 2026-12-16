/** Real dependencies shared by the sign-up functions. Nothing here decides anything; the rules are in signup-core.ts. */
import { randomBytes, randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { SIGNUP_APPROVED_DETAIL_TYPE, SIGNUP_EVENT_SOURCE, type SignupApprovedDetail, type SignupDeps } from './signup-core';

export function baseDeps(): Pick<SignupDeps, 'ddb' | 'table' | 'now' | 'newId' | 'newToken' | 'emitApproved' | 'log'> {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const events = new EventBridgeClient({});
  return {
    ddb,
    table: process.env.PLATFORM_TABLE_NAME as string,
    now: () => new Date(),
    newId: () => randomUUID(),
    newToken: () => randomBytes(32).toString('hex'),
    emitApproved: async (detail: SignupApprovedDetail) => {
      const res = await events.send(new PutEventsCommand({ Entries: [{
        EventBusName: process.env.EVENT_BUS_NAME, Source: SIGNUP_EVENT_SOURCE, DetailType: SIGNUP_APPROVED_DETAIL_TYPE, Detail: JSON.stringify(detail),
      }] }));
      if (res.FailedEntryCount) throw new Error('SignupApproved was not accepted by the bus');
    },
    log: (m) => console.log(m),
  };
}
