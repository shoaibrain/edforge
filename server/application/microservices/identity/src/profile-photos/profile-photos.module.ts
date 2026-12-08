import { Module } from '@nestjs/common';
import { UserPhotoController, StaffPhotoController } from './profile-photo.controller';
import { ProfilePhotoService } from './profile-photo.service';
import { StaffPhotoReadGuard } from './staff-photo-read.guard';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { TenantObjectStorageService } from '../common/services/tenant-object-storage.service';
import { StaffReadGuard } from '../common/guards/staff-read.guard';

/** R4B-6 (BA5) — user and staff profile photos. */
@Module({
  controllers: [UserPhotoController, StaffPhotoController],
  providers: [ProfilePhotoService, TenantObjectStorageService, DynamoDBClientService, StaffReadGuard, StaffPhotoReadGuard],
})
export class ProfilePhotosModule {}
