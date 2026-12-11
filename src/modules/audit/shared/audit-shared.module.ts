import { Module } from '@nestjs/common';
import { AuditOperatorsService } from './audit-operators.service';
import { AuditModuleAccessGuard } from './audit-module-access.guard';

@Module({
  providers: [AuditOperatorsService, AuditModuleAccessGuard],
  exports: [AuditOperatorsService, AuditModuleAccessGuard],
})
export class AuditSharedModule {}
