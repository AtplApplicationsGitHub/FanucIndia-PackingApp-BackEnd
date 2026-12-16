import { CycleCountAuditModule } from '../cycle-count/cycle-count-audit.module';
import { Module } from '@nestjs/common';
import { BomAuditModule } from '../bom-completeness/bom-audit.module';
import { LocationAuditReconciliationService } from './location-audit-reconciliation.service';
import { FourthAxisReconciliationService } from './fourth-axis-reconciliation.service';
import { ReconciliationController } from './reconciliation.controller';
import { ReconciliationService } from './reconciliation.service';

@Module({
  imports: [BomAuditModule, CycleCountAuditModule],
  controllers: [ReconciliationController],
  providers: [ReconciliationService, LocationAuditReconciliationService, FourthAxisReconciliationService],
})
export class ReconciliationModule {}
