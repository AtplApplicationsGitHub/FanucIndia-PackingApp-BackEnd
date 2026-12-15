import { CycleCountAuditModule } from './cycle-count/cycle-count-audit.module';
import { Module } from '@nestjs/common';
import { FourthAxisModule } from './fourth-axis/fourth-axis.module';
import { AuditSharedModule } from './shared/audit-shared.module';
import { BomAuditModule } from './bom-completeness/bom-audit.module';
import { FreeStockModule } from './free-stock-reservation/free-stock.module';
import { RfidTagPrintModule } from './rfid-tag-print/rfid-tag-print.module';
import { IbdPrintModule } from './ibd-print/ibd-print.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { AuditController } from './audit.controller';
import { AuditMobileController } from './audit-mobile.controller';
import { AuditService } from './audit.service';
import { LocationAuditModule } from './location-audit/location-audit.module';

@Module({
  imports: [
    AuditSharedModule,
    CycleCountAuditModule,
    BomAuditModule,
    ReconciliationModule,
    FreeStockModule,
    IbdPrintModule,
    RfidTagPrintModule,
    LocationAuditModule,
    FourthAxisModule,
  ],
  controllers: [AuditController, AuditMobileController],
  providers: [AuditService],
})
export class AuditModule {}
