import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { FinanceSwitchesController } from './finance-switches.controller';
import { FinanceSwitchesService } from './finance-switches.service';
import { IdentityClientService } from '../common/services/identity-client.service';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [FinanceSwitchesController],
  providers: [FinanceSwitchesService, IdentityClientService],
})
export class FinanceSwitchesModule {}
