import { Module } from '@nestjs/common';
import { AuditSharedModule } from '../shared/audit-shared.module';
import { LocationAuditController } from './location-audit.controller';
import { LocationAuditService } from './location-audit.service';
import { LocationAuditMobileController } from './location-audit-mobile.controller';
import { LocationAuditMobileService } from './location-audit-mobile.service';

@Module({
  imports: [AuditSharedModule],
  controllers: [LocationAuditController, LocationAuditMobileController],
  providers: [LocationAuditService, LocationAuditMobileService],
  exports: [LocationAuditService, LocationAuditMobileService],
})
export class LocationAuditModule {}
