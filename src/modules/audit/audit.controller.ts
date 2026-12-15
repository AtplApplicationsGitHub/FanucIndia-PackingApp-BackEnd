import { Controller, Delete, Get, Param, ParseEnumPipe, ParseIntPipe, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../auth/roles.decorator';
import { AuthRequest } from '../auth/types/auth-request.type';
import { AuditService } from './audit.service';
import { QueryAuditStatusCountsDto } from './dto/query-audit-status-counts.dto';
import { QueryAuditListDto } from './dto/query-audit-list.dto';
import { AUDIT_TYPE, AUDIT_TYPE_VALUES, AuditType } from './shared/audit.constants';

@ApiTags('Audit - Common')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('audit')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get('operators')
  @ApiOperation({
    summary: 'Operator dropdown, optionally filtered by granted audit module (id, name, email)',
  })
  @ApiQuery({ name: 'includeIneligible', required: false, type: Boolean })
  @ApiQuery({ name: 'search', required: false, description: 'Operator name or email, minimum 3 characters.' })
  @ApiResponse({ status: 200, description: 'List of operators' })
  getOperators(
    @Query('auditType') auditType?: string,
    @Query('includeIneligible') includeIneligible?: string,
    @Query('search') search?: string,
  ) {
    return this.auditService.getOperators(auditType, includeIneligible === 'true', search);
  }

  @Get('statuses')
  @ApiOperation({
    summary:
      'The status list used by every audit type: ASSIGNED, IN_PROGRESS, RECONCILIATION_PENDING, CLOSED (with labels)',
  })
  @ApiResponse({ status: 200, description: 'Statuses with labels and canReassign / canDelete' })
  getStatuses() {
    return this.auditService.getStatuses();
  }

  @Get('status-counts')
  @ApiOperation({
    summary:
      'How many audits are in each status (ASSIGNED, IN_PROGRESS, RECONCILIATION_PENDING, CLOSED) for every audit type + overall total',
    description:
      'One API for all 4 audit types. Optional filters: auditType, fromDate / toDate (audit created date, IST, both days included). ' +
      'Includes Location and 4th Axis audits.',
  })
  @ApiResponse({ status: 200, description: 'Counts per audit type and status' })
  @ApiResponse({ status: 400, description: 'Invalid auditType or date / date range' })
  getStatusCounts(@Query() query: QueryAuditStatusCountsDto) {
    return this.auditService.getStatusCounts(query);
  }

  @Get('list')
  @ApiOperation({
    summary:
      'Audit Planning table: the audits of ONE audit type (the clicked card, default CYCLE_COUNT) in one common row shape',
    description:
      'Each row has the common columns + storageBinCount (table cell) + storageBins (popup) + actions (which buttons to show) ' +
      '+ details (fields only that audit type has). Search also finds a storage bin. ' +
      'View audit details through the relevant audit API, including /audit/reconciliation/LOCATION_AUDIT/:id. ' +
      'Delete ASSIGNED audits through DELETE /audit/:auditType/:id. ' +
      '4th Axis audits include the expected tag count.',
  })
  @ApiResponse({ status: 200, description: 'Paginated audits of the selected audit type' })
  @ApiResponse({ status: 400, description: 'Invalid auditType / status / date / date range' })
  listAudits(@Query() query: QueryAuditListDto) {
    return this.auditService.listAudits(query);
  }

  @Delete(':auditType/:id')
  @ApiOperation({
    summary: 'Delete an audit while it is ASSIGNED',
    description: 'Supports BOM Completeness, Cycle Count, and Location Audit. Removes associated audit rows. Use the numeric audit ID returned by the list.',
  })
  @ApiParam({ name: 'auditType', enum: AUDIT_TYPE_VALUES })
  @ApiParam({ name: 'id', type: Number })
  @ApiResponse({ status: 200, description: 'Audit deleted permanently.' })
  @ApiResponse({ status: 400, description: 'Invalid audit type or numeric audit ID.' })
  @ApiResponse({ status: 404, description: 'Audit not found.' })
  @ApiResponse({ status: 409, description: 'Audit is no longer ASSIGNED.' })
  @ApiResponse({ status: 501, description: 'Audit deletion is unavailable for this type.' })
  removeAudit(
    @Param('auditType', new ParseEnumPipe(AUDIT_TYPE)) auditType: AuditType,
    @Param('id', ParseIntPipe) id: number,
    @Req() req: AuthRequest,
  ) {
    return this.auditService.removeAudit(auditType, id, { userId: Number(req.user.userId), name: req.user.name });
  }
}
