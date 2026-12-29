import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { basename } from 'path';
import { Roles } from '../../auth/roles.decorator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import { decodeUploadFileName } from '../shared/audit-excel.util';
import {
  ConfirmBulkFreeStockDto,
  ConfirmSelectedFreeStockDto,
  FreeStockPageDto,
  FreeStockPreviewActivityQueryDto,
  FreeStockQueryDto,
  FreeStockReservationOwnerDto,
  ReleaseFreeStockDto,
  ReserveFreeStockDto,
  SelectedFreeStockDto,
  StockSnapshotDto,
  FreeStockSoDto,
  FreeStockSoDetailDto,
  TransferFreeStockDto,
  FreeStockRecipientQueryDto,
} from './free-stock.dto';
import { FreeStockPreviewActivityService } from './free-stock-preview-activity.service';
import { FreeStockService } from './free-stock.service';
import {
  FreeStockUploadInterceptor,
  getFreeStockUploadPath,
} from './free-stock-upload.interceptor';

const FILE_BODY = {
  type: 'object',
  required: ['file'],
  properties: { file: { type: 'string', format: 'binary' } },
};

@ApiTags('Free Stock - Reservations')
@ApiBearerAuth()
@Roles('ADMIN', 'SALES')
@Controller('free-stock')
export class FreeStockController {
  constructor(
    private readonly service: FreeStockService,
    private readonly previewActivity: FreeStockPreviewActivityService,
  ) {}

  @Get('reservation-preview-activity')
  @Roles('ADMIN', 'SALES')
  @ApiOperation({
    summary:
      'Check preview activity and availability for visible open stock rows',
  })
  listPreviewActivity(
    @Query() query: FreeStockPreviewActivityQueryDto,
    @Req() req: AuthRequest,
  ) {
    return this.previewActivity.list(
      query.stockItemIds,
      Number(req.user.userId),
    );
  }

