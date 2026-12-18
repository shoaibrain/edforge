/** #1981 sibling — school data export. Declares its own DynamoDBClientService (module-wiring invariant). */
import { Module } from '@nestjs/common';
import { DataExportsController } from './data-exports.controller';
import { DataExportsService } from './data-exports.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';

@Module({
  controllers: [DataExportsController],
  providers: [DataExportsService, DynamoDBClientService],
  exports: [DataExportsService],
})
export class DataExportsModule {}
