import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Roles } from '../../auth/roles.decorator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import { ReconciliationService } from './reconciliation.service';
import { ReviewReconciliationDto } from './dto/review-reconciliation.dto';
import { BulkReviewReconciliationDto } from './dto/bulk-review-reconciliation.dto';
import { QueryReconciliationLinesDto } from './dto/query-reconciliation-lines.dto';

@ApiTags('Audit - Reconciliation')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('audit/reconciliation')
export class ReconciliationController {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Get('options')
  @ApiOperation({
    summary: 'Decision and SAP follow-up options for the review forms (value + label), from the backend constants',
  })
  @ApiResponse({ status: 200, description: 'decisions[], sapActions[], defaultSapAction' })
  options() {
    return this.reconciliationService.options();
  }

  @Get(':auditType/:id')
  @ApiOperation({
    summary:
      'Audit reconciliation summary for BOM, Cycle Count, Location and 4th Axis (FREE_STOCK).',
  })
  @ApiParam({
    name: 'auditType',
    enum: ['BOM_COMPLETENESS', 'CYCLE_COUNT', 'LOCATION_AUDIT', 'FREE_STOCK'],
  })
  @ApiParam({ name: 'id', type: Number })
  @ApiResponse({
    status: 200,
    description: 'Audit detail fetched successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Audit not found',
  })
  detail(
    @Param('auditType') auditType: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.reconciliationService.detail(auditType, id);
  }

  @Get(':auditType/:id/lines')
  @ApiOperation({
    summary:
      'Audit lines for the Discrepancy table, filtered and paged on the server (search, storage bin, category, status). ' +
      'In-progress Location Audits show uploaded scan evidence. 4th Axis also supports classification, emptyClassification and UNKNOWN. Review is enabled after submission.',
  })
  @ApiParam({
    name: 'auditType',
    enum: ['BOM_COMPLETENESS', 'CYCLE_COUNT', 'LOCATION_AUDIT', 'FREE_STOCK'],
  })
  @ApiParam({ name: 'id', type: Number })
  @ApiResponse({ status: 200, description: 'One page of audit lines + pagination' })
  @ApiResponse({ status: 404, description: 'Audit not found' })
  @ApiResponse({ status: 409, description: 'No scan results are available for the requested audit.' })
  lines(
    @Param('auditType') auditType: string,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: QueryReconciliationLinesDto,
  ) {
    return this.reconciliationService.lines(auditType, id, query);
  }

  @Get('LOCATION_AUDIT/:id/report')
  @ApiOperation({ summary: 'Download the submitted Location Audit scan evidence and reconciliation report' })
  async locationReport(@Param('id', ParseIntPipe) id: number) {
    const { buffer, fileName } = await this.reconciliationService.locationReport(id);
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${fileName}"`,
      length: buffer.length,
    });
  }

  @Get('FREE_STOCK/:id/report')
  @ApiOperation({ summary: 'Download the 4th Axis Audit scan and reconciliation Excel report' })
  @ApiParam({ name: 'id', type: Number })
  @ApiProduces('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  @ApiResponse({ status: 200, description: 'Excel report', schema: { type: 'string', format: 'binary' } })
  @ApiResponse({ status: 404, description: 'Audit not found' })
  @ApiResponse({ status: 409, description: 'Audit scan results have not been submitted or are incomplete' })
  async fourthAxisReport(@Param('id', ParseIntPipe) id: number) {
    const { buffer, fileName } = await this.reconciliationService.fourthAxisReport(id);
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${fileName}"`,
      length: buffer.length,
    });
  }

  @Delete('FREE_STOCK/:id/missing-tags')
  @HttpCode(200)
  @ApiOperation({ summary: 'Soft-delete all active RFID Tag Print rows for missing Tag IDs in this submitted 4th Axis audit' })
  @ApiParam({ name: 'id', type: Number })
  @ApiResponse({ status: 200, description: 'Missing RFID tag deletion result' })
  @ApiResponse({ status: 409, description: 'Audit is not pending reconciliation or a missing RFID tag has a pending print job' })
  deleteFourthAxisMissingTags(@Param('id', ParseIntPipe) id: number, @Req() req: AuthRequest) {
    return this.reconciliationService.deleteFourthAxisMissingTags(id, req.user.name);
  }

  @Patch(':auditType/:id/variances/bulk')
  @ApiOperation({
    summary: 'Review and resolve many audit discrepancies at once',
  })
  @ApiParam({
    name: 'auditType',
    enum: ['BOM_COMPLETENESS', 'CYCLE_COUNT', 'LOCATION_AUDIT', 'FREE_STOCK'],
  })
  @ApiParam({ name: 'id', type: Number })
  @ApiResponse({
    status: 200,
    description: 'Discrepancies reviewed successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Audit or one of the discrepancies not found',
  })
  @ApiResponse({
    status: 409,
    description: 'Audit is not pending reconciliation',
  })
  bulkReview(
    @Param('auditType') auditType: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: BulkReviewReconciliationDto,
    @Req() req: AuthRequest,
  ) {
    return this.reconciliationService.bulkReview(
      auditType,
      id,
      dto,
      req.user.name,
    );
  }

  @Patch(':auditType/:id/variances/:varianceId')
  @ApiOperation({
    summary: 'Review and resolve an audit discrepancy',
  })
  @ApiParam({
    name: 'auditType',
    enum: ['BOM_COMPLETENESS', 'CYCLE_COUNT', 'LOCATION_AUDIT', 'FREE_STOCK'],
  })
  @ApiParam({ name: 'id', type: Number })
  @ApiParam({ name: 'varianceId', type: Number })
  @ApiResponse({
    status: 200,
    description: 'Discrepancy reviewed successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Audit or discrepancy not found',
  })
  review(
    @Param('auditType') auditType: string,
    @Param('id', ParseIntPipe) id: number,
    @Param('varianceId', ParseIntPipe) varianceId: number,
    @Body() dto: ReviewReconciliationDto,
    @Req() req: AuthRequest,
  ) {
    return this.reconciliationService.review(
      auditType,
      id,
      varianceId,
      dto,
      req.user.name,
    );
  }

  @Post(':auditType/:id/close')
  @ApiOperation({
    summary: 'Close an audit after resolving all discrepancies',
  })
  @ApiParam({
    name: 'auditType',
    enum: ['BOM_COMPLETENESS', 'CYCLE_COUNT', 'LOCATION_AUDIT', 'FREE_STOCK'],
  })
  @ApiParam({ name: 'id', type: Number })
  @ApiResponse({
    status: 200,
    description: 'Audit closed successfully',
  })
  @ApiResponse({
    status: 409,
    description: 'Unresolved discrepancies remain',
  })
  close(
    @Param('auditType') auditType: string,
    @Param('id', ParseIntPipe) id: number,
    @Req() req: AuthRequest,
  ) {
    return this.reconciliationService.close(auditType, id, req.user.name);
  }
}