  @Delete('reservation-preview-activity/:previewId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Roles('ADMIN', 'SALES')
  @ApiOperation({ summary: 'Clear your reservation preview indicator' })
  async cancelPreviewActivity(
    @Param('previewId', new ParseUUIDPipe({ version: '4' })) previewId: string,
    @Req() req: AuthRequest,
  ): Promise<void> {
    await this.previewActivity.cancel(previewId, Number(req.user.userId));
  }

  @Get('stocks')
  @ApiOperation({
    summary:
      'Stock with status counts, stock totals and My Reservations summary',
    description:
      'OPEN counts allocatable batches; RESERVED counts active reservations; CLOSED counts closed batches. ' +
      'statusSummary contains ALL/OPEN/RESERVED/CLOSED, each with count and stockQty (physical stock for ALL/CLOSED, unreserved quantity for OPEN and reserved quantity for RESERVED). ' +
      'Filter by reservation owner zoneId and reservedDays (ALL, 0_30, 31_90, OVER_90). ' +
      'Summaries follow search, zoneId, reservedDays and mine, across all pages, independently of selected status. ' +
      'filterOptions.zones contains Sales Zone options independent of the selected filters. ' +
      'For SALES, myReservations contains count and stockQty for the logged-in user’s active RESERVED rows; ' +
      'it follows search/zone/age independently of status/mine and is null for ADMIN. ' +
      'For status=RESERVED or mine=true, data is grouped by SO Number: each group has soNumber, rowCount, stockQty, reservedQty and items. Pagination counts individual reservations. ' +
      'Other statuses retain the flat stock-row response. mine=true returns RESERVED rows only. ' +
      'Allocation preview lines contain an allocations array: stockItemId, storageBin, batch, certificateNo, stockQty and allocatedQty. Partial/unavailable quantities remain in pendingQty.',
  })
  list(@Query() query: FreeStockQueryDto, @Req() req: AuthRequest) {
    return this.service.list(query, Number(req.user.userId));
  }

  @Get('distinct-so')
  @ApiOperation({
    summary: 'Get distinct active reserved SO Numbers',
    description:
      'ADMIN sees all distinct SO Numbers. ' +
      'SALES sees only SO Numbers reserved by the logged-in user. ' +
      'Each SO includes requestedBy and reservedAt from its latest visible active reservation. ' +
      'Supports search and pagination.',
  })
  distinctSo(@Query() query: FreeStockQueryDto, @Req() req: AuthRequest) {
    return this.service.distinctSo(query, Number(req.user.userId));
  }
  @Get('distinct-so/details')
  @ApiOperation({
    summary: 'View active reserved items of one SO Number',
  })
  viewSo(@Query() query: FreeStockSoDetailDto, @Req() req: AuthRequest) {
    return this.service.viewSo(query.soNumber, query, Number(req.user.userId));
  }

  @Post('distinct-so/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Release active reservations of one SO Number',
  })
  releaseSo(@Body() dto: FreeStockSoDto, @Req() req: AuthRequest) {
    return this.service.releaseSo(dto.soNumber, Number(req.user.userId));
  }
  @Get('distinct-so/export')
  @ApiOperation({
    summary: 'Download active reserved stock rows of one SO Number as Excel',
    description:
      'ADMIN gets all rows of the SO. SALES gets only their own reserved rows.',
  })
  async exportSo(@Query('soNumber') soNumber: string, @Req() req: AuthRequest) {
    const buffer = await this.service.exportSo(
      soNumber,
      Number(req.user.userId),
    );
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: 'attachment; filename="SO_Export.xlsx"',
      length: buffer.length,
    });
  }
  @Get('archives')
  @ApiOperation({
    summary:
      'Archived Closed stock rows, with paginated search; original detail/history URLs remain available',
  })
  archives(@Query() query: FreeStockPageDto, @Req() req: AuthRequest) {
    return this.service.archives(query, Number(req.user.userId));
  }

  @Get('stocks/:id')
  @ApiOperation({ summary: 'One current or historical stock occurrence' })
  detail(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: AuthRequest,
    @Query('reservationId') reservationId?: string,
  ) {
    const selected =
      reservationId === undefined ? undefined : Number(reservationId);
    if (
      selected !== undefined &&
      (!Number.isSafeInteger(selected) || selected < 1)
    )
      throw new BadRequestException('Invalid reservation ID.');
    return this.service.detail(id, Number(req.user.userId), selected);
  }

  @Get('stocks/:id/history')
  @Roles('ADMIN')
  @ApiOperation({
    summary: 'Reservation history — ADMIN only',
  })
  history(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: FreeStockPageDto,
    @Req() req: AuthRequest,
  ) {
    return this.service.history(id, query, Number(req.user.userId));
  }

  @Post('stock-uploads/preview')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN')
  @UseInterceptors(FreeStockUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: FILE_BODY })
  @ApiOperation({
    summary:
      'Preview valid SAP rows, show invalid-row identities/columns/reasons, and estimate inserts, updates, closures and protected rows without saving',
  })
  previewStock(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: AuthRequest,
  ) {
    this.file(file);

    return this.service.previewStock(
      getFreeStockUploadPath(req),
      Number(req.user.userId),
    );
  }

  @Post('stock-uploads')
  @Roles('ADMIN')
  @UseInterceptors(FreeStockUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      ...FILE_BODY,
      required: ['file', 'confirmFullSnapshot', 'previewToken'],
      properties: {
        ...FILE_BODY.properties,
        confirmFullSnapshot: { type: 'string', enum: ['true'] },
        previewToken: { type: 'string' },
        skipInvalidRows: { type: 'string', enum: ['true', 'false'] },
      },
    },
  })
  @ApiOperation({
    summary:
      'Import the reviewed SAP file atomically. skipInvalidRows=true explicitly skips invalid rows and protects matching existing stock. Omitted stock and its active reservations are closed.',
  })
  uploadStock(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: StockSnapshotDto,
    @Req() req: AuthRequest,
  ) {
    const uploaded = this.file(file);
    if (dto.confirmFullSnapshot !== 'true')
      throw new BadRequestException(
        'A complete stock snapshot must be confirmed.',
      );
    return this.service.uploadStock(
      getFreeStockUploadPath(req),
      this.name(uploaded),
      Number(req.user.userId),
      {
        skipInvalidRows: dto.skipInvalidRows === 'true',
        previewToken: dto.previewToken,
      },
    );
  }

  @Get('stock-uploads')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'SAP upload history and processing results' })
  uploads(@Query() query: FreeStockPageDto, @Req() req: AuthRequest) {
    return this.service.uploads(query, Number(req.user.userId));
  }

  @Get('stock-uploads/:id')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'SAP upload processing result' })
  uploadDetail(@Param('id', ParseIntPipe) id: number, @Req() req: AuthRequest) {
    return this.service.uploadDetail(id, Number(req.user.userId));
  }

  @Get('reservations/template')
  @ApiOperation({
    summary:
      'Download reservation Excel: MATERIAL, QTY, SO NUMBER (all mandatory; configurable headers)',
  })
  async template(@Req() req: AuthRequest) {
    const buffer = await this.service.template(Number(req.user.userId));
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition:
        'attachment; filename="Free_Stock_Reservation_Template.xlsx"',
      length: buffer.length,
    });
  }

  @Post('reservations/preview')
  @HttpCode(HttpStatus.OK)
  @Roles('SALES')
  @UseInterceptors(FreeStockUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: FILE_BODY })
  @ApiOperation({
    summary: 'Preview automatic material allocations without reserving stock',
  })
  previewReservation(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: AuthRequest,
  ) {
    const uploaded = this.file(file);
    return this.service.reservationFile(
      getFreeStockUploadPath(req),
      Number(req.user.userId),
      false,
      this.name(uploaded),
    );
  }

  @Post('reservations/upload')
  @Roles('SALES')
  @UseInterceptors(FreeStockUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: FILE_BODY })
  @ApiOperation({
    summary:
      'Automatically allocate valid MATERIAL/QTY/SO NUMBER requests in file order; partial allocations are permitted',
  })
  uploadReservation(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: AuthRequest,
  ) {
    const uploaded = this.file(file);
    return this.service.reservationFile(
      getFreeStockUploadPath(req),
      Number(req.user.userId),
      true,
      this.name(uploaded),
    );
  }

  @Post('reservations')
  @Roles('SALES')
  @ApiOperation({
    summary:
      'Automatically allocate material requests by nearest stock quantity, lock chosen rows, and report full/partial/unavailable results',
  })
  reserve(@Body() dto: ReserveFreeStockDto, @Req() req: AuthRequest) {
    return this.service.reserve(dto, Number(req.user.userId));
  }

  @Get('reservations/recipients')
  @Roles('ADMIN')
  recipients(
    @Query() query: FreeStockRecipientQueryDto,
    @Req() req: AuthRequest,
  ) {
    return this.service.reservationRecipients(
      Number(req.user.userId),
      query.search,
    );
  }

  @Post('reservations/transfer')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN')
  transfer(@Body() dto: TransferFreeStockDto, @Req() req: AuthRequest) {
    return this.service.transfer(
      dto.reservationIds,
      dto.recipientId,
      Number(req.user.userId),
      dto.expectedOwners,
    );
  }

  @Post('reservations/selected/preview')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SALES')
  @ApiOperation({
    summary:
      'Preview the available quantity on each exact selected stock row without saving',
  })
  previewSelected(@Body() dto: SelectedFreeStockDto, @Req() req: AuthRequest) {
    return this.service.previewSelectedReservation(
      dto,
      Number(req.user.userId),
    );
  }

  @Post('reservations/selected/confirm')
  @Roles('ADMIN', 'SALES')
  @ApiOperation({
    summary:
      'Confirm selected-row partial allocations after rechecking the signed preview; pending quantities are not reserved',
  })
  confirmSelected(
    @Body() dto: ConfirmSelectedFreeStockDto,
    @Req() req: AuthRequest,
  ) {
    return this.service.confirmSelectedReservation(
      dto,
      Number(req.user.userId),
    );
  }

  @Post('reservations/bulk/preview')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SALES')
  @UseInterceptors(FreeStockUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      ...FILE_BODY,
      properties: { ...FILE_BODY.properties, ownerId: { type: 'integer' } },
    },
  })
  @ApiOperation({
    summary:
      'Preview automatic material-only allocations, including partial and unavailable rows; saves nothing',
  })
  previewBulk(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: FreeStockReservationOwnerDto,
    @Req() req: AuthRequest,
  ) {
    const uploaded = this.file(file);
    return this.service.previewBulkReservation(
      getFreeStockUploadPath(req),
      Number(req.user.userId),
      this.name(uploaded),
      dto.ownerId,
    );
  }

  @Post('reservations/bulk/confirm')
  @Roles('ADMIN', 'SALES')
  @UseInterceptors(FreeStockUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      ...FILE_BODY,
      required: ['file', 'previewToken'],
      properties: {
        ...FILE_BODY.properties,
        previewToken: { type: 'string' },
        ownerId: { type: 'integer' },
      },
    },
  })
  @ApiOperation({
    summary:
      'Confirm the signed bulk preview after checking availability again; reserves allocated quantities only, locking each chosen stock row entirely',
  })
  confirmBulk(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: ConfirmBulkFreeStockDto,
    @Req() req: AuthRequest,
  ) {
    const uploaded = this.file(file);
    return this.service.confirmBulkReservation(
      getFreeStockUploadPath(req),
      dto.previewToken,
      Number(req.user.userId),
      this.name(uploaded),
      dto.ownerId,
    );
  }

  @Post('reservations/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Release all selected active reservations: own rows for SALES, any rows for ADMIN',
  })
  release(@Body() dto: ReleaseFreeStockDto, @Req() req: AuthRequest) {
    return this.service.release(dto.reservationIds, Number(req.user.userId));
  }

  private file(file: Express.Multer.File | undefined): Express.Multer.File {
    if (!file?.size)
      throw new BadRequestException('A non-empty .xlsx file is required.');

    return file;
  }

  private name(file: Express.Multer.File): string {
    return basename(decodeUploadFileName(file.originalname));
  }
}
