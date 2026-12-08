/**
 * R4B-9 — read-only calendar subscription feeds (ICS).
 */
import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { updateLogContext } from '@app/logger';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { CalendarFeedsController } from './calendar-feeds.controller';
import { CalendarFeedsService } from './calendar-feeds.service';

export const REDACTED_FEED_PATH = '/calendar-feeds/[token]';

/** The feed path holds the secret: keep it out of the request's log context. */
export function redactFeedPath(_req: Request, _res: Response, next: NextFunction): void {
  updateLogContext({ requestPath: REDACTED_FEED_PATH });
  next();
}

@Module({
  controllers: [CalendarFeedsController],
  providers: [CalendarFeedsService, DynamoDBClientService],
})
export class CalendarFeedsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(redactFeedPath).forRoutes({ path: 'calendar-feeds/:token', method: RequestMethod.GET });
  }
}
