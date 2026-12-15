import { Module } from '@nestjs/common';
import { AuditSharedModule } from '../shared/audit-shared.module';
import { FourthAxisMobileController } from './fourth-axis-mobile.controller';
import { FourthAxisMobileService } from './fourth-axis-mobile.service';
import { FourthAxisController } from './fourth-axis.controller';
import { FourthAxisService } from './fourth-axis.service';

@Module({
  imports: [AuditSharedModule],
  controllers: [FourthAxisController, FourthAxisMobileController],
  providers: [FourthAxisService, FourthAxisMobileService],
  exports: [FourthAxisService],
})
export class FourthAxisModule {}
