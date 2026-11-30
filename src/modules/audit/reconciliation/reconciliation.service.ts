import { CycleCountReconciliationService } from '../cycle-count/cycle-count-reconciliation.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotImplementedException,
} from '@nestjs/common';
import { AUDIT_STATUS, AUDIT_TYPE, AUDIT_TYPE_VALUES } from '../shared/audit.constants';
import { LocationAuditService } from '../location-audit/location-audit.service';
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
    private readonly locationAudits: LocationAuditService,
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
    if (auditType === AUDIT_TYPE.LOCATION_AUDIT) return this.locationDetail(id);
    return this.getService(auditType).detail(id);
  }

  private async locationDetail(id: number) {
    const { data: { bins, ...audit } } = await this.locationAudits.findOne(id);
    const operators = new Map(bins.map((bin) => [bin.operatorId ?? bin.operatorName, bin]));
    return {
      message: 'Location Audit detail fetched successfully.',
      data: {
        ...audit,
        auditType: AUDIT_TYPE.LOCATION_AUDIT,
        operatorId: operators.size === 1 ? bins[0].operatorId : null,
        operatorName: [...operators.values()].map((bin) => bin.operatorName).join(', '),
        reviewStatus: 'AWAITING_UPLOAD',
        partial: audit.status === AUDIT_STATUS.IN_PROGRESS,
        canReview: false,
        canClose: false,
        submittedAt: null,
        totalLocations: bins.length,
        uploadedLocations: bins.filter((bin) => bin.uploadedAt).length,
        expectedOrderCount: bins.reduce((total, bin) => total + bin.expectedOrders.length, 0),
        locations: bins.map((bin, index) => ({
          ...bin,
          sequenceNo: index + 1,
          expectedOrderCount: bin.expectedOrders.length,
          uploaded: bin.uploadedAt !== null,
        })),
      },
    };
  }

  async lines(auditType: string, id: number, query: QueryReconciliationLinesDto) {
    if (auditType === AUDIT_TYPE.LOCATION_AUDIT) {
      const { data } = await this.locationAudits.findOne(id);
      if (data.status === AUDIT_STATUS.ASSIGNED) {
        throw new ConflictException({
          code: RECON_ERROR.AUDIT_NOT_SUBMITTED,
          message: 'Location Audit has no uploaded scan results. Expected SOs are available in audit detail.',
        });
      }
    }
    return this.getService(auditType).lines(id, query);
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
