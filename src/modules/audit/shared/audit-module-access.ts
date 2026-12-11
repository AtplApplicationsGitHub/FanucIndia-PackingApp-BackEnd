import { AUDIT_TYPE, AUDIT_TYPE_VALUES, type AuditType } from './audit.constants';

export const auditModuleAccessSelect = {
  accessBomCompletenessAudit: true,
  accessCycleCountAudit: true,
  accessLocationAudit: true,
  accessFreeStockAudit: true,
} as const;

type AuditModuleFlag = keyof typeof auditModuleAccessSelect;
export const auditModuleAccessFields = {
  [AUDIT_TYPE.BOM_COMPLETENESS]: 'accessBomCompletenessAudit',
  [AUDIT_TYPE.CYCLE_COUNT]: 'accessCycleCountAudit',
  [AUDIT_TYPE.LOCATION_AUDIT]: 'accessLocationAudit',
  [AUDIT_TYPE.FREE_STOCK]: 'accessFreeStockAudit',
} as const satisfies Record<AuditType, AuditModuleFlag>;

export function grantedAuditModules(user: ({ role: string } & Record<AuditModuleFlag, boolean>) | null): AuditType[] {
  return user?.role === 'USER'
    ? AUDIT_TYPE_VALUES.filter((auditType) => user[auditModuleAccessFields[auditType]])
    : [];
}
