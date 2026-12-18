import { Module } from '@nestjs/common';
import { FeatureSwitchesController } from './flags.controller';
import { FeatureSwitchesService } from './flags.service';

@Module({
  controllers: [FeatureSwitchesController],
  providers: [FeatureSwitchesService],
})
export class FeatureSwitchesModule {}
