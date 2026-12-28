import { CycleCountReconciliationService } from '../cycle-count/cycle-count-reconciliation.service';
import {
  BadRequestException,
  Injectable,
  NotImplementedException,
} from '@nestjs/common';
import { AUDIT_TYPE, AUDIT_TYPE_VALUES } from '../shared/audit.constants';
import { LocationAuditReconciliationService } from './location-audit-reconciliation.service';
import { FourthAxisReconciliationService } from './fourth-axis-reconciliation.service';
import { LOCATION_RECON_CATEGORIES } from './location-audit-reconciliation-evidence';
import {
  BomReconciliationService,
  RECON_ERROR,
} from '../bom-completeness/bom-reconciliation.service';
import { ReviewReconciliationDto } from './dto/review-reconciliation.dto';
import { BulkReviewReconciliationDto } from './dto/bulk-review-reconciliation.dto';
import {
  RECON_DECISION_OPTIONS,
  RECON_DEFAULT_SAP_ACTION,
  RECON_SAP_ACTION_OPTIONS,
} from '../shared/reconciliation-options';
import { QueryReconciliationLinesDto } from './dto/query-reconciliation-lines.dto';

@Injectable()
export class ReconciliationService {
  constructor(
    private readonly bomReconciliationService: BomReconciliationService,
    private readonly cycleCountReconciliationService: CycleCountReconciliationService,
    private readonly locationAudits: LocationAuditReconciliationService,
    private readonly fourthAxisAudits: FourthAxisReconciliationService,
  ) {}

  private getService(auditType: string) {
    if (!AUDIT_TYPE_VALUES.some((value) => value === auditType)) {
      throw new BadRequestException({
        code: RECON_ERROR.INVALID_AUDIT_TYPE,
        message: 'Invalid auditType.',
      });
    }

    if (auditType === AUDIT_TYPE.BOM_COMPLETENESS) {
      return this.bomReconciliationService;
    }

    if (auditType === AUDIT_TYPE.CYCLE_COUNT) {
      return this.cycleCountReconciliationService;
    }

    if (auditType === AUDIT_TYPE.LOCATION_AUDIT) {
      return this.locationAudits;
    }

    if (auditType === AUDIT_TYPE.FREE_STOCK) {
      return this.fourthAxisAudits;
    }

    throw new NotImplementedException({
      code: RECON_ERROR.NOT_AVAILABLE,
      message: `${auditType} reconciliation is not available yet.`,
    });
  }

  options() {
    return {
      message: 'Reconciliation options fetched successfully.',
      data: {
        decisions: RECON_DECISION_OPTIONS,
        sapActions: RECON_SAP_ACTION_OPTIONS,
        defaultSapAction: RECON_DEFAULT_SAP_ACTION,
      },
    };
  }

  detail(auditType: string, id: number) {
    return this.getService(auditType).detail(id);
  }

  lines(auditType: string, id: number, query: QueryReconciliationLinesDto) {
    const service = this.getService(auditType);
    if (auditType !== AUDIT_TYPE.LOCATION_AUDIT &&
        LOCATION_RECON_CATEGORIES.some((category) => category === query.category)) {
      throw new BadRequestException('This scan category is specific to Location Audit.');
    }
    if (auditType !== AUDIT_TYPE.FREE_STOCK &&
        (query.category === 'UNKNOWN' || query.classification !== undefined || query.emptyClassification !== undefined)) {
      throw new BadRequestException('These scan filters are specific to 4th Axis Audit.');
    }
    return service.lines(id, query);
  }

  locationReport(id: number) {
    return this.locationAudits.report(id);
  }

  fourthAxisReport(id: number) {
    return this.fourthAxisAudits.report(id);
  }

  deleteFourthAxisMissingTags(id: number, userName: string) {
    return this.fourthAxisAudits.deleteMissingTags(id, userName);
  }

  review(
    auditType: string,
    id: number,
    varianceId: number,
    dto: ReviewReconciliationDto,
    userName: string,
  ) {
    return this.getService(auditType).review(
      id,
      varianceId,
      {
        decision: dto.decision,
        sapAction: dto.sapAction ?? RECON_DEFAULT_SAP_ACTION,
        remarks: dto.remarks,
      },
      userName,
    );
  }

  bulkReview(
    auditType: string,
    id: number,
    dto: BulkReviewReconciliationDto,
    userName: string,
  ) {
    return this.getService(auditType).bulkReview(
      id,
      dto.varianceIds,
      {
        decision: dto.decision,
        sapAction: dto.sapAction ?? RECON_DEFAULT_SAP_ACTION,
        remarks: dto.remarks,
      },
      userName,
    );
  }

  close(auditType: string, id: number, userName: string) {
    return this.getService(auditType).close(id, userName);
  }
}
