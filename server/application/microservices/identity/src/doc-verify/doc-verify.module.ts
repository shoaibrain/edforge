import { Module } from '@nestjs/common';
import { DocVerifyController } from './doc-verify.controller';
import { DocVerifyService } from './doc-verify.service';

@Module({
  controllers: [DocVerifyController],
  providers: [DocVerifyService],
})
export class DocVerifyModule {}
